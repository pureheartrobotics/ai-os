/**
 * Authorization granularity.
 *
 * One-off approval is the wrong shape for a reminder you set every day: you end
 * up clicking "allow" on the same action forever. So a decision can be remembered
 * in three ways:
 *
 *   once     this action only (the default, and the only option before)
 *   session  this connector+action for the rest of a conversation window
 *   always   this connector+action until explicitly revoked
 *
 * Scopes are bounded in ways that matter:
 *   - a grant is scoped to one connector *and* action, never to everything;
 *   - `session` carries an id and an expiry, so it cannot leak into a later
 *     conversation or outlive the day;
 *   - grants are per user; nothing here is global;
 *   - revoking is a first-class operation, and every change is audited.
 */
import { randomBytes } from "node:crypto";
import { sql } from "./db.mjs";

/** A "session" grant lasts at most this long, even within one conversation. */
const SESSION_MAX_MS = 12 * 60 * 60 * 1000;

export const SCOPES = ["once", "session", "always"];

export function isValidScope(scope) {
  return SCOPES.includes(String(scope || ""));
}

/**
 * Create or refresh a grant.
 * @returns {{ ok: boolean, id?: string, reason?: string }}
 */
export async function grant(userKey, { connector, action, scope, sessionId = null, now = new Date() }) {
  if (!isValidScope(scope) || scope === "once") {
    return { ok: false, reason: "invalid-scope" };
  }
  if (!connector || !action) return { ok: false, reason: "missing-target" };
  if (scope === "session" && !sessionId) {
    return { ok: false, reason: "missing-session" };
  }

  const id = `grt_${randomBytes(6).toString("hex")}`;
  const expiresAt =
    scope === "session" ? new Date(now.getTime() + SESSION_MAX_MS).toISOString() : null;

  // One live grant per (user, connector, action, session): replace rather than
  // accumulate, so revoking the visible one really does revoke the permission.
  await sql(
    `delete from charm_approval_grants
     where user_key = $1 and connector = $2 and action = $3
       and revoked_at is null
       and coalesce(session_id, '') = coalesce($4, '')`,
    [userKey, connector, action, sessionId]
  );

  await sql(
    `insert into charm_approval_grants
       (id, user_key, connector, action, scope, session_id, expires_at)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [id, userKey, connector, action, scope, sessionId, expiresAt]
  );
  return { ok: true, id, scope, expiresAt };
}

/** Does a live grant cover this action right now? */
export async function findGrant(userKey, { connector, action, sessionId = null, now = new Date() }) {
  if (!connector || !action) return null;
  const rows = await sql(
    `select id, scope, session_id as "sessionId", expires_at as "expiresAt"
     from charm_approval_grants
     where user_key = $1 and connector = $2 and action = $3 and revoked_at is null
       and (expires_at is null or expires_at > $4::timestamptz)
       and (scope = 'always' or coalesce(session_id, '') = coalesce($5, ''))
     order by case when scope = 'always' then 0 else 1 end, created_at desc
     limit 1`,
    [userKey, connector, action, now.toISOString(), sessionId]
  );
  return rows[0] || null;
}

export async function revoke(userKey, grantId) {
  if (!/^grt_[a-f0-9]{12}$/.test(String(grantId || ""))) {
    const err = new Error("invalid grant id");
    err.status = 400;
    throw err;
  }
  const rows = await sql(
    `update charm_approval_grants set revoked_at = now()
     where id = $2 and user_key = $1 and revoked_at is null
     returning id, connector, action, scope`,
    [userKey, grantId]
  );
  return rows[0] || null;
}

/** Live grants, for the settings view. */
export async function listGrants(userKey, { now = new Date() } = {}) {
  return sql(
    `select id, connector, action, scope, session_id as "sessionId",
            created_at as "createdAt", expires_at as "expiresAt"
     from charm_approval_grants
     where user_key = $1 and revoked_at is null
       and (expires_at is null or expires_at > $2::timestamptz)
     order by created_at desc
     limit 100`,
    [userKey, now.toISOString()]
  );
}

/** Housekeeping: drop grants that have expired. */
export async function pruneExpired({ now = new Date() } = {}) {
  await sql(
    `delete from charm_approval_grants
     where expires_at is not null and expires_at <= $1::timestamptz`,
    [now.toISOString()]
  );
}
