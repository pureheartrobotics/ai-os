/**
 * Database-backed reminder behaviour.
 *
 * Runs against its own PGlite directory (CHARM_PGLITE_DIR) so it never touches
 * the developer's data, and exercises the parts that only real SQL can prove:
 * the atomic claim and the filtering by due time.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const dir = await mkdtemp(path.join(tmpdir(), "charm-rem-"));
process.env.CHARM_PGLITE_DIR = dir;

const { sql } = await import("../lib/db.mjs");
const {
  addReminder,
  cancelReminder,
  claimDueReminders,
  completeReminder,
  listUntimedReminders,
  listUpcomingReminders,
  scheduleReminder,
} = await import("../lib/reminders.mjs");

const KEY = "prod_reminder_test";

before(async () => {
  await sql(
    `insert into charm_profile (user_key, profile, memory) values ($1, $2, $3)
     on conflict (user_key) do nothing`,
    [KEY, "# P", "# M"]
  );
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function insertReminder(id, text, whenText, dueAt) {
  await sql(
    `insert into charm_reminders (id, user_key, text, when_text, due_at)
     values ($1, $2, $3, $4, $5)`,
    [id, KEY, text, whenText, dueAt]
  );
}

test("a claim returns due reminders once and never again", async () => {
  const past = new Date(Date.now() - 60_000).toISOString();
  await insertReminder("rem_claim0001", "取快递", "2026-12-09 21:00", past);

  const first = await claimDueReminders(KEY);
  assert.equal(first.length, 1);
  assert.equal(first[0].text, "取快递");
  assert.equal(first[0].id, "rem_claim0001");

  const second = await claimDueReminders(KEY);
  assert.equal(second.length, 0, "a claimed reminder must not be announced twice");
});

test("future reminders are not claimed yet", async () => {
  const future = new Date(Date.now() + 3 * 3600_000).toISOString();
  await insertReminder("rem_future001", "开会", "2026-12-09 23:00", future);

  const due = await claimDueReminders(KEY);
  assert.equal(due.find((r) => r.id === "rem_future001"), undefined);
});

test("a reminder with no due time never fires but is still listed", async () => {
  const created = await addReminder(KEY, { text: "记得买菜", when: "有空的时候" });
  assert.equal(created.dueAt, null);

  const due = await claimDueReminders(KEY);
  assert.equal(due.find((r) => r.id === created.id), undefined);

  const untimed = await listUntimedReminders(KEY);
  assert.ok(untimed.some((r) => r.id === created.id), "untimed reminders stay visible");
});

test("addReminder computes a due time from an explicit date", async () => {
  const created = await addReminder(KEY, { text: "交房租", when: "2030-01-05 10:00" });
  assert.equal(created.dueAt, "2030-01-05T02:00:00.000Z");
});

test("a completed reminder is not claimed", async () => {
  const past = new Date(Date.now() - 30_000).toISOString();
  await insertReminder("rem_done00001", "已经做过", "2026-12-09 20:00", past);

  // Only an announced reminder can be completed: claim it first.
  const claimed = await claimDueReminders(KEY);
  assert.ok(claimed.find((r) => r.id === "rem_done00001"), "it should be announced once");

  assert.equal(await completeReminder(KEY, "rem_done00001"), true);
  assert.equal(await completeReminder(KEY, "rem_done00001"), false, "completing twice is a no-op");

  const due = await claimDueReminders(KEY);
  assert.equal(due.find((r) => r.id === "rem_done00001"), undefined);
});

test("a reminder that was never announced cannot be completed", async () => {
  const future = new Date(Date.now() + 6 * 3600_000).toISOString();
  await insertReminder("rem_notann0001", "下周的事", "2030-01-01 09:00", future);

  // A stray "好了" must not retire something scheduled for later.
  assert.equal(await completeReminder(KEY, "rem_notann0001"), false);
});

test("upcoming skips what was already announced", async () => {
  const past = new Date(Date.now() - 60_000).toISOString();
  await insertReminder("rem_upc0000001", "刚刚播过", "2026-12-09 19:00", past);
  await claimDueReminders(KEY); // claims it

  const upcoming = await listUpcomingReminders(KEY);
  assert.equal(
    upcoming.find((r) => r.id === "rem_upc0000001"),
    undefined,
    "an announced reminder must not be fed back to the model"
  );

  // A future one is still listed.
  assert.ok(upcoming.some((r) => r.id === "rem_future001"));
});

test("an absurdly old reminder is not announced late", async () => {
  const ancient = new Date(Date.now() - 30 * 60 * 60 * 1000).toISOString();
  await insertReminder("rem_ancient001", "上周的事", "2026-12-08 09:00", ancient);
  const due = await claimDueReminders(KEY);
  assert.equal(due.find((r) => r.id === "rem_ancient001"), undefined);
});

test("another user's reminders are never claimed", async () => {
  const past = new Date(Date.now() - 60_000).toISOString();
  await sql(
    `insert into charm_reminders (id, user_key, text, when_text, due_at)
     values ($1, $2, $3, $4, $5)`,
    ["rem_other00001", "prod_someone_else", "别人的提醒", "2026-12-09 21:00", past]
  );
  const due = await claimDueReminders(KEY);
  assert.equal(due.find((r) => r.id === "rem_other00001"), undefined);
});

test("a repeating reminder rings, then moves to its next occurrence", async () => {
  const now = new Date("2026-12-09T00:00:00.000Z"); // 08:00 local
  const created = await addReminder(KEY, {
    text: "起床",
    when: "每天八点",
    now,
  });
  assert.ok(created.repeat, "每天八点 must be stored as a repeating rule");
  assert.equal(created.dueAt, "2026-12-09T00:00:00.000Z");

  const first = await claimDueReminders(KEY, {
    now: new Date("2026-12-09T00:00:30.000Z"),
  });
  const hit = first.find((r) => r.id === created.id);
  assert.ok(hit, "the first occurrence should fire");
  assert.equal(hit.nextDueAt, "2026-12-10T00:00:00.000Z");

  // It must not fire again the same day...
  const again = await claimDueReminders(KEY, {
    now: new Date("2026-12-09T00:01:00.000Z"),
  });
  assert.equal(again.find((r) => r.id === created.id), undefined);

  // ...but it must fire the next day at the same time.
  const tomorrow = await claimDueReminders(KEY, {
    now: new Date("2026-12-10T00:00:30.000Z"),
  });
  assert.ok(
    tomorrow.find((r) => r.id === created.id),
    "a daily reminder must ring again the next day"
  );
});

test("a repeating reminder is announced once even if claimed twice in one tick", async () => {
  const now = new Date("2026-12-09T00:00:00.000Z");
  const created = await addReminder(KEY, { text: "吃药", when: "每天八点", now });

  const at = new Date("2026-12-09T00:00:20.000Z");
  const results = await Promise.all([
    claimDueReminders(KEY, { now: at }),
    claimDueReminders(KEY, { now: at }),
  ]);
  const hits = results.flat().filter((r) => r.id === created.id);
  assert.equal(hits.length, 1, "two gateways must not both announce the same occurrence");
});

test("a repeating reminder keeps its time of day across occurrences", async () => {
  const now = new Date("2026-12-09T01:00:00.000Z"); // 09:00 local
  const created = await addReminder(KEY, { text: "站会", when: "每个工作日早上九点", now });
  assert.ok(created.repeat);
  assert.deepEqual(created.repeat.days, [1, 2, 3, 4, 5]);

  const hit = (await claimDueReminders(KEY, { now })).find((r) => r.id === created.id);
  assert.ok(hit);
  // Next working day at 09:00 local.
  const nextLocal = new Date(Date.parse(hit.nextDueAt) + 480 * 60_000);
  assert.equal(nextLocal.getUTCHours(), 9);
  assert.ok([1, 2, 3, 4, 5].includes(nextLocal.getUTCDay()));
});

test("cancelling a repeating reminder stops the series", async () => {
  const now = new Date("2026-12-09T00:00:00.000Z");
  const created = await addReminder(KEY, { text: "遛狗", when: "每天八点", now });

  // "做完了" must not end the series, so a repeating reminder cannot be
  // completed — only cancelled.
  assert.equal(await completeReminder(KEY, created.id), false);
  assert.equal(await cancelReminder(KEY, created.id), true);

  const later = await claimDueReminders(KEY, { now: new Date("2026-12-12T00:00:30.000Z") });
  assert.equal(later.find((r) => r.id === created.id), undefined);
});

test("a reminder with no time never gets a repeat rule", async () => {
  const created = await addReminder(KEY, { text: "读书", when: "每天有空的时候" });
  assert.equal(created.dueAt, null);
  assert.equal(created.repeat, null);
});

test("scheduling gives an untimed reminder a real time", async () => {
  const created = await addReminder(KEY, { text: "去银行开卡", when: "有空的时候" });
  assert.equal(created.dueAt, null);

  const now = new Date("2026-12-09T02:00:00.000Z");
  const result = await scheduleReminder(KEY, { match: "去银行开卡", when: "周六上午十点", now });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.reminder.dueAt, "2026-12-12T02:00:00.000Z"); // Sat 10:00 local

  // It must now be claimable like any other timed reminder.
  const due = await claimDueReminders(KEY, { now: new Date("2026-12-12T02:00:30.000Z") });
  assert.ok(due.find((r) => r.id === created.id), "a scheduled reminder must ring");
});

test("scheduling refuses when the phrasing still has no time", async () => {
  await addReminder(KEY, { text: "整理照片", when: "有空的时候" });
  const result = await scheduleReminder(KEY, { match: "整理照片", when: "改天吧" });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "unparsed-time");
});

test("scheduling refuses when two reminders match", async () => {
  await addReminder(KEY, { text: "买牛奶", when: "有空的时候" });
  await addReminder(KEY, { text: "买牛奶和面包", when: "有空的时候" });

  const result = await scheduleReminder(KEY, { match: "买牛奶", when: "明天九点" });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "ambiguous");
  assert.ok(result.candidates.length >= 2, "the caller needs the choices to ask about");
});

test("scheduling refuses when nothing matches", async () => {
  const result = await scheduleReminder(KEY, { match: "完全不存在的事", when: "明天九点" });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "no-match");
});

test("a scheduled reminder can repeat", async () => {
  const created = await addReminder(KEY, { text: "浇花", when: "有空的时候" });
  const now = new Date("2026-12-09T02:00:00.000Z");
  const result = await scheduleReminder(KEY, { match: "浇花", when: "每天八点", now });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.reminder.repeatLabel, "每天");

  const due = await claimDueReminders(KEY, { now: new Date("2026-12-10T00:00:30.000Z") });
  const hit = due.find((r) => r.id === created.id);
  assert.ok(hit, "a repeating scheduled reminder must ring");
  assert.ok(hit.nextDueAt, "and it must advance afterwards");
});

test("monthly keeps the clock separate from the day of month", async () => {
  const now = new Date("2026-12-09T02:00:00.000Z");

  const plain = await addReminder(KEY, { text: "交房租", when: "每月15号", now });
  assert.equal(plain.dueAt, "2026-12-15T01:00:00.000Z"); // 09:00 local default
  assert.equal(plain.repeat.monthDay, 15);

  // The "15" in "15号" must not be read as 15:00.
  const afternoon = await addReminder(KEY, { text: "对账", when: "每月15号下午三点", now });
  assert.equal(afternoon.dueAt, "2026-12-15T07:00:00.000Z"); // 15:00 local
  assert.equal(afternoon.repeat.monthDay, 15);

  const morning = await addReminder(KEY, { text: "例会", when: "每月1号上午十点", now: new Date("2026-12-09T02:00:00.000Z") });
  const localHour = new Date(Date.parse(morning.dueAt) + 480 * 60_000).getUTCHours();
  assert.equal(localHour, 10, "上午十点 must be 10:00, not the 09:00 default");
});

test("workdays read as one phrase, not five weekdays", async () => {
  const now = new Date("2026-12-09T02:00:00.000Z");
  const created = await addReminder(KEY, { text: "站会", when: "每个工作日早上九点", now });
  assert.equal(created.repeatLabel, "每个工作日");
});

test("a reminder stored with sub-millisecond precision is still claimed", async () => {
  // Regression for a live-only failure: Postgres keeps timestamptz to
  // microseconds, while a JS Date holds milliseconds. The claim used to compare
  // `due_at = $3::timestamptz` against a Date-derived ISO string, so a stored
  // 12:00:00.750927 never equalled the 12:00:00.750 we sent, the compare-and-swap
  // matched nothing, and the reminder was silently never announced. PGlite (used
  // by the other tests) stores only milliseconds, which is why the suite passed.
  const subMilli = "2026-12-10 11:49:48.750927+00";
  await sql("delete from charm_reminders where user_key = $1", [KEY]);
  await sql(
    `insert into charm_reminders (id, user_key, text, when_text, due_at)
     values ($1, $2, $3, $4, '2026-12-10 11:49:48.750927+00'::timestamptz)`,
    ["rem_submilli01", KEY, "微秒精度", "刚刚"]
  );
  // Sanity: the database really did keep the extra digits.
  const stored = await sql(
    "select due_at::text as exact from charm_reminders where id = $1",
    ["rem_submilli01"]
  );
  assert.match(stored[0].exact, /\.750927/, "fixture must exercise sub-millisecond storage");

  // JS Date cannot parse six fractional digits, so build the instant from the
  // millisecond-truncated form explicitly.
  const baseMs = Date.parse("2026-12-10T11:49:48.750Z");
  const now = new Date(baseMs + 30_000);
  const claimed = await claimDueReminders(KEY, { now });
  assert.equal(claimed.length, 1, "a microsecond-precision reminder must still be claimable");
  assert.equal(claimed[0].id, "rem_submilli01");

  // And exactly once.
  assert.deepEqual(await claimDueReminders(KEY, { now }), []);
});
