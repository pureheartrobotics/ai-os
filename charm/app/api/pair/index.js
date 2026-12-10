import { claimPairingCode } from "../../lib/devices.mjs";
import { readJsonBody, sendJson } from "../../lib/vercel.mjs";

/**
 * Device side of pairing: exchange a code for a device token.
 *
 * This is the one endpoint a not-yet-paired device can call, so it is the one
 * that has to be careful:
 *   - the code is single use and expires in ten minutes;
 *   - attempts are counted per address, so the code space cannot be walked;
 *   - every failure answers the same way, so the response is not an oracle.
 */
export default async function handler(req, res) {
  if (req.method !== "POST") {
    sendJson(res, 405, { detail: "method not allowed" });
    return;
  }

  try {
    const body = await readJsonBody(req, 2 * 1024);
    const ip = clientIp(req);
    const result = await claimPairingCode(body.code, {
      name: String(body.name || "").slice(0, 40),
      ip,
    });

    if (!result.ok) {
      const status = result.status || 400;
      sendJson(res, status, {
        detail:
          status === 429
            ? "尝试次数太多，过一会儿再试"
            : "配对码不对或已过期",
      });
      return;
    }

    // The token is returned exactly once; nothing stores the plain value.
    sendJson(res, 201, {
      token: result.token,
      device: result.device,
      user_key: result.user_key,
      expires_in_days: result.expires_in_days,
    });
  } catch (e) {
    sendJson(res, e.status || 502, { detail: String(e.message || e) });
  }
}

/** Best-effort client address for attempt accounting; a proxy header is not trusted for auth. */
function clientIp(req) {
  const header = req.headers?.["x-forwarded-for"];
  const raw = Array.isArray(header) ? header[0] : header;
  const first = String(raw || "").split(",")[0].trim();
  return first || req.socket?.remoteAddress || "";
}
