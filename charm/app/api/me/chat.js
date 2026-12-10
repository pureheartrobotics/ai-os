import { MAX_TEXT_CHARS, runTurn, takeTurn, workspaceKey } from "../../lib/agent.mjs";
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
  const userKey = workspaceKey(auth.identity);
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
    if (!(await takeTurn(userKey))) {
      sendJson(res, 429, { detail: "额度用完了：每分钟或每天的上限到了，歇一会儿再试" });
      return;
    }
    sendJson(res, 200, await runTurn(userKey, text));
  } catch (e) {
    const timeout = e?.name === "TimeoutError" || e?.name === "AbortError";
    sendJson(
      res,
      timeout ? 504 : e.status || 502,
      { detail: timeout ? "响应超时，请稍后再试" : String(e.message || e) }
    );
  }
}
