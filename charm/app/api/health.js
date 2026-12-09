import { healthPayload } from "../lib/agent.mjs";
import { sendJson } from "../lib/vercel.mjs";

export default function handler(_req, res) {
  sendJson(res, 200, healthPayload(), { "Cache-Control": "no-store" });
}
