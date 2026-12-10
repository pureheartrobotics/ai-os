import { takeWrite, workspaceKey } from "../../../lib/agent.mjs";
import { requirePerson } from "../../../lib/auth.mjs";
import { readJsonBody, sendJson } from "../../../lib/vercel.mjs";
import {
  getFeed,
  setFeed,
} from "../../../lib/calendar-store.mjs";
import { validateFeedUrl } from "../../../lib/calendar.mjs";

/**
 * The user's read-only calendar feed.
 * Deliberately never returns the URL back in full: it is a bearer secret, and
 * echoing it would put it in browser history and logs.
 */
export default async function handler(req, res) {
  const auth = await requirePerson(req);
  if (!auth.ok) {
    sendJson(res, auth.status, auth.body);
    return;
  }
  const userKey = workspaceKey(auth.identity);

  try {
    if (req.method === "GET") {
      const feed = await getFeed(userKey);
      sendJson(res, 200, {
        configured: Boolean(feed),
        host: feed ? safeHost(feed.url) : null,
        last_fetched_at: feed?.fetched_at || null,
        last_error: feed?.last_error || null,
      });
      return;
    }

    if (req.method === "PUT" || req.method === "POST") {
      if (!(await takeWrite(userKey))) {
        sendJson(res, 429, { detail: "too many writes, try again shortly" });
        return;
      }
      const body = await readJsonBody(req, 4 * 1024);
      const url = String(body.url || "").trim();
      const saved = await setFeed(userKey, url);
      if (!saved.ok) {
        sendJson(res, 400, { detail: saved.reason });
        return;
      }
      if (saved.cleared) {
        sendJson(res, 200, { configured: false });
        return;
      }
      // Saving deliberately does no network work. The next calendar read fetches
      // it, and `FEED_MIN_FETCH_GAP_MS` keeps repeated reads from re-fetching.
      const feed = await getFeed(userKey);
      sendJson(res, 200, {
        configured: true,
        host: safeHost(feed.url),
        pending: true,
      });
      return;
    }

    if (req.method === "DELETE") {
      await setFeed(userKey, "");
      sendJson(res, 200, { configured: false });
      return;
    }

    sendJson(res, 405, { detail: "method not allowed" });
  } catch (e) {
    sendJson(res, e.status || 502, { detail: String(e.message || e) });
  }
}

function safeHost(url) {
  const check = validateFeedUrl(url);
  if (!check.ok) return "invalid";
  return new URL(check.url).hostname;
}
