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

test("vague wording yields no time, so it never fires unannounced", () => {
  for (const text of ["周五晚上", "明天", "", "下午三点", "晚点"]) {
    assert.equal(reminderDueAt(text), null, text);
  }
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
