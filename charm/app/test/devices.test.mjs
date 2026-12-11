/**
 * Device pairing and device tokens.
 *
 * The property that matters: a token names exactly one workspace, only its hash
 * is stored, a code works once, and revoking one device does not touch another.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const dir = await mkdtemp(path.join(tmpdir(), "charm-devices-"));
process.env.CHARM_PGLITE_DIR = dir;

const { sql } = await import("../lib/db.mjs");
const {
  authenticateDevice,
  claimPairingCode,
  createPairingCode,
  listDevices,
  ownerVia,
  revokeDevice,
} = await import("../lib/devices.mjs");

const ALICE = "prod_alice_devices";
const BOB = "prod_bob_devices";

after(async () => {
  await sql("delete from charm_devices where user_key in ($1, $2)", [ALICE, BOB]);
  await sql("delete from charm_pairing_codes where user_key in ($1, $2)", [ALICE, BOB]);
  await rm(dir, { recursive: true, force: true });
});

test("a code pairs one device and resolves to its owner", async () => {
  const issued = await createPairingCode(ALICE);
  assert.match(issued.code, /^[2-9A-HJ-NP-Z]{8}$/, "no ambiguous characters");

  const claimed = await claimPairingCode(issued.code, { name: "挂件" });
  assert.equal(claimed.ok, true);
  assert.equal(claimed.user_key, ALICE);
  assert.ok(claimed.token.length >= 32);

  const device = await authenticateDevice(claimed.token);
  assert.equal(device.userKey, ALICE);
  assert.equal(device.name, "挂件");
});

test("only the token hash is stored", async () => {
  const issued = await createPairingCode(ALICE);
  const claimed = await claimPairingCode(issued.code, { name: "hash-check" });

  const rows = await sql(
    "select token_hash from charm_devices where id = $1",
    [claimed.device.id]
  );
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0].token_hash, claimed.token, "the plain token must not be stored");
  assert.match(rows[0].token_hash, /^[a-f0-9]{64}$/);
});

test("a code works once", async () => {
  const issued = await createPairingCode(ALICE);
  const first = await claimPairingCode(issued.code);
  assert.equal(first.ok, true);

  const again = await claimPairingCode(issued.code);
  assert.equal(again.ok, false, "replaying a code must fail");
  assert.equal(again.reason, "invalid-code");
});

test("a new code replaces the previous one", async () => {
  const first = await createPairingCode(ALICE);
  const second = await createPairingCode(ALICE);

  assert.equal((await claimPairingCode(first.code)).ok, false, "the old code is dead");
  assert.equal((await claimPairingCode(second.code)).ok, true);
});

test("a wrong code and an expired code answer identically", async () => {
  const issued = await createPairingCode(ALICE);
  const wrong = await claimPairingCode("ZZZZZZZZ");
  assert.equal(wrong.reason, "invalid-code");

  // Age the live code past its window.
  await sql(
    "update charm_pairing_codes set expires_at = now() - interval '1 minute' where user_key = $1",
    [ALICE]
  );
  const expired = await claimPairingCode(issued.code);
  assert.equal(expired.ok, false);
  assert.equal(expired.reason, "invalid-code", "expiry must not be distinguishable");
});

test("revoking one device leaves the others working", async () => {
  const a = await claimPairingCode((await createPairingCode(ALICE)).code, { name: "A" });
  const b = await claimPairingCode((await createPairingCode(ALICE)).code, { name: "B" });

  assert.equal(await revokeDevice(ALICE, a.device.id), true);
  assert.equal(await authenticateDevice(a.token), null, "revoked token must stop working");
  assert.ok(await authenticateDevice(b.token), "the sibling device is unaffected");
});

test("one person cannot revoke another person's device", async () => {
  const mine = await claimPairingCode((await createPairingCode(ALICE)).code, { name: "mine" });
  const revoked = await revokeDevice(BOB, mine.device.id);
  assert.equal(revoked, false);
  assert.ok(await authenticateDevice(mine.token), "the device still works");
});

test("device lists are scoped to their owner", async () => {
  const aliceList = await listDevices(ALICE);
  const bobList = await listDevices(BOB);
  assert.ok(aliceList.length > 0);
  assert.equal(bobList.length, 0, "another person's list stays empty");
  assert.ok(
    aliceList.every((d) => /^dev_[a-f0-9]{12}$/.test(d.id)),
    "ids use the documented shape"
  );
  assert.ok(
    aliceList.every((d) => !("token_hash" in d)),
    "a listing must never carry the token hash"
  );
});

test("attempts from one address are capped", async () => {
  const before = await claimPairingCode("AAAAAAAA", { ip: "203.0.113.7" });
  assert.equal(before.reason, "invalid-code");

  let limited = null;
  for (let i = 0; i < 12; i++) {
    const result = await claimPairingCode("BBBBBBBB", { ip: "203.0.113.7" });
    if (result.reason === "too-many-attempts") {
      limited = result;
      break;
    }
  }
  assert.ok(limited, "repeated wrong codes must eventually be refused");
  assert.equal(limited.status, 429);
});

test("an expired token stops resolving", async () => {
  const claimed = await claimPairingCode((await createPairingCode(ALICE)).code, { name: "old" });
  await sql(
    "update charm_devices set expires_at = now() - interval '1 day' where id = $1",
    [claimed.device.id]
  );
  assert.equal(await authenticateDevice(claimed.token), null);
});

test("a token that was never issued resolves to nothing", async () => {
  assert.equal(await authenticateDevice("not-a-real-token-but-long-enough"), null);
  assert.equal(await authenticateDevice(""), null);
});

test("ownerVia does not permanently cache 42883 after rls.sql is applied", async () => {
  let rlsApplied = false;
  let fallbackCalls = 0;
  let fnCalls = 0;
  const fakeQuery = async (text) => {
    if (text.startsWith("select charm_device_owner")) {
      fnCalls += 1;
      if (!rlsApplied) {
        const err = new Error("function charm_device_owner(text) does not exist");
        err.code = "42883";
        throw err;
      }
      return [{ user_key: "alice_from_fn" }];
    }
    fallbackCalls += 1;
    return [{ user_key: "alice_from_fallback" }];
  };

  // Before rls.sql: falls back cleanly.
  const before = await ownerVia("charm_device_owner", "abc", "select fallback", ["abc"], {
    query: fakeQuery,
  });
  assert.equal(before, "alice_from_fallback");
  assert.equal(fallbackCalls, 1);

  // After rls.sql: next call must immediately use the BYPASSRLS function without restart.
  rlsApplied = true;
  const after = await ownerVia("charm_device_owner", "abc", "select fallback", ["abc"], {
    query: fakeQuery,
  });
  assert.equal(after, "alice_from_fn");
  assert.equal(fnCalls, 2);
  assert.equal(fallbackCalls, 1);
});

test("ownerVia rethrows non-42883 errors instead of silently degrading", async () => {
  const denied = async () => {
    const err = new Error("permission denied for table charm_devices");
    err.code = "42501";
    throw err;
  };
  await assert.rejects(
    () => ownerVia("charm_device_owner", "abc", "select fallback", ["abc"], { query: denied }),
    /permission denied/
  );
});
