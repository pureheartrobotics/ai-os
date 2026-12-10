import { getUsage } from "../../lib/agent.mjs";
import { requireCaller } from "../../lib/auth.mjs";
import { sendJson } from "../../lib/vercel.mjs";

export default async function handler(req, res) {
  if (req.method !== "GET") {
    sendJson(res, 405, { detail: "method not allowed" });
    return;
  }
  const auth = await requireCaller(req);
  if (!auth.ok) {
    sendJson(res, auth.status, auth.body);
    return;
  }
  // Usage rides along so the person can see how much of today's paid budget is
  // left instead of hitting a silent 429.
  let usage = null;
  try {
    usage = await getUsage(auth.userKey);
  } catch {
    /* the identity still answers even if the counter cannot be read */
  }
  sendJson(res, 200, {
    name: auth.identity.name || "",
    email: auth.identity.email || "",
    simulated: Boolean(auth.identity.simulated),
    caller: auth.kind,
    device: auth.kind === "device" ? auth.device : null,
    usage,
  });
}
