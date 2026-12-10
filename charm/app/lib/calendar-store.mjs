/**
 * Calendar storage and the pieces a turn needs.
 *
 * The external feed is cached, not queried per turn: a voice turn must not wait
 * on someone else's server, and a feed that is briefly down should leave the
 * assistant with yesterday's copy rather than nothing.
 */
import { randomBytes } from "node:crypto";
import { sql } from "./db.mjs";
import { parseCalendar } from "./ics.mjs";
import { resolveWhen } from "./when.mjs";
import { fenceUntrusted, neutralizeField } from "./untrusted.mjs";
import {
  expandEvents,
  fetchFeed,
  localDateString,
  localDayBounds,
  localTimeString,
  validateFeedUrl,
} from "./calendar.mjs";

const FEED_TTL_MS = 10 * 60 * 1000;
const MAX_CONTEXT_LINES = 12;
/** Hard cap on local calendar rows per user — stops unbounded growth. */
export const MAX_LOCAL_EVENTS = 200;

/**
 * Minimum gap between two outbound fetches for one user, even when a caller
 * asks to force one. Saving a URL must not turn this process into a way to
 * hammer an arbitrary host: the save itself does no network work, and read
 * paths share this floor.
 */
export const FEED_MIN_FETCH_GAP_MS = 60 * 1000;

export async function getFeed(userKey) {
  const rows = await sql(
    "select url, cached_ics, fetched_at, last_error from charm_calendar_feed where user_key = $1",
    [userKey]
  );
  return rows[0] || null;
}

export async function setFeed(userKey, rawUrl) {
  const url = String(rawUrl || "").trim();
  if (!url) {
    await sql("delete from charm_calendar_feed where user_key = $1", [userKey]);
    return { ok: true, cleared: true };
  }
  const valid = validateFeedUrl(url);
  if (!valid.ok) return { ok: false, reason: valid.reason };

  await sql(
    `insert into charm_calendar_feed (user_key, url, updated_at)
     values ($1, $2, now())
     on conflict (user_key) do update set url = $2, cached_ics = null, fetched_at = null, last_error = null`,
    [userKey, valid.url]
  );
  return { ok: true };
}

/** Refresh the cached feed when it is stale. Never throws. */
export async function refreshFeedIfStale(userKey, { now = Date.now(), force = false } = {}) {
  const feed = await getFeed(userKey);
  if (!feed) return { ok: false, reason: "no-feed" };

  const fetchedAt = feed.fetched_at ? Date.parse(feed.fetched_at) : 0;
  const age = fetchedAt ? now - fetchedAt : Infinity;

  // The floor applies even to `force`: the point of a forced refresh is "now",
  // not "as often as a caller can ask".
  if (age < FEED_MIN_FETCH_GAP_MS) {
    return {
      ok: true,
      cached: true,
      throttled: true,
      ics: feed.cached_ics || "",
      retry_in_ms: FEED_MIN_FETCH_GAP_MS - age,
    };
  }
  if (!force && age < FEED_TTL_MS) {
    return { ok: true, cached: true, ics: feed.cached_ics || "" };
  }

  const result = await fetchFeed(feed.url);
  if (!result.ok) {
    await sql(
      "update charm_calendar_feed set last_error = $2, fetched_at = now() where user_key = $1",
      [userKey, result.reason]
    );
    // Keep serving the stale copy; a broken feed should not blank the calendar.
    return { ok: false, reason: result.reason, ics: feed.cached_ics || "" };
  }

  await sql(
    `update charm_calendar_feed
     set cached_ics = $2, fetched_at = now(), last_error = null
     where user_key = $1`,
    [userKey, result.text || ""]
  );
  return { ok: true, events: result.events, skipped: result.skipped, ics: result.text || "" };
}

export async function countLocalEvents(userKey) {
  const rows = await sql(
    "select count(*)::int as n from charm_calendar_events where user_key = $1",
    [userKey]
  );
  return Number(rows[0]?.n || 0);
}

export async function addLocalEvent(userKey, { summary, startsAt, endsAt = null, location = "", allDay = false }) {
  const n = await countLocalEvents(userKey);
  if (n >= MAX_LOCAL_EVENTS) {
    const err = new Error(`local calendar is full (max ${MAX_LOCAL_EVENTS})`);
    err.status = 409;
    throw err;
  }
  const id = `evt_${randomBytes(6).toString("hex")}`;
  await sql(
    `insert into charm_calendar_events (id, user_key, summary, location, starts_at, ends_at, all_day, source)
     values ($1, $2, $3, $4, $5, $6, $7, 'local')`,
    [id, userKey, String(summary || "日程").slice(0, 200), String(location || "").slice(0, 200), startsAt, endsAt, Boolean(allDay)]
  );
  return { id, summary, startsAt, endsAt, location, allDay };
}

export async function listLocalEvents(userKey, { from, to }) {
  return sql(
    `select id, summary, location, starts_at as "startsAt", ends_at as "endsAt", all_day as "allDay"
     from charm_calendar_events
     where user_key = $1 and starts_at >= $2 and starts_at < $3
     order by starts_at asc
     limit 100`,
    [userKey, from.toISOString(), to.toISOString()]
  );
}

/** Events for a local day, from both sources, already described for speech. */
export async function eventsForDay(userKey, { date = new Date(), days = 1, limit = 40 } = {}) {
  const out = [];
  const offsets = [];

  for (let i = 0; i < days; i++) {
    const day = new Date(date.getTime() + i * 24 * 60 * 60 * 1000);
    offsets.push(day);
  }

  const feed = await getFeed(userKey);
  let feedEvents = [];
  if (feed) {
    const refreshed = await refreshFeedIfStale(userKey);
    if (refreshed.events) {
      feedEvents = refreshed.events;
    } else if (refreshed.ics) {
      // Cache hit (or a failed refresh that still has an old copy): the raw
      // feed is what we keep, so parse it here.
      feedEvents = parseCalendar(refreshed.ics).events;
    }
  }

  for (const day of offsets) {
    const { start, end } = localDayBounds(day);
    const locals = await listLocalEvents(userKey, { from: start, to: end });
    for (const event of locals) {
      out.push({
        summary: event.summary,
        location: event.location,
        start: event.startsAt,
        occurrenceStart: event.startsAt,
        allDay: event.allDay,
        source: "local",
      });
    }
    if (feedEvents.length) {
      out.push(
        ...expandEvents(feedEvents, { from: start, to: end, limit }).map((event) => ({
          ...event,
          source: "feed",
        }))
      );
    }
  }

  out.sort((a, b) => Date.parse(a.occurrenceStart) - Date.parse(b.occurrenceStart));
  return { events: out, day: localDateString(date), hasFeed: Boolean(feed) };
}

/**
 * A short calendar section for the system prompt.
 * Returns "" when there is nothing to say, so the prompt stays small.
 *
 * Event titles and locations are written by whoever sent the invite, so they are
 * neutralised field by field and then fenced as data. See `untrusted.mjs` for why
 * this matters: a title can otherwise carry `[[ACTION:...]]` into the prompt.
 */
export async function calendarContext(userKey, { date = new Date(), days = 2 } = {}) {
  let data;
  try {
    data = await eventsForDay(userKey, { date, days });
  } catch {
    return { text: "", count: 0 };
  }

  if (!data.events.length) {
    return { text: "", count: 0, hasFeed: data.hasFeed };
  }

  const lines = data.events
    .slice(0, MAX_CONTEXT_LINES)
    .map((event) => {
      const day = localDateString(event.occurrenceStart);
      const when = event.allDay
        ? "全天"
        : localTimeString(event.occurrenceStart);
      const title = neutralizeField(event.summary, { maxLength: 120 }) || "(无标题)";
      const where = event.location
        ? `（${neutralizeField(event.location, { maxLength: 80 })}）`
        : "";
      return `- ${day} ${when} ${title}${where}`;
    });

  return {
    text: fenceUntrusted("日历", lines.join("\n")),
    count: data.events.length,
    hasFeed: data.hasFeed,
    truncated: data.events.length > MAX_CONTEXT_LINES,
  };
}

/**
 * Parse a spoken time into an ISO instant.
 *
 * Absolute forms keep their calendar-specific meaning: a bare date is an all-day
 * event at local midnight, not a 09:00 reminder. Relative phrasing ("周五晚上",
 * "明天下午三点") falls back to the shared resolver so a calendar entry and a
 * reminder never disagree about what the same words mean.
 *
 * Returns null when we cannot be sure, so the caller can ask instead of guessing.
 */
export function parseWhen(text, { now = new Date(), offsetMinutes = 480 } = {}) {
  const raw = String(text || "").trim();
  if (!raw) return null;

  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/.exec(raw);
  if (iso) {
    const [, y, mo, d, hh, mi] = iso;
    const hour = hh === undefined ? 0 : Number(hh);
    const minute = mi === undefined ? 0 : Number(mi);
    if (Number(mo) < 1 || Number(mo) > 12) return null;
    if (Number(d) < 1 || Number(d) > 31) return null;
    if (hour > 23 || minute > 59) return null;
    const check = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
    if (
      check.getUTCFullYear() !== Number(y) ||
      check.getUTCMonth() !== Number(mo) - 1 ||
      check.getUTCDate() !== Number(d)
    ) {
      return null;
    }
    return {
      iso: new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), hour, minute) - offsetMinutes * 60_000).toISOString(),
      allDay: hh === undefined,
    };
  }

  const compact = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/.exec(raw);
  if (compact) {
    const [, y, mo, d, hh, mi, ss] = compact;
    return {
      iso: new Date(Date.UTC(+y, +mo - 1, +d, +hh, +mi, +ss)).toISOString(),
      allDay: false,
    };
  }

  const relative = resolveWhen(raw, { now, offsetMinutes });
  if (!relative) return null;
  if (!relative.allDay) return { iso: relative.iso, allDay: false };

  // A calendar entry without a clock time is an all-day event: it belongs at
  // local midnight, not at the reminder resolver's default hour.
  const local = new Date(Date.parse(relative.iso) + offsetMinutes * 60_000);
  const midnight = Date.UTC(
    local.getUTCFullYear(),
    local.getUTCMonth(),
    local.getUTCDate()
  ) - offsetMinutes * 60_000;
  return { iso: new Date(midnight).toISOString(), allDay: true };
}
