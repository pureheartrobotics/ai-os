import { requireCaller } from "../../../lib/auth.mjs";
import { listAnnouncements, markAnnouncementsDelivered } from "../../../lib/reminder-scan.mjs";
import { readJsonBody, sendJson } from "../../../lib/vercel.mjs";

/**
 * Reminder announcements for the web shell.
 *
 * The shell polls this while it is open, so a reminder still arrives when no
 * voice gateway is connected — which was the whole point of the outbox. Reading
 * does not consume an announcement; the client acknowledges with POST after it
 * has actually shown or spoken it, so a tab that closes mid-render does not
 * silently swallow the reminder.
 */
export default async function handler(req, res) {
  const auth = await requireCaller(req);
  if (!auth.ok) {
    sendJson(res, auth.status, auth.body);
    return;
  }

  try {
    if (req.method === "GET") {
      sendJson(res, 200, { announcements: await listAnnouncements(auth.userKey) });
      return;
    }

    if (req.method === "POST") {
      const body = await readJsonBody(req, 4 * 1024);
      const delivered = await markAnnouncementsDelivered(auth.userKey, body.ids);
      sendJson(res, 200, { delivered });
      return;
    }

    sendJson(res, 405, { detail: "method not allowed" });
  } catch (e) {
    sendJson(res, e.status || 502, { detail: String(e.message || e) });
  }
}
