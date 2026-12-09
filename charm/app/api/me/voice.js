import {
  MAX_AUDIO_BYTES,
  MAX_TEXT_CHARS,
  asrBytes,
  ensureUser,
  runTurn,
  takeRate,
  workspaceKey,
} from "../../lib/agent.mjs";
import { requirePerson } from "../../lib/auth.mjs";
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
    const speak = new URL(req.url || "/", "http://local").searchParams.get("speak") !== "false";
    const raw = await readRawBody(req, MAX_AUDIO_BYTES + 64 * 1024);
    const file = extractMultipartFile(raw, req.headers["content-type"]);
    if (!file) {
      sendJson(res, 400, { detail: "file required" });
      return;
    }
    if (file.bytes.byteLength > MAX_AUDIO_BYTES) {
      sendJson(res, 413, { detail: "audio too large" });
      return;
    }
    let transcript = await asrBytes(file.bytes, file.filename);
    if (!transcript) {
      sendJson(res, 400, { detail: "empty transcript" });
      return;
    }
    if (transcript.length > MAX_TEXT_CHARS) {
      transcript = transcript.slice(0, MAX_TEXT_CHARS);
    }
    const user = await ensureUser(workspaceKey(auth.identity));
    const result = await runTurn(user, transcript, { speak });
    sendJson(res, 200, { ...result, transcript });
  } catch (e) {
    sendJson(res, e.status || 502, { detail: String(e.message || e) });
  }
}
