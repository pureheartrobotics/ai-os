/**
 * Minimal iCalendar (RFC 5545) reader.
 *
 * Deliberately small: we only need what a voice assistant can answer — what is
 * on the calendar for a day, and what is next. Recurrence rules are kept as
 * RRULE text and expanded by the caller if it wants to, rather than silently
 * pretending a repeating event happens once.
 */

/** Unfold folded lines: a CRLF followed by a space or tab continues the line. */
export function unfold(text) {
  return String(text || "").replace(/\r\n[ \t]/g, "").replace(/\n[ \t]/g, "");
}

function unescape(value) {
  return String(value || "")
    .replace(/\\n/gi, "\n")
    .replace(/\\,/g, ",")
    .replace(/\\;/g, ";")
    .replace(/\\\\/g, "\\")
    .trim();
}

/** "20261209T140000Z" -> Date; "20261209T140000" -> floating; "20261209" -> all-day. */
export function parseIcsDate(value, { floatingOffsetMinutes = 480 } = {}) {
  const raw = String(value || "").trim();
  if (!raw) return null;

  const allDay = /^\d{8}$/.test(raw);
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(raw);
  if (!m) return null;

  const [, y, mo, d, hh, mm, ss, utc] = m;
  const parts = {
    year: Number(y),
    month: Number(mo),
    day: Number(d),
    hour: hh ? Number(hh) : 0,
    minute: mm ? Number(mm) : 0,
    second: ss ? Number(ss) : 0,
  };

  let date;
  if (utc) {
    date = new Date(
      Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second)
    );
  } else {
    // Floating local time: interpret it in the user's zone.
    const utcMs = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second
    );
    date = new Date(utcMs - floatingOffsetMinutes * 60_000);
  }

  if (Number.isNaN(date.getTime())) return null;
  return { date, allDay };
}

/** Split a content line into name, params and value. */
export function parseLine(line) {
  const colon = line.indexOf(":");
  if (colon === -1) return null;
  const head = line.slice(0, colon);
  const value = line.slice(colon + 1);
  const [name, ...rest] = head.split(";");
  const params = {};
  for (const part of rest) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    params[part.slice(0, eq).toUpperCase()] = part.slice(eq + 1);
  }
  return { name: name.trim().toUpperCase(), params, value };
}

/**
 * Parse a feed into plain events.
 * @returns {{ events: Array<object>, skipped: number }}
 */
export function parseCalendar(text) {
  const lines = unfold(text).split(/\r?\n/);
  const events = [];
  let current = null;
  let skipped = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (trimmed === "BEGIN:VEVENT") {
      current = { properties: {} };
      continue;
    }
    if (trimmed === "END:VEVENT") {
      if (current) {
        const built = buildEvent(current);
        if (built) events.push(built);
        else skipped += 1;
      }
      current = null;
      continue;
    }
    if (!current) continue;

    const parsed = parseLine(trimmed);
    if (!parsed) continue;
    // Multi-value properties (ATTENDEE etc.) are not needed; last write wins.
    current.properties[parsed.name] = { value: parsed.value, params: parsed.params };
  }

  events.sort((a, b) => a.start.localeCompare(b.start));
  return { events, skipped };
}

function buildEvent({ properties }) {
  const startProp = properties.DTSTART;
  if (!startProp) return null;
  const start = parseIcsDate(startProp.value, {
    floatingOffsetMinutes: tzOffsetMinutes(startProp.params.TZID),
  });
  if (!start) return null;

  const endProp = properties.DTEND;
  const end = endProp ? parseIcsDate(endProp.value, { floatingOffsetMinutes: tzOffsetMinutes(endProp.params.TZID) }) : null;

  const uid = unescape(properties.UID?.value) || "";
  const summary = unescape(properties.SUMMARY?.value) || "(无标题)";
  const location = unescape(properties.LOCATION?.value) || "";

  return {
    uid,
    summary,
    location,
    start: start.date.toISOString(),
    end: end ? end.date.toISOString() : null,
    allDay: start.allDay,
    rrule: properties.RRULE?.value || "",
    status: (properties.STATUS?.value || "").toUpperCase(),
  };
}

/** Map the common TZID values to an offset; unknown zones fall back to the user zone. */
function tzOffsetMinutes(tzid) {
  const known = {
    "Asia/Shanghai": 480,
    "Asia/Chongqing": 480,
    "Asia/Hong_Kong": 480,
    "Asia/Taipei": 480,
    "Asia/Singapore": 480,
    "Asia/Tokyo": 540,
    "Asia/Seoul": 540,
    "Europe/London": 0,
    "UTC": 0,
    "GMT": 0,
  };
  if (!tzid) return 480;
  return known[tzid] ?? 480;
}
