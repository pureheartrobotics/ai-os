/**
 * Reminder due times.
 *
 * A reminder is only worth waking someone for if we know *when*. The model writes
 * free text ("周五晚上"), so we try to turn that into an instant; when we cannot,
 * the reminder is still stored but stays dormant rather than firing at a guessed
 * time.
 *
 * Everything here is idempotent and single-claim: a reminder is marked notified
 * in the same statement that selects it, so two gateways cannot both speak it.
 */
import { randomBytes } from "node:crypto";
import { sql } from "./db.mjs";
import { resolveWhen } from "./when.mjs";

/** Grace period: a reminder still fires if the gateway reconnects shortly after. */
const LATE_GRACE_MS = 10 * 60 * 1000;
/** Do not fire reminders that are absurdly overdue (e.g. after a long outage). */
const MAX_LATENESS_MS = 6 * 60 * 60 * 1000;

/**
 * Turn a spoken time into an instant.
 *
 * Delegates to `resolveWhen`, so "周五晚上" and "明天下午三点" now resolve too.
 * Anything ambiguous ("三点" with no day, "今天早上" said at night) still returns
 * null: a reminder must never ring at a time nobody said.
 */
export function reminderDueAt(whenText, { offsetMinutes = 480, now = new Date() } = {}) {
  const resolved = resolveWhen(whenText, { now, offsetMinutes });
  return resolved ? resolved.iso : null;
}

/** Store a reminder, computing due_at when the wording allows it. */
export async function addReminder(userKey, { text, when, offsetMinutes = 480, now = new Date() }) {
  const id = `rem_${randomBytes(5).toString("hex")}`;
  const whenText = String(when || "").slice(0, 120);
  const resolved = resolveWhen(whenText, { now, offsetMinutes });
  const dueAt = resolved ? resolved.iso : null;
  await sql(
    `insert into charm_reminders (id, user_key, text, when_text, due_at)
     values ($1, $2, $3, $4, $5)`,
    [id, userKey, String(text || "").slice(0, 500), whenText, dueAt]
  );
  return {
    id,
    text,
    when: whenText,
    dueAt,
    // Surfaced so the caller can tell the user we shifted a past weekday forward.
    adjusted: resolved?.adjusted || null,
    allDay: resolved?.allDay ?? false,
  };
}

/**
 * Claim the reminders that are due now for this user.
 * Claiming is a single UPDATE ... RETURNING, so a reminder is spoken once even
 * with several gateway processes connected.
 */
export async function claimDueReminders(userKey, { now = new Date(), limit = 5 } = {}) {
  const nowMs = now.getTime();
  const from = new Date(nowMs - MAX_LATENESS_MS).toISOString();
  const to = new Date(nowMs + LATE_GRACE_MS).toISOString();

  const rows = await sql(
    `update charm_reminders
     set notified_at = now()
     where id in (
       select id from charm_reminders
       where user_key = $1
         and due_at is not null
         and notified_at is null
         and done = false
         and due_at <= $2
         and due_at >= $3
       order by due_at asc
       limit $4
     )
     returning id, text, when_text as "whenText", due_at as "dueAt"`,
    [userKey, to, from, limit]
  );
  return rows;
}

/** Upcoming reminders, for the prompt and for "what am I forgetting". */
export async function listUpcomingReminders(userKey, { now = new Date(), days = 7, limit = 10 } = {}) {
  const to = new Date(now.getTime() + days * 24 * 60 * 60 * 1000).toISOString();
  return sql(
    `select id, text, when_text as "whenText", due_at as "dueAt"
     from charm_reminders
     where user_key = $1 and done = false and due_at is not null
       and due_at <= $2
       -- Already announced: do not feed it back, or the model repeats itself.
       and notified_at is null
     order by due_at asc
     limit $3`,
    [userKey, to, limit]
  );
}

/** Reminders that have no usable time, so they never fire on their own. */
export async function listUntimedReminders(userKey, { limit = 20 } = {}) {
  return sql(
    `select id, text, when_text as "whenText"
     from charm_reminders
     where user_key = $1 and done = false and due_at is null
     order by created_at desc
     limit $2`,
    [userKey, limit]
  );
}

export async function completeReminder(userKey, id) {
  const rows = await sql(
    `update charm_reminders set done = true
     where id = $2 and user_key = $1 and done = false
     returning id`,
    [userKey, String(id || "")]
  );
  return rows.length > 0;
}
