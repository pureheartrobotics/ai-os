/**
 * A reminder with no usable time is asked about, never stored.
 *
 * This is the difference between a promise and a lie: a reminder nobody timed can
 * never ring, so saving it silently and saying "记下了" leaves the user waiting
 * for a sound that cannot come. The check runs at queue time, before approval.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const dir = await mkdtemp(path.join(tmpdir(), "charm-clarify-"));
process.env.CHARM_PGLITE_DIR = dir;

const { sql } = await import("../lib/db.mjs");
const {
  clarificationLine,
  enqueueApprovals,
  untimedReminderRequests,
} = await import("../lib/agent.mjs");
const { listUntimedReminders } = await import("../lib/reminders.mjs");
const audit = await import("../lib/audit.mjs");

const KEY = "prod_clarify_test";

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

async function reset() {
  await sql("delete from charm_approvals where user_key = $1", [KEY]);
  await sql("delete from charm_reminders where user_key = $1", [KEY]);
  await sql("delete from charm_approval_grants where user_key = $1", [KEY]);
  await sql("delete from charm_audit_log where user_key = $1", [KEY]);
}

const reminder = (text, when) => ({
  name: "reminders_add",
  payload: { text, when },
  summary: `提醒：${text}`,
});

test("a vague time is detected before anything is stored", () => {
  const vague = untimedReminderRequests([reminder("买菜", "有空的时候")]);
  assert.equal(vague.length, 1);
  assert.equal(vague[0].text, "买菜");
  assert.equal(vague[0].when, "有空的时候");
});

test("a missing time is the same as a vague one", () => {
  for (const when of ["", "  ", "晚点", "到时候再说"]) {
    assert.equal(untimedReminderRequests([reminder("x", when)]).length, 1, when);
  }
});

test("a real time is not flagged", () => {
  for (const when of ["明天下午三点", "周五晚上", "每天八点", "2026-12-10 15:00"]) {
    assert.deepEqual(untimedReminderRequests([reminder("x", when)]), [], when);
  }
});

test("only reminder actions are inspected", () => {
  const others = [
    { name: "notes_write", payload: { title: "t", body: "b" }, summary: "写笔记" },
    { name: "memory_append", payload: { line: "x" }, summary: "写入记忆" },
  ];
  assert.deepEqual(untimedReminderRequests(others), []);
});

test("a vague reminder is not queued for approval, and nothing is stored", async () => {
  await reset();
  const actions = [reminder("买菜", "有空的时候")];

  const ids = await enqueueApprovals(KEY, actions);
  assert.deepEqual(ids, [], "it must not become a pending approval");

  const pending = await sql(
    "select 1 from charm_approvals where user_key = $1 and status = 'pending'",
    [KEY]
  );
  assert.equal(pending.length, 0);

  const stored = await sql("select 1 from charm_reminders where user_key = $1", [KEY]);
  assert.equal(stored.length, 0, "nothing may be written for a reminder with no time");

  const untimed = await listUntimedReminders(KEY);
  assert.equal(untimed.length, 0, "and it must not appear as a dormant reminder either");
});

test("the ask is recorded in the audit trail", async () => {
  await reset();
  await enqueueApprovals(KEY, [reminder("买菜", "有空的时候")]);

  const trail = await audit.list(KEY);
  const asked = trail.filter((e) => e.event === "clarification_needed");
  assert.equal(asked.length, 1);
  assert.equal(asked[0].summary, "提醒：买菜");
  assert.equal(asked[0].detail.reason, "unparsed-time");
});

test("a timed reminder in the same batch still goes through", async () => {
  await reset();
  const ids = await enqueueApprovals(KEY, [
    reminder("买菜", "有空的时候"),
    reminder("吃药", "明天上午八点"),
  ]);

  assert.equal(ids.length, 1, "only the timed one is queued");
  const rows = await sql("select summary from charm_approvals where user_key = $1", [KEY]);
  assert.equal(rows.length, 1);
  assert.match(rows[0].summary, /吃药/);
});

test("the question names the reminder and asks for a time", () => {
  const line = clarificationLine([{ text: "买菜", when: "有空的时候" }]);
  assert.match(line, /买菜/);
  assert.match(line, /你想定在什么时候/);
  // It must be honest that nothing was saved.
  assert.match(line, /没存/);
});

test("several vague reminders are reported as one question", () => {
  const line = clarificationLine([
    { text: "买菜", when: "回头" },
    { text: "交房租", when: "月底吧" },
  ]);
  assert.match(line, /买菜/);
  assert.match(line, /另外 1 条/);
});
