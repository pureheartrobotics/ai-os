import { resolveApproval, takeWrite, workspaceKey } from "../../../lib/agent.mjs";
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
  const userKey = workspaceKey(auth.identity);
  try {
    const approvalId =
      req.query?.id ||
      String(req.url || "")
        .split("?")[0]
        .split("/")
        .filter(Boolean)
        .pop();
    const body = await readJsonBody(req);
    if (!(await takeWrite(userKey))) {
      sendJson(res, 429, { detail: "太快了，歇一下再试" });
      return;
    }
    const result = await resolveApproval(userKey, approvalId, Boolean(body.allow), {
      scope: body.scope || "once",
      sessionId: body.sessionId || null,
    });
    sendJson(res, 200, result);
  } catch (e) {
    sendJson(res, e.status || 502, { detail: String(e.message || e) });
  }
}
