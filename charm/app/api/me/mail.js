import { requirePerson } from "../../lib/auth.mjs";
import { sendJson } from "../../lib/vercel.mjs";
import { cachedSummary, clearMailCache, mailConfig, resolveImapHost } from "../../lib/mail.mjs";

/**
 * Mailbox status. Read-only by construction: GET returns a summary, DELETE drops
 * the in-memory cache, and there is no way to read a body or change a message.
 */
export default async function handler(req, res) {
  const auth = await requirePerson(req);
  if (!auth.ok) {
    sendJson(res, auth.status, auth.body);
    return;
  }

  const config = mailConfig();
  if (!config.configured) {
    // Tell the operator what is missing without echoing the account address.
    sendJson(res, 200, {
      configured: false,
      reason: config.reason,
      provider: config.user ? resolveImapHost(config.user) || "unknown" : null,
      capabilities: { read: false, send: false, modify: false },
    });
    return;
  }

  try {
    if (req.method === "GET") {
      const summary = await cachedSummary(config);
      sendJson(res, 200, {
        configured: true,
        provider: config.host,
        capabilities: { read: true, send: false, modify: false },
        ok: summary.ok,
        reason: summary.ok ? null : summary.reason,
        unread: summary.ok ? summary.unread : null,
        total: summary.ok ? summary.total : null,
        cached: Boolean(summary.cached),
        messages: summary.ok
          ? summary.messages.slice(0, 10).map((m) => ({
              from: m.from,
              subject: m.subject,
              date: m.date,
              seen: m.seen,
            }))
          : [],
      });
      return;
    }

    if (req.method === "DELETE") {
      clearMailCache(config.user);
      sendJson(res, 200, { cleared: true });
      return;
    }

    sendJson(res, 405, { detail: "method not allowed" });
  } catch (e) {
    sendJson(res, 502, { detail: String(e.message || e) });
  }
}
