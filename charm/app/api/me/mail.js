import { workspaceKey } from "../../lib/agent.mjs";
import { requirePerson } from "../../lib/auth.mjs";
import { sendJson } from "../../lib/vercel.mjs";
import {
  cachedSummary,
  clearMailCache,
  ensureMailOwner,
  mailConfig,
  mailConfigFor,
  releaseMailOwner,
  resolveImapHost,
} from "../../lib/mail.mjs";

/**
 * Mailbox status. Read-only by construction: GET returns a summary, DELETE drops
 * the in-memory cache and the ownership claim, and there is no way to read a body.
 *
 * The mailbox is a single account configured by the operator, so it belongs to
 * one person. Everyone else gets `not-owner` rather than a shared inbox.
 */
export default async function handler(req, res) {
  const auth = await requirePerson(req);
  if (!auth.ok) {
    sendJson(res, auth.status, auth.body);
    return;
  }
  const userKey = workspaceKey(auth.identity);

  // DELETE releases ownership first, so it must work even for a non-owner whose
  // claim predates a change of MAIL_IMAP_USER.
  if (req.method === "DELETE") {
    const base = mailConfig();
    clearMailCache(base.user);
    await releaseMailOwner(userKey);
    sendJson(res, 200, { cleared: true });
    return;
  }

  // Pass the workspace key too: a voice-only deployment names the owner by key
  // instead of by email, since the gateway never sees an address.
  const config = mailConfigFor({ ...auth.identity, workspaceKey: userKey });
  if (!config.configured) {
    sendJson(res, 200, {
      configured: false,
      reason: config.reason,
      provider: config.user ? resolveImapHost(config.user) || "unknown" : null,
      capabilities: { read: false, send: false, modify: false },
    });
    return;
  }

  try {
    // The first time the owner opens this page, bind the mailbox to them so the
    // voice gateway can tell (from a user key alone) that they are the owner.
    await ensureMailOwner(userKey, auth.identity.email);

    if (req.method === "GET") {
      const summary = await cachedSummary(config);
      sendJson(res, 200, {
        configured: true,
        provider: config.host,
        capabilities: { read: true, send: false, modify: false },
        // Whether the model may see senders and subjects is an explicit opt-in.
        model_can_see_messages: Boolean(config.allowModel),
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

    sendJson(res, 405, { detail: "method not allowed" });
  } catch (e) {
    sendJson(res, 502, { detail: String(e.message || e) });
  }
}
