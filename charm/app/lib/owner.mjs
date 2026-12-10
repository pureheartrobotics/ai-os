/**
 * Owner token for a self-hosted deployment.
 *
 * The pairing flow assumes a signed-in person: only they may mint a pairing code.
 * On a self-hosted box there is no Cursor sign-in at all, so that flow can never
 * start — a device could be flashed and never paired, and the web shell could
 * never open.
 *
 * This is the smallest thing that breaks the deadlock: one token generated at
 * install time, stored only in the 600-mode env file, which authenticates as the
 * owner of this installation. It is deliberately:
 *
 *   - **opt-in**: absent unless `CHARM_OWNER_TOKEN` is set, so the hosted
 *     deployment never has one;
 *   - **constant-time compared**, so it cannot be guessed by timing;
 *   - **one workspace**: every request with it maps to the same owner key, which
 *     is the truth for a personal box.
 *
 * It is not a password hash and not multi-user: a self-hosted Charm is one
 * person's assistant. Anyone holding this token is that person, so it belongs
 * only in the env file, never in a URL or a screenshot.
 */
import { createHash, timingSafeEqual } from "node:crypto";

const RAW = (process.env.CHARM_OWNER_TOKEN || "").trim();

function digest(value) {
  return createHash("sha256").update(String(value)).digest();
}

/** True when this deployment has an owner token configured. */
export function ownerTokenConfigured() {
  return RAW.length >= 24;
}

/**
 * Constant-time check of a presented token.
 *
 * Compares digests rather than the raw strings so the comparison is fixed-length
 * and cannot leak the token's length or prefix.
 */
export function isOwnerToken(candidate) {
  if (!ownerTokenConfigured()) return false;
  if (typeof candidate !== "string" || candidate.length === 0) return false;
  try {
    return timingSafeEqual(digest(candidate), digest(RAW));
  } catch {
    return false;
  }
}

/**
 * The workspace key this installation's owner writes to.
 *
 * Derived from the token so rotating the token also rotates the workspace —
 * which is the right behaviour if the token leaked: the old data stays, the new
 * owner starts clean, and nothing is silently shared.
 */
export function ownerWorkspaceKey() {
  const digestHex = createHash("sha256").update(`owner:${RAW}`).digest("hex").slice(0, 32);
  return `owner_${digestHex}`;
}

/** The identity shape route handlers expect from a signed-in person. */
export function ownerIdentity() {
  return {
    kind: "person",
    sub: `owner:${createHash("sha256").update(RAW).digest("hex").slice(0, 16)}`,
    name: "所有者",
    email: "",
    simulated: false,
    owner: true,
    stage: "production",
  };
}
