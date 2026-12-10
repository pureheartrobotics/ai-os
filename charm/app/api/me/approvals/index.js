import { listPendingApprovals } from "../../../lib/agent.mjs";
import { requireCaller } from "../../../lib/auth.mjs";
import { sendJson } from "../../../lib/vercel.mjs";

export default async function handler(req, res) {
  if (req.method !== "GET") {
    sendJson(res, 405, { detail: "method not allowed" });
    return;
  }
  const auth = await requireCaller(req);
  if (!auth.ok) {
    sendJson(res, auth.status, auth.body);
    return;
  }
  try {
    const pending = await listPendingApprovals(auth.userKey);
    sendJson(res, 200, { pending });
  } catch (e) {
    sendJson(res, e.status || 502, { detail: String(e.message || e) });
  }
}
