import { timingSafeEqual, createHash } from "node:crypto";

import {
  clarificationLine,
  enqueueApprovals,
  getTurnContext,
  listPendingApprovals,
  resolveApproval,
  takeTurn,
  takeWrite,
  untimedReminderRequests,
} from "../../lib/agent.mjs";
import { readJsonBody, sendJson } from "../../lib/vercel.mjs";
import { authenticateDevice } from "../../lib/devices.mjs";
import { cancelReminder, completeReminder } from "../../lib/reminders.mjs";
import {
  briefForAnnouncement,
  claimAnnouncementsForSpeech,
  readyBriefsSince,
  scanAndEnqueue,
} from "../../lib/reminder-scan.mjs";
import { metricsSnapshot } from "../../lib/metrics.mjs";
import * as audit from "../../lib/audit.mjs";
import { listGrants, revoke } from "../../lib/grants.mjs";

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

    if (req.method === "GET" && action === "metrics") {
      // Aggregates only: counts and duration buckets, no user keys or content.
      // Behind the internal token like everything else, so a log scraper or the
      // operator can read it but a visitor cannot.
      sendJson(res, 200, metricsSnapshot());
      return;
    }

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
        // A reminder with no usable time is not queued: the caller must ask the
        // user, so it is reported back rather than silently dropped. The sentence
        // is built here so the voice gateway and the web shell say the same thing.
        const clarification = untimedReminderRequests(actions);
        // Re-read this turn's inputs so a standing grant cannot auto-write after
        // calendar / mail / suspicious memory already entered the prompt.
        const ctx = await getTurnContext(userKey, String(body.query || body.q || ""));
        const ids = await enqueueApprovals(userKey, actions, {
          sessionId: body.session_id || null,
          tainted: Boolean(ctx.tainted),
        });
        sendJson(res, 200, {
          pending_approvals: ids,
          clarification_needed: clarification,
          clarification_text: clarification.length ? clarificationLine(clarification) : "",
          tainted: Boolean(ctx.tainted),
        });
        return;
      }

      if (action === "resolve_approval") {
        const userKey = requireUserKey(body.user_key);
        const result = await resolveApproval(userKey, String(body.id || ""), Boolean(body.allow), {
          scope: body.scope || "once",
          sessionId: body.session_id || null,
        });
        sendJson(res, 200, result);
        return;
      }

      if (action === "audit") {
        // Read the trail back: "what did it do, and who agreed to it".
        const userKey = requireUserKey(body.user_key);
        const entries = await audit.list(userKey, {
          limit: body.limit,
          event: body.event,
          since: body.since,
          until: body.until,
        });
        // Counts travel with the entries so a caller can answer "how much of
        // this happened" without paging the whole trail.
        const counts = await audit.summarize(userKey, { since: body.since });
        sendJson(res, 200, { entries, counts });
        return;
      }

      if (action === "grants") {
        const userKey = requireUserKey(body.user_key);
        sendJson(res, 200, { grants: await listGrants(userKey) });
        return;
      }

      if (action === "revoke_grant") {
        const userKey = requireUserKey(body.user_key);
        const revoked = await revoke(userKey, String(body.id || ""));
        if (!revoked) {
          sendJson(res, 404, { detail: "grant not found" });
          return;
        }
        await audit.record(userKey, "grant_revoked", {
          connector: revoked.connector,
          action: revoked.action,
          scope: revoked.scope,
          decision: "revoked",
          detail: { grantId: revoked.id },
        });
        sendJson(res, 200, { ok: true, revoked });
        return;
      }

      if (action === "device_auth") {
        // The gateway cannot verify a Cursor identity, so it forwards the token a
        // device was given at pairing. Only a hash is stored, so this is the one
        // place the plain token is ever seen.
        const device = await authenticateDevice(String(body.token || ""));
        if (!device) {
          sendJson(res, 401, { detail: "unknown device" });
          return;
        }
        sendJson(res, 200, {
          user_key: device.userKey,
          device_id: device.deviceId,
          name: device.name,
        });
        return;
      }

      if (action === "pending") {
        const userKey = requireUserKey(body.user_key);
        sendJson(res, 200, { pending: await listPendingApprovals(userKey) });
        return;
      }

      if (action === "ready_briefs") {
        // Enrichment for a device that has only a speaker: the reminder itself was
        // already spoken, and this is the candidate list that finished later. The
        // gateway tracks what it has already said, so this is a plain query, not a
        // claim — losing a response only delays the detail, never repeats it.
        const userKey = requireUserKey(body.user_key);
        const sinceMs = Number(body.since_ms) > 0 ? Number(body.since_ms) : undefined;
        sendJson(res, 200, {
          briefs: await readyBriefsSince(userKey, sinceMs ? { sinceMs } : {}),
        });
        return;
      }

      if (action === "reminder_brief") {
        // The gateway has already spoken the reminder and asks for its candidate
        // list separately. Kept out of the claim call on purpose: the brief is a
        // web lookup that can take tens of seconds, and the reminder must not
        // wait for it — a late reminder is worse than a plain one.
        const userKey = requireUserKey(body.user_key);
        const announcementId = String(body.announcement_id || "");
        if (!/^ann_[a-z0-9]{6,40}$/.test(announcementId)) {
          sendJson(res, 400, { detail: "invalid announcement id" });
          return;
        }
        sendJson(res, 200, await briefForAnnouncement(userKey, announcementId));
        return;
      }

      if (action === "claim_reminders") {
        // Claimed from the announcement outbox, not straight from the reminders
        // table: the scheduler may already have taken it, and both paths must
        // agree on who spoke it. Either way the claim is a compare-and-swap, so
        // two gateways cannot both announce the same reminder.
        const userKey = requireUserKey(body.user_key);
        const due = await claimAnnouncementsForSpeech(userKey);
        sendJson(res, 200, { due });
        return;
      }

      if (action === "scan_reminders") {
        // Called by a scheduled process. Same claim path the gateway uses, so
        // there is one implementation of "who gets this reminder".
        const result = await scanAndEnqueue();
        sendJson(res, 200, {
          users: result.users,
          queued: result.queued.length,
        });
        return;
      }

      if (action === "complete_reminder") {
        // Closes the loop: the gateway asks "做完了吗" and marks it done here.
        // Only an already-announced one-off reminder can be completed, so a
        // stray "好了" cannot retire a future reminder or end a repeating one.
        const userKey = requireUserKey(body.user_key);
        const id = String(body.id || "");
        if (!/^rem_[a-f0-9]{10}$/.test(id)) {
          sendJson(res, 400, { detail: "invalid reminder id" });
          return;
        }
        const completed = await completeReminder(userKey, id);
        sendJson(res, 200, { ok: true, completed });
        return;
      }

      if (action === "cancel_reminder") {
        // "别再提醒我了" ends the series, unlike "做完了" which only settles
        // one occurrence.
        const userKey = requireUserKey(body.user_key);
        const id = String(body.id || "");
        if (!/^rem_[a-f0-9]{10}$/.test(id)) {
          sendJson(res, 400, { detail: "invalid reminder id" });
          return;
        }
        const cancelled = await cancelReminder(userKey, id);
        sendJson(res, 200, { ok: true, cancelled });
        return;
      }
    }

    sendJson(res, 404, { detail: "unknown internal action" });
  } catch (e) {
    sendJson(res, e.status || 502, { detail: String(e.message || e) });
  }
}
