import assert from "node:assert/strict";
import { test } from "node:test";
import { reminderDueAt } from "../lib/reminders.mjs";

test("a date and time is read in the user's zone", () => {
  assert.equal(reminderDueAt("2026-12-10 15:00"), "2026-12-10T07:00:00.000Z");
});

test("a bare date fires that morning, not at midnight", () => {
  assert.equal(reminderDueAt("2026-12-10"), "2026-12-10T01:00:00.000Z");
});

test("an ISO timestamp is honoured as written", () => {
  assert.equal(reminderDueAt("2026-12-10T07:30:00.000Z"), "2026-12-10T07:30:00.000Z");
});

test("everyday phrasing now resolves to a real instant", () => {
  const now = new Date("2026-12-09T02:00:00Z"); // Wed 10:00 in +08:00
  const cases = {
    "周五晚上": "2026-12-11T12:00:00.000Z", // Fri 20:00
    "明天下午三点": "2026-12-10T07:00:00.000Z", // Thu 15:00
    "后天早上八点半": "2026-12-11T00:30:00.000Z", // Fri 08:30
    "今晚八点": "2026-12-09T12:00:00.000Z", // today 20:00
    "周五": "2026-12-11T01:00:00.000Z", // Fri 09:00 default
  };
  for (const [text, expected] of Object.entries(cases)) {
    assert.equal(reminderDueAt(text, { now }), expected, text);
  }
});

test("a weekday whose default time already passed rolls to next week", () => {
  // Wed 10:00 local; "周三" with the 09:00 default has already gone.
  const now = new Date("2026-12-09T02:00:00Z");
  assert.equal(reminderDueAt("周三", { now }), "2026-12-16T01:00:00.000Z");

  // Same weekday said before its default time stays today.
  const early = new Date("2026-12-08T20:00:00Z"); // Wed 04:00 local
  assert.equal(reminderDueAt("周三", { now: early }), "2026-12-09T01:00:00.000Z");
});

test("今天 with an hour that already passed is refused, not guessed", () => {
  const now = new Date("2026-12-09T12:00:00Z"); // Wed 20:00 local
  assert.equal(reminderDueAt("今天早上八点", { now }), null);
  // But a later hour the same day is fine.
  assert.equal(reminderDueAt("今晚九点", { now }), "2026-12-09T13:00:00.000Z");
});

test("genuinely vague wording still yields no time", () => {
  const now = new Date("2026-12-09T02:00:00Z");
  for (const text of ["有空的时候", "晚点", "到时候", "尽快"]) {
    assert.equal(reminderDueAt(text, { now }), null, text);
  }
});

test("a clock time with no day is refused rather than guessed", () => {
  const now = new Date("2026-12-09T02:00:00Z");
  assert.equal(reminderDueAt("三点", { now }), null);
  assert.equal(reminderDueAt("八点", { now }), null);
});

test("the offset follows the caller's zone", () => {
  assert.equal(
    reminderDueAt("2026-12-10 15:00", { offsetMinutes: 0 }),
    "2026-12-10T15:00:00.000Z"
  );
  assert.equal(
    reminderDueAt("2026-12-10 15:00", { offsetMinutes: 540 }),
    "2026-12-10T06:00:00.000Z"
  );
});

test("nonsense dates are rejected rather than rolled over", () => {
  // Date.UTC would happily shift 2026-13-45 into 2027; make sure we do not
  // silently accept an obviously wrong month/day.
  assert.equal(reminderDueAt("2026-13-01"), null);
  assert.equal(reminderDueAt("2026-12-45"), null);
});
