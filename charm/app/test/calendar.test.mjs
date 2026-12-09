import assert from "node:assert/strict";
import { test } from "node:test";
import {
  describeEvent,
  expandEvents,
  fetchFeed,
  localDateString,
  localDayBounds,
  localTimeString,
  parseRRule,
  validateFeedUrl,
} from "../lib/calendar.mjs";

const FEED = [
  "BEGIN:VCALENDAR",
  "BEGIN:VEVENT",
  "UID:a",
  "DTSTART:20261209T060000Z",
  "DTEND:20261209T070000Z",
  "SUMMARY:项目周会",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

test("public https feeds are accepted", () => {
  for (const url of [
    "https://calendar.google.com/calendar/ical/x/basic.ics",
    "https://outlook.office365.com/owa/calendar/y/cal.ics",
  ]) {
    const result = validateFeedUrl(url);
    assert.equal(result.ok, true, url);
  }
});

test("internal and unsafe targets are rejected", () => {
  const cases = {
    // A name with no domain can only resolve inside our network.
    "https://localhost/cal.ics": "private-host",
    "https://internal/cal.ics": "private-host",
    "https://printer.local/cal.ics": "private-host",
    // A literal address is recognised as an address, not a name.
    "https://127.0.0.1/cal.ics": "private-address",
    "https://169.254.169.254/latest/meta-data": "private-address",
    "https://10.0.0.5/cal.ics": "private-address",
    "https://192.168.1.10/cal.ics": "private-address",
    "https://172.20.0.1/cal.ics": "private-address",
    "https://[::1]/cal.ics": "private-address",
    "http://calendar.google.com/cal.ics": "https-required",
    "https://user:pass@calendar.google.com/cal.ics": "no-credentials-in-url",
    "https://calendar.google.com:8443/cal.ics": "non-standard-port",
    "not a url": "not-a-url",
  };
  for (const [url, reason] of Object.entries(cases)) {
    const result = validateFeedUrl(url);
    assert.equal(result.ok, false, url);
    assert.equal(result.reason, reason, url);
  }
});

test("a feed is fetched, parsed and returned with its raw text", async () => {
  const fakeFetch = async () => ({
    ok: true,
    url: "https://calendar.google.com/cal.ics",
    headers: { get: () => String(FEED.length) },
    text: async () => FEED,
  });
  const result = await fetchFeed("https://calendar.google.com/cal.ics", {
    fetchImpl: fakeFetch,
  });
  assert.equal(result.ok, true);
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].summary, "项目周会");
  assert.match(result.text, /BEGIN:VCALENDAR/);
});

test("a redirect into a private address is refused", async () => {
  const fakeFetch = async () => ({
    ok: true,
    url: "https://192.168.1.1/cal.ics",
    headers: { get: () => "0" },
    text: async () => FEED,
  });
  const result = await fetchFeed("https://calendar.google.com/cal.ics", {
    fetchImpl: fakeFetch,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "redirected-to-private-host");
});

test("an oversized feed is refused before parsing", async () => {
  const fakeFetch = async () => ({
    ok: true,
    url: "https://calendar.google.com/cal.ics",
    headers: { get: () => String(50 * 1024 * 1024) },
    text: async () => FEED,
  });
  const result = await fetchFeed("https://calendar.google.com/cal.ics", {
    fetchImpl: fakeFetch,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "feed-too-large");
});

test("an http error is reported, not thrown", async () => {
  const fakeFetch = async () => ({
    ok: false,
    status: 404,
    url: "https://calendar.google.com/cal.ics",
    headers: { get: () => "0" },
  });
  const result = await fetchFeed("https://calendar.google.com/cal.ics", {
    fetchImpl: fakeFetch,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "http-404");
});

test("a network failure is reported, not thrown", async () => {
  const fakeFetch = async () => {
    throw new Error("boom");
  };
  const result = await fetchFeed("https://calendar.google.com/cal.ics", {
    fetchImpl: fakeFetch,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "fetch-failed");
});

test("local day bounds are midnight in the user's zone", () => {
  // 2026-12-09 20:00 UTC is 2026-12-10 04:00 in +08:00.
  const { start, end } = localDayBounds(new Date("2026-12-09T20:00:00Z"), 480);
  assert.equal(start.toISOString(), "2026-12-09T16:00:00.000Z");
  assert.equal(end.toISOString(), "2026-12-10T16:00:00.000Z");
  assert.equal(localDateString(start.toISOString(), 480), "2026-12-10");
});

test("times are rendered in the user's zone", () => {
  assert.equal(localTimeString("2026-12-09T06:00:00.000Z", 480), "14:00");
  assert.equal(localTimeString("2026-12-09T23:30:00.000Z", 480), "07:30");
});

test("describeEvent reads naturally", () => {
  assert.equal(
    describeEvent({
      summary: "项目周会",
      location: "3 楼",
      occurrenceStart: "2026-12-09T06:00:00.000Z",
    }),
    "14:00 项目周会（3 楼）"
  );
  assert.equal(
    describeEvent({ summary: "体检", allDay: true, start: "2026-12-10T00:00:00.000Z" }),
    "全天 体检"
  );
});

test("a one-off event inside the window is kept", () => {
  const events = [
    {
      uid: "a",
      summary: "周会",
      start: "2026-12-09T06:00:00.000Z",
      end: "2026-12-09T07:00:00.000Z",
      rrule: "",
    },
  ];
  const out = expandEvents(events, {
    from: new Date("2026-12-09T00:00:00Z"),
    to: new Date("2026-12-10T00:00:00Z"),
  });
  assert.equal(out.length, 1);
  assert.equal(out[0].summary, "周会");
});

test("cancelled events are dropped", () => {
  const out = expandEvents(
    [
      {
        uid: "a",
        summary: "取消的会",
        start: "2026-12-09T06:00:00.000Z",
        end: "2026-12-09T07:00:00.000Z",
        status: "CANCELLED",
      },
    ],
    { from: new Date("2026-12-09T00:00:00Z"), to: new Date("2026-12-10T00:00:00Z") }
  );
  assert.equal(out.length, 0);
});

test("a weekly rule yields the occurrences inside the window", () => {
  const events = [
    {
      uid: "b",
      summary: "周会",
      start: "2026-12-01T06:00:00.000Z",
      end: "2026-12-01T07:00:00.000Z",
      rrule: "FREQ=WEEKLY;BYDAY=WE",
    },
  ];
  const out = expandEvents(events, {
    from: new Date("2026-12-01T00:00:00Z"),
    to: new Date("2027-01-01T00:00:00Z"),
  });
  assert.ok(out.length >= 4, `got ${out.length}`);
  assert.ok(out.every((e) => new Date(e.occurrenceStart).getUTCDay() === 3));
});

test("a rule with COUNT stops", () => {
  const events = [
    {
      uid: "c",
      summary: "连续三天",
      start: "2026-12-09T06:00:00.000Z",
      rrule: "FREQ=DAILY;COUNT=3",
    },
  ];
  const out = expandEvents(events, {
    from: new Date("2026-12-01T00:00:00Z"),
    to: new Date("2027-01-01T00:00:00Z"),
  });
  assert.equal(out.length, 3);
});

test("a rule with UNTIL stops at the given date", () => {
  const events = [
    {
      uid: "d",
      summary: "限时",
      start: "2026-12-09T06:00:00.000Z",
      rrule: "FREQ=DAILY;UNTIL=20261211T235959Z",
    },
  ];
  const out = expandEvents(events, {
    from: new Date("2026-12-01T00:00:00Z"),
    to: new Date("2027-01-01T00:00:00Z"),
  });
  assert.equal(out.length, 3);
});

test("a weekly rule fires on BYDAY even when the start day differs", () => {
  // Starts on Tuesday 2026-12-01, but the rule says Wednesday.
  const events = [
    {
      uid: "g",
      summary: "周会",
      start: "2026-12-01T06:00:00.000Z",
      end: "2026-12-01T07:00:00.000Z",
      rrule: "FREQ=WEEKLY;BYDAY=WE",
    },
  ];
  const out = expandEvents(events, {
    from: new Date("2026-12-01T00:00:00Z"),
    to: new Date("2026-12-10T00:00:00Z"),
  });
  // Two Wednesdays fall in that window: 12-02 and 12-09.
  assert.equal(out.length, 2);
  assert.equal(
    new Date(out[0].occurrenceStart).toISOString(),
    "2026-12-02T06:00:00.000Z"
  );
  assert.ok(
    out.every((e) => new Date(e.occurrenceStart).getUTCDay() === 3),
    "every occurrence must be a Wednesday"
  );
});

test("a weekly rule with several BYDAY values yields each day", () => {
  const out = expandEvents(
    [
      {
        uid: "h",
        summary: "训练",
        start: "2026-12-01T06:00:00.000Z",
        rrule: "FREQ=WEEKLY;BYDAY=MO,WE,FR",
      },
    ],
    { from: new Date("2026-12-07T00:00:00Z"), to: new Date("2026-12-14T00:00:00Z") }
  );
  const days = out.map((e) => new Date(e.occurrenceStart).getUTCDay()).sort();
  assert.deepEqual(days, [1, 3, 5]);
});

test("an unsupported rule degrades to a single occurrence", () => {
  assert.equal(parseRRule("FREQ=YEARLY"), null);
  const out = expandEvents(
    [
      {
        uid: "e",
        summary: "每年一次",
        start: "2026-12-09T06:00:00.000Z",
        rrule: "FREQ=YEARLY",
      },
    ],
    { from: new Date("2026-12-09T00:00:00Z"), to: new Date("2026-12-10T00:00:00Z") }
  );
  assert.equal(out.length, 1);
});

test("expansion is bounded so a bad rule cannot hang a turn", () => {
  const out = expandEvents(
    [
      {
        uid: "f",
        summary: "每天",
        start: "2020-01-01T06:00:00.000Z",
        rrule: "FREQ=DAILY",
      },
    ],
    { from: new Date("2020-01-01T00:00:00Z"), to: new Date("2030-01-01T00:00:00Z"), limit: 10 }
  );
  assert.ok(out.length <= 10);
});
