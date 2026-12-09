/**
 * Calendar connector.
 *
 * Two sources, on purpose:
 *   - a read-only iCal feed the user pastes in (Google/Outlook/Apple "secret
 *     address"), fetched server-side;
 *   - a small local calendar we own, which is the only place we ever write.
 *
 * Nothing here writes back to the user's real calendar, so a wrong sentence can
 * never move a real meeting. Writes still go through approval first.
 */
import { parseCalendar } from "./ics.mjs";
import { safeFetch, validateUrlShape } from "./net-guard.mjs";
const MAX_FEED_BYTES = 2 * 1024 * 1024;
const FEED_TIMEOUT_MS = 12_000;
const USER_TZ_OFFSET_MINUTES = Number(process.env.CHARM_TZ_OFFSET_MINUTES || 480);

/**
 * A feed URL is fetched by the server, so it must be a public https address.
 *
 * This is only the cheap, synchronous half of the check: it rejects bad schemes,
 * credentials, odd ports and literal private addresses. `fetchFeed` additionally
 * resolves the name and pins the connection, because hostname text alone can be
 * pointed at an internal address.
 */
export function validateFeedUrl(raw) {
  const shape = validateUrlShape(raw);
  if (!shape.ok) return { ok: false, reason: shape.reason };
  return { ok: true, url: shape.url.toString() };
}

/**
 * Fetch and parse a feed.
 *
 * All network safety lives in `safeFetch`: it resolves the host, refuses any
 * private answer, pins the connection to the address it validated, and follows
 * redirects only after checking the new target the same way.
 */
export async function fetchFeed(rawUrl, { fetchImpl, timeoutMs = FEED_TIMEOUT_MS } = {}) {
  const valid = validateFeedUrl(rawUrl);
  if (!valid.ok) return { ok: false, reason: valid.reason, events: [] };

  // `fetchImpl` is only for tests; it is given the URL after validation so a
  // test never reaches the network.
  const response = fetchImpl
    ? await simulatedFetch(fetchImpl, valid.url, timeoutMs)
    : await safeFetch(valid.url, { timeoutMs, maxBytes: MAX_FEED_BYTES });

  if (!response.ok) return { ok: false, reason: response.reason, events: [] };

  const text = response.body;
  if (text.length > MAX_FEED_BYTES) return { ok: false, reason: "feed-too-large", events: [] };

  const parsed = parseCalendar(text);
  return { ok: true, events: parsed.events, skipped: parsed.skipped, text };
}

/** Test hook: run an injected fetch, then apply the same post-checks. */
async function simulatedFetch(fetchImpl, url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      redirect: "follow",
      signal: controller.signal,
      headers: { Accept: "text/calendar, text/plain;q=0.8, */*;q=0.5" },
    });
    const finalUrl = res.url || url;
    const finalCheck = validateFeedUrl(finalUrl);
    if (!finalCheck.ok) return { ok: false, reason: "redirected-to-private-host" };
    if (!res.ok) return { ok: false, reason: `http-${res.status}` };
    const length = Number(res.headers.get("content-length") || 0);
    if (length > MAX_FEED_BYTES) return { ok: false, reason: "feed-too-large" };
    return { ok: true, body: await res.text() };
  } catch (e) {
    return { ok: false, reason: e?.name === "AbortError" ? "timeout" : "fetch-failed" };
  } finally {
    clearTimeout(timer);
  }
}

/** Local midnight for the user's zone, expressed in UTC. */
export function localDayBounds(date = new Date(), offsetMinutes = USER_TZ_OFFSET_MINUTES) {
  const shifted = new Date(date.getTime() + offsetMinutes * 60_000);
  const y = shifted.getUTCFullYear();
  const m = shifted.getUTCMonth();
  const d = shifted.getUTCDate();
  const startMs = Date.UTC(y, m, d) - offsetMinutes * 60_000;
  return { start: new Date(startMs), end: new Date(startMs + 24 * 60 * 60 * 1000) };
}

/** "14:30" in the user's zone. */
export function localTimeString(iso, offsetMinutes = USER_TZ_OFFSET_MINUTES) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const shifted = new Date(d.getTime() + offsetMinutes * 60_000);
  const hh = String(shifted.getUTCHours()).padStart(2, "0");
  const mm = String(shifted.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function localDateString(iso, offsetMinutes = USER_TZ_OFFSET_MINUTES) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const shifted = new Date(d.getTime() + offsetMinutes * 60_000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const day = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * Expand the recurring events we understand inside a window.
 * Supports FREQ=DAILY/WEEKLY/MONTHLY with COUNT/UNTIL and BYDAY for WEEKLY.
 * Anything else is left as a single occurrence, which is the safe failure.
 */
export function expandEvents(events, { from, to, limit = 50 }) {
  const fromMs = from.getTime();
  const toMs = to.getTime();
  const out = [];

  for (const event of events) {
    if (event.status === "CANCELLED") continue;
    const startMs = Date.parse(event.start);
    if (Number.isNaN(startMs)) continue;
    const endMs = event.end ? Date.parse(event.end) : startMs + 30 * 60_000;
    const duration = Math.max(0, endMs - startMs);

    const rule = parseRRule(event.rrule);
    if (!rule) {
      if (startMs < toMs && endMs > fromMs) out.push({ ...event, occurrenceStart: event.start });
      continue;
    }

    for (const occurrence of iterateRule(rule, startMs, fromMs, toMs, limit)) {
      if (out.length >= limit * 4) break;
      out.push({
        ...event,
        occurrenceStart: new Date(occurrence).toISOString(),
        occurrenceEnd: new Date(occurrence + duration).toISOString(),
      });
    }
    if (out.length >= limit * 4) break;
  }

  out.sort((a, b) => Date.parse(a.occurrenceStart) - Date.parse(b.occurrenceStart));
  return out.slice(0, limit);
}

export function parseRRule(text) {
  if (!text) return null;
  const parts = {};
  for (const piece of String(text).split(";")) {
    const [k, v] = piece.split("=");
    if (k && v) parts[k.toUpperCase()] = v.toUpperCase();
  }
  const freq = parts.FREQ;
  if (!["DAILY", "WEEKLY", "MONTHLY"].includes(freq)) return null;
  return {
    freq,
    interval: Math.max(1, Number(parts.INTERVAL || 1)),
    count: parts.COUNT ? Number(parts.COUNT) : null,
    until: parts.UNTIL ? parseUntil(parts.UNTIL) : null,
    byDay: parts.BYDAY ? parts.BYDAY.split(",").map((d) => d.slice(-2)) : null,
  };
}

/** "20261231T235959Z" or "20261231" -> epoch ms, end of day when no time given. */
function parseUntil(value) {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?$/.exec(value);
  if (!m) return null;
  const [, y, mo, d, hh = "23", mi = "59", ss = "59"] = m;
  return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(hh), Number(mi), Number(ss));
}

function* iterateRule(rule, startMs, fromMs, toMs, limit) {
  const DAY = 24 * 60 * 60 * 1000;
  let produced = 0;

  // WEEKLY with BYDAY expands every listed weekday inside each interval week,
  // so a rule that starts on a Tuesday can still fire on Wednesdays.
  if (rule.freq === "WEEKLY" && rule.byDay?.length) {
    const startDay = new Date(startMs);
    const startMidnight = Date.UTC(
      startDay.getUTCFullYear(),
      startDay.getUTCMonth(),
      startDay.getUTCDate()
    );
    // Week starts on Sunday, matching the weekday codes below.
    const weekStart = startMidnight - startDay.getUTCDay() * DAY;
    const offsets = rule.byDay
      .map((code) => ["SU", "MO", "TU", "WE", "TH", "FR", "SA"].indexOf(code))
      .filter((index) => index >= 0)
      .sort((a, b) => a - b);
    if (!offsets.length) return;

    let week = weekStart;
    let guard = 0;
    while (guard++ < 5000) {
      if (rule.until && week > rule.until) return;
      if (week > toMs) return;

      for (const offset of offsets) {
        const candidate = week + offset * DAY + (startMs - startMidnight);
        if (candidate < startMs) continue;
        if (rule.until && candidate > rule.until) return;
        if (rule.count && produced >= rule.count) return;
        if (candidate >= toMs) return;
        if (candidate >= fromMs) {
          produced += 1;
          yield candidate;
          if (produced >= limit) return;
        }
      }
      week += rule.interval * 7 * DAY;
    }
    return;
  }

  let cursor = startMs;
  let guard = 0;
  while (guard++ < 5000) {
    if (rule.until && cursor > rule.until) return;
    if (rule.count && produced >= rule.count) return;
    if (cursor > toMs) return;
    if (produced >= limit * 4) return;

    if (cursor >= fromMs && cursor < toMs) {
      produced += 1;
      yield cursor;
      if (produced >= limit) return;
    }

    if (rule.freq === "DAILY") cursor += rule.interval * DAY;
    else if (rule.freq === "WEEKLY") cursor += rule.interval * 7 * DAY;
    else {
      const d = new Date(cursor);
      d.setUTCMonth(d.getUTCMonth() + rule.interval);
      cursor = d.getTime();
    }
  }
}

/** Human line for speech: "14:30 项目周会（会议室）". */
export function describeEvent(event, offsetMinutes = USER_TZ_OFFSET_MINUTES) {
  const iso = event.occurrenceStart || event.start;
  const when = event.allDay ? "全天" : localTimeString(iso, offsetMinutes);
  const where = event.location ? `（${event.location}）` : "";
  return `${when} ${event.summary}${where}`.trim();
}
