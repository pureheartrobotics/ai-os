#!/usr/bin/env node
/**
 * 守护检查：服务挂了要有人告诉你，而不是等你发现用不了。
 *
 * 为什么需要它：到现在为止，任何故障都只有两种发现方式——你碰巧打开页面，
 * 或者我事后翻日志。备份连续几天没跑、网关重启循环、磁盘写满，都不会有人知道。
 *
 * 这个脚本由 cron 每 5 分钟跑一次，检查四件事：
 *
 *   1. `charm-server /health` 能回 200，**并且提醒调度器还在推进**
 *   2. `voice-gateway /health` 能回 200
 *   3. 根分区剩余空间够（低于阈值告警）
 *   4. 最近一次备份不超过 48 小时
 *
 * 第一条比「端口开着」严格：调度器卡住时进程照样活着、每个请求都成功，而提醒
 * 已经停了。那是这个产品唯一不能静默失效的东西。
 *
 * 通知走已有的邮件通道（复用 lib/mail-send.mjs 的 SMTP 凭据），所以不需要额外
 * 的服务或 webhook。
 *
 * **只在状态变化时发信**：每 5 分钟一封「还是坏的」会让人直接把告警静音，
 * 那是比没有告警更糟的结果。持续故障时每 6 小时提醒一次。
 */
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * 应用代码目录。
 *
 * 不能靠 import.meta.url 推算：脚本装到 /usr/local/bin 后，`HERE/../app` 会变成
 * /usr/local/app，而真正的代码在 /opt/charm/charm/app。两种位置都要能跑，所以先看
 * 环境变量，再依次试候选目录。
 */
const APP = (() => {
  const explicit = (process.env.CHARM_APP_DIR || "").trim();
  if (explicit) return explicit;
  const candidates = [
    path.join(HERE, "..", "app"),                    // 仓库内直接运行
    "/opt/charm/charm/app",                          // 装到 /usr/local/bin 后的正规位置
  ];
  for (const c of candidates) {
    if (existsSync(path.join(c, "lib", "mail-send.mjs"))) return c;
  }
  return candidates[0];
})();

/**
 * 从 /etc/charm/charm.env 载入配置。
 *
 * cron 不继承登录 shell 的环境，所以跑起来的进程既没有 SMTP 凭据也没有所有者
 * 令牌——sendMail 会以 send-disabled 直接返回，告警静默丢失。之前正是这样：
 * 检查逻辑对，但一封也发不出去。
 *
 * 只补齐缺失的键：显式传进来的环境变量优先，测试才能覆盖它们。
 */
function loadEnvFile(file = "/etc/charm/charm.env") {
  if (!existsSync(file)) return 0;
  let loaded = 0;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    // 允许带引号的值，去掉成对的引号。
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = value;
      loaded += 1;
    }
  }
  return loaded;
}

const ENV_LOADED = loadEnvFile(process.env.CHARM_ENV_FILE || "/etc/charm/charm.env");

const STATE_FILE = process.env.CHARM_WATCHDOG_STATE || "/var/backups/charm/watchdog.json";
const BACKUP_DIR = process.env.CHARM_BACKUP_DIR || "/var/backups/charm";
const SERVER_HEALTH = process.env.CHARM_SERVER_HEALTH || "http://127.0.0.1:8787/health";
/**
 * 告警里要让收信人去查的单元名。
 *
 * 单人部署已经改成租户实例（`charm-tenant@<id>`），旧的 `charm-server` /
 * `charm-gateway` 已移除。写死旧名字会让收到信的人去 status 一个不存在的单元，
 * 然后以为问题更严重——排查提示本身成了误导。
 *
 * 默认值对应现在的部署；换租户 id 时用环境变量覆盖。
 */
const UNIT_APP = process.env.CHARM_WATCHDOG_APP_UNIT || "charm-tenant@default";
const UNIT_GW = process.env.CHARM_WATCHDOG_GW_UNIT || "charm-tenant-gw@default";
const GATEWAY_HEALTH = process.env.CHARM_GATEWAY_HEALTH || "http://127.0.0.1:8790/health";
/** 根分区剩余低于这个百分比就告警。20% 是给 pg_dump 和日志留的余量。 */
const MIN_FREE_DISK_PCT = Number(process.env.CHARM_MIN_FREE_DISK_PCT || 20);
/** 备份超过这个小时数算过期。每天备份一次，48 小时意味着至少漏了一天。 */
const MAX_BACKUP_AGE_H = Number(process.env.CHARM_MAX_BACKUP_AGE_H || 48);
/** 持续故障时的重复提醒间隔。 */
const REALERT_H = Number(process.env.CHARM_REALERT_H || 6);

/** 单次检查的超时：挂了的路由不该让 watchdog 自己也挂住。 */
const PROBE_TIMEOUT_MS = 8000;

async function probe(url, { scheduler = false } = {}) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    if (!res.ok) return { ok: false, detail: `HTTP ${res.status}` };
    // Both endpoints carry `ok`. A 200 with ok:false is the interesting case:
    // the process answers but is degraded, and "ok=false" alone would tell the
    // reader nothing about what to fix.
    const body = await res.json().catch(() => null);
    // Only charm-server runs the reminder scheduler. Judging the gateway by a
    // `scheduler` field would be reading a claim it never made.
    if (scheduler && body?.scheduler?.enabled && body.scheduler.ok === false) {
      const age = body.scheduler.last_tick_age_ms;
      const fails = body.scheduler.consecutive_failures;
      const why =
        typeof fails === "number" && fails > 0
          ? `连续 ${fails} 轮扫描失败：${body.scheduler.last_error || "原因未知"}`
          : typeof age === "number"
            ? `已 ${Math.round(age / 1000)} 秒没有完成一轮`
            : "从未完成一轮";
      return { ok: false, detail: `提醒调度停摆（${why}）` };
    }
    if (body && body.ok === false) return { ok: false, detail: "ok=false" };
    return { ok: true, detail: "" };
  } catch (e) {
    return { ok: false, detail: String(e.message || e).slice(0, 120) };
  }
}

function freeDiskPercent() {
  // Node 没有暴露 statfs，调用 df 是这里最省事的做法。
  const out = execFileSync("df", ["-P", "/"], { encoding: "utf8" });
  const line = out.trim().split("\n").pop() || "";
  const parts = line.split(/\s+/);
  // df -P 的最后一列是挂载点，倒数第二列是已用百分比
  const pct = parts.find((p) => /^\d+%$/.test(p));
  return pct ? 100 - Number(pct.replace("%", "")) : null;
}

function newestBackupAgeHours() {
  // 目录不存在就是「从未备份过」，必须当作最老，而不是「没法判断所以跳过」。
  // 之前这里返回 null，调用方看到 null 就整项不检查——备份从没跑过的机器因此
  // 永远不告警，而这正是最该告警的情况。
  if (!existsSync(BACKUP_DIR)) return Infinity;
  const dumps = readdirSync(BACKUP_DIR).filter((f) => f.startsWith("charm-") && f.endsWith(".dump"));
  if (!dumps.length) return Infinity;
  let newest = 0;
  for (const f of dumps) {
    const m = statSync(path.join(BACKUP_DIR, f)).mtimeMs;
    if (m > newest) newest = m;
  }
  return (Date.now() - newest) / 3_600_000;
}

function loadState() {
  try {
    return JSON.parse(readFileSync(STATE_FILE, "utf8"));
  } catch {
    return { failing: false, lastNotifiedAt: 0, since: 0 };
  }
}

function saveState(state) {
  try {
    // 每一轮都记下运行时间，包括出错的那些。这是「看守看守者」唯一的信号：
    // 服务端读这个时间，发现它太久没动就自己发信。
    writeFileSync(STATE_FILE, JSON.stringify({ ...state, lastRunAt: Date.now() }, null, 2));
  } catch {
    // 状态写不进去只会导致重复告警，不该让检查本身失败。
  }
}

async function sendAlert(subject, body) {
  // 演练模式：只把要发的内容打到 stdout，不真发信。
  // 测试用它在不接 SMTP 的情况下断言告警内容，也方便上线前先看一眼。
  if (process.env.CHARM_WATCHDOG_DRY_RUN === "1") {
    console.log(`[dry-run] ${subject}`);
    console.log(body);
    return true;
  }

  // 动态导入，让「没有邮件配置」时也能跑完检查（只是不发信）。
  try {
    const { sendMail, sendConfig } = await import(path.join(APP, "lib", "mail-send.mjs"));
    const { ownerWorkspaceKey } = await import(path.join(APP, "lib", "owner.mjs"));
    const { runAs } = await import(path.join(APP, "lib", "tenant-context.mjs"));

    const config = sendConfig();
    if (!config.configured) {
      console.error("[watchdog] 邮件未配置，无法发告警：", config.reason);
      return false;
    }
    // sendMail 写 charm_mail_sent 审计记录受 RLS 约束，必须带上所有者身份上下文；
    // 缺少 runAs 时 SMTP 已发出但写库抛 42501，导致未落盘 watchdog.json 而每 5 分钟重复发信。
    const ownerKey = ownerWorkspaceKey();
    const result = await runAs(ownerKey, () =>
      sendMail(ownerKey, {
        to: config.user,
        subject,
        body,
      })
    );
    if (!result.ok) {
      console.error("[watchdog] 发信失败：", result.reason);
      return false;
    }
    return true;
  } catch (e) {
    // 兜底：无论邮件或审计写库发生什么异常，都不允许跳过后面的 saveState()，
    // 否则状态文件永远停在旧时间并陷入每 5 分钟轰炸邮箱的死循环。
    console.error("[watchdog] 发信异常：", e?.message || e);
    return false;
  }
}

async function main() {
  const checks = [];

  const server = await probe(SERVER_HEALTH, { scheduler: true });
  checks.push({ name: "charm-server", ...server });

  const gateway = await probe(GATEWAY_HEALTH);
  checks.push({ name: "voice-gateway", ...gateway });

  let free = null;
  try {
    free = freeDiskPercent();
  } catch (e) {
    checks.push({ name: "disk", ok: false, detail: `df 失败：${String(e.message).slice(0, 80)}` });
  }
  if (free !== null) {
    checks.push({
      name: "disk",
      ok: free >= MIN_FREE_DISK_PCT,
      detail: free >= MIN_FREE_DISK_PCT ? "" : `剩余 ${free.toFixed(0)}%（阈值 ${MIN_FREE_DISK_PCT}%）`,
    });
  }

  let backupAge = null;
  try {
    backupAge = newestBackupAgeHours();
  } catch (e) {
    checks.push({ name: "backup", ok: false, detail: `读取失败：${String(e.message).slice(0, 80)}` });
  }
  if (backupAge !== null) {
    const ok = backupAge <= MAX_BACKUP_AGE_H;
    checks.push({
      name: "backup",
      ok,
      detail: ok ? "" : backupAge === Infinity ? "没有备份文件" : `最近备份 ${backupAge.toFixed(1)} 小时前`,
    });
  }

  const failing = checks.filter((c) => !c.ok);
  const state = loadState();
  const now = Date.now();

  // 故障「换了内容」也要告警。
  //
  // 只按「是否在故障中」抑制的话：网关坏了发出告警，用户去修网关期间数据库又写满，
  // 第二条告警会被 6 小时窗口吃掉——那是最需要立刻知道的时候。
  const failingNames = failing.map((c) => c.name).sort().join(",");
  const previousNames = (state.failingNames || []).slice().sort().join(",");
  const changed = failingNames !== previousNames;

  if (failing.length === 0) {
    // 恢复：只在上一轮是坏的时候发一封，说明好了。
    if (state.failing) {
      const downMin = state.since ? Math.round((now - state.since) / 60_000) : null;
      await sendAlert(
        "Charm 恢复正常",
        [
          "之前报警的问题已经恢复。",
          downMin !== null ? `持续约 ${downMin} 分钟。` : "",
          "",
          "当前状态：",
          ...checks.map((c) => `- ${c.name}: 正常`),
        ]
          .filter(Boolean)
          .join("\n")
      );
    }
    saveState({ failing: false, failingNames: [], lastNotifiedAt: 0, since: 0 });
    return;
  }

  // 故障中：首次立刻发，之后每 REALERT_H 小时提醒一次。
  const firstTime = !state.failing;
  const dueForRepeat = state.lastNotifiedAt && now - state.lastNotifiedAt > REALERT_H * 3_600_000;

  if (firstTime || dueForRepeat || changed) {
    const subject = `Charm 异常：${failing.map((c) => c.name).join("、")}`;
    const body = [
      `发现 ${failing.length} 项异常：`,
      "",
      ...failing.map((c) => `- ${c.name}: ${c.detail || "无响应"}`),
      "",
      "其余检查：",
      ...checks.filter((c) => c.ok).map((c) => `- ${c.name}: 正常`),
      "",
      "排查：",
      // 用实际的单元名，而不是写死的旧名字。
      //
      // 单人部署已经改成租户实例（charm-tenant@<id>），旧单元 charm-server /
      // charm-gateway 已移除。告警里还写着旧名字，收到信的人会去 status 一个不存在的
      // 单元，然后以为问题更严重了——排查提示本身成了误导。
      `- 服务状态：systemctl status ${UNIT_APP} ${UNIT_GW}`,
      `- 最近日志：journalctl -u ${UNIT_APP} -n 50`,
      "- 磁盘：df -h /",
      "- 备份：ls -lh " + BACKUP_DIR,
    ].join("\n");

    const sent = await sendAlert(subject, body);
    if (sent) {
      saveState({
        failing: true,
        failingNames: failing.map((c) => c.name),
        lastNotifiedAt: now,
        since: state.since || now,
      });
    } else {
      // 发不出去也要记状态，否则每 5 分钟重试一次发送。
      saveState({
        failing: true,
        failingNames: failing.map((c) => c.name),
        lastNotifiedAt: now,
        since: state.since || now,
      });
    }
    console.error("[watchdog]", subject);
    process.exitCode = 1;
  } else {
    saveState({
      ...state,
      failing: true,
      failingNames: failing.map((c) => c.name),
      since: state.since || now,
    });
    console.error("[watchdog] 仍异常，本轮不重复发信：", failing.map((c) => c.name).join("、"));
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error("[watchdog] 自身失败：", e);
  process.exitCode = 2;
});
