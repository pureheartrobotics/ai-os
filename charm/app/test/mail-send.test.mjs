/**
 * Sending mail is the only irreversible action the assistant has, so its limits
 * are tested directly rather than inferred from a successful send.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_RECIPIENTS,
  sendConfig,
  validateDraft,
} from "../lib/mail-send.mjs";

const SENDER = "me@example.com";

test("a normal draft passes and normalises the recipient list", () => {
  const ok = validateDraft(
    { to: "a@b.com, C@D.com；a@b.com", subject: "周五会议", body: "改到三点" },
    { sender: SENDER }
  );
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.to, ["a@b.com", "C@D.com"], "duplicates collapse, order kept");
});

test("a header-injection attempt in the recipient is refused", () => {
  const bad = validateDraft(
    { to: "a@b.com\nBcc: victim@example.com", subject: "hi", body: "x" },
    { sender: SENDER }
  );
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /bad-address/);
});

test("newlines are stripped from the subject, not accepted", () => {
  const ok = validateDraft(
    { to: "a@b.com", subject: "hello\r\nBcc: x@y.com", body: "b" },
    { sender: SENDER }
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.subject, "hello Bcc: x@y.com", "folded into one line, not a header");
});

test("a carriage return in the body cannot smuggle a header", () => {
  const ok = validateDraft(
    { to: "a@b.com", subject: "s", body: "line1\rBcc: x@y.com" },
    { sender: SENDER }
  );
  assert.equal(ok.ok, true);
  assert.ok(!ok.body.includes("\r"));
});

test("recipient count is capped", () => {
  const many = Array.from({ length: MAX_RECIPIENTS + 1 }, (_, i) => `p${i}@x.com`);
  const bad = validateDraft({ to: many, subject: "s", body: "b" }, { sender: SENDER });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, "too-many-recipients");
});

test("missing pieces are refused with a reason, not a generic failure", () => {
  assert.equal(validateDraft({ to: "", subject: "s", body: "b" }).reason, "no-recipient");
  assert.equal(validateDraft({ to: "a@b.com", subject: "", body: "b" }).reason, "no-subject");
  assert.equal(validateDraft({ to: "a@b.com", subject: "s", body: "" }).reason, "empty-body");
});

test("sending to yourself is refused", () => {
  const bad = validateDraft({ to: SENDER, subject: "s", body: "b" }, { sender: SENDER });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, "self-send");
});

test("sending is off unless the operator turns it on", () => {
  // A real provider address: mailConfig resolves the IMAP host from a provider
  // table, so an invented domain correctly fails earlier for a different reason.
  const env = {
    MAIL_IMAP_USER: "me@gmail.com",
    MAIL_IMAP_PASSWORD: "pw",
    CHARM_MAIL_OWNER_EMAIL: "me@gmail.com",
  };
  assert.equal(sendConfig(env).reason, "send-disabled", "reading alone must not enable sending");
  assert.equal(sendConfig({ ...env, MAIL_ALLOW_SEND: "1" }).configured, true);
});

test("an unknown provider refuses instead of guessing an SMTP host", () => {
  const config = sendConfig({
    MAIL_IMAP_USER: "me@nowhere.invalid",
    MAIL_IMAP_PASSWORD: "pw",
    MAIL_ALLOW_SEND: "1",
    CHARM_MAIL_OWNER_EMAIL: "me@nowhere.invalid",
  });
  assert.equal(config.configured, false);
  // No host can be derived for an unknown domain, so sending stays off rather
  // than defaulting to some guessed server.
  assert.equal(config.reason, "unknown-provider");
});

test("sending can never be auto-approved by a standing grant", async () => {
  const { __neverAutoForTests } = await import("../lib/agent.mjs");
  assert.ok(__neverAutoForTests.has("mail_send"), "a grant must never send mail silently");
});
