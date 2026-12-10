/**
 * The single door to the network.
 *
 * These tests are about the property that makes the egress module worth having:
 * a request cannot be made without naming a purpose, and the purpose decides which
 * host is reachable and which credential is attached. Everything else in the app
 * goes through here, so if this holds, "what can this code reach" has one answer.
 */
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  baseUrlFor,
  call,
  credentialFor,
  hostAllowed,
  purposeReady,
  purposes,
} from "../lib/egress.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const LIB = path.join(here, "..", "lib");

const ENV = {
  DEEPSEEK_API_KEY: "sk-secret-value",
  MAIL_IMAP_PASSWORD: "imap-secret",
};

test("every purpose is one of a known, small set", () => {
  const known = purposes();
  // Adding a purpose means widening what the app can reach, so the list is
  // asserted explicitly: a new entry must be a deliberate edit here.
  assert.deepEqual(known.sort(), ["deepseek", "feed", "imap", "smtp"]);
});

test("an unknown purpose reaches nothing", () => {
  assert.equal(hostAllowed("anything", "example.com").ok, false);
  assert.equal(hostAllowed("anything", "example.com").reason, "unknown-purpose");
  assert.equal(credentialFor("anything"), "");
});

test("the model purpose may only reach the model host", () => {
  assert.equal(hostAllowed("deepseek", "api.deepseek.com").ok, true);
  assert.equal(hostAllowed("deepseek", "API.DeepSeek.COM").ok, true, "host compare is case-insensitive");

  // Anywhere else is refused, which is the point: a hijacked turn cannot aim the
  // request at a host of its choosing.
  for (const host of ["evil.example.com", "169.254.169.254", "localhost"]) {
    const result = hostAllowed("deepseek", host);
    assert.equal(result.ok, false, host);
    assert.equal(result.reason, "host-not-allowed", host);
  }
  // An absent host is a different failure, and still a failure.
  assert.equal(hostAllowed("deepseek", "").reason, "missing-host");
});

test("an operator-configured endpoint is allowed for its purpose", () => {
  // Otherwise pointing the app at a proxy would look like an attack and break it.
  const env = { ...ENV, DEEPSEEK_BASE_URL: "https://llm-proxy.internal.example.com/v1" };
  assert.equal(hostAllowed("deepseek", "llm-proxy.internal.example.com", env).ok, true);
  // The default host stays allowed too.
  assert.equal(hostAllowed("deepseek", "api.deepseek.com", env).ok, true);
  // A different host is still refused.
  assert.equal(hostAllowed("deepseek", "attacker.example.com", env).ok, false);
});

test("a malformed override grants nothing extra", () => {
  const env = { ...ENV, DEEPSEEK_BASE_URL: "not a url" };
  assert.equal(hostAllowed("deepseek", "api.deepseek.com", env).ok, true);
  assert.equal(hostAllowed("deepseek", "attacker.example.com", env).ok, false);
});

test("the feed purpose is open by design but never carries a credential", () => {
  // It is meant to reach a URL the user chose; net-guard does the address checks.
  assert.equal(hostAllowed("feed", "calendar.google.com").ok, true);
  assert.equal(hostAllowed("feed", "127.0.0.1").ok, true, "shape checks live in net-guard");
  assert.equal(credentialFor("feed", ENV), "", "a user URL must never get our key");
});

test("imap requires a real hostname and takes only the mail password", () => {
  assert.equal(hostAllowed("imap", "imap.gmail.com").ok, true);
  assert.equal(hostAllowed("imap", "mailbox").ok, false, "a bare name could be internal");
  assert.equal(credentialFor("imap", ENV), "imap-secret");
});

test("a purpose is ready only when the credential it needs exists", () => {
  assert.equal(purposeReady("deepseek", ENV), true);
  assert.equal(purposeReady("deepseek", {}), false);
  assert.equal(purposeReady("imap", {}), false);
  // A purpose with no credential is always ready.
  assert.equal(purposeReady("feed", {}), true);
  assert.equal(purposeReady("unknown", ENV), false);
});

test("the base URL falls back when no override is set", () => {
  assert.equal(baseUrlFor("deepseek", "https://api.deepseek.com", {}), "https://api.deepseek.com");
  assert.equal(
    baseUrlFor("deepseek", "https://api.deepseek.com", { DEEPSEEK_BASE_URL: "https://proxy.example.com/" }),
    "https://proxy.example.com",
    "a trailing slash must not survive"
  );
});

test("call() refuses a host the purpose does not allow, before any socket", async () => {
  await assert.rejects(
    () => call("deepseek", "https://attacker.example.com/steal", { env: ENV }),
    (err) => {
      assert.equal(err.status, 403);
      assert.equal(err.reason, "host-not-allowed");
      return true;
    }
  );
});

test("call() rejects a malformed URL instead of throwing something opaque", async () => {
  await assert.rejects(() => call("deepseek", "not-a-url", { env: ENV }));
});

test("no library module makes an HTTP request of its own", async () => {
  // The value of one door is that there is only one. Any new `fetch(` or raw
  // https request outside egress/net-guard silently bypasses the host rules and
  // the credential handling, so the build fails here instead.
  //
  // IMAP is the exception worth naming: it is not HTTP, so the mail module opens
  // its own connection — but it must ask egress whether the host is allowed and
  // must take its password from egress. `mail.test.mjs` covers that half.
  const allowed = new Set(["egress.mjs", "net-guard.mjs"]);
  const files = (await readdir(LIB)).filter((name) => name.endsWith(".mjs"));

  const offenders = [];
  for (const name of files) {
    if (allowed.has(name)) continue;
    const source = await readFile(path.join(LIB, name), "utf8");
    // Strip comments: prose legitimately mentions these words.
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/.*$/gm, "$1");
    if (/\bawait\s+fetch\(/.test(code) || /\bhttpsRequest\(/.test(code) || /node:https/.test(code)) {
      offenders.push(name);
    }
  }

  assert.deepEqual(offenders, [], `these modules must go through egress: ${offenders.join(", ")}`);
});

test("the mail module asks egress before connecting", async () => {
  const source = await readFile(path.join(LIB, "mail.mjs"), "utf8");
  // A direct ImapFlow connection is fine; doing it without asking is not.
  assert.match(source, /hostAllowed\("imap"/, "the host must be checked against the purpose");
  assert.match(source, /credentialFor\("imap"\)/, "the password must come from egress");
});

test("no library module reads the model key directly", async () => {
  // Agents read `process.env.DEEPSEEK_API_KEY`; the credential belongs to the
  // egress module so a compromised file cannot enumerate it.
  const files = (await readdir(LIB)).filter((name) => name.endsWith(".mjs"));
  const offenders = [];

  for (const name of files) {
    if (name === "egress.mjs") continue;
    const source = await readFile(path.join(LIB, name), "utf8");
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/.*$/gm, "$1");
    if (/process\.env\.DEEPSEEK_API_KEY/.test(code) || /process\.env\[["']DEEPSEEK_API_KEY/.test(code)) {
      offenders.push(name);
    }
  }

  assert.deepEqual(offenders, [], `these modules must ask egress for it: ${offenders.join(", ")}`);
});
