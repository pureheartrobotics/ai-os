/**
 * An audit trail the user can actually read back.
 *
 * The approval table used to be the only record of a write, and resolved rows
 * were deleted after seven days — so "what did it do last month, and who agreed
 * to it" had no answer. This log is append-only and answered by query:
 *
 *   proposed        the model asked to write something
 *   auto_allowed    a standing grant covered it, so no approval was shown
 *   allowed/denied  the person decided
 *   applied         the write landed
 *   apply_failed    it was approved but the write itself failed
 *   grant_created   a standing or temporary permission was granted
 *   grant_revoked   and later withdrawn
 *
 * Retention is explicit: nothing is deleted unless the operator sets
 * CHARM_AUDIT_RETENTION_DAYS. Silently expiring the record of what happened is
 * the exact problem this table exists to fix.
 */
import { sql } from "./db.mjs";

const RETENTION_DAYS = Number(process.env.CHARM_AUDIT_RETENTION_DAYS || 0);

/** Append one event. Never throws: an audit failure must not break the action. */
export async function record(userKey, event, fields = {}) {
  try {
    await sql(
      `insert into charm_audit_log
         (user_key, event, connector, action, summary, decision, scope, detail)
       values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
      [
        userKey,
        String(event),
        fields.connector ? String(fields.connector) : null,
        fields.action ? String(fields.action) : null,
        fields.summary ? String(fields.summary).slice(0, 500) : null,
        fields.decision ? String(fields.decision) : null,
        fields.scope ? String(fields.scope) : null,
        JSON.stringify(fields.detail || {}),
      ]
    );
  } catch {
    // Losing an audit line is bad; failing the user's write because of it is worse.
  }
}

/** Delete entries older than the configured retention, if any. */
export async function prune() {
  if (!RETENTION_DAYS || RETENTION_DAYS <= 0) return 0;
  const rows = await sql(
    `delete from charm_audit_log
     where at < now() - ($1 || ' days')::interval
     returning id`,
    [String(RETENTION_DAYS)]
  );
  return rows.length;
}

/** Read the trail back, newest first. */
export async function list(userKey, { limit = 50, event, since, until } = {}) {
  const clauses = ["user_key = $1"];
  const params = [userKey];

  if (event) {
    params.push(String(event));
    clauses.push(`event = $${params.length}`);
  }
  if (since) {
    params.push(new Date(since).toISOString());
    clauses.push(`at >= $${params.length}::timestamptz`);
  }
  if (until) {
    params.push(new Date(until).toISOString());
    clauses.push(`at <= $${params.length}::timestamptz`);
  }
  params.push(Math.min(500, Math.max(1, Number(limit) || 50)));

  return sql(
    `select id, at, event, connector, action, summary, decision, scope, detail
     from charm_audit_log
     where ${clauses.join(" and ")}
     order by at desc, id desc
     limit $${params.length}`,
    params
  );
}

/** Totals per event, for a quick "what has it been doing" answer. */
export async function summarize(userKey, { since } = {}) {
  const params = [userKey];
  let windowClause = "";
  if (since) {
    params.push(new Date(since).toISOString());
    windowClause = "and at >= $2::timestamptz";
  }
  const rows = await sql(
    `select event, count(*)::int as n
     from charm_audit_log
     where user_key = $1 ${windowClause}
     group by event
     order by n desc`,
    params
  );
  const out = {};
  for (const row of rows) out[row.event] = Number(row.n);
  return out;
}
