import assert from "node:assert/strict";
import { test } from "node:test";
import { checkEnv, runPreflight } from "../src/preflight.mjs";

const GOOD = {
  DEEPSEEK_API_KEY: "sk-0123456789abcdef",
  CHARM_API_BASE: "https://charm.example.com",
  CHARM_INTERNAL_TOKEN: "0123456789abcdef",
  CHARM_DEVICE_TOKEN: "device-token-123",
  CHARM_DEFAULT_USER_KEY: "prod_abc123",
};

test("a complete configuration passes", () => {
  const result = checkEnv(GOOD);
  assert.equal(result.ok, true, result.problems.join("; "));
  assert.deepEqual(result.warnings, []);
});

test("a missing key is reported with what it is for", () => {
  const result = checkEnv({ ...GOOD, DEEPSEEK_API_KEY: "" });
  assert.equal(result.ok, false);
  assert.match(result.problems[0], /DEEPSEEK_API_KEY/);
});

test("a malformed upstream url is rejected", () => {
  const result = checkEnv({ ...GOOD, CHARM_API_BASE: "charm.example.com" });
  assert.equal(result.ok, false);
  assert.match(result.problems.join(" "), /CHARM_API_BASE/);
});

test("a short internal token is rejected", () => {
  const result = checkEnv({ ...GOOD, CHARM_INTERNAL_TOKEN: "short" });
  assert.equal(result.ok, false);
  assert.match(result.problems.join(" "), /CHARM_INTERNAL_TOKEN/);
});

test("with a paired-token path configured, no shared device token is needed", () => {
  const result = checkEnv({ ...GOOD, CHARM_DEVICE_TOKEN: "" });
  assert.equal(result.ok, true);
  assert.deepEqual(result.warnings, [], "pairing replaces the shared secret");
});

test("no bench key is a warning, because paired devices carry their own tokens", () => {
  const env = { ...GOOD };
  delete env.CHARM_DEFAULT_USER_KEY;
  const result = checkEnv(env);
  assert.equal(result.ok, true, "a paired device does not need a bench fallback");
  assert.match(result.warnings.join(" "), /CHARM_DEFAULT_USER_KEY/);
});

test("per-device mappings are accepted and validated", () => {
  const env = { ...GOOD };
  delete env.CHARM_DEFAULT_USER_KEY;
  env.CHARM_USER_KEY_aa_bb_cc_dd_ee_ff = "prod_living_room";
  assert.equal(checkEnv(env).ok, true);

  env.CHARM_USER_KEY_aa_bb_cc_dd_ee_ff = "Prod-Living";
  assert.equal(checkEnv(env).ok, false);
});

test("a trailing slash on the API base is only a warning", () => {
  const result = checkEnv({ ...GOOD, CHARM_API_BASE: "https://charm.example.com/" });
  assert.equal(result.ok, true);
  assert.match(result.warnings.join(" "), /斜杠/);
});

test("runPreflight logs problems and reports failure", () => {
  const lines = [];
  const result = runPreflight({
    env: { ...GOOD, DEEPSEEK_API_KEY: "" },
    log: (...args) => lines.push(args.join(" ")),
  });
  assert.equal(result.ok, false);
  assert.ok(lines.some((line) => line.includes("DEEPSEEK_API_KEY")));
});

test("preflight can be explicitly skipped for local tinkering", () => {
  const lines = [];
  const result = runPreflight({
    env: { CHARM_SKIP_PREFLIGHT: "1" },
    log: (...args) => lines.push(args.join(" ")),
  });
  assert.equal(result.ok, true);
  assert.match(lines.join(" "), /skipped/);
});

test("a successful preflight announces the runtime mode", () => {
  const lines = [];
  const result = runPreflight({ env: GOOD, log: (...args) => lines.push(args.join(" ")) });
  assert.equal(result.ok, true);
  const text = lines.join(" ");
  assert.match(text, /vad=true/);
  assert.match(text, /aec=true/);
  assert.match(text, /deepseek-flash/);
});
