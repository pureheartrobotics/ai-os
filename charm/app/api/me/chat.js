import { MAX_TEXT_CHARS, runTurn, takeTurn } from "../../lib/agent.mjs";
import { requireCaller } from "../../lib/auth.mjs";
import { recordTurn } from "../../lib/metrics.mjs";
import { readJsonBody, sendJson } from "../../lib/vercel.mjs";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    sendJson(res, 405, { detail: "method not allowed" });
    return;
  }
  const auth = await requireCaller(req);
  if (!auth.ok) {
    sendJson(res, auth.status, auth.body);
    return;
  }
  const userKey = auth.userKey;
  // Timed from here so the number matches what the caller waited for, including
  // body parsing; a metrics figure that excludes overhead flatters itself.
  const startedAt = Date.now();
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
      recordTurn("quota", Date.now() - startedAt);
      sendJson(res, 429, { detail: "额度用完了：每分钟或每天的上限到了，歇一会儿再试" });
      return;
    }
    const result = await runTurn(userKey, text);
    recordTurn("ok", Date.now() - startedAt);
    sendJson(res, 200, result);
  } catch (e) {
    const timeout = e?.name === "TimeoutError" || e?.name === "AbortError";
    recordTurn(timeout ? "timeout" : "error", Date.now() - startedAt);
    sendJson(
      res,
      timeout ? 504 : e.status || 502,
      { detail: timeout ? "响应超时，请稍后再试" : String(e.message || e) }
    );
  }
}
