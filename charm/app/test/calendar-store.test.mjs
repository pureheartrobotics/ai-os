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

test("relative phrasing resolves the same way a reminder would", () => {
  const now = new Date("2026-12-09T02:00:00Z"); // Wed 10:00 local
  assert.equal(parseWhen("周五晚上", { now }).iso, "2026-12-11T12:00:00.000Z");
  assert.equal(parseWhen("明天下午三点", { now }).iso, "2026-12-10T07:00:00.000Z");
  assert.equal(parseWhen("周五晚上", { now }).allDay, false);
});

test("a day with no hour is an all-day event", () => {
  const now = new Date("2026-12-09T02:00:00Z");
  const parsed = parseWhen("明天", { now });
  assert.equal(parsed.allDay, true);
  assert.equal(parsed.iso, "2026-12-09T16:00:00.000Z"); // local midnight Thursday
});

test("vague or impossible times are refused instead of guessed", () => {
  const now = new Date("2026-12-09T02:00:00Z");
  for (const text of ["随便哪天", "", "有空再说", "三点"]) {
    assert.equal(parseWhen(text, { now }), null, text);
  }
});

test("an out-of-range date is rejected rather than rolled over", () => {
  assert.equal(parseWhen("2026-13-01"), null);
  assert.equal(parseWhen("2026-12-32"), null);
  assert.equal(parseWhen("2026-02-30"), null);
});
