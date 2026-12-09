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
const { addReminder, claimDueReminders, completeReminder, listUpcomingReminders, listUntimedReminders } =
  await import("../lib/reminders.mjs");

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
  assert.equal(await completeReminder(KEY, "rem_done00001"), true);
  assert.equal(await completeReminder(KEY, "rem_done00001"), false, "completing twice is a no-op");

  const due = await claimDueReminders(KEY);
  assert.equal(due.find((r) => r.id === "rem_done00001"), undefined);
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
