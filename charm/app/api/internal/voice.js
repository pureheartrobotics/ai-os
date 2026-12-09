import { timingSafeEqual, createHash } from "node:crypto";

import {
  MAX_TEXT_CHARS,
  enqueueApprovals,
  getMemory,
  listPendingApprovals,
  resolveApproval,
  takeTurn,
  takeWrite,
} from "../../lib/agent.mjs";
import { readJsonBody, sendJson } from "../../lib/vercel.mjs";

const INTERNAL_TOKEN = (process.env.CHARM_INTERNAL_TOKEN || "").trim();

function digest(value) {
  return createHash("sha256").update(String(value)).digest();
}

function authorized(req) {
  if (!INTERNAL_TOKEN) return false;
  const got = req.headers["x-charm-internal"];
  const supplied = Array.isArray(got) ? got[0] : got;
  if (typeof supplied !== "string" || !supplied) return false;
  // Constant-time: compare fixed-length digests.
  return timingSafeEqual(digest(supplied), digest(INTERNAL_TOKEN));
}

function requireUserKey(value) {
  const key = String(value || "");
  if (!/^[a-z0-9_]{3,80}$/.test(key)) {
    const err = new Error("invalid user_key");
    err.status = 400;
    throw err;
  }
  return key;
}

/**
 * Service endpoint for the voice gateway (long-lived WebSocket server).
 * Not reachable without CHARM_INTERNAL_TOKEN, and never from the browser.
 */
export default async function handler(req, res) {
  if (!INTERNAL_TOKEN) {
    sendJson(res, 503, { detail: "internal api disabled" });
    return;
  }
  if (!authorized(req)) {
    sendJson(res, 401, { detail: "unauthorized" });
    return;
  }
  try {
    const url = new URL(req.url || "/", "http://local");
    const action = url.searchParams.get("action") || "";

    if (req.method === "GET" && action === "context") {
      const userKey = requireUserKey(url.searchParams.get("user_key"));
      sendJson(res, 200, await getMemory(userKey));
      return;
    }

    if (req.method === "POST") {
      const body = await readJsonBody(req, 16 * 1024);

      if (action === "usage") {
        const userKey = requireUserKey(body.user_key);
        const kind = body.kind === "write" ? "write" : "turn";
        const allowed = kind === "write" ? await takeWrite(userKey) : await takeTurn(userKey);
        sendJson(res, allowed ? 200 : 429, { allowed });
        return;
      }

      if (action === "actions") {
        const userKey = requireUserKey(body.user_key);
        const actions = Array.isArray(body.actions) ? body.actions.slice(0, 5) : [];
        const ids = await enqueueApprovals(userKey, actions);
        sendJson(res, 200, { pending_approvals: ids });
        return;
      }

      if (action === "resolve_approval") {
        const userKey = requireUserKey(body.user_key);
        const result = await resolveApproval(userKey, String(body.id || ""), Boolean(body.allow));
        sendJson(res, 200, result);
        return;
      }

      if (action === "pending") {
        const userKey = requireUserKey(body.user_key);
        sendJson(res, 200, { pending: await listPendingApprovals(userKey) });
        return;
      }
    }

    sendJson(res, 404, { detail: "unknown internal action" });
  } catch (e) {
    sendJson(res, e.status || 502, { detail: String(e.message || e) });
  }
}

export const maxTextChars = MAX_TEXT_CHARS;
