/**
 * The outbox that makes reminders independent of a connected device.
 *
 * What has to be true:
 *   - a due reminder reaches the outbox even with no gateway polling;
 *   - the scheduler and a gateway cannot both announce the same reminder;
 *   - reading the outbox does not consume it, acknowledging does;
 *   - one user can never read or retire another user's announcement.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const dir = await mkdtemp(path.join(tmpdir(), "charm-outbox-"));
process.env.CHARM_PGLITE_DIR = dir;

const { sql, registerTenant, removeTenant } = await import("../lib/db.mjs");
const {
  claimAnnouncementsForSpeech,
  listAnnouncements,
  markAnnouncementsDelivered,
  scanAndEnqueue,
  usersWithDueReminders,
} = await import("../lib/reminder-scan.mjs");

const KEY = "prod_outbox_a";
const OTHER = "prod_outbox_b";

after(async () => {
  await removeTenant(KEY);
  await removeTenant(OTHER);
  await sql("delete from charm_reminder_outbox where user_key in ($1, $2)", [KEY, OTHER]);
  await sql("delete from charm_reminders where user_key in ($1, $2)", [KEY, OTHER]);
  await rm(dir, { recursive: true, force: true });
});

async function clean() {
  await sql("delete from charm_reminder_outbox where user_key in ($1, $2)", [KEY, OTHER]);
  await sql("delete from charm_reminders where user_key in ($1, $2)", [KEY, OTHER]);
  // 目录是「这台机器上有哪些使用者」的唯一来源：调度器从这里取名单，
  // 所以测试也必须把人登记进去——这正是现在的真实契约。
  await removeTenant(KEY);
  await removeTenant(OTHER);
}

async function dueReminder(userKey, id, text, msAgo = 60_000) {
  await registerTenant(userKey);
  const dueAt = new Date(Date.now() - msAgo).toISOString();
  await sql(
    `insert into charm_reminders (id, user_key, text, when_text, due_at)
     values ($1, $2, $3, $4, $5)`,
    [id, userKey, text, "刚刚", dueAt]
  );
}

test("a due reminder reaches the outbox without any device polling", async () => {
  await clean();
  await dueReminder(KEY, "rem_scan000001", "取快递");

  const result = await scanAndEnqueue();
  assert.ok(result.users >= 1);
  assert.equal(result.queued.length, 1);
  assert.equal(result.queued[0].text, "取快递");

  const queuedRows = await sql(
    "select text, delivered_at from charm_reminder_outbox where user_key = $1",
    [KEY]
  );
  assert.equal(queuedRows.length, 1);
  assert.equal(queuedRows[0].delivered_at, null, "queued, not yet delivered");

  // The reminder itself is now stamped, so a second tick finds nothing.
  const again = await scanAndEnqueue();
  assert.equal(again.queued.length, 0);
});

test("the scheduler and a gateway cannot both announce the same reminder", async () => {
  await clean();
  await dueReminder(KEY, "rem_scan000002", "交报告");

  // Gateway arrives first: its own scan queues it, then claims it for speech.
  const spoken = await claimAnnouncementsForSpeech(KEY);
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0].text, "交报告");
  assert.equal(spoken[0].id, "rem_scan000002", "the reminder id, not the announcement id");

  // Scheduler tick afterwards must find nothing to queue.
  const tick = await scanAndEnqueue();
  assert.equal(tick.queued.length, 0);

  // And a second gateway claim is empty-handed.
  assert.deepEqual(await claimAnnouncementsForSpeech(KEY), []);
});

test("the scheduler first and the gateway second still speaks exactly once", async () => {
  await clean();
  await dueReminder(KEY, "rem_scan000003", "接孩子");

  await scanAndEnqueue(); // scheduler queues it
  const spoken = await claimAnnouncementsForSpeech(KEY);
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0].text, "接孩子");

  assert.deepEqual(await claimAnnouncementsForSpeech(KEY), [], "spoken once, then quiet");
});

test("reading the outbox does not consume it; acknowledging does", async () => {
  await clean();
  await dueReminder(KEY, "rem_scan000004", "吃药");
  await scanAndEnqueue();

  const first = await listAnnouncements(KEY);
  assert.equal(first.length, 1);
  assert.equal(first[0].delivered, false);

  // A second read (a tab that closed before rendering) still sees it.
  const second = await listAnnouncements(KEY);
  assert.equal(second.length, 1);

  const marked = await markAnnouncementsDelivered(KEY, [first[0].id]);
  assert.equal(marked, 1);

  const after = await listAnnouncements(KEY);
  assert.equal(after[0].delivered, true);

  // Acknowledging twice is harmless.
  assert.equal(await markAnnouncementsDelivered(KEY, [first[0].id]), 0);
});

test("one user cannot read or retire another user's announcement", async () => {
  await clean();
  await dueReminder(KEY, "rem_scan000005", "私事");
  await scanAndEnqueue();

  assert.equal((await listAnnouncements(OTHER)).length, 0, "other user sees nothing");

  const mine = await listAnnouncements(KEY);
  assert.equal(mine.length, 1);
  assert.equal(
    await markAnnouncementsDelivered(OTHER, [mine[0].id]),
    0,
    "a foreign id must not match"
  );
  assert.equal((await listAnnouncements(KEY))[0].delivered, false, "still undelivered");
});

test("a reminder far in the past is not announced", async () => {
  await clean();
  // Seven hours late, past the six-hour lateness window.
  await dueReminder(KEY, "rem_scan000006", "上周的事", 7 * 60 * 60 * 1000);

  assert.deepEqual(await usersWithDueReminders(), []);
  const result = await scanAndEnqueue();
  assert.equal(result.queued.length, 0);
});

test("an invalid announcement id is ignored rather than rejected", async () => {
  await clean();
  assert.equal(await markAnnouncementsDelivered(KEY, ["not-an-id", "ann_", 42]), 0);
  assert.equal(await markAnnouncementsDelivered(KEY, null), 0);
});
