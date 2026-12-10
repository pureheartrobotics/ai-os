import { createPairingCode, listDevices, revokeDevice } from "../../../lib/devices.mjs";
import { requireCaller } from "../../../lib/auth.mjs";
import { readJsonBody, sendJson } from "../../../lib/vercel.mjs";

/**
 * Device management for the signed-in person.
 *
 * GET            → paired devices
 * POST {name}    → mint a one-time pairing code (the code is shown once)
 * DELETE {id}    → revoke one device
 *
 * Only a signed-in person can do any of this: a device token must not be able to
 * mint further tokens or revoke its siblings.
 */
export default async function handler(req, res) {
  const auth = await requireCaller(req);
  if (!auth.ok) {
    sendJson(res, auth.status, auth.body);
    return;
  }
  // Managing tokens is a person's job: a device that could mint or revoke tokens
  // would let one stolen device escalate to the whole account.
  if (auth.kind !== "person") {
    sendJson(res, 403, { detail: "只有登录的本人可以管理设备" });
    return;
  }
  const userKey = auth.userKey;

  try {
    if (req.method === "GET") {
      sendJson(res, 200, { devices: await listDevices(userKey) });
      return;
    }

    if (req.method === "POST") {
      const body = await readJsonBody(req, 2 * 1024);
      const issued = await createPairingCode(userKey);
      sendJson(res, 201, {
        code: issued.code,
        expires_at: issued.expires_at,
        ttl_ms: issued.ttl_ms,
        hint: String(body.name || "").slice(0, 40) || null,
      });
      return;
    }

    if (req.method === "DELETE") {
      const body = await readJsonBody(req, 2 * 1024);
      const id = String(body.id || "").trim();
      if (!/^dev_[a-f0-9]{12}$/.test(id)) {
        sendJson(res, 400, { detail: "invalid device id" });
        return;
      }
      const revoked = await revokeDevice(userKey, id);
      sendJson(res, revoked ? 200 : 404, { revoked });
      return;
    }

    sendJson(res, 405, { detail: "method not allowed" });
  } catch (e) {
    sendJson(res, e.status || 502, { detail: String(e.message || e) });
  }
}
