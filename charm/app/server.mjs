/**
 * Long-running Charm service.
 *
 * Why this exists (phase B in docs/deployment.md): the hosted deployment is a
 * serverless function with three costs we cannot pay —
 *
 *   1. a 60 second ceiling per invocation, which a voice turn (ASR → model → TTS)
 *      can hit on a long answer;
 *   2. no background process, so reminders only fired if a voice gateway happened
 *      to be polling;
 *   3. one function per request, so there is nothing to hold cross-request state.
 *
 * This server runs the same `api/**` handlers through the same route table, so
 * there is one implementation of the API. What it adds is simply: no duration
 * limit, graceful shutdown, and a scheduler tick in the same process.
 *
 * Run: PORT=8787 node server.mjs
 */
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isApiPath, match } from "./src/routes.mjs";
import { scanAndEnqueue, enqueueBriefing } from "./lib/reminder-scan.mjs";
import { runBriefings } from "./lib/briefing.mjs";
import { startMetricsLogging } from "./lib/metrics.mjs";
import { recordSchedulerStart, recordTick } from "./lib/scheduler-health.mjs";
import { checkSelfWatch } from "./lib/self-watch.mjs";
import { validateConfig, configSummary } from "./lib/config.mjs";
import { registerTenant } from "./lib/db.mjs";
import { withRequestContext } from "./lib/tenant-context.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, "public");
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "0.0.0.0";
const SHUTDOWN_GRACE_MS = Number(process.env.CHARM_SHUTDOWN_GRACE_MS || 10_000);

/** Scheduler: off with CHARM_SCHEDULER=0, interval in ms otherwise. */
const SCHEDULER_ENABLED = process.env.CHARM_SCHEDULER !== "0";
const SCAN_INTERVAL_MS = Number(process.env.CHARM_SCAN_INTERVAL_MS || 30_000);
const TZ_OFFSET_MINUTES = Number(process.env.CHARM_TZ_OFFSET_MINUTES || 480);
const ACCESS_LOG = process.env.CHARM_ACCESS_LOG !== "0";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
};

function log(...args) {
  console.log("[charm]", ...args);
}

/**
 * How long a static file may be reused without asking.
 *
 * Media is content-stable and can sit in the cache; code and markup must be
 * revalidated, or a deploy silently does nothing for anyone who visited before.
 */
function cacheControlFor(ext) {
  const media = new Set([".webp", ".png", ".jpg", ".jpeg", ".gif", ".ico", ".svg", ".woff2"]);
  if (media.has(ext)) return "public, max-age=604800";
  // no-cache does not mean "do not store": it means "revalidate before use",
  // which is what a 304 makes cheap.
  return "no-cache";
}

async function serveStatic(req, res, pathname) {
  let filePath = path.join(PUBLIC, pathname === "/" ? "index.html" : pathname);
  // path.join normalises "..", but check anyway: a traversal that escapes PUBLIC
  // would serve the source next to it.
  if (!filePath.startsWith(PUBLIC + path.sep) && filePath !== PUBLIC) {
    res.writeHead(403);
    res.end("forbidden");
    return;
  }
  try {
    const info = await stat(filePath);
    if (info.isDirectory()) filePath = path.join(filePath, "index.html");
    const data = await readFile(filePath);
    const ext = path.extname(filePath);

    // ETag from size + mtime: changes exactly when the file changes, and lets a
    // revalidating client take a 304 instead of the whole body.
    const etag = `"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, { ETag: etag, "Cache-Control": cacheControlFor(ext) });
      res.end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": MIME[ext] || "application/octet-stream",
      // Caching by file type, not "everything that is not HTML".
      //
      // A week-long cache on app.js and styles.css meant a deploy was invisible:
      // the browser kept running the old script and never asked again, so a fix
      // that was live on the server looked broken to the person refreshing. Code
      // and styles are revalidated on every load (cheap: a 304 on an unchanged
      // file); only real media gets a long cache, and those are content-stable.
      "Cache-Control": cacheControlFor(ext),
      ...(etag ? { ETag: etag } : {}),
      "Content-Length": data.length,
    });
    res.end(data);
  } catch {
    if (isApiPath(pathname)) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ detail: "not found" }));
      return;
    }
    // A missing *asset* must not fall back to index.html.
    //
    // The SPA fallback is right for a route (/settings, /today), but wrong for
    // /format.js: the browser gets HTML with status 200, tries to parse it as a
    // module, fails, and the entire page goes blank — with nothing in the status
    // code to show for it. A deploy that forgot one file then looks like a
    // mystery white screen rather than a 404 pointing at the missing path.
    if (path.extname(pathname)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("not found");
      return;
    }
    try {
      const data = await readFile(path.join(PUBLIC, "index.html"));
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache",
      });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end("not found");
    }
  }
}

const server = createServer(async (req, res) => {
  const started = Date.now();
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || "local"}`);
    const handler = match(req.method || "GET", url.pathname);
    if (handler) {
      // Handlers parse req.url themselves, so keep the query string.
      req.url = url.pathname + url.search;
      // 每个请求一条独立的上下文。
      //
      // 必须包在这里而不是在 requireCaller 里：那个函数解析完身份就 return 了，
      // 而身份要能被**它的调用方**以及更深的所有异步调用看到。`storage.run` 建的
      // store 对象会被 enterAs 就地修改，所以一次赋值，整棵调用树都读得到。
      await withRequestContext(() => handler(req, res));
    } else {
      await serveStatic(req, res, url.pathname);
    }
  } catch (e) {
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json" });
    }
    res.end(JSON.stringify({ detail: String(e.message || e) }));
  } finally {
    if (ACCESS_LOG) {
      // Method, path and status only: bodies and query strings can carry tokens.
      log(req.method, (req.url || "").split("?")[0], res.statusCode, `${Date.now() - started}ms`);
    }
  }
});

/**
 * One scheduler tick, with overlap protection.
 *
 * A slow tick (a big backlog) must not stack up behind a fast interval: that is
 * how a scheduler turns one stuck query into a pile of concurrent ones.
 */
let scanning = false;
async function tick() {
  if (scanning) return;
  scanning = true;
  try {
    const result = await scanAndEnqueue({ offsetMinutes: TZ_OFFSET_MINUTES, now: new Date() });
    if (result.queued.length > 0) {
      log("reminders queued", result.queued.length, "for", result.users, "user(s)");
    }
    // Recorded after the work, not before: the heartbeat has to answer "did a
    // scan finish", and a tick that hangs inside its query never gets here.
    recordTick();
  } catch (e) {
    // A failed tick must never take the server down; the next one retries.
    log("scan failed:", e.message);
    recordTick({ error: e });
  } finally {
    scanning = false;
  }

  // 早晨播报。放在提醒扫描之后：播报要读「今天的提醒」，而扫描刚把到期的移走了，
  // 所以这里看到的正是还没到点的那部分——那才是早上该说的待办。
  //
  // 自己吞掉异常：数据库抖动不该让心跳失败，更不该让提醒停摆。
  try {
    const result = await runBriefings({
      offsetMinutes: TZ_OFFSET_MINUTES,
      enqueue: enqueueBriefing,
    });
    for (const item of result.sent) {
      log("briefing queued for", item.userKey.slice(0, 12));
    }
  } catch (e) {
    log("briefing failed:", e.message);
  }

  // 看守看守者。watchdog 读这个服务，服务读它的状态文件；两边都失效才会没人知道。
  //
  // 放在扫描之后、并且自己吞掉异常：数据库挂掉时扫描必然失败，而这正是最需要
  // 确认「还有没有人在看」的时刻。不能因为扫描失败就连这一项也跳过。
  try {
    const result = await checkSelfWatch();
    if (result.alerted) log("self-watch:", result.reason);
  } catch (e) {
    log("self-watch failed:", e.message);
  }
}

let schedulerTimer = null;
function startScheduler() {
  if (!SCHEDULER_ENABLED || SCAN_INTERVAL_MS <= 0) {
    log("scheduler disabled");
    return;
  }
  recordSchedulerStart({ intervalMs: SCAN_INTERVAL_MS });
  schedulerTimer = setInterval(tick, SCAN_INTERVAL_MS);
  // Run once at boot so a restart catches up immediately instead of waiting a
  // full interval.
  tick();
  log(`scheduler every ${SCAN_INTERVAL_MS}ms`);
}

/**
 * Stop taking new work, let in-flight requests finish, then exit.
 *
 * `server.close` stops accepting connections but waits for keep-alive sockets to
 * go idle; the explicit destroy pass is what stops a keep-alive client from
 * holding shutdown hostage until the orchestrator SIGKILLs us.
 */
async function shutdown(signal) {
  log(`received ${signal}, shutting down`);
  if (schedulerTimer) clearInterval(schedulerTimer);
  server.close();

  const forceExit = setTimeout(() => {
    log("grace period expired, closing remaining sockets");
    server.closeAllConnections?.();
  }, SHUTDOWN_GRACE_MS);
  forceExit.unref?.();

  server.on("close", () => {
    clearTimeout(forceExit);
    log("stopped");
    process.exit(0);
  });

  // Nothing else should keep the loop alive.
  server.closeIdleConnections?.();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

/**
 * 启动前校验配置。
 *
 * 为什么必须在这里拦：缺 DEEPSEEK_API_KEY 时整套代码不会报错，它会静默退到「样例
 * 模式」——用户看到的是一段编出来的回答，而不是错误。真实踩到过：密钥填错了键名、
 * 服务和网页都「正常」，只有回答是假的。
 *
 * 生产环境缺必填项直接退出；非生产只打警告，否则本地跑测试要真密钥。
 */
const configCheck = validateConfig();
log("config:", configSummary());
if (configCheck.warnings.length) {
  for (const warning of configCheck.warnings) log("config warning:", warning);
}
if (!configCheck.ok) {
  for (const problem of configCheck.problems) console.error("[charm] config problem:", problem);
  console.error("[charm] 配置不完整，拒绝启动（缺项见上）。");
  process.exit(1);
}

server.listen(PORT, HOST, () => {
  log(`listening on http://${HOST}:${PORT}`);
  // 把本实例的所有者登记进目录。
  //
  // 调度器和播报都从这里取「有哪些使用者」（`select distinct user_key` 在 RLS 下
  // 必然返回空）。不登记的话，服务起来了、网页能用，但**提醒和播报永远不触发**——
  // 而且没有任何报错，只是安静地什么都不做。
  //
  // 每次启动都跑一次，幂等：这样目录丢了也能自愈，不需要单独的迁移步骤。
  void (async () => {
    try {
      const { ownerTokenConfigured, ownerWorkspaceKey } = await import("./lib/owner.mjs");
      if (!ownerTokenConfigured()) return;
      const key = ownerWorkspaceKey();
      await registerTenant(key);
      log("tenant registered:", key.slice(0, 12));
    } catch (e) {
      log("tenant registration failed:", e.message);
    }
  })();
  startScheduler();
});

/**
 * Periodic metrics line.
 *
 * A single JSON line per interval, so `journalctl -u charm-server | grep metrics`
 * gives a usable series without per-request noise drowning it.
 */
const METRICS_INTERVAL_MS = Number(process.env.CHARM_METRICS_INTERVAL_MS || 60_000);
if (METRICS_INTERVAL_MS > 0) {
  startMetricsLogging({ intervalMs: METRICS_INTERVAL_MS, log });
}
