/**
 * Reminder scanning for a long-running process.
 *
 * Until now a due reminder was only announced if a voice gateway happened to be
 * connected: the gateway polled the app every 30 seconds. A phone opening the web
 * shell got nothing. That made a core feature depend on a device being online.
 *
 * This module is the piece a scheduled process calls once per tick:
 *
 *   1. find every user that currently has a due reminder;
 *   2. let the existing, already-tested `claimDueReminders` do the actual
 *      claiming — it is a compare-and-swap, so a gateway claiming the same
 *      reminder at the same moment cannot make it speak twice;
 *   3. write what was claimed into a small outbox that clients read.
 *
 * The outbox is a table rather than an in-memory queue on purpose: the process
 * that claims and the process that reads can be different, and a restart must
 * not lose a reminder that was already taken off the "unnotified" list.
 */
import { sql } from "./db.mjs";
import { claimDueReminders } from "./reminders.mjs";
import { recordRemindersQueued } from "./metrics.mjs";
import { attachBriefToAnnouncement, wantsBrief } from "./reminder-brief.mjs";

/** How long an announcement waits for a client before it is dropped as stale. */
export const ANNOUNCEMENT_TTL_MS = 30 * 60 * 1000;
/** Announcements kept per user, so a dead client cannot grow the table. */
export const MAX_ANNOUNCEMENTS_PER_USER = 20;

/**
 * Users with at least one reminder that is due right now.
 *
 * The window matches `claimDueReminders` (ten minutes late, six hours maximum
 * lateness); asking for a wider one here would only produce users whose claim
 * then comes back empty.
 */
export async function usersWithDueReminders({ now = new Date(), limit = 200 } = {}) {
  const nowMs = now.getTime();
  const from = new Date(nowMs - 6 * 60 * 60 * 1000).toISOString();
  const to = new Date(nowMs + 10 * 60 * 1000).toISOString();
  const rows = await sql(
    `select distinct user_key
     from charm_reminders
     where due_at is not null
       and notified_at is null
       and done = false
       and due_at <= $1
       and due_at >= $2
     limit $3`,
    [to, from, limit]
  );
  return rows.map((row) => row.user_key);
}

function announcementId() {
  return `ann_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** Record one claimed reminder so a client can pick it up exactly once. */
export async function enqueueAnnouncement(userKey, reminder) {
  const id = announcementId();
  await sql(
    `insert into charm_reminder_outbox (id, user_key, reminder_id, text, due_at, repeat_label)
     values ($1, $2, $3, $4, $5, $6)`,
    [
      id,
      userKey,
      reminder.id,
      String(reminder.text || "").slice(0, 500),
      reminder.dueAt || null,
      reminder.repeatLabel || "",
    ]
  );
  return id;
}

/**
 * One scheduler tick: claim what is due for everyone and queue it.
 *
 * Returns a count so the caller can log "nothing due" cheaply, and a per-user
 * breakdown only when something actually happened.
 */
export async function scanAndEnqueue({ now = new Date(), offsetMinutes = 480, limit = 200, only = "" } = {}) {
  const users = only ? [only] : await usersWithDueReminders({ now, limit });
  const queued = [];

  for (const userKey of users) {
    // Same claim path the gateway uses, so there is one implementation of "who
    // gets this reminder" rather than two that can disagree.
    const claimed = await claimDueReminders(userKey, { now, offsetMinutes });
    for (const reminder of claimed) {
      const announcementId = await enqueueAnnouncement(userKey, reminder);
      queued.push({ userKey, id: reminder.id, text: reminder.text });

      // The alert is already queued, so the user hears it on time. The brief is
      // filled in behind the scenes: it involves a web search, and making the
      // reminder wait for that would mean it fires late — the one thing a
      // reminder must not do. Failures leave brief_status alone and are invisible.
      if (wantsBrief(reminder.text)) {
        void attachBriefToAnnouncement(announcementId, reminder.text).catch(() => {});
      }
    }
  }

  recordRemindersQueued(queued.length);
  if (queued.length > 0) {
    // Prune what has aged out; cheap, and keeps the table from being a log.
    const cutoff = new Date(now.getTime() - ANNOUNCEMENT_TTL_MS).toISOString();
    await sql("delete from charm_reminder_outbox where created_at < $1", [cutoff]).catch(() => {});
  }
  return { users: users.length, queued };
}

/** Announcements for one user, newest first. Does not mark them delivered. */
export async function listAnnouncements(userKey, { limit = MAX_ANNOUNCEMENTS_PER_USER } = {}) {
  const cutoff = new Date(Date.now() - ANNOUNCEMENT_TTL_MS).toISOString();
  const rows = await sql(
    `select id, reminder_id, text, due_at, repeat_label, delivered_at, created_at,
            brief, brief_status
     from charm_reminder_outbox
     where user_key = $1 and created_at >= $2
     order by created_at desc
     limit $3`,
    [userKey, cutoff, limit]
  );
  return rows.map((row) => ({
    id: row.id,
    reminder_id: row.reminder_id,
    text: row.text,
    due_at: row.due_at,
    repeat_label: row.repeat_label || "",
    delivered: Boolean(row.delivered_at),
    created_at: row.created_at,
    // The brief is filled in after the alert is queued, so it can legitimately
    // arrive after `delivered` is true. The client shows it when it appears
    // rather than treating delivery as the end of the announcement.
    brief: Array.isArray(row.brief) ? row.brief : [],
    brief_status: row.brief_status || "",
  }));
}

/**
 * Mark the given announcements as delivered.
 *
 * Scoped by user_key so one account cannot retire another's announcement, and
 * idempotent so a client retrying the call is harmless.
 */
export async function markAnnouncementsDelivered(userKey, ids) {
  const clean = (Array.isArray(ids) ? ids : [])
    .map((id) => String(id || ""))
    .filter((id) => /^ann_[a-z0-9]{6,40}$/.test(id))
    .slice(0, MAX_ANNOUNCEMENTS_PER_USER);
  if (clean.length === 0) return 0;

  const rows = await sql(
    `update charm_reminder_outbox set delivered_at = now()
     where user_key = $1 and id = any($2::text[]) and delivered_at is null
     returning id`,
    [userKey, clean]
  );
  return rows.length;
}

/**
 * Claim undelivered announcements for a voice gateway, which speaks them aloud.
 *
 * Two compare-and-swaps in a row, which is what keeps a reminder from being
 * spoken twice even when a gateway and the scheduler tick together:
 *   - `scanAndEnqueue` takes it out of the reminders table (CAS on due_at);
 *   - this update takes it out of the outbox (CAS on delivered_at).
 * Whichever process wins each step, exactly one of them sees the row.
 *
 * A gateway calls this on its own timer, so it does not depend on the scheduler
 * being deployed. With both running, whichever is first wins and the other is
 * simply empty-handed.
 */
export async function claimAnnouncementsForSpeech(
  userKey,
  { now = new Date(), offsetMinutes = 480, limit = 5 } = {}
) {
  // Make sure anything already due has reached the outbox, even if no scheduler
  // process exists in this deployment.
  await scanAndEnqueue({ now, offsetMinutes, only: userKey });

  const rows = await sql(
    `update charm_reminder_outbox set delivered_at = now()
     where id in (
       select id from charm_reminder_outbox
       where user_key = $1 and delivered_at is null
       order by created_at asc
       limit $2
     )
     and delivered_at is null
     returning id, reminder_id, text, due_at, repeat_label, brief, brief_status`,
    [userKey, limit]
  );

  return rows.map((row) => ({
    id: row.reminder_id,
    announcement_id: row.id,
    text: row.text,
    dueAt: row.due_at,
    repeatLabel: row.repeat_label || "",
    // The brief is looked up in the background, so it is often still generating
    // when the reminder is claimed. The caller speaks the reminder first and may
    // poll `briefForAnnouncement` for the detail rather than waiting here.
    brief: Array.isArray(row.brief) ? row.brief : [],
    briefStatus: row.brief_status || "pending",
  }));
}

/**
 * The brief for one announcement, for a caller that already spoke the reminder.
 *
 * Scoped by user_key so an id alone cannot read another person's candidate list.
 */
export async function briefForAnnouncement(userKey, announcementId) {
  const rows = await sql(
    `select brief, brief_status from charm_reminder_outbox
     where id = $1 and user_key = $2`,
    [announcementId, userKey]
  );
  if (!rows.length) return { status: "missing", items: [] };
  const row = rows[0];
  return {
    // "pending" means the lookup has not finished; "failed" means it will not.
    status: row.brief_status || "pending",
    items: Array.isArray(row.brief) ? row.brief : [],
  };
}

/**
 * Announcements whose brief became ready after the reminder was spoken.
 *
 * The gateway speaks the reminder the moment it fires, but the candidate list is
 * a web lookup that finishes tens of seconds later. Without this, a device with a
 * speaker would never mention the candidates at all — only the web shell would
 * show them. The caller keeps its own record of what it has already said, because
 * "spoken" is a property of the device, not of the row.
 */
export async function readyBriefsSince(userKey, { sinceMs = 10 * 60 * 1000, limit = 5 } = {}) {
  const cutoff = new Date(Date.now() - sinceMs).toISOString();
  const rows = await sql(
    `select id, text, brief, brief_status
     from charm_reminder_outbox
     where user_key = $1
       and created_at >= $2
       and brief_status = 'ready'
       and jsonb_array_length(coalesce(brief, '[]'::jsonb)) > 0
     order by created_at asc
     limit $3`,
    [userKey, cutoff, limit]
  );
  return rows.map((row) => ({
    announcementId: row.id,
    text: row.text,
    brief: Array.isArray(row.brief) ? row.brief : [],
  }));
}
