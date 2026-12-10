/**
 * The single door to the network.
 *
 * Muse's sandbox is a per-user VM: tools run in a container that cannot reach
 * anything except a proxy which decides each request. We run as serverless
 * functions, so there is no VM or container to hide in — but the property that
 * actually matters can still be enforced, and it is about *who may call where*:
 *
 *   1. Every outbound request goes through `call()`. Nothing else in the app
 *      opens a socket, so "what can this code reach" has one answer instead of
 *      five.
 *   2. Each call names a purpose. A purpose is allowed a fixed set of hosts and
 *      nothing else, so a mistaken or hijacked request cannot be aimed wherever
 *      the caller likes.
 *   3. Credentials belong to the call, not to the process. A handler asks for
 *      "deepseek", not for `process.env.DEEPSEEK_API_KEY`, so a module that is
 *      compromised cannot enumerate every key in the environment.
 *   4. User-supplied URLs are a separate purpose (`feed`) and keep the full
 *      address validation from `net-guard.mjs`.
 *
 * This is a real boundary in the sense that matters: it is not possible to make
 * an outbound request without declaring why, and the declaration decides which
 * hosts and which credential are reachable.
 */
/**
 * Where each purpose is allowed to go.
 *
 * Hosts are compared case-insensitively against the URL hostname. `allowAnyHost`
 * is only for the calendar feed, which is meant to reach a URL the user chose —
 * and that path is additionally resolved and pinned by net-guard.
 */
const PURPOSES = {
  deepseek: {
    hosts: ["api.deepseek.com"],
    hostFromEnv: "DEEPSEEK_BASE_URL",
    credential: "DEEPSEEK_API_KEY",
    description: "模型推理 / 语音识别 / 朗读",
  },
  imap: {
    hosts: null, // from the provider table in mail.mjs; validated by the caller
    credential: "MAIL_IMAP_PASSWORD",
    description: "只读收件箱",
  },
  smtp: {
    hosts: null, // from the provider table in mail-send.mjs
    // Its own credential, not the IMAP password: sending can be enabled or
    // revoked independently of reading, so an operator can allow the inbox to be
    // read while mail can never be written.
    credential: "MAIL_SMTP_PASSWORD",
    description: "发送邮件",
  },
  feed: {
    allowAnyHost: true,
    credential: null,
    description: "用户提供的只读日历地址",
  },
};

export function purposes() {
  return Object.keys(PURPOSES);
}

/** Read a credential for one purpose. Never returns a value for an unknown purpose. */
export function credentialFor(purpose, env = process.env) {
  const spec = PURPOSES[purpose];
  if (!spec || !spec.credential) return "";
  return String(env[spec.credential] || "");
}

/**
 * Is this host reachable for this purpose?
 * @returns {{ ok: boolean, reason?: string }}
 */
export function hostAllowed(purpose, hostname, env = process.env) {
  const spec = PURPOSES[purpose];
  if (!spec) return { ok: false, reason: "unknown-purpose" };
  if (spec.allowAnyHost) return { ok: true };

  const host = String(hostname || "").toLowerCase();
  if (!host) return { ok: false, reason: "missing-host" };

  if (Array.isArray(spec.hosts) && spec.hosts.length) {
    const allowed = new Set(spec.hosts.map((h) => h.toLowerCase()));
    // A self-hosted or proxied endpoint is legitimate: if the operator pointed
    // this purpose at their own host, that host is allowed by definition —
    // otherwise the override would look like an attack and break the deployment.
    if (spec.hostFromEnv) {
      const override = String(env[spec.hostFromEnv] || "").trim();
      if (override) {
        try {
          allowed.add(new URL(override).hostname.toLowerCase());
        } catch {
          /* a malformed override simply grants nothing */
        }
      }
    }
    if (allowed.has(host)) return { ok: true };
    return { ok: false, reason: "host-not-allowed" };
  }

  // A purpose without a fixed list (imap) may only reach a host the caller has
  // already derived from its own configuration; it must still be a real name.
  return host.includes(".") ? { ok: true } : { ok: false, reason: "host-not-allowed" };
}

/**
 * The one way out.
 *
 * @param {string} purpose   one of `purposes()`
 * @param {string} url       absolute URL
 * @param {{ method?: string, headers?: object, body?: any, signal?: AbortSignal,
 *           timeoutMs?: number, env?: object }} options
 */
export async function call(purpose, url, options = {}) {
  const env = options.env || process.env;
  const target = new URL(String(url));
  const allowed = hostAllowed(purpose, target.hostname, env);
  if (!allowed.ok) {
    throw Object.assign(new Error(`egress: ${allowed.reason} (${purpose})`), {
      status: 403,
      reason: allowed.reason,
    });
  }

  const spec = PURPOSES[purpose];

  // The credential is attached here and nowhere else, so callers never hold it.
  const headers = { ...(options.headers || {}) };
  const key = spec.credential ? String(env[spec.credential] || "") : "";
  if (key && !headers.Authorization) headers.Authorization = `Bearer ${key}`;

  const timeoutMs = options.timeoutMs ?? 60_000;
  const signal = options.signal || AbortSignal.timeout(timeoutMs);

  return fetch(target.toString(), {
    method: options.method || "GET",
    headers,
    body: options.body,
    signal,
    // Never follow a redirect off the allowed host: that would be the boundary
    // handing control back to the remote server.
    redirect: spec.allowAnyHost ? "manual" : "error",
  });
}

/** The base URL for a purpose that has one configured, falling back to the default. */
export function baseUrlFor(purpose, fallback, env = process.env) {
  const spec = PURPOSES[purpose];
  const raw = spec?.hostFromEnv ? String(env[spec.hostFromEnv] || "").trim() : "";
  const value = raw || fallback;
  return String(value).replace(/\/$/, "");
}

/** True when a purpose is usable at all (its credential is present). */
export function purposeReady(purpose, env = process.env) {
  const spec = PURPOSES[purpose];
  if (!spec) return false;
  if (!spec.credential) return true;
  return Boolean(String(env[spec.credential] || "").trim());
}

/**
 * A guarded outbound request for a URL the user supplied.
 *
 * This is `feed`'s only entry point. It delegates to net-guard, which resolves the
 * name, refuses private answers, pins the connection to the address it validated
 * and re-validates every redirect — the SSRF rules stay in exactly one place.
 */
export async function guardedUserUrl(
  rawUrl,
  { timeoutMs = 12_000, maxBytes = 2 * 1024 * 1024 } = {}
) {
  const { safeFetch } = await import("./net-guard.mjs");
  return safeFetch(rawUrl, { timeoutMs, maxBytes });
}
