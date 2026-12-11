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

const TENANT_DIR = "/etc/charm/tenants";
const APP_PORT_BASE = Number(process.env.CHARM_TENANT_APP_PORT_BASE || 18800);
const GW_PORT_BASE = Number(process.env.CHARM_TENANT_GW_PORT_BASE || 18900);
const OWNER = "charm";
/** 从旧部署继承的共享文件；只用来读取一次，之后不再依赖。 */
const LEGACY_ENV = "/etc/charm/charm.env";

const ID_RE = /^[a-z][a-z0-9_-]{1,30}$/;

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: "utf8", ...opts });
}

function sqlAsPostgres(sqlText) {
  return run("sudo", ["-u", "postgres", "psql", "-t", "-A", "-c", sqlText]);
}

/** 只允许安全字符：租户 id 会进文件名、数据库名和 systemd 单元名。 */
function assertId(id) {
  if (!ID_RE.test(String(id || ""))) {
    throw new Error(`租户 id 不合法：${id}（只允许小写字母开头的 a-z0-9_-，2–31 位）`);
  }
}

function tenantEnvPath(id) {
  return path.join(TENANT_DIR, `${id}.env`);
}

function dbNameFor(id) {
  return `charm_${id.replace(/-/g, "_")}`;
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
function issueRelayToken(tenantId) {
  const relayUrl = (process.env.CHARM_RELAY_URL || "http://127.0.0.1:8795").trim();
  const tool = "/opt/charm/charm/relay/relay-token.mjs";
  if (!existsSync(tool)) {
    throw new Error(
      `找不到 ${tool}：中转未安装。租户必须走中转，不能把平台密钥复制进它的 env。`
    );
  }
  const out = run("node", [tool, "issue", tenantId], { encoding: "utf8" });
  const m = /^token=(.+)$/m.exec(out);
  if (!m) throw new Error(`签发中转令牌失败：${out.slice(0, 200)}`);
  return { relayUrl, relayToken: m[1].trim() };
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
  const { app, gw } = allocatePorts(ids, Number(port) || 0);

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
    sqlAsPostgres(`create database ${dbName}`);
    console.log(`已创建数据库 ${dbName}`);
  } else {
    console.log(`数据库 ${dbName} 已存在，跳过`);
  }
  sqlAsPostgres(`grant all privileges on database ${dbName} to ${OWNER}`);

  // 2) 属主角色口令从旧位置读一次，之后只写进这个人的 DATABASE_URL。
  //    `/etc/charm/db-password` 是历史遗留：运行时没有任何代码读它，同一个密码在
  //    DATABASE_URL 里存了第二份。改密码要动两处，改一处就留下一个显示旧密码的文件。
  const legacy = readEnvFile(LEGACY_ENV);
  const dbPassword = (() => {
    const m = /:\/\/[^:]+:([^@]+)@/.exec(previous.DATABASE_URL || legacy.DATABASE_URL || "");
    if (m) return m[1];
    if (existsSync("/etc/charm/db-password")) return readFileSync("/etc/charm/db-password", "utf8").trim();
    return "";
  })();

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

  // 4) 起服务
  run("systemctl", ["daemon-reload"]);
  run("systemctl", ["enable", "--now", `charm-tenant@${id}.service`]);
  run("systemctl", ["enable", "--now", `charm-tenant-gw@${id}.service`]);

  console.log("");
  console.log(`租户 ${id} 已创建`);
  console.log(`  网页   http://127.0.0.1:${app}/`);
  console.log(`  语音   ws://127.0.0.1:${gw}/xiaozhi/v1/`);
  console.log(`  令牌   ${ownerToken}`);
  console.log(`         （这是唯一一次打印。文件在 ${envPath}，600 权限。）`);
}

function list() {
  const ids = existingIds();
  if (!ids.length) {
    console.log("还没有租户。");
    return;
  }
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
    console.log(
      `${id.padEnd(14)} app=${String(env.PORT || "?").padEnd(6)}(${appState.padEnd(8)}) ` +
        `gw=${String(env.CHARM_GATEWAY_PORT || "?").padEnd(6)}(${gwState.padEnd(8)}) ` +
        `key=${keyState} db=${dbNameFor(id)}`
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

  if (!keepData) {
    try {
      sqlAsPostgres(`drop database if exists ${dbNameFor(id)}`);
      console.log(`已删除数据库 ${dbNameFor(id)}`);
    } catch (e) {
      console.log(`删除数据库失败（可手工处理）：${e.message}`);
    }
  } else {
    console.log("保留了数据库与数据。");
  }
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
