import { getIdentity } from "../cursor/identity.js";
import { authenticateDevice, bearerToken } from "./devices.mjs";
import { workspaceKey } from "./workspace.mjs";

/**
 * Resolve the signed-in person for an API call.
 * Accepts a web Request or a Node IncomingMessage-like object.
 * Returns { ok: true, identity } or { ok: false, status, body }.
 */
export async function requirePerson(requestOrReq) {
  try {
    const identity = await getIdentity(requestOrReq);
    if (!identity.verified) {
      return {
        ok: false,
        status: 401,
        body: {
          detail: "unauthorized",
          reason: identity.reason || "missing_header",
        },
      };
    }
    if (identity.kind === "key") {
      return {
        ok: false,
        status: 401,
        body: { detail: "unauthorized", reason: "person_required" },
      };
    }
    return { ok: true, identity };
  } catch (e) {
    return {
      ok: false,
      status: 401,
      body: { detail: "unauthorized", reason: "identity_error" },
    };
  }
}

/**
 * Resolve a caller as either a paired device or a signed-in person.
 *
 * A pocket device only has the token it was given at pairing, so that is tried
 * first. The result always carries a `userKey` so route handlers do not need to
 * know which kind of caller they got — only that it maps to one workspace.
 */
export async function requireCaller(requestOrReq) {
  const headers = requestOrReq?.headers || {};
  const deviceToken = bearerToken(headers);
  if (deviceToken) {
    const device = await authenticateDevice(deviceToken);
    if (device) {
      return {
        ok: true,
        kind: "device",
        userKey: device.userKey,
        device: { id: device.deviceId, name: device.name },
        identity: {
          kind: "device",
          name: device.name || "口袋设备",
          email: "",
          simulated: false,
          sub: `device:${device.deviceId}`,
          stage: "production",
        },
      };
    }
    // A bearer token that does not resolve is a failure, not a fallback to the
    // person path: falling through would turn a revoked device into a mystery.
    return {
      ok: false,
      status: 401,
      body: { detail: "unauthorized", reason: "bad_device_token" },
    };
  }

  const person = await requirePerson(requestOrReq);
  if (!person.ok) return person;
  return {
    ok: true,
    kind: "person",
    userKey: workspaceKey(person.identity),
    identity: person.identity,
  };
}
