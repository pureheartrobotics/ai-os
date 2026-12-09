/**
 * The model's action vocabulary exists in two places: this app and the voice
 * gateway, which are separate deployments. They cannot share code at runtime,
 * so this test compares the two lists directly and fails on any drift.
 *
 * This is not hypothetical: `calendar_add` was once added here and not there,
 * and every spoken "记个日程" was silently stored as a long-term memory instead.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const APP_AGENT = path.join(here, "..", "lib", "agent.mjs");
const GATEWAY_SERVER = path.join(here, "..", "..", "voice-gateway", "src", "server.mjs");

/** Pull the action names out of a `[[ACTION:(a|b|c)\|...]]` regex. */
function actionNames(source, label) {
  const match = /\\\[\\\[ACTION:\(([^)]+)\)\\\|/.exec(source);
  assert.ok(match, `${label} must define an ACTION regex`);
  return match[1].split("|").map((s) => s.trim()).sort();
}

test("the app and the gateway agree on every action name", async () => {
  const [appSource, gatewaySource] = await Promise.all([
    readFile(APP_AGENT, "utf8"),
    readFile(GATEWAY_SERVER, "utf8"),
  ]);

  const app = actionNames(appSource, "app/lib/agent.mjs");
  const gateway = actionNames(gatewaySource, "voice-gateway/src/server.mjs");

  assert.deepEqual(
    gateway,
    app,
    "the gateway and the app must accept the same actions, or a spoken action " +
      "is silently stored as the wrong kind of thing"
  );
  assert.ok(app.length >= 5, `unexpectedly small vocabulary: ${app.join(", ")}`);
});

test("every action name the prompt advertises is understood", async () => {
  const source = await readFile(APP_AGENT, "utf8");
  const known = new Set(actionNames(source, "app/lib/agent.mjs"));

  // The prompt lists the syntax; anything advertised there must be handled.
  const advertised = [...source.matchAll(/\[\[ACTION:([a-z_]+)\|/g)].map((m) => m[1]);
  assert.ok(advertised.length > 0, "the prompt should advertise the syntax");

  for (const name of advertised) {
    assert.ok(known.has(name), `prompt advertises "${name}" but the parser ignores it`);
  }
});

test("every action maps to a connector when it is stored", async () => {
  const source = await readFile(APP_AGENT, "utf8");
  const known = actionNames(source, "app/lib/agent.mjs");

  // A parsed action with no mapping is dropped silently at approval time.
  const mapping = /const CONNECTOR_FOR = \{([\s\S]*?)\n\};/.exec(source);
  assert.ok(mapping, "CONNECTOR_FOR must exist");
  for (const name of known) {
    assert.match(
      mapping[1],
      new RegExp(`\\b${name}:\\s*\\{`),
      `action "${name}" has no connector mapping and would be dropped`
    );
  }
});
