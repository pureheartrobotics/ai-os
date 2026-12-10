import { MAX_AUDIO_BYTES, MAX_TEXT_CHARS, asrBytes, runTurn, takeTurn } from "../../lib/agent.mjs";
import { requireCaller } from "../../lib/auth.mjs";
import { recordTurn } from "../../lib/metrics.mjs";
import { extractMultipartFile, readRawBody, sendJson } from "../../lib/vercel.mjs";

export const config = {
  api: {
    bodyParser: false,
  },
};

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
  const startedAt = Date.now();
  try {
    const raw = await readRawBody(req, MAX_AUDIO_BYTES + 64 * 1024);
    const file = extractMultipartFile(raw, req.headers["content-type"]);
    if (!file) {
      sendJson(res, 400, { detail: "没有收到录音" });
      return;
    }
    if (file.bytes.byteLength > MAX_AUDIO_BYTES) {
      sendJson(res, 413, { detail: "录音太长，说短一点" });
      return;
    }
    if (!(await takeTurn(userKey))) {
      recordTurn("quota", Date.now() - startedAt);
      sendJson(res, 429, { detail: "太快了，歇一下再试" });
      return;
    }
    let transcript = await asrBytes(file.bytes, file.filename);
    if (!transcript) {
      sendJson(res, 400, { detail: "没听清，请再说一次" });
      return;
    }
    if (transcript.length > MAX_TEXT_CHARS) {
      transcript = transcript.slice(0, MAX_TEXT_CHARS);
    }
    const result = await runTurn(userKey, transcript);
    recordTurn("ok", Date.now() - startedAt);
    sendJson(res, 200, { ...result, transcript });
  } catch (e) {
    const timeout = e?.name === "TimeoutError" || e?.name === "AbortError";
    recordTurn(timeout ? "timeout" : "error", Date.now() - startedAt);
    sendJson(
      res,
      timeout ? 504 : e.status || 502,
      { detail: timeout ? "识别超时，请再说一次或改用打字" : String(e.message || e) }
    );
  }
}
