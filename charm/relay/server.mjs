/**
 * 模型中转：平台密钥只存在这一个进程里。
 *
 * 为什么需要它：原来 `tenant.mjs` 把平台的 DeepSeek 密钥**复制进每个人的 env 文件**。
 * 那意味着一处泄漏（备份、误传、日志、某个人自己的疏忽）就等于平台密钥泄漏，而
 * 平台密钥能花光整个账号的钱。
 *
 * 现在的形状：
 *
 *   租户进程 ──(自己的中转令牌)──> 中转 ──(平台密钥)──> api.deepseek.com
 *
 * 租户的 env 里只有 `DEEPSEEK_API_KEY=relay_xxx`，那是一个只在本机能用、可单独吊销、
 * 有额度上限的令牌——即使泄漏，影响面限于那一个人。
 *
 * 三个刻意的设计：
 *
 *   1. **只监听回环。** 租户全在本机，中转没有理由对外。
 *   2. **白名单路径。** 只转发对话、识别、朗读三条，不做一个通用的开放代理——
 *      通用代理等于把所有上游能力都暴露出去，而这里只需要三个。
 *   3. **按租户计量。** 每次调用都记一条用量，额度耗尽就拒绝，而不是让一个人
 *      花掉所有人的预算。
 */
import { request as httpRequest } from "node:https";
import { createServer as createHttpServer } from "node:http";
import { createHash } from "node:crypto";

const PORT = Number(process.env.CHARM_RELAY_PORT || 8795);
const HOST = process.env.CHARM_RELAY_HOST || "127.0.0.1";
const UPSTREAM = (process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com").replace(/\/$/, "");
const PLATFORM_KEY = (process.env.DEEPSEEK_API_KEY || "").trim();
const DATABASE_URL = (process.env.CHARM_RELAY_DATABASE_URL || "").trim();
/** 每人每天允许的调用次数。0 表示不限。 */
const DAILY_LIMIT = Number(process.env.CHARM_RELAY_DAILY_LIMIT || 0);
/** 单次上游超时：长回答和识别都要够用，但不能无限挂着。 */
const UPSTREAM_TIMEOUT_MS = Number(process.env.CHARM_RELAY_TIMEOUT_MS || 120_000);

const log = (...a) => console.log("[relay]", ...a);

if (!PLATFORM_KEY) {
  console.error("[relay] 缺少 DEEPSEEK_API_KEY：没有平台密钥，中转没有意义。");
  process.exit(1);
}
if (!DATABASE_URL) {
  console.error("[relay] 缺少 CHARM_RELAY_DATABASE_URL：无法校验租户令牌。");
  process.exit(1);
}

function hashToken(token) {
  return createHash("sha256").update(String(token ?? "")).digest("hex");
}

const SCHEMA = `
create table if not exists relay_tokens (
  token_hash text primary key,
  tenant_id text not null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);
create table if not exists relay_usage (
  id bigserial primary key,
  tenant_id text not null,
  day date not null default current_date,
  path text not null,
  status int not null default 0,
  at timestamptz not null default now()
);
create index if not exists relay_usage_tenant_day on relay_usage (tenant_id, day);
`;

const { default: pg } = await import("pg");
const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 4, idleTimeoutMillis: 10_000 });
await pool.query(SCHEMA);

/**
 * 令牌 → 租户。
 *
 * 查不到、或被吊销，都一律当作不存在——不让调用方从错误信息里区分出「有这个令牌
 * 但已吊销」，那本身是信息泄露。
 */
async function tenantFor(token) {
  if (typeof token !== "string" || token.length < 16) return null;
  const rows = await pool.query(
    `select tenant_id from relay_tokens where token_hash = $1 and revoked_at is null`,
    [hashToken(token)]
  );
  return rows.rows[0]?.tenant_id || null;
}

/** 今天用了多少次。额度用尽时拒绝，而不是让一个人花光所有人的预算。 */
async function usageToday(tenantId) {
  const rows = await pool.query(
    `select count(*)::int as n from relay_usage where tenant_id = $1 and day = current_date`,
    [tenantId]
  );
  return rows.rows[0]?.n || 0;
}

function recordUsage(tenantId, path, status) {
  // 记不上用量不该让请求失败——那会让一次数据库抖动变成一次服务中断。
  void pool
    .query(`insert into relay_usage (tenant_id, path, status) values ($1, $2, $3)`, [
      tenantId,
      path,
      status,
    ])
    .catch(() => {});
}

/**
 * 允许转发的路径。
 *
 * 用白名单而不是黑名单：中转一旦成为通用代理，就等于把上游所有能力（包括计费昂贵的
 * 模型、未来的新端点）都替所有人打开了。这里只需要这三类。
 */
const ALLOWED = new Set(["/chat/completions", "/v1/tools/asr", "/v1/tools/tts"]);

function bearerFrom(req) {
  const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ""));
  return m ? m[1].trim() : "";
}

function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

const server = createHttpServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", "http://relay");

    // 运维探活，不需要令牌，但也不透露任何租户信息。
    if (req.method === "GET" && (url.pathname === "/health" || url.pathname === "/healthz")) {
      json(res, 200, { ok: true, service: "charm-relay", upstream: UPSTREAM });
      return;
    }

    const token = bearerFrom(req);
    const tenantId = await tenantFor(token);
    if (!tenantId) {
      // 统一 401：不区分「没有这个令牌」和「令牌被吊销」。
      json(res, 401, { detail: "unauthorized" });
      return;
    }

    if (!ALLOWED.has(url.pathname)) {
      json(res, 404, { detail: "path not proxied" });
      return;
    }

    if (DAILY_LIMIT > 0 && (await usageToday(tenantId)) >= DAILY_LIMIT) {
      recordUsage(tenantId, url.pathname, 429);
      json(res, 429, { detail: "daily limit reached" });
      return;
    }

    // 转发。用 https.request 而不是 fetch：需要把上游的流式响应**原样**透传，
    // 而 fetch 会把 body 包一层，多一道拷贝和多一种缓冲行为。
    const target = new URL(`${UPSTREAM}${url.pathname}${url.search}`);
    const headers = { ...req.headers };
    headers.host = target.hostname;
    headers.authorization = `Bearer ${PLATFORM_KEY}`;
    // 不让上游看到转发链上的私有头。
    delete headers["x-forwarded-for"];
    delete headers["x-real-ip"];

    const upstream = httpRequest(
      {
        hostname: target.hostname,
        port: target.port || 443,
        path: target.pathname + target.search,
        method: req.method,
        headers,
        timeout: UPSTREAM_TIMEOUT_MS,
      },
      (up) => {
        recordUsage(tenantId, url.pathname, up.statusCode || 0);
        res.writeHead(up.statusCode || 502, up.headers);
        // 流式：上游一边写一边往下传，不攒整段。
        up.pipe(res);
      }
    );

    upstream.on("timeout", () => {
      upstream.destroy(new Error("upstream timeout"));
    });
    upstream.on("error", (e) => {
      log("upstream error", url.pathname, e.message);
      recordUsage(tenantId, url.pathname, 502);
      if (!res.headersSent) json(res, 502, { detail: "upstream unavailable" });
      else res.end();
    });

    req.pipe(upstream);
  } catch (e) {
    log("relay error", e.message);
    if (!res.headersSent) json(res, 500, { detail: "relay error" });
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  log(`listening on http://${HOST}:${PORT}`);
  log(`upstream: ${UPSTREAM}`);
  log(`daily limit: ${DAILY_LIMIT > 0 ? `${DAILY_LIMIT}/人/天` : "不限"}`);
});

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    log(`received ${sig}, shutting down`);
    server.close(() => pool.end().catch(() => {}).finally(() => process.exit(0)));
  });
}
