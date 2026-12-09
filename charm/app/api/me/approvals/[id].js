import {
  ensureUser,
  resolveApproval,
  takeRate,
  workspaceKey,
} from "../../../lib/agent.mjs";
import { requirePerson } from "../../../lib/auth.mjs";
import { readJsonBody, sendJson } from "../../../lib/vercel.mjs";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    sendJson(res, 405, { detail: "method not allowed" });
    return;
  }
  const auth = await requirePerson(req);
  if (!auth.ok) {
    sendJson(res, auth.status, auth.body);
    return;
  }
  if (!takeRate(auth.identity.sub, "write")) {
    sendJson(res, 429, { detail: "rate_limited" });
    return;
  }
  try {
    const approvalId =
      req.query?.id ||
      String(req.url || "")
        .split("?")[0]
        .split("/")
        .filter(Boolean)
        .pop();
    const body = await readJsonBody(req);
    const user = await ensureUser(workspaceKey(auth.identity));
    const result = await resolveApproval(user, approvalId, Boolean(body.allow));
    sendJson(res, 200, result);
  } catch (e) {
    sendJson(res, e.status || 502, { detail: String(e.message || e) });
  }
}
