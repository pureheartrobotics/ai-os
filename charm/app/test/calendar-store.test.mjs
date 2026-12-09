import assert from "node:assert/strict";
import { test } from "node:test";
import { parseWhen } from "../lib/calendar-store.mjs";

test("a date with a time is read in the user's zone", () => {
  const parsed = parseWhen("2026-12-10 15:00");
  assert.equal(parsed.iso, "2026-12-10T07:00:00.000Z");
  assert.equal(parsed.allDay, false);
});

test("a bare date becomes midnight local time", () => {
  const parsed = parseWhen("2026-12-10");
  assert.equal(parsed.iso, "2026-12-09T16:00:00.000Z");
  assert.equal(parsed.allDay, true);
});

test("the ISO form with a T separator is accepted", () => {
  const parsed = parseWhen("2026-12-10T09:30");
  assert.equal(parsed.iso, "2026-12-10T01:30:00.000Z");
});

test("a compact UTC stamp is taken literally", () => {
  const parsed = parseWhen("20261210T070000Z");
  assert.equal(parsed.iso, "2026-12-10T07:00:00.000Z");
});

test("vague spoken times are refused instead of guessed", () => {
  for (const text of ["明天下午三点", "随便哪天", "", "周五晚上"]) {
    assert.equal(parseWhen(text), null, text);
  }
});
