import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCalendar, parseIcsDate, unfold } from "../lib/ics.mjs";

const SAMPLE = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//Example//EN",
  "BEGIN:VEVENT",
  "UID:evt-1@example.com",
  "DTSTART:20261209T060000Z",
  "DTEND:20261209T070000Z",
  "SUMMARY:项目周会",
  "LOCATION:3 楼会议室",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:evt-2@example.com",
  "DTSTART;VALUE=DATE:20261210",
  "SUMMARY:体检",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:evt-3@example.com",
  "DTSTART:20261209T020000Z",
  "DTEND:20261209T030000Z",
  "SUMMARY:客户电话",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

test("parseCalendar reads events sorted by start", () => {
  const { events } = parseCalendar(SAMPLE);
  assert.equal(events.length, 3);
  assert.deepEqual(
    events.map((e) => e.summary),
    ["客户电话", "项目周会", "体检"]
  );
});

test("parseCalendar keeps location, utc time and all-day flag", () => {
  const { events } = parseCalendar(SAMPLE);
  const meeting = events.find((e) => e.summary === "项目周会");
  assert.equal(meeting.location, "3 楼会议室");
  assert.equal(meeting.start, "2026-12-09T06:00:00.000Z");

  const checkup = events.find((e) => e.summary === "体检");
  assert.equal(checkup.allDay, true);
});

test("parseCalendar survives folded long lines", () => {
  const folded = [
    "BEGIN:VCALENDAR",
    "BEGIN:VEVENT",
    "UID:x",
    "DTSTART:20261209T060000Z",
    "SUMMARY:一个很长的标题需要在六",
    " 十个字符处折行",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const { events } = parseCalendar(folded);
  assert.equal(events[0].summary, "一个很长的标题需要在六十个字符处折行");
});

test("parseCalendar skips events without a start time", () => {
  const broken = ["BEGIN:VCALENDAR", "BEGIN:VEVENT", "SUMMARY:没有时间", "END:VEVENT", "END:VCALENDAR"].join("\n");
  const { events, skipped } = parseCalendar(broken);
  assert.equal(events.length, 0);
  assert.equal(skipped, 1);
});

test("parseCalendar unescapes commas and newlines", () => {
  const ics = [
    "BEGIN:VCALENDAR",
    "BEGIN:VEVENT",
    "UID:y",
    "DTSTART:20261209T060000Z",
    "SUMMARY:买咖啡\\,牛奶",
    "DESCRIPTION:第一行\\n第二行",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\n");
  const { events } = parseCalendar(ics);
  assert.equal(events[0].summary, "买咖啡,牛奶");
});

test("parseIcsDate handles utc, floating and date-only values", () => {
  const utc = parseIcsDate("20261209T060000Z");
  assert.equal(utc.date.toISOString(), "2026-12-09T06:00:00.000Z");

  // Floating time is interpreted in +08:00.
  const floating = parseIcsDate("20261209T140000", { floatingOffsetMinutes: 480 });
  assert.equal(floating.date.toISOString(), "2026-12-09T06:00:00.000Z");

  const allDay = parseIcsDate("20261209");
  assert.equal(allDay.allDay, true);
  assert.equal(allDay.date.toISOString(), "2026-12-08T16:00:00.000Z");
});

test("parseIcsDate rejects nonsense", () => {
  assert.equal(parseIcsDate(""), null);
  assert.equal(parseIcsDate("not-a-date"), null);
});

test("unfold joins continuation lines only", () => {
  assert.equal(unfold("A\r\n B").trim(), "AB".trim());
  assert.equal(unfold("A\r\nB"), "A\r\nB");
});
