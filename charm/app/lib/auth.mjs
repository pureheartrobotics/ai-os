import { getIdentity } from "../cursor/identity.js";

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
