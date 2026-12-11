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
import { sql, listTenants } from "./db.mjs";
import { claimDueReminders } from "./reminders.mjs";
import { recordRemindersQueued } from "./metrics.mjs";
import { attachBriefToAnnouncement, wantsBrief } from "./reminder-brief.mjs";
import { runAs, currentSpeaker } from "./tenant-context.mjs";

/** How long an announcement waits for a client before it is dropped as stale. */
export const ANNOUNCEMENT_TTL_MS = 30 * 60 * 1000;
/**
 * 播报留得比提醒久。
 *
 * 提醒 30 分钟就过期是对的：迟到半小时的「该开会了」已经没有用。但播报相反——
 * 早上七点半排进去，人可能九点才打开网页。让它半小时就消失，等于「今天没播报」。
 * 所以按「播报还是提醒」分别过期，而不是统一一个数字。
 */
export const BRIEFING_TTL_MS = 4 * 60 * 60 * 1000;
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
  // 名单来自目录表，不是 `select distinct user_key from charm_reminders`。
  //
  // RLS 打开后那条查询会返回**空**——它的上下文里没有身份，策略过滤掉所有行。
  // 这不是缺陷：业务表本来就不该被用来回答「有哪些人」。名单是目录（`charm_tenants`），
  // 内容在各自的表里，两者分开。
  const tenants = await listTenants();
  if (!tenants.length) return [];

  const nowMs = now.getTime();
  const from = new Date(nowMs - 6 * 60 * 60 * 1000).toISOString();
  const to = new Date(nowMs + 10 * 60 * 1000).toISOString();

  // 逐个人进入他的上下文再问「有没有到期的」，这样每次查询都受策略约束。
  // 代价是 N 次查询而不是 1 次；换成一次跨用户查询就得给策略开口子，
  // 那等于把要防的东西自己拆掉。
  const due = [];
  for (const userKey of tenants.slice(0, limit)) {
    const rows = await runAs(userKey, () =>
      sql(
        `select 1 as hit from charm_reminders
         where user_key = $1
           and due_at is not null
           and notified_at is null
           and done = false
           and due_at <= $2
           and due_at >= $3
         limit 1`,
        [userKey, to, from]
      )
    );
    if (rows.length) due.push(userKey);
  }
  return due;
}

function announcementId() {
  return `ann_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** Record one claimed reminder so a client can pick it up exactly once. */
export async function enqueueAnnouncement(userKey, reminder, { kind = "reminder" } = {}) {
  const id = announcementId();
  await sql(
    `insert into charm_reminder_outbox (id, user_key, reminder_id, text, due_at, repeat_label, kind)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      userKey,
      reminder.id,
      String(reminder.text || "").slice(0, 500),
      reminder.dueAt || null,
      reminder.repeatLabel || "",
      kind === "briefing" ? "briefing" : "reminder",
    ]
  );
  return id;
}

/**
 * 早晨播报的入队口。
 *
 * 走同一张发件箱，因为网页和网关已经在那里等消息了——新开一条通道意味着两个客户端
 * 各写一遍领取逻辑，而它们迟早会不一致。`kind` 让客户端知道该说「提醒你：…」还是
 * 直接把这句话说出来。
 *
 * `reminder_id` 对播报没有意义（它不是一条提醒），留空字符串：这一列不可为空，
 * 但也没有外键约束，塞一个假 id 比放宽约束更省事。
 */
export async function enqueueBriefing(userKey, text) {
  return enqueueAnnouncement(
    userKey,
    { id: "", text, dueAt: null, repeatLabel: "" },
    { kind: "briefing" }
  );
}

/**
 * Drop announcements that have aged out.
 *
 * Exported because the briefing path writes to the same outbox and must not leave
 * its rows there forever just because no reminder happened to be due.
 */
export async function pruneOutbox({ now = new Date() } = {}) {
  const reminderCutoff = new Date(now.getTime() - ANNOUNCEMENT_TTL_MS).toISOString();
  const briefingCutoff = new Date(now.getTime() - BRIEFING_TTL_MS).toISOString();
  // 清理只删**当前上下文那个人**的过期行。
  //
  // 原来是一条不带身份的全局 delete。RLS 打开后它删不到任何行——发件箱会一直涨，
  // 而且不报错。「清理悄悄不生效」比报错更难发现，所以这里顺着策略走，由调用方
  // 逐个用户进入上下文再清理（见 scanAndEnqueue）。
  const userKey = currentSpeaker();
  if (!userKey) return;
  await sql(
    `delete from charm_reminder_outbox
     where user_key = $3
       and ((kind = 'briefing' and created_at < $1)
        or (kind <> 'briefing' and created_at < $2))`,
    [briefingCutoff, reminderCutoff, userKey]
  ).catch(() => {});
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
    // 每个人在自己上下文里处理。
    //
    // 必须逐个进入而不是一次处理所有人：RLS 策略按 `current_setting('charm.speaker')`
    // 过滤，没有上下文时任何读写都是 0 行。这里套一层之后，循环体里每一个 SQL
    // ——领取、入队、附带候选——都自动受同一个人的边界约束，不必再逐条写 user_key。
    await runAs(userKey, async () => {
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
          // 候选清单是后台异步生成、写回同一个人的发件箱，所以它必须留在**这个人的
          // 上下文**里跑，而不是 fire-and-forget 到外层——外层没有身份，写回会被
          // 策略拒绝（表现为候选永远不出现，而且不报错）。
          void attachBriefToAnnouncement(announcementId, reminder.text).catch(() => {});
        }
      }
      // 清理也按人做：`delete ... where created_at < ...` 不带身份时删不到任何行，
      // 发件箱会一直涨。这种「清理悄悄不生效」比报错更难发现。
      await pruneOutbox({ now });
    });
  }

  recordRemindersQueued(queued.length);
  return { users: users.length, queued };
}

/** Announcements for one user, newest first. Does not mark them delivered. */
export async function listAnnouncements(userKey, { limit = MAX_ANNOUNCEMENTS_PER_USER } = {}) {
  // 用两个不同的过期时间：提醒 30 分钟，播报 4 小时。一条 SQL 里按 kind 分别判断，
  // 这样「早上七点半的播报九点还能看到」不需要额外的清理逻辑。
  const cutoff = new Date(Date.now() - BRIEFING_TTL_MS).toISOString();
  const reminderCutoff = new Date(Date.now() - ANNOUNCEMENT_TTL_MS).toISOString();
  const rows = await sql(
    `select id, reminder_id, text, due_at, repeat_label, delivered_at, created_at,
            brief, brief_status, kind
     from charm_reminder_outbox
     where user_key = $1
       and created_at >= $2
       and (kind = 'briefing' or created_at >= $3)
     order by created_at desc
     limit $4`,
    [userKey, cutoff, reminderCutoff, limit]
  );
  return rows.map((row) => ({
    id: row.id,
    reminder_id: row.reminder_id,
    text: row.text,
    due_at: row.due_at,
    repeat_label: row.repeat_label || "",
    delivered: Boolean(row.delivered_at),
    created_at: row.created_at,
    // 'briefing' means: say this sentence as it stands, do not prefix it with
    // "提醒你". The two share a table but must not share a delivery voice.
    kind: row.kind === "briefing" ? "briefing" : "reminder",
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
     returning id, reminder_id, text, due_at, repeat_label, brief, brief_status, kind`,
    [userKey, limit]
  );

  return rows.map((row) => ({
    id: row.reminder_id,
    announcement_id: row.id,
    text: row.text,
    dueAt: row.due_at,
    repeatLabel: row.repeat_label || "",
    kind: row.kind === "briefing" ? "briefing" : "reminder",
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
