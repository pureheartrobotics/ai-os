/**
 * Mail, read-only.
 *
 * Deliberate limits, in order of importance:
 *   1. Nothing in this file can send mail. There is no SMTP, no APPEND, no STORE,
 *      no EXPUNGE — only a read-only mailbox lock and FETCH of envelopes.
 *   2. We never pull message bodies. Bodies are the user's content and nothing
 *      spoken needs them.
 *   3. Senders and subjects reach the model only when the operator opts in with
 *      MAIL_ALLOW_MODEL=1; otherwise the assistant is told just the counts.
 *   4. Credentials come from the environment, never from the database, so a
 *      request cannot write someone's password into our storage.
 *   5. The mailbox is a single account, so it is bound to one owner rather than
 *      shared by everyone who can open the app.
 */
import { sql } from "./db.mjs";
import * as egress from "./egress.mjs";
import { fenceUntrusted, neutralizeField } from "./untrusted.mjs";

const DEFAULT_TTL_MS = 5 * 60 * 1000;
const MAX_MESSAGES = 20;
const TIMEOUT_MS = 15_000;

/** Provider presets, so the user only needs to supply an address and password. */
const IMAP_HOSTS = [
  { match: /@(gmail|googlemail)\.com$/i, host: "imap.gmail.com" },
  { match: /@(outlook|hotmail|live|msn)\.(com|cn)$/i, host: "outlook.office365.com" },
  { match: /@qq\.com$/i, host: "imap.qq.com" },
  { match: /@(163|126)\.com$/i, host: "imap.163.com" },
  { match: /@icloud\.com$/i, host: "imap.mail.me.com" },
  { match: /@(yahoo|ymail)\.com$/i, host: "imap.mail.yahoo.com" },
];

export function resolveImapHost(user, env = process.env) {
  const explicit = String(env.MAIL_IMAP_HOST || "").trim();
  if (explicit) return explicit;
  const address = String(user || "").trim();
  for (const preset of IMAP_HOSTS) {
    if (preset.match.test(address)) return preset.host;
  }
  return "";
}

/** Configuration is only complete when all three pieces exist. */
export function mailConfig(env = process.env) {
  const user = String(env.MAIL_IMAP_USER || "").trim();
  const host = resolveImapHost(user, env);
  // The password is not copied into this object: it is fetched from the egress
  // module at connect time, so a config that gets logged or passed around cannot
  // carry a credential with it.
  const ready = egress.purposeReady("imap", env) && Boolean(user);
  if (!ready) return { configured: false, reason: "missing-credentials" };
  if (!host) return { configured: false, reason: "unknown-provider" };
  const allowed = egress.hostAllowed("imap", host, env);
  if (!allowed.ok) return { configured: false, reason: allowed.reason };
  return {
    configured: true,
    user,
    host,
    port: Number(env.MAIL_IMAP_PORT || 993),
    // The mailbox belongs to exactly one person; see mailConfigFor().
    ownerEmail: String(env.CHARM_MAIL_OWNER_EMAIL || "").trim().toLowerCase(),
    // Alternative for voice-only use: name the workspace directly, since the
    // gateway never sees an email address.
    ownerKey: String(env.CHARM_MAIL_OWNER_USER_KEY || "").trim(),
    // Sending mail headers to a third-party model is opt-in, never assumed.
    allowModel: String(env.MAIL_ALLOW_MODEL || "") === "1",
  };
}

/**
 * The mailbox configuration, but only for the person it belongs to.
 *
 * One mailbox is configured per deployment (it comes from environment
 * variables), so without this every invited viewer would read the same inbox.
 * The owner is named explicitly by `CHARM_MAIL_OWNER_EMAIL`; when that is unset
 * mail is off for everyone, which is the safe default rather than a shared inbox.
 *
 * @returns {{ configured: boolean, reason?: string, ... }}
 */
export function mailConfigFor(identity, env = process.env) {
  const config = mailConfig(env);
  if (!config.configured) return config;

  // The installation owner is the person who holds CHARM_OWNER_TOKEN. On a
  // self-hosted box that identity carries no email (there is no sign-in to read
  // one from), so comparing addresses alone left the only real user locked out
  // with "not-owner". The owner token is the strongest identity this deployment
  // has, so it satisfies ownership directly.
  if (identity?.owner === true) return config;

  const email = String(identity?.email || "").trim().toLowerCase();
  if (config.ownerEmail && email && email === config.ownerEmail) return config;
  // A workspace named by key is also the owner (voice-only deployments have no
  // email to compare).
  if (config.ownerKey && identity?.workspaceKey && identity.workspaceKey === config.ownerKey) {
    return config;
  }

  if (!config.ownerEmail && !config.ownerKey) {
    return { configured: false, reason: "owner-not-set" };
  }
  return { configured: false, reason: "not-owner" };
}

/** Does this workspace own the configured mailbox? Used by the voice path. */
export async function workspaceOwnsMail(userKey, env = process.env) {
  const config = mailConfig(env);
  if (!config.configured) return false;
  if (config.ownerKey && config.ownerKey === userKey) return true;
  // Otherwise fall back to the binding recorded when the owner signed in.
  return isMailOwner(userKey);
}

/** Terms that mean the user is asking about mail. */
const MAIL_HINTS =
  /(邮件|邮箱|收件箱|未读|来信|谁给我发|mail|inbox|email|unread|有人找我|谁找我|谁联系我|联系过我|看看信|有没有信|新消息|收信)/i;

export function wantsMail(text) {
  return MAIL_HINTS.test(String(text || ""));
}

/**
 * Fetch a compact summary of the inbox.
 * `clientFactory` is injectable so tests never touch a real mailbox.
 */
export async function fetchSummary(config, { clientFactory, max = MAX_MESSAGES } = {}) {
  if (!config?.configured) {
    return { ok: false, reason: config?.reason || "not-configured" };
  }

  const makeClient =
    clientFactory ||
    (async (cfg) => {
      const { ImapFlow } = await import("imapflow");
      // Credential fetched here, at the moment of connecting, and not stored on
      // the object that travels through the rest of the code.
      const pass = egress.credentialFor("imap");
      return new ImapFlow({
        host: cfg.host,
        port: cfg.port,
        secure: true,
        auth: { user: cfg.user, pass },
        logger: false,
        // Fail fast rather than leaving a voice turn hanging on a slow server.
        connectionTimeout: TIMEOUT_MS,
        greetingTimeout: TIMEOUT_MS,
        socketTimeout: TIMEOUT_MS,
      });
    });

  let client;
  let lock;
  try {
    client = await makeClient(config);
    await client.connect();
    // readOnly: true is the hard guarantee that nothing is marked seen or moved.
    lock = await client.getMailboxLock("INBOX", { readOnly: true });

    const status = client.mailbox || {};
    const messages = [];
    // The server's UNSEEN count is authoritative; a fetched window cannot see
    // messages older than itself.
    const unread = Number(status.unseen || 0);

    const total = Number(status.exists || 0);
    if (total > 0) {
      const from = Math.max(1, total - max + 1);
      for await (const message of client.fetch(`${from}:*`, {
        uid: true,
        envelope: true,
        flags: true,
      })) {
        messages.push(toSummary(message));
      }
    }

    // Sort explicitly: sequence numbers say nothing about the Date header.
    messages.sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0));
    return {
      ok: true,
      unread,
      total,
      messages: messages.slice(0, max),
      fetchedAt: new Date().toISOString(),
    };
  } catch (e) {
    // Never surface the raw error: it can contain the server greeting or the
    // account name.
    return { ok: false, reason: classifyError(e) };
  } finally {
    try {
      lock?.release();
    } catch {
      /* ignore */
    }
    try {
      await client?.logout();
    } catch {
      /* ignore */
    }
  }
}

function classifyError(error) {
  const text = [
    error?.responseText,
    error?.response,
    error?.message,
    error?.code,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  if (
    text.includes("authentication") ||
    text.includes("auth") ||
    text.includes("invalid credential") ||
    text.includes("login") ||
    text.includes("password")
  ) {
    return "auth-failed";
  }
  if (text.includes("timeout") || text.includes("timed out")) return "timeout";
  if (text.includes("certificate") || text.includes("tls") || text.includes("ssl")) {
    return "tls-failed";
  }
  return "fetch-failed";
}

/** Keep only what is safe and useful to say out loud. */
function toSummary(message) {
  const envelope = message.envelope || {};
  const from = envelope.from?.[0];
  return {
    from: from?.name || from?.address || "(未知发件人)",
    subject: String(envelope.subject || "(无主题)").slice(0, 120),
    date: envelope.date ? new Date(envelope.date).toISOString() : null,
    seen: hasSeenFlag(message.flags),
    // Note: no body, no attachments, no message id tied to a fetchable URL.
  };
}

/** imapflow hands flags back as a Set; accept an array too. */
function hasSeenFlag(flags) {
  if (!flags) return false;
  if (typeof flags.has === "function") return flags.has("\\Seen");
  if (Array.isArray(flags)) return flags.includes("\\Seen");
  return String(flags).includes("\\Seen");
}

/** One line per message, for speech. */
export function describeMail(summary, { limit = 5 } = {}) {
  if (!summary?.ok) return "";
  const lines = [];
  lines.push(`未读 ${summary.unread} 封，共 ${summary.total} 封。`);
  for (const message of summary.messages.slice(0, limit)) {
    const mark = message.seen ? "" : "（未读）";
    // Sender and subject are written by whoever sent the mail, so neither is
    // trusted: one can claim to be a name, the other can carry instructions.
    const from = neutralizeField(message.from, { maxLength: 60 }) || "(未知发件人)";
    const subject = neutralizeField(message.subject, { maxLength: 120 }) || "(无主题)";
    lines.push(`- ${from}${mark}：${subject}`);
  }
  return lines.join("\n");
}

/**
 * Prompt section for the mail block.
 *
 * By default this is only a count: sending someone's senders and subjects to a
 * third-party model is a disclosure the user has to opt into with
 * `MAIL_ALLOW_MODEL=1`. Without it the assistant can still say "你有 3 封未读",
 * which is what most spoken questions actually need.
 */
export function mailPromptSection(summary, { limit = 5, includeMessages = false } = {}) {
  if (!summary?.ok) return "";
  if (!includeMessages) {
    return `未读 ${summary.unread} 封，共 ${summary.total} 封（内容未提供给模型）。`;
  }
  return fenceUntrusted("邮件", describeMail(summary, { limit }));
}

/**
 * The one workspace allowed to read the configured mailbox.
 *
 * The mailbox comes from environment variables, so it belongs to a single
 * person. Binding it to a workspace here means the voice gateway — which knows
 * only a user key, not an email — can still tell whether that user is the owner,
 * and every other viewer is refused.
 */
export async function claimMailOwner(userKey, email) {
  await sql(
    `insert into charm_mail_owner (user_key, email) values ($1, $2)
     on conflict (user_key) do update set email = $2`,
    [userKey, String(email || "").toLowerCase()]
  );
}

export async function isMailOwner(userKey) {
  const rows = await sql("select 1 as ok from charm_mail_owner where user_key = $1", [userKey]);
  return rows.length > 0;
}

export async function releaseMailOwner(userKey) {
  await sql("delete from charm_mail_owner where user_key = $1", [userKey]);
}

/**
 * Bind the mailbox to this workspace the first time its owner is seen.
 *
 * Called from the web routes, which have the viewer's email. The voice gateway
 * only has a user key, so the binding is recorded once here and looked up later
 * by `isMailOwner`.
 */
export async function ensureMailOwner(userKey, identityOrEmail, env = process.env) {
  const config = mailConfig(env);
  if (!config.configured) return false;

  // A self-hosted installation has no sign-in, so its owner identity carries no
  // email — comparing addresses would leave the only real user unbound, and every
  // turn would then answer "I cannot see your mail" while the mailbox endpoint
  // itself worked fine. The owner token is the identity this deployment trusts.
  const identity =
    typeof identityOrEmail === "object" && identityOrEmail !== null ? identityOrEmail : null;
  const isOwner = identity?.owner === true;

  const who = String(
    identity ? identity.email || "" : identityOrEmail || ""
  ).trim().toLowerCase();

  // The address on record is what gets stored; when the identity has none, the
  // configured owner address stands in, since that is the mailbox being bound.
  const bound = who || config.ownerEmail;
  if (!isOwner) {
    if (!config.ownerEmail) return false;
    if (!bound || bound !== config.ownerEmail) return false;
  }

  if (!(await isMailOwner(userKey))) {
    await claimMailOwner(userKey, bound || config.ownerEmail);
  }
  return true;
}

/**
 * Envelope cache, deliberately in memory only.
 *
 * Writing mail subjects into our database would build a searchable archive of
 * someone's inbox that they never asked us to keep. A few minutes of memory is
 * enough to keep a conversation responsive and leaves nothing behind.
 */
const envelopeCache = new Map();

export async function cachedSummary(config, { ttlMs = DEFAULT_TTL_MS, now = Date.now(), clientFactory } = {}) {
  if (!config?.configured) return { ok: false, reason: config?.reason || "not-configured" };
  // Key by owner as well as account: one deployment could later hold more than
  // one mailbox, and a shared key would hand one person's headers to another.
  const key = `${config.ownerEmail || "unowned"}::${config.user}`;
  const hit = envelopeCache.get(key);
  if (hit && now - hit.at < ttlMs) {
    return { ...hit.value, cached: true };
  }
  const value = await fetchSummary(config, { clientFactory });
  if (value.ok) envelopeCache.set(key, { at: now, value });
  return value;
}

export function clearMailCache(user) {
  if (!user) {
    envelopeCache.clear();
    return;
  }
  for (const key of [...envelopeCache.keys()]) {
    if (key.endsWith(`::${user}`)) envelopeCache.delete(key);
  }
}

