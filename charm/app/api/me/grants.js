import { workspaceKey } from "../../lib/agent.mjs";
import { requirePerson } from "../../lib/auth.mjs";
import { readJsonBody, sendJson } from "../../lib/vercel.mjs";
import { listGrants, revoke } from "../../lib/grants.mjs";
import * as audit from "../../lib/audit.mjs";

/**
 * Standing permissions the user can see and withdraw.
 *
 * GET lists what is currently remembered; POST revokes one by id. Creating a
 * grant happens through an approval decision, not here — permissions should only
 * ever come from answering a concrete question about a concrete action.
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
      sendJson(res, 200, { grants: await listGrants(userKey) });
      return;
    }

    if (req.method === "POST" || req.method === "DELETE") {
      const body = req.method === "DELETE" ? {} : await readJsonBody(req, 4 * 1024);
      const id =
        req.method === "DELETE"
          ? new URL(req.url || "/", "http://local").searchParams.get("id")
          : body.id;
      const revoked = await revoke(userKey, String(id || ""));
      if (!revoked) {
        sendJson(res, 404, { detail: "grant not found" });
        return;
      }
      await audit.record(userKey, "grant_revoked", {
        connector: revoked.connector,
        action: revoked.action,
        scope: revoked.scope,
        decision: "revoked",
        detail: { grantId: revoked.id },
      });
      sendJson(res, 200, { ok: true, revoked });
      return;
    }

    sendJson(res, 405, { detail: "method not allowed" });
  } catch (e) {
    sendJson(res, e.status || 502, { detail: String(e.message || e) });
  }
}
