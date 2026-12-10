import { takeWrite, workspaceKey } from "../../../lib/agent.mjs";
import { requirePerson } from "../../../lib/auth.mjs";
import { readJsonBody, sendJson } from "../../../lib/vercel.mjs";
import {
  addLocalEvent,
  countLocalEvents,
  eventsForDay,
  getFeed,
  MAX_LOCAL_EVENTS,
  parseWhen,
} from "../../../lib/calendar-store.mjs";
import { describeEvent } from "../../../lib/calendar.mjs";

export default async function handler(req, res) {
  const auth = await requirePerson(req);
  if (!auth.ok) {
    sendJson(res, auth.status, auth.body);
    return;
  }
  const userKey = workspaceKey(auth.identity);
  const url = new URL(req.url || "/", "http://local");

  try {
    if (req.method === "GET") {
      // Capped at 14 days: a longer range mostly returns noise, and the
      // expanded recurring events would blow up the response.
      const days = Math.min(14, Math.max(1, Number(url.searchParams.get("days") || 2)));
      const data = await eventsForDay(userKey, { days });
      const feed = await getFeed(userKey);
      sendJson(res, 200, {
        day: data.day,
        has_feed: Boolean(feed),
        feed_error: feed?.last_error || null,
        local_count: await countLocalEvents(userKey),
        local_limit: MAX_LOCAL_EVENTS,
        events: data.events.slice(0, 50).map((event) => ({
          summary: event.summary,
          location: event.location || "",
          start: event.occurrenceStart || event.start,
          all_day: Boolean(event.allDay),
          source: event.source || "local",
          spoken: describeEvent(event),
        })),
      });
      return;
    }

    if (req.method === "POST") {
      if (!(await takeWrite(userKey))) {
        sendJson(res, 429, { detail: "too many writes, try again shortly" });
        return;
      }
      const body = await readJsonBody(req, 8 * 1024);
      const summary = String(body.summary || "").trim();
      const when = parseWhen(body.when);
      if (!summary) {
        sendJson(res, 400, { detail: "title required" });
        return;
      }
      if (!when) {
        sendJson(res, 400, { detail: "when must be YYYY-MM-DD or YYYY-MM-DD HH:MM" });
        return;
      }
      const event = await addLocalEvent(userKey, {
        summary,
        startsAt: when.iso,
        endsAt: when.allDay
          ? new Date(Date.parse(when.iso) + 24 * 60 * 60 * 1000).toISOString()
          : new Date(Date.parse(when.iso) + 60 * 60 * 1000).toISOString(),
        location: String(body.location || ""),
        allDay: when.allDay,
      });
      sendJson(res, 201, { event });
      return;
    }

    sendJson(res, 405, { detail: "method not allowed" });
  } catch (e) {
    sendJson(res, e.status || 502, { detail: String(e.message || e) });
  }
}
