/**
 * The long-running server.
 *
 * What is worth pinning down: it serves the same routes as the preview server
 * (so the API never diverges by deployment), it survives a failing scheduler
 * tick, and it exits cleanly on SIGTERM instead of being killed.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { after, test } from "node:test";

const here = path.dirname(fileURLToPath(import.meta.url));
const APP = path.join(here, "..");
const SERVER = path.join(APP, "server.mjs");

const dir = await mkdtemp(path.join(tmpdir(), "charm-server-"));
let nextPort = 18801;
function allocPort() {
  return nextPort++;
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
}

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

function start(port, overrides = {}) {
  return spawn(process.execPath, [SERVER], {
    cwd: APP,
    env: {
      ...process.env,
      CHARM_PGLITE_DIR: dir,
      PORT: String(port),
      HOST: "127.0.0.1",
      CHARM_ACCESS_LOG: "0",
      // Long interval: these tests must not depend on a tick happening.
      CHARM_SCAN_INTERVAL_MS: "600000",
      ...overrides,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

test("serves the shared route table and static assets", async (t) => {
  const PORT = allocPort();
  const child = start(PORT);
  t.after(() => stopChild(child));
  await waitForPort(PORT);

  // A handler route. Unauthenticated now refuses: the long-running server must
  // never accept the invented local viewer, so this must be 401, not 200 with
  // someone else's workspace attached.
  const me = await fetch(`http://127.0.0.1:${PORT}/v1/me`);
  assert.equal(me.status, 401);
  assert.equal((await me.json()).reason, "simulated_identity_disabled");

  // The outbox route exists and enforces the same rule.
  const announcements = await fetch(`http://127.0.0.1:${PORT}/v1/me/reminders/announcements`);
  assert.equal(announcements.status, 401);

  // A static asset, with the long cache the asset path uses.
  const asset = await fetch(`http://127.0.0.1:${PORT}/mascot.webp`);
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get("content-type"), "image/webp");
  assert.match(asset.headers.get("cache-control"), /max-age/);

  // HTML must not be cached, or a client keeps an old shell after a deploy.
  const page = await fetch(`http://127.0.0.1:${PORT}/`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("cache-control"), "no-cache");
});

test("a raw request with a literal .. cannot escape the public directory", async (t) => {
  const PORT = allocPort();
  const child = start(PORT);
  t.after(() => stopChild(child));
  await waitForPort(PORT);

  // Two layers guard this, and the test asserts the outcome rather than which
  // one fired:
  //   - `new URL()` normalises ".." before the router ever sees the path, so this
  //     arrives as "/package.json" and misses the static file;
  //   - serveStatic also refuses a resolved path outside PUBLIC, in case a future
  //     caller skips the URL step.
  // Either way the answer may legitimately be the SPA shell (200) for a non-API
  // path; what must never happen is the manifest or source coming back.
  const { request } = await import("node:http");
  for (const pathname of ["/../package.json", "/../../etc/passwd", "/server.mjs"]) {
    const { status, body } = await new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: PORT, path: pathname, method: "GET" }, (res) => {
        let text = "";
        res.on("data", (c) => {
          text += c;
        });
        res.on("end", () => resolve({ status: res.statusCode, body: text }));
      });
      req.on("error", reject);
      req.end();
    });

    assert.ok(status < 500, `${pathname} must not error out`);
    assert.ok(!body.includes("\"dependencies\""), `${pathname} must not serve the manifest`);
    assert.ok(!body.includes("root:x:"), `${pathname} must not serve /etc/passwd`);
    assert.ok(!body.includes("Long-running Charm service"), `${pathname} must not serve source`);
  }
});

test("a missing asset is 404, not the HTML shell", async (t) => {
  const PORT = allocPort();
  const child = start(PORT);
  t.after(() => stopChild(child));
  await waitForPort(PORT);

  // The SPA fallback is right for a client route but fatal for a module: a
  // browser that asks for /format.js and gets index.html with status 200 tries
  // to parse markup as JavaScript, throws, and blanks the whole page. A deploy
  // missing one file then looks like an unexplained white screen instead of a
  // 404 naming the path.
  const missingAsset = await fetch(`http://127.0.0.1:${PORT}/format-missing.js`);
  assert.equal(missingAsset.status, 404);
  const text = await missingAsset.text();
  assert.ok(!text.includes("<html"), "an asset miss must not return the shell");

  // A real file still loads, so the 404 above is not just everything-missing.
  const asset = await fetch(`http://127.0.0.1:${PORT}/styles.css`);
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get("content-type"), /css/);

  // A client route (no extension) still gets the shell: reloading /settings in
  // the app must not 404.
  const route = await fetch(`http://127.0.0.1:${PORT}/settings`);
  assert.equal(route.status, 200);
  assert.match(route.headers.get("content-type"), /html/);
});

test("the page's own module imports all resolve", async (t) => {
  const PORT = allocPort();
  const child = start(PORT);
  t.after(() => stopChild(child));
  await waitForPort(PORT);

  // app.js is ES modules loaded by the browser, so a wrong or forgotten import
  // path only shows up as a blank page. Fetching every import it declares turns
  // that into a failed test instead of something a person has to notice.
  //
  // 两种写法都要认：`/format.js`（绝对）和 `./format.js`（相对）。
  // 改成相对是必须的——多人入口把页面挂在 `/u/alice/` 下，绝对路径会让浏览器去根
  // 路径取默认租户的脚本。而只匹配绝对路径的测试在改动后会「一个 import 都没找到」，
  // 表现为断言 `imports.length > 0` 失败，看起来像页面坏了。
  const app = await fetch(`http://127.0.0.1:${PORT}/app.js`);
  assert.equal(app.status, 200);
  const source = await app.text();
  const specs = [...source.matchAll(/from\s+["']([./][^"']*)["']/g)].map((m) => m[1]);
  assert.ok(specs.length > 0, "app.js should import at least one module");
  for (const raw of specs) {
    // app.js 本身在根路径，`./x` 就是 `/x`。
    const url = raw.startsWith("/") ? raw : `/${raw.replace(/^\.\//, "")}`;
    const res = await fetch(`http://127.0.0.1:${PORT}${url}`);
    assert.equal(res.status, 200, `import ${raw} must resolve (tried ${url})`);
    assert.match(
      res.headers.get("content-type") || "",
      /javascript/,
      `import ${raw} must be served as JavaScript, not the HTML shell`
    );
  }
});

test("an unknown API path is JSON, never the HTML shell", async (t) => {
  const PORT = allocPort();
  const child = start(PORT);
  t.after(() => stopChild(child));
  await waitForPort(PORT);

  const res = await fetch(`http://127.0.0.1:${PORT}/v1/me/does-not-exist`);
  assert.equal(res.status, 404);
  const body = await res.json();
  assert.equal(body.detail, "not found");
});

test("source files outside public are never served", async (t) => {
  const PORT = allocPort();
  const child = start(PORT);
  t.after(() => stopChild(child));
  await waitForPort(PORT);

  // Note on shape: fetch/URL normalise ".." away before the request is sent, so
  // a traversal here arrives as a plain path and hits the static handler. The
  // guard in serveStatic stays as defence in depth; what this test pins down is
  // the outcome that matters — no file from the app root is ever returned.
  for (const pathname of ["/package.json", "/../package.json", "/server.mjs"]) {
    const res = await fetch(`http://127.0.0.1:${PORT}${pathname}`);
    const text = await res.text();
    assert.ok(
      !text.includes("\"dependencies\""),
      `${pathname} must not return the package manifest`
    );
    assert.ok(
      !text.includes("Long-running Charm service"),
      `${pathname} must not return server source`
    );
  }
});

test("SIGTERM stops the process cleanly", async (t) => {
  const PORT = allocPort();
  const child = start(PORT);
  t.after(() => stopChild(child));
  await waitForPort(PORT);

  let stdout = "";
  child.stdout.on("data", (d) => {
    stdout += d.toString();
  });

  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const [code, signal] = await exited;

  assert.equal(signal, null, "the process must exit itself, not be killed");
  assert.equal(code, 0, "a clean shutdown exits 0");
  assert.match(stdout, /shutting down/);
});

test("the scheduler can be turned off entirely", async (t) => {
  const PORT = allocPort();
  const child = start(PORT, { CHARM_SCHEDULER: "0" });
  t.after(() => stopChild(child));

  let stdout = "";
  child.stdout.on("data", (d) => {
    stdout += d.toString();
  });
  await waitForPort(PORT);
  assert.match(stdout, /scheduler disabled/);
});
