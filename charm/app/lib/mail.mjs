/**
 * Mail, read-only.
 *
 * Three deliberate limits:
 *   1. Nothing in this file can send mail. There is no SMTP, no APPEND, no STORE,
 *      no EXPUNGE — only a read-only mailbox lock and FETCH of envelopes.
 *   2. We never pull message bodies. A subject line is all the model needs to
 *      answer "do I have anything from X", and body text is the user's content.
 *   3. Credentials come from the environment, never from the database, so a
 *      request cannot write someone's password into our storage.
 */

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
  const pass = String(env.MAIL_IMAP_PASSWORD || "");
  const host = resolveImapHost(user, env);
  if (!user || !pass) return { configured: false, reason: "missing-credentials" };
  if (!host) return { configured: false, reason: "unknown-provider" };
  return { configured: true, user, pass, host, port: Number(env.MAIL_IMAP_PORT || 993) };
}

/** Terms that mean the user is asking about mail. */
const MAIL_HINTS =
  /(邮件|邮箱|收件箱|未读|来信|谁给我发|mail|inbox|email|unread)/i;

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
      return new ImapFlow({
        host: cfg.host,
        port: cfg.port,
        secure: true,
        auth: { user: cfg.user, pass: cfg.pass },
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
    lines.push(`- ${message.from}${mark}：${message.subject}`);
  }
  return lines.join("\n");
}

/** Prompt section, or "" when the user did not ask about mail. */
export function mailPromptSection(summary, { limit = 5 } = {}) {
  const text = describeMail(summary, { limit });
  if (!text) return "";
  return text;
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
  const key = config.user;
  const hit = envelopeCache.get(key);
  if (hit && now - hit.at < ttlMs) {
    return { ...hit.value, cached: true };
  }
  const value = await fetchSummary(config, { clientFactory });
  if (value.ok) envelopeCache.set(key, { at: now, value });
  return value;
}

export function clearMailCache(user) {
  if (user) envelopeCache.delete(user);
  else envelopeCache.clear();
}

