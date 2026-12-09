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
  sendJson(res, 200, {
    name: auth.identity.name || "",
    email: auth.identity.email || "",
    simulated: Boolean(auth.identity.simulated),
  });
}
