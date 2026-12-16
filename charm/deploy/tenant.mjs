#!/usr/bin/env node
/**
 * 租户管理：给一个人建一个 D老师。
 *
 * 用法（在目标机器上以 root 运行）：
 *   node tenant.mjs create <租户id> [--name 显示名] [--port 8787]
 *   node tenant.mjs list
 *   node tenant.mjs start|stop|restart <租户id>
 *   node tenant.mjs remove <租户id> [--keep-data]
 *
 * 它做四件事，缺一件这个租户就不是「独立的」：
 *   1. 建自己的数据库；
 *   2. 生成自己的所有者令牌与内部口令；
 *   3. 分配自己的端口，写自己的 env 文件；
 *   4. 写自己的密钥与邮箱配置（**属于这个人的**，不共享）。
 *
 * 为什么没有第 5 步「在目录里登记」：那是路由器的事，而路由器要等真有第二个用户
 * 共用一台机器时才需要。现在做只会引入一个没人跑的中央组件。
 *
 * 失败要能重来：所有步骤都是幂等的，中途挂掉再跑一次不会建出半个租户。
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync, unlinkSync, chmodSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RLS_SQL = path.join(HERE, "rls.sql");
const NGINX_GEN = path.join(HERE, "nginx-tenant.mjs");
const TENANT_DIR = "/etc/charm/tenants";
const APP_PORT_BASE = Number(process.env.CHARM_TENANT_APP_PORT_BASE || 18800);
const GW_PORT_BASE = Number(process.env.CHARM_TENANT_GW_PORT_BASE || 18900);
const OWNER = "charm";
/** 从旧部署继承的共享文件；只用来读取一次，之后不再依赖。 */
const LEGACY_ENV = "/etc/charm/charm.env";
const RELAY_ENV = "/etc/charm/relay.env";

const ID_RE = /^[a-z][a-z0-9_-]{1,30}$/;
/** `v1` 会和默认语音入口 `/xiaozhi/v1/` 冲突，禁止用作租户 id。 */
const RESERVED_IDS = new Set(["v1"]);

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: "utf8", ...opts });
}

function sqlAsPostgres(sqlText, dbName = "") {
  const args = ["-u", "postgres", "psql", "-v", "ON_ERROR_STOP=1", "-t", "-A"];
  if (dbName) args.push("-d", dbName);
  args.push("-c", sqlText);
  // 切到 / 执行：从 /root 下跑 sudo -u postgres 会打印无意义的权限告警。
  return run("sudo", args, { cwd: "/" });
}

/** 只允许安全字符：租户 id 会进文件名、数据库名和 systemd 单元名。 */
function assertId(id) {
  const s = String(id || "");
  if (!ID_RE.test(s) || RESERVED_IDS.has(s)) {
    throw new Error(`租户 id 不合法：${id}（只允许小写字母开头的 a-z0-9_-，2–31 位，且不能为保留名）`);
  }
}

function tenantEnvPath(id) {
  return path.join(TENANT_DIR, `${id}.env`);
}

function dbNameFor(id) {
  return `charm_${id.replace(/-/g, "_")}`;
}

function publicDomain() {
  const fromEnv = String(process.env.CHARM_PUBLIC_DOMAIN || "").trim();
  if (fromEnv) return fromEnv;
  const conf = "/etc/nginx/conf.d/charm-web.conf";
  if (existsSync(conf)) {
    const text = readFileSync(conf, "utf8");
    const m = /server_name\s+([a-z0-9.-]+\.[a-z]{2,})\b/i.exec(text);
    if (m) return m[1];
  }
  return "charm.phznj.cn";
}

function existingIds() {
  if (!existsSync(TENANT_DIR)) return [];
  return readdirSync(TENANT_DIR)
    .filter((f) => f.endsWith(".env"))
    .map((f) => f.replace(/\.env$/, ""));
}

/** 读一个 KEY=VALUE 文件，不执行它。 */
function readEnvFile(file) {
  const out = {};
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i <= 0) continue;
    out[t.slice(0, i).trim()] = t.slice(i + 1).trim();
  }
  return out;
}

/**
 * 分配端口：从基数往上找第一个没被占用的。
 *
 * 扫两个来源：其他租户的 env 文件，以及**机器上实际在监听的端口**。
 * 只扫文件会漏掉非本工具启动的东西（比如旧的 charm-server 还挂着 8787）。
 */
function allocatePorts(ids, preferredApp) {
  const used = new Set();
  for (const other of ids) {
    const env = readEnvFile(tenantEnvPath(other));
    if (env.PORT) used.add(Number(env.PORT));
    if (env.CHARM_GATEWAY_PORT) used.add(Number(env.CHARM_GATEWAY_PORT));
  }
  try {
    const listening = run("ss", ["-tlnH"], { encoding: "utf8" });
    for (const m of listening.matchAll(/:(\d+)\s/g)) used.add(Number(m[1]));
  } catch {
    /* 没有 ss 就只靠 env 文件判断 */
  }

  let app = preferredApp && !used.has(preferredApp) ? preferredApp : APP_PORT_BASE;
  while (used.has(app)) app += 1;
  let gw = GW_PORT_BASE;
  while (used.has(gw) || gw === app) gw += 1;
  return { app, gw };
}

/**
 * 把一份**已经存在**的部署收养成一个租户。
 *
 * 和 `create` 的区别只有三点，但每一点都不能省：
 *   1. 数据库用现有的那个（不建 `charm_<id>`），数据原样留着；
 *   2. 所有者令牌沿用原来的（用户的浏览器里存着它，换掉等于把所有人踢出去）；
 *   3. 端口沿用原来的（nginx 不用改，出问题时回退也简单）。
 *
 * 邮箱**照常继承**——这里没有「第二个租户」的风险，因为被收养的就是原来那个人，
 * 这份配置本来就是他的。`create` 里禁止继承是因为那是新用户。
 */
async function adopt(id, { name = "", dbName, port, gwPort, from = LEGACY_ENV } = {}) {
  assertId(id);
  mkdirSync(TENANT_DIR, { recursive: true });

  const source = readEnvFile(from);
  if (!source.DATABASE_URL) throw new Error(`${from} 里没有 DATABASE_URL，无法收养`);
  if (!source.CHARM_OWNER_TOKEN) throw new Error(`${from} 里没有 CHARM_OWNER_TOKEN，无法收养`);

  const dbMatch = /\/([a-z0-9_]+)(?:\?|$)/.exec(source.DATABASE_URL);
  const adoptedDb = dbName || dbMatch?.[1];
  if (!adoptedDb) throw new Error("无法从 DATABASE_URL 判断数据库名，请用 --db 指定");

  const exists = sqlAsPostgres(`select 1 from pg_database where datname = '${adoptedDb}'`).trim();
  if (!exists) throw new Error(`数据库 ${adoptedDb} 不存在。收养只接管已有数据，不会新建库。`);

  const app = Number(port) || Number(source.PORT) || 8787;
  const gw = Number(gwPort) || Number(source.CHARM_GATEWAY_PORT) || 8790;

  // 端口冲突检查：除了旧的 charm-server / charm-gateway，别人不该占着。
  // 这两个就是我们要替换掉的，所以允许。
  if (portBusy(app)) {
    const owner = portOwner(app);
    if (!/charm-server|charm-gateway/.test(owner)) {
      throw new Error(`端口 ${app} 被别的进程占着（${owner || "未知"}），先停掉它再收养`);
    }
    console.log(`端口 ${app} 当前由 ${owner} 占用——正是要替换的旧单元，继续`);
  }

  // 中转令牌：平台密钥不进租户，换成只属于这个人的一把。
  const { relayUrl, relayToken } = issueRelayToken(id);

  const lines = [
    `# 租户 ${id}：由 ${from} 收养而来。`,
    `# 数据在原库里没动过；令牌、邮箱都沿用原来的。`,
    `CHARM_TENANT_ID=${id}`,
    `PORT=${app}`,
    `CHARM_GATEWAY_PORT=${gw}`,
    `HOST=127.0.0.1`,
    `NODE_ENV=production`,
    `CHARM_API_BASE=http://127.0.0.1:${app}`,
    `DATABASE_URL=${source.DATABASE_URL}`,
    `CHARM_OWNER_TOKEN=${source.CHARM_OWNER_TOKEN}`,
    `CHARM_INTERNAL_TOKEN=${source.CHARM_INTERNAL_TOKEN}`,
    `CHARM_TZ_OFFSET_MINUTES=${source.CHARM_TZ_OFFSET_MINUTES || "480"}`,
    "",
    // 平台密钥**不进这里**：改成从中转站换一个只属于这个人的令牌。
    //
    // 原来这里直接复制 `DEEPSEEK_API_KEY`，意味着一处泄漏（备份、误传、某人自己的
    // 疏忽）就等于平台密钥泄漏，而平台密钥能花光整个账号的钱。现在租户拿到的是
    // `relay_…`，只在本机有效、可单独吊销、有额度上限。
    `DEEPSEEK_BASE_URL=${relayUrl}`,
    `DEEPSEEK_API_KEY=${relayToken}`,
    "",
    `MAIL_IMAP_USER=${source.MAIL_IMAP_USER || ""}`,
    `MAIL_IMAP_HOST=${source.MAIL_IMAP_HOST || ""}`,
    `MAIL_IMAP_PASSWORD=${source.MAIL_IMAP_PASSWORD || ""}`,
    `MAIL_SMTP_HOST=${source.MAIL_SMTP_HOST || ""}`,
    `MAIL_SMTP_PORT=${source.MAIL_SMTP_PORT || ""}`,
    `CHARM_MAIL_OWNER_EMAIL=${source.CHARM_MAIL_OWNER_EMAIL || ""}`,
    `MAIL_ALLOW_MODEL=${source.MAIL_ALLOW_MODEL || "0"}`,
    `MAIL_ALLOW_SEND=${source.MAIL_ALLOW_SEND || "0"}`,
    "",
  ];
  const envPath = tenantEnvPath(id);
  writeFileSync(envPath, lines.join("\n"), { mode: 0o600 });
  chmodSync(envPath, 0o600);
  run("chown", ["root:root", envPath]);
  console.log(`已写 ${envPath}（app=${app} gw=${gw} db=${adoptedDb}）`);

  run("systemctl", ["daemon-reload"]);
  console.log("");
  console.log(`租户 ${id} 已就绪，但**旧服务还在跑**。切换顺序：`);
  console.log(`  1. systemctl stop charm-server charm-gateway`);
  console.log(`  2. systemctl disable charm-server charm-gateway`);
  console.log(`  3. systemctl enable --now charm-tenant@${id} charm-tenant-gw@${id}`);
  console.log(`  4. curl http://127.0.0.1:${app}/health`);
  console.log(`旧单元刻意不自动停：中途失败时线上仍然是活的，可以先回退。`);
}

/** 端口上有没有人在听。 */
function portBusy(port) {
  try {
    const out = run("ss", ["-tlnH", `sport = :${port}`], { encoding: "utf8" });
    return out.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * 给这个租户签发一个中转令牌，并返回中转地址。
 *
 * 为什么由这里签发而不是让人手工跑一遍：创建租户时必须拿到一个能用的令牌，否则
 * 起来就是个退化实例（缺密钥会拒绝启动）。让步骤自动完成，失败也能在这里报清楚。
 *
 * 中转不可用时不静默跳过——那会让租户拿到空密钥、启动即失败，而错误信息指向
 * 「配置不完整」，排查会往完全错误的方向走。
 */
function findRelayTokenTool() {
  const candidates = [
    path.join(HERE, "..", "relay", "relay-token.mjs"),
    "/opt/charm/charm/relay/relay-token.mjs",
  ];
  return candidates.find((p) => existsSync(p)) || "";
}

function issueRelayToken(tenantId) {
  const relayUrl = (process.env.CHARM_RELAY_URL || "http://127.0.0.1:8795").trim();
  const tool = findRelayTokenTool();
  if (!tool) {
    throw new Error(
      `找不到 relay-token.mjs：中转未安装。租户必须走中转，不能把平台密钥复制进它的 env。`
    );
  }
  const out = run("node", [tool, "issue", tenantId], { encoding: "utf8" });
  const m = /^token=(.+)$/m.exec(out);
  if (!m) throw new Error(`签发中转令牌失败：${out.slice(0, 200)}`);
  return { relayUrl, relayToken: m[1].trim() };
}

function revokeRelayTokens(tenantId) {
  const tool = findRelayTokenTool();
  if (!tool) return;
  try {
    const out = run("node", [tool, "revoke", tenantId], { encoding: "utf8" }).trim();
    if (out) console.log(out);
  } catch (e) {
    console.warn(`吊销中转令牌失败（可手工执行 relay-token.mjs revoke ${tenantId}）：${e.message}`);
  }
}

/** 从已有配置里取 charm 数据库角色的口令；不依赖单独的 db-password 文件。 */
function resolveDbPassword(previous, ids) {
  const extract = (url) => {
    const m = /:\/\/[^:]+:([^@]+)@/.exec(String(url || ""));
    return m ? m[1] : "";
  };
  const candidates = [
    previous.DATABASE_URL,
    readEnvFile(tenantEnvPath("default")).DATABASE_URL,
    ...ids.filter((x) => x !== "default").map((x) => readEnvFile(tenantEnvPath(x)).DATABASE_URL),
    readEnvFile(LEGACY_ENV).DATABASE_URL,
    readEnvFile(RELAY_ENV).CHARM_RELAY_DATABASE_URL,
  ];
  for (const url of candidates) {
    const pw = extract(url);
    if (pw) return pw;
  }
  if (existsSync("/etc/charm/db-password")) {
    const pw = readFileSync("/etc/charm/db-password", "utf8").trim();
    if (pw) return pw;
  }
  throw new Error(
    "找不到数据库角色 charm 的口令（已查当前租户、/etc/charm/tenants/*.env、charm.env、relay.env）"
  );
}

/** 等实例就绪并完成建表：`/health` 不碰库，只有带令牌的 `/v1/me` 返回 200 才证明表都建好了。 */
async function waitForAppReady(appPort, ownerToken, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "未响应";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${appPort}/v1/me`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
        signal: AbortSignal.timeout(2000),
      });
      if (res.ok) return;
      lastError = `HTTP ${res.status}`;
    } catch (e) {
      lastError = e.message || String(e);
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`实例 127.0.0.1:${appPort} 在 ${timeoutMs}ms 内未就绪（最后结果：${lastError}）`);
}

/** 用超级用户为租户库启用全套 RLS（角色权限 + 认证函数 + 16 张表强制策略），并当场验核。 */
function applyRls(dbName) {
  if (!existsSync(RLS_SQL)) {
    throw new Error(`找不到 ${RLS_SQL}，无法启用行级安全`);
  }
  run(
    "sudo",
    ["-u", "postgres", "psql", "-v", "ON_ERROR_STOP=1", "-d", dbName, "-f", RLS_SQL],
    { cwd: "/", stdio: "pipe" }
  );
  const check = sqlAsPostgres(
    `select
       (select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relname like 'charm_%'
          and c.relkind = 'r' and c.relrowsecurity and c.relforcerowsecurity),
       (select count(*)::int from pg_proc p
          join pg_namespace n on n.oid = p.pronamespace
          join pg_roles r on r.oid = p.proowner
        where n.nspname = 'public'
          and p.proname in ('charm_device_owner', 'charm_pairing_owner')
          and p.prosecdef and r.rolbypassrls),
       (has_table_privilege('charm_auth', 'public.charm_devices', 'SELECT')
        and has_table_privilege('charm_auth', 'public.charm_pairing_codes', 'SELECT'))`,
    dbName
  ).trim();
  const [forcedStr, fnsStr, readableStr] = check.split("|");
  const forced = Number(forcedStr);
  const fns = Number(fnsStr);
  const readable = readableStr === "t";
  if (forced < 16 || fns < 2 || !readable) {
    throw new Error(
      `RLS 校验未通过（库 ${dbName}：forced=${forced} fns=${fns} auth_readable=${readable}）`
    );
  }
  console.log(`已为 ${dbName} 启用全套 RLS（forced=${forced}, fns=${fns}, auth_readable=true）`);
}

/** 重新生成 nginx 租户路由并校验重载，等新 worker 接管后再返回。本机没装 nginx 时静默跳过。 */
async function syncNginx() {
  if (!existsSync(NGINX_GEN)) return;
  try {
    run("which", ["nginx"], { stdio: "ignore" });
  } catch {
    return;
  }
  const out = run("node", [NGINX_GEN], { encoding: "utf8" }).trim();
  if (out) console.log(out);
  run("nginx", ["-t"], { stdio: "pipe" });
  try {
    run("systemctl", ["is-active", "--quiet", "nginx"]);
  } catch {
    console.log("nginx 未运行，已生成配置但未重载");
    return;
  }

  // `systemctl reload nginx` 发完 SIGHUP 就立刻返回，此时旧 worker 还在接请求，
  // 紧接着访问新建/刚删的入口会短暂 404 或 502。等新 worker 出现并接管后再返回。
  const workerPids = () => {
    try {
      const master = run("systemctl", ["show", "-p", "MainPID", "--value", "nginx"]).trim();
      if (!master || master === "0") return [];
      return run("pgrep", ["-P", master]).trim().split(/\s+/).filter(Boolean);
    } catch {
      return [];
    }
  };
  const before = new Set(workerPids());
  run("systemctl", ["reload", "nginx"]);
  if (before.size > 0) {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const now = workerPids();
      if (now.length > 0 && now.every((pid) => !before.has(pid))) break;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  console.log("nginx 配置校验通过并已重载");
}

/** 谁占着这个端口。返回 systemd 单元名（不是进程名）。
 *
 * `ss` 报的是 `node`，靠进程名分不出这是 charm-server 还是别的 node 进程。
 * 真正要看的是这个 pid 属于哪个 unit——那才是「能不能停」的依据。
 */
function portOwner(port) {
  try {
    const out = run("bash", [
      "-c",
      `ss -tlnpH 'sport = :${port}' 2>/dev/null | grep -oE 'pid=[0-9]+' | head -1 | cut -d= -f2`,
    ]).trim();
    if (!out) return "";
    const unit = run("bash", [
      "-c",
      `cat /proc/${out}/cgroup 2>/dev/null | grep -oE '[a-z-]+\\.service' | head -1`,
    ]).trim();
    return unit || `pid ${out}`;
  } catch {
    return "";
  }
}

async function create(id, { name = "", port = 0, tz = "480", mailUser = "", mailHost = "", mailPassword = "", smtpHost = "", smtpPort = "", mailOwner = "" } = {}) {
  assertId(id);
  mkdirSync(TENANT_DIR, { recursive: true });

  const dbName = dbNameFor(id);
  const envPath = tenantEnvPath(id);
  const previous = readEnvFile(envPath);
  const ids = existingIds();
  const existingApp = Number(previous.PORT) || 0;
  const existingGw = Number(previous.CHARM_GATEWAY_PORT) || 0;
  const { app, gw } =
    existingApp && existingGw && !port
      ? { app: existingApp, gw: existingGw }
      : allocatePorts(
          ids.filter((x) => x !== id),
          Number(port) || 0
        );

  // 已有值一律复用：重跑 create 不该把某人的令牌或密钥悄悄换掉。
  const ownerToken = previous.CHARM_OWNER_TOKEN || randomBytes(32).toString("base64url");
  const internalToken = previous.CHARM_INTERNAL_TOKEN || randomBytes(32).toString("base64url");

  // 中转令牌：已经有了就复用，没有才签发。
  //
  // 复用的是「这个人的 env 里已经写着的那个」。重跑 create 时再签一把会让旧令牌
  // 留在中转库里没人用，而新令牌又没进任何正在运行的进程。
  const relayUrl = (process.env.CHARM_RELAY_URL || "http://127.0.0.1:8795").trim();
  let relayToken = previous.DEEPSEEK_API_KEY || "";
  if (!relayToken.startsWith("relay_")) {
    // 旧值可能是平台密钥（历史遗留）。**不沿用它**，重新签一把。
    relayToken = issueRelayToken(id).relayToken;
  }

  // 1) 数据库
  const exists = sqlAsPostgres(`select 1 from pg_database where datname = '${dbName}'`).trim();
  if (!exists) {
    sqlAsPostgres(`create database ${dbName} owner ${OWNER}`);
    console.log(`已创建数据库 ${dbName}`);
  } else {
    console.log(`数据库 ${dbName} 已存在，跳过`);
  }
  sqlAsPostgres(`grant all privileges on database ${dbName} to ${OWNER}`);

  // 2) 属主角色口令：从已有租户或遗留配置读取，不再依赖已删的 db-password。
  const dbPassword = resolveDbPassword(previous, ids);

  // 3) 环境文件：这个人的全部配置，一处。
  //
  // 有两类键，处理方式不同，这是这次改动里最要紧的区分：
  //
  //   - **平台键**（DEEPSEEK_API_KEY）：方案 2 是平台统一付费，所以它可以继承旧的
  //     那份配置。新用户不需要自己申请 key。
  //   - **个人键**（邮箱、时区）：**绝不继承**。邮箱是某一个人的，继承会让第二个
  //     租户读到第一个人的收件箱——那正是隔离要防的事。
  //
  // 时区算个人键而不是平台键：它决定「明天」「早上七点半」是几点，跟着人走。

  const lines = [
    `# 租户 ${id}：这个文件只属于这一个人。`,
    `# 数据库、令牌、密钥、邮箱全在这里——不要和别人的合成一份。`,
    `CHARM_TENANT_ID=${id}`,
    `PORT=${app}`,
    `CHARM_GATEWAY_PORT=${gw}`,
    `HOST=127.0.0.1`,
    `NODE_ENV=production`,
    // 网关找自己的 app。放这里而不是 systemd 单元里：否则改端口要改两个文件，
    // 漏一处就是「网页能开、语音不通」，而且没有任何报错。
    `CHARM_API_BASE=http://127.0.0.1:${app}`,
    `DATABASE_URL=postgres://${OWNER}:${dbPassword}@127.0.0.1:5432/${dbName}`,
    `CHARM_OWNER_TOKEN=${ownerToken}`,
    `CHARM_INTERNAL_TOKEN=${internalToken}`,
    `CHARM_TZ_OFFSET_MINUTES=${previous.CHARM_TZ_OFFSET_MINUTES || tz}`,
    "",
    "# DeepSeek：走中转。这里只是一个只属于这个人的 relay 令牌，",
    "# 不是平台密钥——平台密钥只在 /etc/charm/relay.env 里，租户进程看不到。",
    `DEEPSEEK_BASE_URL=${relayUrl}`,
    `DEEPSEEK_API_KEY=${relayToken}`,
    "",
    "# 邮箱：**属于这个人，不继承**。留空则邮件功能对他关闭——",
    "# 安全默认是「没有邮箱」，而不是「用上一个人的邮箱」。",
    `MAIL_IMAP_USER=${previous.MAIL_IMAP_USER || mailUser}`,
    `MAIL_IMAP_HOST=${previous.MAIL_IMAP_HOST || mailHost}`,
    `MAIL_IMAP_PASSWORD=${previous.MAIL_IMAP_PASSWORD || mailPassword}`,
    `MAIL_SMTP_HOST=${previous.MAIL_SMTP_HOST || smtpHost}`,
    `MAIL_SMTP_PORT=${previous.MAIL_SMTP_PORT || smtpPort}`,
    `CHARM_MAIL_OWNER_EMAIL=${previous.CHARM_MAIL_OWNER_EMAIL || mailOwner}`,
    `MAIL_ALLOW_MODEL=${previous.MAIL_ALLOW_MODEL || "0"}`,
    `MAIL_ALLOW_SEND=${previous.MAIL_ALLOW_SEND || "0"}`,
    "",
  ];
  writeFileSync(envPath, lines.join("\n"), { mode: 0o600 });
  chmodSync(envPath, 0o600);
  run("chown", ["root:root", envPath]);
  console.log(`已写 ${envPath}（app=${app} gw=${gw} db=${dbName}）`);

  // 4) 起服务并等它把表建齐
  run("systemctl", ["daemon-reload"]);
  run("systemctl", ["enable", "--now", `charm-tenant@${id}.service`]);
  run("systemctl", ["enable", "--now", `charm-tenant-gw@${id}.service`]);
  await waitForAppReady(app, ownerToken);

  // 5) 用超级用户启用全套 RLS（角色权限 + 认证函数 + 16 张表强制策略）
  applyRls(dbName);

  // 6) 生成 nginx 租户路由并重载，外部入口立刻可用
  await syncNginx();

  const domain = publicDomain();
  console.log("");
  console.log(`租户 ${id} 已创建`);
  console.log(`  网页   https://${domain}/u/${id}/ （本机 http://127.0.0.1:${app}/）`);
  console.log(`  语音   wss://${domain}/xiaozhi/${id}/v1/ （本机 ws://127.0.0.1:${gw}/xiaozhi/v1/）`);
  console.log(`  令牌   ${ownerToken}`);
  console.log(`         （这是唯一一次打印。文件在 ${envPath}，600 权限。）`);
}

function list() {
  const ids = existingIds();
  if (!ids.length) {
    console.log("还没有租户。");
    return;
  }
  const domain = publicDomain();
  for (const id of ids) {
    const env = readEnvFile(tenantEnvPath(id));
    let appState = "?";
    try {
      appState = run("systemctl", ["is-active", `charm-tenant@${id}.service`]).trim();
    } catch {
      appState = "inactive";
    }
    let gwState = "?";
    try {
      gwState = run("systemctl", ["is-active", `charm-tenant-gw@${id}.service`]).trim();
    } catch {
      gwState = "inactive";
    }
    const keyState = (env.DEEPSEEK_API_KEY || "").trim() ? "有" : "缺";
    const dbMatch = /\/([a-z0-9_]+)(?:\?|$)/.exec(env.DATABASE_URL || "");
    const actualDb = dbMatch ? dbMatch[1] : dbNameFor(id);
    const url = id === "default" ? `https://${domain}/` : `https://${domain}/u/${id}/`;
    console.log(
      `${id.padEnd(14)} app=${String(env.PORT || "?").padEnd(6)}(${appState.padEnd(8)}) ` +
        `gw=${String(env.CHARM_GATEWAY_PORT || "?").padEnd(6)}(${gwState.padEnd(8)}) ` +
        `key=${keyState} db=${actualDb} url=${url}`
    );
  }
}

function systemctlAll(action, id) {
  assertId(id);
  for (const unit of [`charm-tenant@${id}.service`, `charm-tenant-gw@${id}.service`]) {
    try {
      run("systemctl", [action, unit], { stdio: "inherit" });
    } catch {
      console.log(`  ${unit} ${action} 失败`);
    }
  }
}

async function remove(id, { keepData = false } = {}) {
  assertId(id);
  for (const unit of [`charm-tenant-gw@${id}.service`, `charm-tenant@${id}.service`]) {
    try {
      run("systemctl", ["disable", "--now", unit], { stdio: "ignore" });
    } catch {
      /* 已经停了 */
    }
  }
  const envPath = tenantEnvPath(id);
  if (existsSync(envPath)) unlinkSync(envPath);

  // 吊销这个租户的中转令牌：删掉租户后旧令牌不该还能花平台的钱。
  revokeRelayTokens(id);

  if (!keepData) {
    const dbName = dbNameFor(id);
    try {
      // 刚停服务时连接可能还没完全断开；先踢掉残留会话再删库。
      sqlAsPostgres(
        `select pg_terminate_backend(pid) from pg_stat_activity where datname = '${dbName}' and pid <> pg_backend_pid()`
      );
      sqlAsPostgres(`drop database if exists ${dbName}`);
      console.log(`已删除数据库 ${dbName}`);
    } catch (e) {
      console.log(`删除数据库失败（可手工处理）：${e.message}`);
    }
  } else {
    console.log("保留了数据库与数据。");
  }

  // 同步清理 nginx 路由并重载，删掉的入口立刻回 404 而不是 502。
  await syncNginx();
  console.log(`租户 ${id} 已移除`);
}

// ---------- CLI ----------
const [cmd, arg] = process.argv.slice(2);
const flag = (name) => process.argv.includes(name);
const valueOf = (name) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : "";
};

try {
  if (cmd === "create") {
    await create(arg, {
      name: valueOf("--name"),
      port: Number(valueOf("--port")) || 0,
      // 邮箱只能用命令行显式给：它属于这个人，绝不从旧配置继承。
      mailUser: valueOf("--mail-user"),
      mailPassword: valueOf("--mail-password"),
      mailOwner: valueOf("--mail-owner"),
    });
  } else if (cmd === "adopt") {
    await adopt(arg, {
      name: valueOf("--name"),
      dbName: valueOf("--db"),
      port: valueOf("--port"),
      gwPort: valueOf("--gw-port"),
      from: valueOf("--from") || LEGACY_ENV,
    });
  } else if (cmd === "list") list();
  else if (["start", "stop", "restart"].includes(cmd)) systemctlAll(cmd, arg);
  else if (cmd === "remove") await remove(arg, { keepData: flag("--keep-data") });
  else {
    console.log(`用法：
  node tenant.mjs create <id> [--name 显示名] [--port 8787]
                              [--mail-user a@b.c]
                              [--mail-password xxx] [--mail-owner a@b.c]
  node tenant.mjs adopt <id> [--db 库名] [--port 8787] [--gw-port 8790]
                              [--from /etc/charm/charm.env]
  node tenant.mjs list
  node tenant.mjs start|stop|restart <id>
  node tenant.mjs remove <id> [--keep-data]`);
    process.exit(cmd ? 1 : 0);
  }
} catch (e) {
  console.error(`失败：${e.message}`);
  process.exit(1);
}
