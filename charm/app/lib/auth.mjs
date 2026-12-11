import { getIdentity } from "../cursor/identity.js";
import { authenticateDevice, bearerToken } from "./devices.mjs";
import { recordDeviceAuth } from "./metrics.mjs";
import { isOwnerToken, ownerIdentity, ownerWorkspaceKey } from "./owner.mjs";
import { workspaceKey } from "./workspace.mjs";
import { enterAs } from "./tenant-context.mjs";

/**
 * Whether the invented local viewer may stand in for a real person.
 *
 * The identity helper returns that viewer whenever neither CURSOR_APP_ID nor
 * VERCEL is set — which is true of every self-hosted deployment, not just a
 * laptop. Left alone, a public server would accept an unauthenticated request as
 * "Dev Viewer" and let it read and write that workspace. Measured on the
 * long-running server: `GET /v1/me` returned 200 and `PUT /v1/me/memory` wrote.
 *
 * So it is opt-in, and only the local preview opts in:
 *   - `CHARM_ALLOW_SIMULATED_IDENTITY=1` explicitly allows it (a dev box);
 *   - `NODE_ENV=production` always refuses it, even with the flag set.
 */
function simulatedIdentityAllowed() {
  if (process.env.NODE_ENV === "production") return false;
  return process.env.CHARM_ALLOW_SIMULATED_IDENTITY === "1";
}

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
    // A simulated viewer was never verified by anyone. Accepting it in a
    // deployment hands every anonymous caller the same workspace.
    if (identity.simulated && !simulatedIdentityAllowed()) {
      return {
        ok: false,
        status: 401,
        body: {
          detail: "unauthorized",
          reason: "simulated_identity_disabled",
          hint: "设备请用配对令牌；网页端需要 Cursor 登录",
        },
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
  const resolved = await resolveCaller(requestOrReq);
  // 解析出身份后，把上下文接到**当前这条异步链**上。
  //
  // 这是 RLS 真正生效的地方：之后所有 SQL 都自动带上这个 user_key，
  // 54 处手写的 `where user_key = ...` 从「唯一防线」变成「第二道」。
  //
  // 放在这里而不是每个路由里：路由有几十个，漏一个就没有上下文，那条链上的查询
  // 会看到 0 行——功能坏了但不报错。集中一处才不会漏。
  if (resolved.ok && resolved.userKey) enterAs(resolved.userKey);
  return resolved;
}

async function resolveCaller(requestOrReq) {
  const headers = requestOrReq?.headers || {};
  const presented = bearerToken(headers);

  // The installation's own token: used by a self-hosted box where no Cursor
  // sign-in exists. Checked before the device path because it is a person, and
  // before the identity helper because that helper has nothing to verify here.
  if (presented && isOwnerToken(presented)) {
    return {
      ok: true,
      kind: "person",
      owner: true,
      userKey: ownerWorkspaceKey(),
      identity: ownerIdentity(),
    };
  }

  const deviceToken = presented;
  if (deviceToken) {
    const device = await authenticateDevice(deviceToken);
    recordDeviceAuth(Boolean(device));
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
