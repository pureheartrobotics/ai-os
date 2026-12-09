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
    sendJson(res, 429, { detail: "太快了，歇一下再试" });
    return;
  }
  try {
    const body = await readJsonBody(req);
    const text = String(body.text || "").trim();
    if (!text) {
      sendJson(res, 400, { detail: "先说点什么" });
      return;
    }
    if (text.length > MAX_TEXT_CHARS) {
      sendJson(res, 413, { detail: "太长了，精简一下" });
      return;
    }
    const user = await ensureUser(workspaceKey(auth.identity));
    const result = await runTurn(user, text);
    sendJson(res, 200, result);
  } catch (e) {
    const timeout = e?.name === "TimeoutError" || e?.name === "AbortError";
    sendJson(
      res,
      timeout ? 504 : e.status || 502,
      { detail: timeout ? "响应超时，请稍后再试" : String(e.message || e) }
    );
  }
}
