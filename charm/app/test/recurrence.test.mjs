import assert from "node:assert/strict";
import { test } from "node:test";
import {
  describeRecurrence,
  nextOccurrence,
  parseRecurrence,
} from "../lib/recurrence.mjs";

const TZ = 480; // +08:00

test("daily wording is recognised", () => {
  assert.deepEqual(parseRecurrence("每天八点"), { freq: "daily", interval: 1 });
  assert.deepEqual(parseRecurrence("天天早上七点"), { freq: "daily", interval: 1 });
  assert.deepEqual(parseRecurrence("每日"), { freq: "daily", interval: 1 });
});

test("every-N-days wording is recognised", () => {
  assert.deepEqual(parseRecurrence("每隔两天"), { freq: "daily", interval: 2 });
  assert.deepEqual(parseRecurrence("每3天提醒一次"), { freq: "daily", interval: 3 });
});

test("weekdays-only wording is recognised", () => {
  assert.deepEqual(parseRecurrence("每个工作日早上九点"), {
    freq: "weekly",
    interval: 1,
    days: [1, 2, 3, 4, 5],
  });
});

test("a specific weekday is recognised", () => {
  assert.deepEqual(parseRecurrence("每周一晚上"), {
    freq: "weekly",
    interval: 1,
    days: [1],
  });
});

test("several weekdays in one phrase are all kept", () => {
  const rule = parseRecurrence("每周一、三、五早上八点");
  assert.equal(rule.freq, "weekly");
  assert.deepEqual(rule.days, [1, 3, 5]);
});

test("compact weekday lists are understood", () => {
  // How people actually type it, without separators.
  assert.deepEqual(parseRecurrence("每周一三五").days, [1, 3, 5]);
  assert.deepEqual(parseRecurrence("每周一 三 五").days, [1, 3, 5]);
  assert.deepEqual(parseRecurrence("每周一和周五").days, [1, 5]);
  assert.deepEqual(parseRecurrence("每周日").days, [0]);
});

test("a multi-week interval is recognised", () => {
  const rule = parseRecurrence("每隔两周周五");
  assert.equal(rule.freq, "weekly");
  assert.equal(rule.interval, 2);
  assert.deepEqual(rule.days, [5]);
});

test("monthly wording keeps the day of month", () => {
  assert.deepEqual(parseRecurrence("每月15号"), {
    freq: "monthly",
    interval: 1,
    monthDay: 15,
  });
});

test("one-off wording yields no rule", () => {
  for (const text of ["明天下午三点", "周五晚上", "时不时", "想起来再说"]) {
    assert.equal(parseRecurrence(text), null, text);
  }
});

test("daily advances by exactly one local day at the same time", () => {
  const next = nextOccurrence("2026-12-09T00:00:00.000Z", { freq: "daily", interval: 1 }, {
    offsetMinutes: TZ,
  });
  // 08:00 local each day.
  assert.equal(next, "2026-12-10T00:00:00.000Z");
});

test("every-N-days keeps the gap", () => {
  const next = nextOccurrence("2026-12-09T00:00:00.000Z", { freq: "daily", interval: 3 }, {
    offsetMinutes: TZ,
  });
  assert.equal(next, "2026-12-12T00:00:00.000Z");
});

test("a daily rule never returns a time in the past", () => {
  // Simulate a long outage: the next hit must be after "now", not the missed one.
  const current = "2026-12-01T00:00:00.000Z";
  const after = "2026-12-09T05:00:00.000Z";
  const next = nextOccurrence(current, { freq: "daily", interval: 1 }, {
    offsetMinutes: TZ,
    after,
  });
  assert.ok(Date.parse(next) > Date.parse(after), `got ${next}`);
  assert.equal(next, "2026-12-10T00:00:00.000Z");
});

test("weekly on Mondays lands on the next Monday", () => {
  // 2026-12-09 is a Wednesday.
  const next = nextOccurrence("2026-12-09T00:00:00.000Z", {
    freq: "weekly",
    interval: 1,
    days: [1],
  }, { offsetMinutes: TZ });
  assert.equal(new Date(Date.parse(next) + TZ * 60_000).getUTCDay(), 1);
  assert.equal(next, "2026-12-14T00:00:00.000Z");
});

test("weekly with several days picks the nearest one", () => {
  // Wednesday -> Monday/Wednesday/Friday should give Friday the 11th.
  const next = nextOccurrence("2026-12-09T00:00:00.000Z", {
    freq: "weekly",
    interval: 1,
    days: [1, 3, 5],
  }, { offsetMinutes: TZ });
  assert.equal(next, "2026-12-11T00:00:00.000Z");
});

test("a two-week interval skips a week", () => {
  const next = nextOccurrence("2026-12-09T00:00:00.000Z", {
    freq: "weekly",
    interval: 2,
    days: [3],
  }, { offsetMinutes: TZ });
  assert.equal(next, "2026-12-23T00:00:00.000Z");
});

test("monthly skips months without that day instead of shifting", () => {
  // 31st, from January: February has no 31st, so the next hit is March 31.
  const next = nextOccurrence("2027-01-31T01:00:00.000Z", {
    freq: "monthly",
    interval: 1,
    monthDay: 31,
  }, { offsetMinutes: TZ });
  assert.equal(next, "2027-03-31T01:00:00.000Z");
});

test("monthly keeps the local time of day", () => {
  const next = nextOccurrence("2026-12-15T01:00:00.000Z", {
    freq: "monthly",
    interval: 1,
    monthDay: 15,
  }, { offsetMinutes: TZ });
  assert.equal(next, "2027-01-15T01:00:00.000Z");
});

test("descriptions read naturally", () => {
  assert.equal(describeRecurrence({ freq: "daily", interval: 1 }), "每天");
  assert.equal(describeRecurrence({ freq: "daily", interval: 2 }), "每 2 天");
  assert.equal(describeRecurrence({ freq: "weekly", interval: 1, days: [1, 3] }), "每周周一、周三");
  assert.equal(describeRecurrence({ freq: "monthly", interval: 1, monthDay: 15 }), "每月 15 号");
  assert.equal(describeRecurrence(null), "");
});

test("a nonsense rule yields no next occurrence", () => {
  assert.equal(nextOccurrence("2026-12-09T00:00:00.000Z", { freq: "yearly" }), null);
  assert.equal(nextOccurrence("not-a-date", { freq: "daily", interval: 1 }), null);
});
