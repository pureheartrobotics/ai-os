/**
 * The owner token that makes a self-hosted box usable at all.
 *
 * Without it there is a deadlock: pairing requires a signed-in person, a
 * self-hosted box has no Cursor sign-in, so no one can mint the first pairing
 * code and no device can ever be paired. The token is the installation's own
 * credential, so the tests care most about what it must NOT do.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

const TOKEN = "owner-token-for-tests-0123456789abcdef";

process.env.CHARM_OWNER_TOKEN = TOKEN;

const { isOwnerToken, ownerIdentity, ownerTokenConfigured, ownerWorkspaceKey } = await import(
  "../lib/owner.mjs"
);

test("a configured owner token is recognised, and only that token", () => {
  assert.equal(ownerTokenConfigured(), true);
  assert.equal(isOwnerToken(TOKEN), true);

  // Anything else must fail: a prefix, a suffix, a neighbour, an empty string.
  assert.equal(isOwnerToken(TOKEN.slice(0, -1)), false);
  assert.equal(isOwnerToken(`${TOKEN}x`), false);
  assert.equal(isOwnerToken(""), false);
  assert.equal(isOwnerToken(null), false);
  assert.equal(isOwnerToken(undefined), false);
  assert.equal(isOwnerToken(12345), false);
});

test("the workspace is stable for a token and does not contain it", () => {
  const a = ownerWorkspaceKey();
  const b = ownerWorkspaceKey();
  assert.equal(a, b, "the same token must map to the same workspace");
  assert.match(a, /^owner_[a-f0-9]{32}$/);
  assert.ok(!a.includes(TOKEN), "the workspace key must not embed the token");
});

test("the owner identity looks like a person, not a device or a simulation", () => {
  const identity = ownerIdentity();
  assert.equal(identity.kind, "person");
  assert.equal(identity.simulated, false, "a simulation would lose the guard's meaning");
  assert.equal(identity.owner, true);
  assert.ok(!identity.sub.includes(TOKEN), "the subject must not carry the secret");
});

test("a short token is treated as unconfigured rather than accepted", async () => {
  // Reload with a deliberately weak token: an 8-character secret is guessable.
  process.env.CHARM_OWNER_TOKEN = "short";
  const fresh = await import(`../lib/owner.mjs?weak=${Date.now()}`);
  assert.equal(fresh.ownerTokenConfigured(), false);
  assert.equal(fresh.isOwnerToken("short"), false, "a weak token must not authenticate");
  process.env.CHARM_OWNER_TOKEN = TOKEN;
});

test("with no token configured nothing authenticates", async () => {
  const saved = process.env.CHARM_OWNER_TOKEN;
  delete process.env.CHARM_OWNER_TOKEN;
  const fresh = await import(`../lib/owner.mjs?none=${Date.now()}`);
  assert.equal(fresh.ownerTokenConfigured(), false);
  assert.equal(fresh.isOwnerToken(""), false);
  assert.equal(fresh.isOwnerToken("anything-at-all-long-enough"), false);
  process.env.CHARM_OWNER_TOKEN = saved;
});

test("requireCaller maps the owner token to the owner workspace", async () => {
  const { requireCaller } = await import("../lib/auth.mjs");
  const req = { headers: { authorization: `Bearer ${TOKEN}` } };
  const result = await requireCaller(req);

  assert.equal(result.ok, true);
  assert.equal(result.kind, "person");
  assert.equal(result.owner, true);
  assert.equal(result.userKey, ownerWorkspaceKey(), "must resolve to the owner workspace");
});

test("a wrong bearer token does not fall through to any person path", async () => {
  const { requireCaller } = await import("../lib/auth.mjs");
  const req = { headers: { authorization: "Bearer not-the-owner-token-but-long" } };
  const result = await requireCaller(req);

  assert.equal(result.ok, false);
  assert.equal(result.status, 401);
  assert.equal(
    result.body.reason,
    "bad_device_token",
    "an unknown bearer must be refused, never treated as a person"
  );
});

test("with no bearer and no identity, the request is refused", async () => {
  const { requireCaller } = await import("../lib/auth.mjs");
  const result = await requireCaller({ headers: {} });
  assert.equal(result.ok, false);
  assert.equal(result.status, 401);
});
