/**
 * Sending mail.
 *
 * This is the first irreversible action the assistant can take, so the limits are
 * stricter than anywhere else in the codebase:
 *
 *   1. **It always asks.** No standing grant can auto-send. A grant created for
 *      "write a note" must never become "send mail on my behalf", and the only way
 *      to guarantee that is to make sending un-skippable. Approval is also the
 *      real defence: the user sees the recipient line before anything leaves.
 *   2. **A tainted turn is flagged, loudly.** If the turn read a mailbox or a
 *      calendar feed, the recipients in the draft may have come from text a
 *      stranger wrote, so the approval prompt says so explicitly. The send still
 *      requires a human yes either way.
 *   3. **Plain text only, one body, no attachments.** Attachments are how a
 *      mistaken send becomes a data leak.
 *   4. **Hard limits** on recipients, subject and body length, so a runaway model
 *      cannot produce a mass mail.
 *   5. **SMTP is its own egress purpose** with its own credential, so this module
 *      can only reach the configured mail host.
 */
import { randomBytes } from "node:crypto";
import { sql } from "./db.mjs";
import * as egress from "./egress.mjs";
import { mailConfig } from "./mail.mjs";

export const MAX_RECIPIENTS = 5;
export const MAX_SUBJECT_CHARS = 120;
export const MAX_BODY_CHARS = 4000;
/** Per-user daily cap: mail is the most abusable action, so it gets its own budget. */
export const MAX_SENDS_PER_DAY = 20;

const SMTP_HOSTS = [
  { match: /@(gmail|googlemail)\.com$/i, host: "smtp.gmail.com", port: 465 },
  { match: /@(outlook|hotmail|live|msn)\.(com|cn)$/i, host: "smtp.office365.com", port: 587 },
  { match: /@qq\.com$/i, host: "smtp.qq.com", port: 465 },
  { match: /@(163|126)\.com$/i, host: "smtp.163.com", port: 465 },
  { match: /@icloud\.com$/i, host: "smtp.mail.me.com", port: 587 },
];

/** Resolve the SMTP host for an address; `MAIL_SMTP_HOST` overrides. */
export function resolveSmtpHost(user, env = process.env) {
  const override = String(env.MAIL_SMTP_HOST || "").trim();
  if (override) return override;
  const address = String(user || "").trim().toLowerCase();
  for (const entry of SMTP_HOSTS) {
    if (entry.match.test(address)) return entry.host;
  }
  return "";
}

export function smtpPortFor(host, env = process.env) {
  const explicit = Number(env.MAIL_SMTP_PORT || 0);
  if (explicit > 0) return explicit;
  const address = String(env.MAIL_IMAP_USER || "").trim().toLowerCase();
  for (const entry of SMTP_HOSTS) {
    if (entry.match.test(address)) return entry.port;
  }
  return host ? 465 : 0;
}

/** Whether sending is configured at all. Reading can work while sending is off. */
export function sendConfig(env = process.env) {
  const mail = mailConfig(env);
  // Sending is a separate opt-in: an operator may want the assistant to read the
  // inbox without ever letting it write to the world.
  if (String(env.MAIL_ALLOW_SEND || "") !== "1") {
    return { configured: false, reason: "send-disabled" };
  }
  if (!mail.configured) return { configured: false, reason: mail.reason };
  const host = resolveSmtpHost(mail.user, env);
  if (!host) return { configured: false, reason: "unknown-smtp-provider" };
  const allowed = egress.hostAllowed("smtp", host, env);
  if (!allowed.ok) return { configured: false, reason: allowed.reason };
  return {
    configured: true,
    user: mail.user,
    host,
    port: smtpPortFor(host, env),
    ownerEmail: mail.ownerEmail,
    ownerKey: mail.ownerKey,
  };
}

/**
 * Validate one draft. Pure, so the rules can be tested without a mail server.
 *
 * @returns {{ ok: true, to: string[], subject: string, body: string } |
 *           { ok: false, reason: string }}
 */
export function validateDraft(draft, { sender = "" } = {}) {
  const rawTo = Array.isArray(draft?.to) ? draft.to : String(draft?.to || "").split(/[,，;；\s]+/);
  const seen = new Set();
  const to = [];
  for (const item of rawTo) {
    const address = String(item || "").trim().replace(/^<|>$/g, "");
    if (!address) continue;
    // Deliberately strict: a header-injection attempt ("a@b.c\nBcc: …") fails here
    // rather than being escaped later.
    if (!/^[^\s@<>()",;:\\]+@[^\s@<>()",;:\\]+\.[A-Za-z]{2,}$/.test(address)) {
      return { ok: false, reason: `bad-address:${address.slice(0, 40)}` };
    }
    const key = address.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    to.push(address);
  }
  if (to.length === 0) return { ok: false, reason: "no-recipient" };
  if (to.length > MAX_RECIPIENTS) return { ok: false, reason: "too-many-recipients" };

  const subject = String(draft?.subject || "").replace(/[\r\n]+/g, " ").trim();
  if (!subject) return { ok: false, reason: "no-subject" };
  if (subject.length > MAX_SUBJECT_CHARS) return { ok: false, reason: "subject-too-long" };

  // Strip CR so nothing can inject a header by smuggling a newline into the body.
  const body = String(draft?.body || "").replace(/\r/g, "").trim();
  if (!body) return { ok: false, reason: "empty-body" };
  if (body.length > MAX_BODY_CHARS) return { ok: false, reason: "body-too-long" };

  // Note: sending to yourself is allowed on purpose. A personal assistant's most
  // common case is "mail me a reminder / send me that link". A loop would need
  // the assistant to answer incoming mail by itself, which it never does — it has
  // no path to read a body or reply.

  return { ok: true, to, subject, body };
}

/** Count today's sends for this user, using the same timezone shift as quotas. */
export async function sendsToday(userKey, { env = process.env } = {}) {
  const offset = Number(env.CHARM_TZ_OFFSET_MINUTES || 480);
  const shift = `${Number.isFinite(offset) ? offset : 480} minutes`;
  const rows = await sql(
    `select count(*)::int as n from charm_audit_log
     where user_key = $1 and event = 'mail_sent'
       and at >= ((now() + ($2)::interval)::date::timestamp - ($2)::interval)`,
    [userKey, shift]
  );
  return Number(rows[0]?.n || 0);
}

/**
 * Send one already-approved draft.
 *
 * `transportFactory` exists so the SMTP client can be replaced in tests; the
 * production path uses nodemailer with the same credentials the inbox reader has.
 */
export async function sendMail(
  userKey,
  draft,
  { env = process.env, transportFactory, now = new Date() } = {}
) {
  const config = sendConfig(env);
  if (!config.configured) return { ok: false, reason: config.reason };

  const checked = validateDraft(draft, { sender: config.user });
  if (!checked.ok) return { ok: false, reason: checked.reason };

  const sentToday = await sendsToday(userKey, { env });
  if (sentToday >= MAX_SENDS_PER_DAY) {
    return { ok: false, reason: "daily-limit" };
  }

  // `MAIL_SMTP_PASSWORD` if set, otherwise the IMAP password: providers issue one
  // app password per account, and asking an operator for two identical secrets is
  // how one of them ends up stale. The independent switch for *sending* is
  // `MAIL_ALLOW_SEND`, which is checked above — that is what makes sending
  // revocable without touching the inbox.
  const password =
    egress.credentialFor("smtp", env) || egress.credentialFor("imap", env);
  if (!password) return { ok: false, reason: "missing-credential" };

  let transport = transportFactory;
  if (!transport) {
    const { default: nodemailer } = await import("nodemailer");
    transport = nodemailer.createTransport({
      host: config.host,
      port: config.port,
      secure: config.port === 465,
      auth: { user: config.user, pass: password },
      // Fail instead of hanging: a stuck SMTP connection would hold the turn open.
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 20_000,
    });
  }

  // A transport failure must come back as a result, not an exception. By the time
  // we get here the approval row is already marked "allowed", so throwing would
  // consume the user's decision, skip the audit record, and return a bare 500 —
  // leaving them unable to tell whether the mail went out.
  let info;
  try {
    info = await transport.sendMail({
      from: config.user,
      to: checked.to.join(", "),
      subject: checked.subject,
      text: checked.body,
      // No html, no attachments, no cc/bcc: every extra field is one more way for
      // a draft to reach someone the user did not name.
    });
  } catch (e) {
    return { ok: false, reason: `smtp:${String(e.message || e).slice(0, 120)}` };
  }

  // Record it: the audit trail is what makes "what did it send" answerable later.
  await sql(
    `insert into charm_mail_sent (id, user_key, to_addresses, subject, body_preview, message_id)
     values ($1, $2, $3, $4, $5, $6)`,
    [
      `snt_${randomBytes(6).toString("hex")}`,
      userKey,
      checked.to.join(", ").slice(0, 500),
      checked.subject.slice(0, MAX_SUBJECT_CHARS),
      checked.body.slice(0, 500),
      String(info?.messageId || "").slice(0, 200),
    ]
  );

  return {
    ok: true,
    to: checked.to,
    subject: checked.subject,
    messageId: info?.messageId || null,
  };
}

/** Recently sent mail, for "what did you send". Never returns full bodies. */
export async function listSent(userKey, { limit = 10 } = {}) {
  return sql(
    `select id, to_addresses, subject, body_preview, message_id, sent_at
     from charm_mail_sent where user_key = $1 order by sent_at desc limit $2`,
    [userKey, limit]
  );
}
