import { getUsage, workspaceKey } from "../../lib/agent.mjs";
import { requirePerson } from "../../lib/auth.mjs";
import { sendJson } from "../../lib/vercel.mjs";

export default async function handler(req, res) {
  if (req.method !== "GET") {
    sendJson(res, 405, { detail: "method not allowed" });
    return;
  }
  const auth = await requirePerson(req);
  if (!auth.ok) {
    sendJson(res, auth.status, auth.body);
    return;
  }
  // Usage rides along so the person can see how much of today's paid budget is
  // left instead of hitting a silent 429.
  let usage = null;
  try {
    usage = await getUsage(workspaceKey(auth.identity));
  } catch {
    /* the identity still answers even if the counter cannot be read */
  }
  sendJson(res, 200, {
    name: auth.identity.name || "",
    email: auth.identity.email || "",
    simulated: Boolean(auth.identity.simulated),
    usage,
  });
}
