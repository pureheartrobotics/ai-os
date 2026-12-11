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

test("sending to yourself is allowed", () => {
  // "mail me that link" is a normal request for a personal assistant, and there
  // is no loop risk: the assistant cannot read bodies or reply to mail.
  const ok = validateDraft({ to: SENDER, subject: "s", body: "b" }, { sender: SENDER });
  assert.equal(ok.ok, true);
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

test("the owner token identity owns the mailbox even without an email", async () => {
  // Live failure: a self-hosted box has no sign-in, so the owner identity carries
  // no email and mailConfigFor's address comparison rejected the only real user
  // with "not-owner" — the inbox and sending were both unusable.
  const { mailConfigFor } = await import("../lib/mail.mjs");
  const env = {
    MAIL_IMAP_USER: "owner@qq.com",
    MAIL_IMAP_PASSWORD: "pw",
    CHARM_MAIL_OWNER_EMAIL: "owner@qq.com",
  };

  const owner = { owner: true, email: "", workspaceKey: "owner_abc" };
  const config = mailConfigFor(owner, env);
  assert.equal(config.configured, true, "the owner token must satisfy ownership");
  assert.equal(config.user, "owner@qq.com");

  // A caller who is not the owner is still refused, or the fix would be a hole.
  assert.equal(mailConfigFor({ email: "", workspaceKey: "x" }, env).reason, "not-owner");
  assert.equal(
    mailConfigFor({ email: "someone@else.com", workspaceKey: "x" }, env).reason,
    "not-owner"
  );

  // And an email match still works for a hosted identity.
  assert.equal(
    mailConfigFor({ email: "owner@qq.com", workspaceKey: "x" }, env).configured,
    true
  );
});

test("an SMTP failure comes back as a result, not an exception", async () => {
  // By the time sendMail runs, the approval row is already marked "allowed".
  // Throwing here would consume the user's decision, skip the audit record, and
  // return a bare 500 — leaving them unable to tell whether the mail went out.
  const { sendMail } = await import("../lib/mail-send.mjs");
  const env = {
    MAIL_IMAP_USER: "me@gmail.com",
    MAIL_IMAP_PASSWORD: "pw",
    MAIL_IMAP_HOST: "imap.gmail.com",
    MAIL_SMTP_HOST: "smtp.gmail.com",
    MAIL_SMTP_PORT: "465",
    CHARM_MAIL_OWNER_EMAIL: "me@gmail.com",
    MAIL_ALLOW_SEND: "1",
  };
  const transport = {
    sendMail: async () => {
      throw new Error("550 mailbox unavailable");
    },
  };

  const result = await sendMail(
    "prod_smtp_fail",
    { to: "a@b.com", subject: "s", body: "b" },
    { env, transportFactory: transport }
  );
  assert.equal(result.ok, false);
  assert.match(result.reason, /^smtp:/);
  assert.match(result.reason, /550/);
});
