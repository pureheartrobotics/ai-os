/**
 * The simulated-viewer guard.
 *
 * This exists because of a measured bug, not a hypothetical: on the
 * long-running server with no CURSOR_APP_ID, an unauthenticated `GET /v1/me`
 * returned 200 as "Dev Viewer" and `PUT /v1/me/memory` **wrote**. Every
 * self-hosted deployment lacks CURSOR_APP_ID, so that was a public server
 * handing any anonymous caller one shared workspace.
 *
 * The rule under test:
 *   - the local preview opts in explicitly;
 *   - the long-running server refuses by default;
 *   - NODE_ENV=production refuses even when the flag is set.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

const here = path.dirname(fileURLToPath(import.meta.url));
const APP = path.join(here, "..");
const SERVER = path.join(APP, "server.mjs");
const PREVIEW = path.join(APP, "local-preview.mjs");

const dir = await mkdtemp(path.join(tmpdir(), "charm-ident-"));

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function waitForPort(port, ms = 15000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`port ${port} never became ready`);
}

/** Start an entry point with the identity variables explicitly absent. */
function start(script, port, overrides = {}) {
  const env = { ...process.env, ...overrides };
  // `getIdentity` only reads the dev viewer when both are unset; a stray value
  // inherited from this machine would make the test prove nothing.
  delete env.CURSOR_APP_ID;
  delete env.VERCEL;
  return spawn(process.execPath, [script], {
    cwd: APP,
    env: {
      ...env,
      CHARM_PGLITE_DIR: path.join(dir, `db-${port}`),
      PORT: String(port),
      HOST: "127.0.0.1",
      CHARM_SCAN_INTERVAL_MS: "600000",
      CHARM_METRICS_INTERVAL_MS: "0",
      CHARM_ACCESS_LOG: "0",
      // 启动时会校验必填配置：生产模式缺一项就拒绝启动。这个文件测的是身份守卫，
      // 不是配置校验，所以把必需项显式给齐——否则测试会因为「启动失败」而失败，
      // 看起来像身份逻辑坏了。
      CHARM_OWNER_TOKEN: "test-owner-token-0123456789abcdef",
      CHARM_INTERNAL_TOKEN: "test-internal-token-0123456789",
      DEEPSEEK_API_KEY: "sk-test-0123456789abcdef",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

test("the long-running server refuses an unauthenticated caller", async (t) => {
  const port = 18821;
  const child = start(SERVER, port);
  t.after(() => child.kill("SIGKILL"));
  await waitForPort(port);

  const me = await fetch(`http://127.0.0.1:${port}/v1/me`);
  assert.equal(me.status, 401, "an anonymous caller must not be given a workspace");
  assert.equal((await me.json()).reason, "simulated_identity_disabled");

  // The write path is the one that actually did damage.
  const write = await fetch(`http://127.0.0.1:${port}/v1/me/memory`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ memory: "# Memory\n- 陌生人写入" }),
  });
  assert.equal(write.status, 401, "an anonymous caller must not write memory");
});

test("setting the flag explicitly allows the viewer on a non-production server", async (t) => {
  const port = 18822;
  const child = start(SERVER, port, {
    CHARM_ALLOW_SIMULATED_IDENTITY: "1",
    NODE_ENV: "development",
  });
  t.after(() => child.kill("SIGKILL"));
  await waitForPort(port);

  const me = await fetch(`http://127.0.0.1:${port}/v1/me`);
  assert.equal(me.status, 200, "a dev box may opt in");
  const body = await me.json();
  assert.equal(body.simulated, true);
  assert.ok("usage" in body);
});

test("NODE_ENV=production refuses the viewer even with the flag set", async (t) => {
  const port = 18823;
  const child = start(SERVER, port, {
    CHARM_ALLOW_SIMULATED_IDENTITY: "1",
    NODE_ENV: "production",
  });
  t.after(() => child.kill("SIGKILL"));
  await waitForPort(port);

  const me = await fetch(`http://127.0.0.1:${port}/v1/me`);
  assert.equal(me.status, 401, "production must never trust the invented viewer");
});

test("the local preview still opens without a sign-in", async (t) => {
  const port = 18824;
  const child = start(PREVIEW, port);
  t.after(() => child.kill("SIGKILL"));
  await waitForPort(port);

  const me = await fetch(`http://127.0.0.1:${port}/v1/me`);
  assert.equal(me.status, 200, "npm start must stay usable on a laptop");
});
