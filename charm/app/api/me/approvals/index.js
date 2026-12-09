import {
  ensureUser,
  listPendingApprovals,
  workspaceKey,
} from "../../../lib/agent.mjs";
import { requirePerson } from "../../../lib/auth.mjs";
import { sendJson } from "../../../lib/vercel.mjs";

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
  try {
    const user = await ensureUser(workspaceKey(auth.identity));
    sendJson(res, 200, { pending: await listPendingApprovals(user) });
  } catch (e) {
    sendJson(res, e.status || 502, { detail: String(e.message || e) });
  }
}
