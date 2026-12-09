import { MAX_TEXT_CHARS, speakText, takeWrite, workspaceKey } from "../../lib/agent.mjs";
import { requirePerson } from "../../lib/auth.mjs";
import { readJsonBody } from "../../lib/vercel.mjs";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.writeHead(405, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ detail: "method not allowed" }));
    return;
  }
  const auth = await requirePerson(req);
  if (!auth.ok) {
    res.writeHead(auth.status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(auth.body));
    return;
  }
  try {
    const body = await readJsonBody(req);
    const text = String(body.text || "").trim().slice(0, MAX_TEXT_CHARS);
    if (!text) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ detail: "没有可朗读的内容" }));
      return;
    }
    if (!(await takeWrite(workspaceKey(auth.identity)))) {
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ detail: "太快了，歇一下再试" }));
      return;
    }
    const wav = await speakText(text);
    if (!wav) {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": "audio/wav",
      "Cache-Control": "private, no-store",
    });
    res.end(wav);
  } catch (e) {
    res.writeHead(502, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ detail: String(e.message || e) }));
  }
}
