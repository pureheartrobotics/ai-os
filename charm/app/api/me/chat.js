import {
  MAX_TEXT_CHARS,
  ensureUser,
  runTurn,
  takeRate,
  workspaceKey,
} from "../../lib/agent.mjs";
import { requirePerson } from "../../lib/auth.mjs";
import { readJsonBody, sendJson } from "../../lib/vercel.mjs";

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
  if (!takeRate(auth.identity.sub, "turn")) {
    sendJson(res, 429, { detail: "rate_limited" });
    return;
  }
  try {
    const body = await readJsonBody(req);
    const text = String(body.text || "").trim();
    if (!text) {
      sendJson(res, 400, { detail: "text required" });
      return;
    }
    if (text.length > MAX_TEXT_CHARS) {
      sendJson(res, 413, { detail: "text too long" });
      return;
    }
    const user = await ensureUser(workspaceKey(auth.identity));
    const result = await runTurn(user, text, { speak: Boolean(body.speak) });
    sendJson(res, 200, result);
  } catch (e) {
    sendJson(res, e.status || 502, { detail: String(e.message || e) });
  }
}
