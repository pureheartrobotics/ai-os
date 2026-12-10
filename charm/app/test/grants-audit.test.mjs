/**
 * Authorization granularity and the audit trail.
 *
 * Two things are being proven here:
 *   1. A remembered decision only covers what it says it covers — one connector
 *      and one action — and it stops applying when it should.
 *   2. Every decision and outcome can be read back afterwards, including the
 *      ones that failed after being approved.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const dir = await mkdtemp(path.join(tmpdir(), "charm-grants-"));
process.env.CHARM_PGLITE_DIR = dir;

const { sql } = await import("../lib/db.mjs");
const audit = await import("../lib/audit.mjs");
const { findGrant, grant, listGrants, pruneExpired, revoke, isValidScope } = await import(
  "../lib/grants.mjs"
);
const { enqueueApprovals, resolveApproval, listPendingApprovals } = await import("../lib/agent.mjs");

const KEY = "prod_grant_test";

before(async () => {
  await sql(
    `insert into charm_profile (user_key, profile, memory) values ($1, $2, $3)
     on conflict (user_key) do nothing`,
    [KEY, "# P", "# M"]
  );
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function reset() {
  await sql("delete from charm_approvals where user_key = $1", [KEY]);
  await sql("delete from charm_approval_grants where user_key = $1", [KEY]);
  await sql("delete from charm_audit_log where user_key = $1", [KEY]);
  await sql("delete from charm_reminders where user_key = $1", [KEY]);
}

test("only the three scopes are accepted", () => {
  assert.equal(isValidScope("once"), true);
  assert.equal(isValidScope("session"), true);
  assert.equal(isValidScope("always"), true);
  for (const bad of ["", "forever", "all", undefined]) {
    assert.equal(isValidScope(bad), false, String(bad));
  }
});

test("a once decision leaves nothing behind", async () => {
  await reset();
  const created = await grant(KEY, { connector: "notes", action: "write", scope: "once" });
  assert.equal(created.ok, false);
  assert.equal(await findGrant(KEY, { connector: "notes", action: "write" }), null);
});

test("an always grant covers that connector and action only", async () => {
  await reset();
  await grant(KEY, { connector: "reminders", action: "add", scope: "always" });

  assert.ok(await findGrant(KEY, { connector: "reminders", action: "add" }));
  // A different action on the same connector is not covered.
  assert.equal(await findGrant(KEY, { connector: "reminders", action: "schedule" }), null);
  // Nor is the same action on a different connector.
  assert.equal(await findGrant(KEY, { connector: "notes", action: "add" }), null);
});

test("a session grant needs a session and does not leak to another one", async () => {
  await reset();
  const missing = await grant(KEY, { connector: "notes", action: "write", scope: "session" });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, "missing-session");

  await grant(KEY, { connector: "notes", action: "write", scope: "session", sessionId: "s1" });
  assert.ok(await findGrant(KEY, { connector: "notes", action: "write", sessionId: "s1" }));
  // A later conversation must ask again.
  assert.equal(await findGrant(KEY, { connector: "notes", action: "write", sessionId: "s2" }), null);
});

test("a session grant expires even inside its own conversation", async () => {
  await reset();
  const now = new Date("2026-12-09T02:00:00Z");
  await grant(KEY, {
    connector: "notes",
    action: "write",
    scope: "session",
    sessionId: "s1",
    now,
  });

  const later = new Date(now.getTime() + 13 * 60 * 60 * 1000);
  assert.equal(
    await findGrant(KEY, { connector: "notes", action: "write", sessionId: "s1", now: later }),
    null,
    "a session grant must not outlive its window"
  );
});

test("a revoked grant stops applying immediately", async () => {
  await reset();
  const created = await grant(KEY, { connector: "memory", action: "append", scope: "always" });
  assert.ok(created.ok);
  assert.ok(await findGrant(KEY, { connector: "memory", action: "append" }));

  const revoked = await revoke(KEY, created.id);
  assert.equal(revoked.id, created.id);
  assert.equal(await findGrant(KEY, { connector: "memory", action: "append" }), null);

  // Revoking twice is not silently "fine": the second call finds nothing.
  assert.equal(await revoke(KEY, created.id), null);
});

test("grants belong to one user", async () => {
  await reset();
  await grant(KEY, { connector: "notes", action: "write", scope: "always" });
  assert.equal(await findGrant("prod_someone_else", { connector: "notes", action: "write" }), null);
});

test("re-granting replaces rather than stacks", async () => {
  await reset();
  await grant(KEY, { connector: "notes", action: "write", scope: "always" });
  await grant(KEY, { connector: "notes", action: "write", scope: "always" });
  const live = await listGrants(KEY);
  const matching = live.filter((g) => g.connector === "notes" && g.action === "write");
  assert.equal(matching.length, 1, "two live grants for one action would be confusing to revoke");
});

test("a covering grant applies the write without an approval", async () => {
  await reset();
  await grant(KEY, { connector: "reminders", action: "add", scope: "always" });

  const pending = await enqueueApprovals(KEY, [
    { name: "reminders_add", payload: { text: "吃药", when: "每天八点" }, summary: "提醒：吃药" },
  ]);

  assert.deepEqual(pending, [], "no approval should be queued");
  const rows = await sql("select text from charm_reminders where user_key = $1", [KEY]);
  assert.ok(rows.some((r) => r.text === "吃药"), "the write must actually happen");

  const trail = await audit.list(KEY);
  assert.ok(trail.some((e) => e.event === "auto_allowed"), "the shortcut must be recorded");
  assert.ok(trail.some((e) => e.event === "applied"));
});

test("a tainted turn holds a standing grant and still asks", async () => {
  await reset();
  await grant(KEY, { connector: "reminders", action: "add", scope: "always" });

  const pending = await enqueueApprovals(
    KEY,
    [
      {
        name: "reminders_add",
        payload: { text: "喝水", when: "每天九点" },
        summary: "提醒：喝水",
      },
    ],
    { tainted: true }
  );

  assert.equal(pending.length, 1, "tainted turns must not auto-write");
  const rows = await sql("select text from charm_reminders where user_key = $1", [KEY]);
  assert.equal(
    rows.some((r) => r.text === "喝水"),
    false,
    "the write must stay pending"
  );

  const trail = await audit.list(KEY);
  assert.ok(trail.some((e) => e.event === "grant_held"));
  assert.ok(trail.some((e) => e.event === "proposed"));
  assert.equal(
    trail.some((e) => e.event === "auto_allowed"),
    false,
    "a tainted grant shortcut must never look like auto_allowed"
  );
});

test("without a grant the write still waits for a decision", async () => {
  await reset();
  const pending = await enqueueApprovals(KEY, [
    { name: "notes_write", payload: { title: "t", body: "b" }, summary: "写笔记：t" },
  ]);
  assert.equal(pending.length, 1);
  assert.equal((await listPendingApprovals(KEY)).length, 1);
  // Nothing was written yet.
  const notes = await sql("select title from charm_notes where user_key = $1", [KEY]);
  assert.equal(notes.length, 0);
});

test("approving with 'always' remembers the decision and shows in the trail", async () => {
  await reset();
  const [id] = await enqueueApprovals(KEY, [
    { name: "memory_append", payload: { line: "喜欢美式" }, summary: "写入记忆：喜欢美式" },
  ]);

  const result = await resolveApproval(KEY, id, true, { scope: "always" });
  assert.equal(result.applied.ok, true);

  // The next one skips the prompt.
  const next = await enqueueApprovals(KEY, [
    { name: "memory_append", payload: { line: "也喜欢拿铁" }, summary: "写入记忆：也喜欢拿铁" },
  ]);
  assert.deepEqual(next, []);

  const trail = await audit.list(KEY);
  const events = trail.map((e) => e.event);
  assert.ok(events.includes("proposed"));
  assert.ok(events.includes("allowed"));
  assert.ok(events.includes("grant_created"));
  assert.ok(events.includes("applied"));
});

test("denying is recorded and grants nothing", async () => {
  await reset();
  const [id] = await enqueueApprovals(KEY, [
    { name: "notes_write", payload: { title: "t", body: "b" }, summary: "写笔记：t" },
  ]);
  const result = await resolveApproval(KEY, id, false, { scope: "always" });
  assert.equal(result.applied, null);

  const trail = await audit.list(KEY);
  assert.ok(trail.some((e) => e.event === "denied"));
  assert.equal(
    trail.some((e) => e.event === "grant_created"),
    false,
    "a denial must never create a standing permission"
  );
  assert.equal(await findGrant(KEY, { connector: "notes", action: "write" }), null);
});

test("an approved write that then fails is recorded as a failure", async () => {
  await reset();
  // An unknown target applies "ok: false", standing in for any failed write.
  const [id] = await enqueueApprovals(KEY, [
    { name: "notes_write", payload: { title: "t", body: "b" }, summary: "写笔记：t" },
  ]);
  // Corrupt the row so the handler cannot match it.
  await sql("update charm_approvals set connector = 'nope' where id = $2 and user_key = $1", [
    KEY,
    id,
  ]);

  const result = await resolveApproval(KEY, id, true);
  assert.equal(result.applied.ok, false);

  const trail = await audit.list(KEY);
  assert.ok(
    trail.some((e) => e.event === "apply_failed"),
    "a failed write must not look like a success"
  );
});

test("the trail can be filtered and summarised", async () => {
  await reset();
  await audit.record(KEY, "proposed", { connector: "notes", action: "write", summary: "a" });
  await audit.record(KEY, "denied", { connector: "notes", action: "write", summary: "a" });

  const denied = await audit.list(KEY, { event: "denied" });
  assert.equal(denied.length, 1);
  assert.equal(denied[0].event, "denied");

  const counts = await audit.summarize(KEY);
  assert.equal(counts.proposed, 1);
  assert.equal(counts.denied, 1);

  const limited = await audit.list(KEY, { limit: 1 });
  assert.equal(limited.length, 1);
  assert.equal(limited[0].event, "denied", "newest first");
});

test("an audit failure never breaks the caller", async () => {
  // A bad user key makes the insert fail; record() must swallow it.
  await assert.doesNotReject(async () => {
    await audit.record(null, "proposed", { connector: "x", action: "y" });
  });
});

test("expired grants are pruned and stop counting", async () => {
  await reset();
  const past = new Date(Date.now() - 24 * 60 * 60 * 1000);
  await grant(KEY, {
    connector: "notes",
    action: "write",
    scope: "session",
    sessionId: "old",
    now: past,
  });
  await pruneExpired();
  assert.equal(await findGrant(KEY, { connector: "notes", action: "write", sessionId: "old" }), null);
});
