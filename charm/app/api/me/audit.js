import { workspaceKey } from "../../lib/agent.mjs";
import { requirePerson } from "../../lib/auth.mjs";
import { sendJson } from "../../lib/vercel.mjs";
import { list, summarize } from "../../lib/audit.mjs";

/**
 * The audit trail, for the person it belongs to.
 *
 * Read-only by design: a log you can edit is not evidence. There is no DELETE and
 * no PUT here, and retention is an operator decision (`CHARM_AUDIT_RETENTION_DAYS`),
 * not something the app silently does.
 */
export default async function handler(req, res) {
  if (req.method !== "GET") {
    sendJson(res, 405, { detail: "method not allowed" });
    return;
  }
  const auth = await requirePerson(req);
  if (!auth.ok) {
    sendJson(res, auth.status, auth.body);
    return;
  }
  const userKey = workspaceKey(auth.identity);

  try {
    const url = new URL(req.url || "/", "http://local");
    const entries = await list(userKey, {
      limit: Number(url.searchParams.get("limit") || 50),
      event: url.searchParams.get("event") || undefined,
      since: url.searchParams.get("since") || undefined,
      until: url.searchParams.get("until") || undefined,
    });
    const counts = await summarize(userKey);
    sendJson(res, 200, { entries, counts });
  } catch (e) {
    sendJson(res, e.status || 502, { detail: String(e.message || e) });
  }
}
