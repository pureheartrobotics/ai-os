import { getMemory, putMemory, takeWrite, workspaceKey } from "../../lib/agent.mjs";
import { requirePerson } from "../../lib/auth.mjs";
import { readJsonBody, sendJson } from "../../lib/vercel.mjs";

export default async function handler(req, res) {
  const auth = await requirePerson(req);
  if (!auth.ok) {
    sendJson(res, auth.status, auth.body);
    return;
  }
  const userKey = workspaceKey(auth.identity);
  try {
    if (req.method === "GET") {
      sendJson(res, 200, await getMemory(userKey));
      return;
    }
    if (req.method === "PUT") {
      const body = await readJsonBody(req, 64 * 1024);
      const memory = String(body.memory ?? "");
      if (memory.length > 20_000) {
        sendJson(res, 413, { detail: "memory too large" });
        return;
      }
      if (!(await takeWrite(userKey))) {
        sendJson(res, 429, { detail: "太快了，歇一下再试" });
        return;
      }
      await putMemory(userKey, memory);
      sendJson(res, 200, { status: "ok" });
      return;
    }
    sendJson(res, 405, { detail: "method not allowed" });
  } catch (e) {
    sendJson(res, e.status || 502, { detail: String(e.message || e) });
  }
}
