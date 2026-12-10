import { createHash } from "node:crypto";

/**
 * The workspace key for a signed-in person.
 *
 * Lives on its own so both the route layer (which must resolve a caller before
 * any model code is loaded) and the agent can use it without importing each
 * other. `preview` identities get a separate workspace so a preview build never
 * writes into production data.
 */
export function workspaceKey(identity) {
  const stage = identity?.stage === "preview" ? "preview" : "prod";
  const digest = createHash("sha256")
    .update(String(identity?.sub))
    .digest("hex")
    .slice(0, 32);
  return `${stage}_${digest}`;
}
