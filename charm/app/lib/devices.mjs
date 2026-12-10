/**
 * Device pairing and device tokens.
 *
 * Why this exists: `/v1/me/*` authenticates a person through the Cursor sign-in
 * token, which a pocket device cannot produce. The gateway used to work around
 * that with `CHARM_DEVICE_TOKEN` plus a `CHARM_USER_KEY_<device-id>` environment
 * map — meaning anyone holding that one token could act as any mapped user.
 *
 * The shape here instead:
 *   - the signed-in person asks the web app for a short pairing code;
 *   - the device submits the code once and receives its own random token;
 *   - only a hash of that token is stored, so a database read cannot mint one;
 *   - each device token names exactly one user key and can be revoked alone.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { sql } from "./db.mjs";

/** Unambiguous alphabet: no 0/O/1/I/L, so a code read off a screen is typo-free. */
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const CODE_LENGTH = 8;
export const PAIRING_CODE_TTL_MS = 10 * 60 * 1000;
/** Attempts allowed per source address per window, so an 8-char code is not brute-forceable. */
export const PAIRING_MAX_ATTEMPTS = 10;
export const PAIRING_ATTEMPT_WINDOW_MS = 60 * 60 * 1000;
export const DEVICE_TOKEN_TTL_DAYS = 365;

function hash(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function newCode() {
  const bytes = randomBytes(CODE_LENGTH);
  let out = "";
  for (const byte of bytes) out += ALPHABET[byte % ALPHABET.length];
  return out;
}

/**
 * Normalise what a person typed. The alphabet already omits 0/O/1/I/L, so no
 * character remapping is needed — only case and stray separators.
 */
function normalizeCode(raw) {
  return String(raw || "")
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, "");
}

/** Issue a pairing code for this person. The plain code is returned once, never stored. */
export async function createPairingCode(userKey, { now = new Date() } = {}) {
  // One live code per person: a second request replaces the first instead of
  // leaving several valid codes in the wild.
  await sql("delete from charm_pairing_codes where user_key = $1", [userKey]);

  const code = newCode();
  const expiresAt = new Date(now.getTime() + PAIRING_CODE_TTL_MS);
  await sql(
    `insert into charm_pairing_codes (code_hash, user_key, expires_at)
     values ($1, $2, $3)`,
    [hash(code), userKey, expiresAt.toISOString()]
  );
  return { code, expires_at: expiresAt.toISOString(), ttl_ms: PAIRING_CODE_TTL_MS };
}

/** Count one pairing attempt from an address; false when the address is over its allowance. */
async function takeAttempt(ipHash) {
  const rows = await sql(
    `insert into charm_pairing_attempts (ip_hash, window_start, attempts)
     values ($1, now(), 1)
     on conflict (ip_hash) do update set
       window_start = case
         when charm_pairing_attempts.window_start < now() - ($3 || ' milliseconds')::interval
           then now()
         else charm_pairing_attempts.window_start end,
       attempts = case
         when charm_pairing_attempts.window_start < now() - ($3 || ' milliseconds')::interval then 1
         else charm_pairing_attempts.attempts + 1 end
     where charm_pairing_attempts.window_start < now() - ($3 || ' milliseconds')::interval
        or charm_pairing_attempts.attempts < $2
     returning attempts`,
    [ipHash, PAIRING_MAX_ATTEMPTS, String(PAIRING_ATTEMPT_WINDOW_MS)]
  );
  return rows.length > 0;
}

/**
 * Exchange a code for a device token.
 *
 * Returns `{ ok: false, reason }` for every failure — the caller must not tell a
 * wrong code apart from an expired one, or the error message becomes an oracle.
 */
export async function claimPairingCode(rawCode, { name = "", ip = "", now = new Date() } = {}) {
  const code = normalizeCode(rawCode);
  if (code.length !== CODE_LENGTH) return { ok: false, reason: "invalid-code" };

  if (ip) {
    const allowed = await takeAttempt(hash(`ip:${ip}`));
    if (!allowed) return { ok: false, reason: "too-many-attempts", status: 429 };
  }

  const codeHash = hash(code);
  const rows = await sql(
    `select code_hash, user_key, expires_at, used_at
     from charm_pairing_codes where code_hash = $1`,
    [codeHash]
  );
  const row = rows[0];
  if (!row) return { ok: false, reason: "invalid-code" };
  if (row.used_at) return { ok: false, reason: "invalid-code" };
  if (Date.parse(row.expires_at) < now.getTime()) {
    await sql("delete from charm_pairing_codes where code_hash = $1", [codeHash]);
    return { ok: false, reason: "invalid-code" };
  }
  // Constant-time compare of the stored digest, so a timing side channel cannot
  // be used to walk the alphabet.
  if (!timingSafeEqual(Buffer.from(row.code_hash, "hex"), Buffer.from(codeHash, "hex"))) {
    return { ok: false, reason: "invalid-code" };
  }

  // Single use: burn the code before minting the token.
  const burned = await sql(
    `update charm_pairing_codes set used_at = now()
     where code_hash = $1 and used_at is null returning code_hash`,
    [codeHash]
  );
  if (burned.length === 0) return { ok: false, reason: "invalid-code" };

  const token = randomBytes(32).toString("base64url");
  const id = `dev_${randomBytes(6).toString("hex")}`;
  const label = String(name || "口袋设备").slice(0, 40);
  await sql(
    `insert into charm_devices (id, user_key, name, token_hash, expires_at)
     values ($1, $2, $3, $4, now() + ($5 || ' days')::interval)`,
    [id, row.user_key, label, hash(token), String(DEVICE_TOKEN_TTL_DAYS)]
  );
  return {
    ok: true,
    device: { id, name: label },
    token,
    user_key: row.user_key,
    expires_in_days: DEVICE_TOKEN_TTL_DAYS,
  };
}

/** The user key behind a device token, or null. Also refreshes `last_seen_at`. */
export async function authenticateDevice(token) {
  if (typeof token !== "string" || token.length < 20) return null;
  const rows = await sql(
    `select id, user_key, name, expires_at, revoked_at
     from charm_devices where token_hash = $1`,
    [hash(token)]
  );
  const device = rows[0];
  if (!device) return null;
  if (device.revoked_at) return null;
  if (device.expires_at && Date.parse(device.expires_at) < Date.now()) return null;

  // Best-effort: a failed touch must not fail the request.
  sql("update charm_devices set last_seen_at = now() where id = $1", [device.id]).catch(() => {});
  return { userKey: device.user_key, deviceId: device.id, name: device.name };
}

export async function listDevices(userKey) {
  const rows = await sql(
    `select id, name, created_at, last_seen_at, expires_at, revoked_at
     from charm_devices where user_key = $1 order by created_at desc limit 20`,
    [userKey]
  );
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    created_at: row.created_at,
    last_seen_at: row.last_seen_at,
    expires_at: row.expires_at,
    revoked: Boolean(row.revoked_at),
  }));
}

/** Revoke one device. Returns false when the id is not this person's. */
export async function revokeDevice(userKey, deviceId) {
  const rows = await sql(
    `update charm_devices set revoked_at = now()
     where id = $1 and user_key = $2 and revoked_at is null
     returning id`,
    [deviceId, userKey]
  );
  return rows.length > 0;
}

/**
 * Resolve the caller as either a signed-in person or a paired device.
 *
 * The caller passes the person identity it already verified; a device token in
 * `Authorization: Bearer …` takes precedence, because that is the only thing a
 * pocket device can send.
 */
export function bearerToken(headers) {
  const read = (name) => {
    const value = headers?.[name] ?? headers?.[name.toLowerCase()];
    return Array.isArray(value) ? value[0] : value;
  };
  const raw = read("authorization") || "";
  const match = /^Bearer\s+(.+)$/i.exec(String(raw).trim());
  return match ? match[1].trim() : "";
}
