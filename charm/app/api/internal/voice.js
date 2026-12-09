import { timingSafeEqual, createHash } from "node:crypto";

import {
  enqueueApprovals,
  getTurnContext,
  listPendingApprovals,
  resolveApproval,
  takeTurn,
  takeWrite,
} from "../../lib/agent.mjs";
import { readJsonBody, sendJson } from "../../lib/vercel.mjs";
import { claimDueReminders } from "../../lib/reminders.mjs";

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
      // `q` is what the user just said, so we only send the memory that matters
      // for this turn; without it, the stable core block.
      const userKey = requireUserKey(url.searchParams.get("user_key"));
      const query = url.searchParams.get("q") || "";
      sendJson(res, 200, await getTurnContext(userKey, query));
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

      if (action === "claim_reminders") {
        // Called by the voice gateway on a timer. Claiming is atomic, so a
        // reminder is spoken once even with several gateways connected.
        const userKey = requireUserKey(body.user_key);
        const due = await claimDueReminders(userKey);
        sendJson(res, 200, { due });
        return;
      }
    }

    sendJson(res, 404, { detail: "unknown internal action" });
  } catch (e) {
    sendJson(res, e.status || 502, { detail: String(e.message || e) });
  }
}
