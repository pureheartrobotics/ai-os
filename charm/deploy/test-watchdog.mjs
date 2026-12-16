/**
 * 守护检查。
 *
 * 这个脚本的价值全在「什么时候发信」：漏报等于没有告警，而每 5 分钟重复一封
 * 会让人直接静音，那比不告警更糟。所以测的重点是四种状态的切换，而不是它能不能跑。
 *
 * 用 dry-run 模式断言告警内容，不接真实 SMTP。
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm, mkdir, writeFile, utimes, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { after, test } from "node:test";

const here = path.dirname(fileURLToPath(import.meta.url));
const WATCHDOG = path.join(here, "watchdog.mjs");

const dir = await mkdtemp(path.join(tmpdir(), "charm-watchdog-"));
const backups = path.join(dir, "backups");

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** 起一个健康端点：healthy 为 false 时返回 500。 */
async function startProbe(port, healthy) {
  const server = createServer((_req, res) => {
    if (!healthy) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return server;
}

/** 起一个「进程活着但调度停摆」的端点：200 + ok:false。 */
async function startDegraded(port, scheduler) {
  return startHealthBody(port, { ok: false, scheduler });
}

/** 起一个返回指定健康体的端点，用来构造服务器真会产生的各种组合。 */
async function startHealthBody(port, body) {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return server;
}

/** 跑一次 watchdog，返回 stdout/stderr 与退出码。 */
function runWatchdog(env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [WATCHDOG], {
      env: {
        ...process.env,
        CHARM_WATCHDOG_DRY_RUN: "1",
        // 别让测试机器上的真实配置混进来：断言的是检查逻辑，不是本机环境。
        CHARM_ENV_FILE: path.join(dir, "no-such.env"),
        // 默认每个用例一个状态文件；需要「跨运行」的用例自己传 CHARM_WATCHDOG_STATE。
        CHARM_WATCHDOG_STATE: path.join(dir, `state-${process.hrtime.bigint()}.json`),
        CHARM_BACKUP_DIR: backups,
        CHARM_MIN_FREE_DISK_PCT: "0",
        CHARM_MAX_BACKUP_AGE_H: "48",
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("exit", (code) => resolve({ code, out, err }));
  });
}

/** 放一份刚写的备份，让备份检查通过。 */
async function freshBackup(where = backups) {
  await mkdir(where, { recursive: true });
  const f = path.join(where, "charm-test.dump");
  await writeFile(f, "x");
  const now = new Date();
  await utimes(f, now, now);
}

test("everything healthy: no alert, exit 0", async () => {
  const a = await startProbe(18801, true);
  const b = await startProbe(18802, true);
  await freshBackup();
  try {
    const r = await runWatchdog({
      CHARM_SERVER_HEALTH: "http://127.0.0.1:18801/health",
      CHARM_GATEWAY_HEALTH: "http://127.0.0.1:18802/health",
    });
    assert.equal(r.code, 0);
    assert.equal(r.out.includes("[dry-run]"), false, "健康时不应发信");
  } finally {
    a.close();
    b.close();
  }
});

test("a dead service alerts, naming it", async () => {
  const a = await startProbe(18803, true);
  const b = await startProbe(18804, false);
  await freshBackup();
  try {
    const r = await runWatchdog({
      CHARM_SERVER_HEALTH: "http://127.0.0.1:18803/health",
      CHARM_GATEWAY_HEALTH: "http://127.0.0.1:18804/health",
    });
    assert.equal(r.code, 1);
    assert.match(r.out, /Charm 异常：voice-gateway/);
    assert.match(r.out, /voice-gateway: HTTP 500/);
    // 健康的那个不该出现在故障列表里
    assert.equal(/^charm-server: /m.test(r.out), false);
  } finally {
    a.close();
    b.close();
  }
});

test("a process that answers but stopped scheduling alerts with the reason", async () => {
  // 这是最容易被漏掉的一类故障：端口开着、每个请求都 200，只有提醒不再触发。
  // 只说 ok=false，读信的人无从下手；必须点名是调度停摆、停了多久。
  const a = await startDegraded(18830, {
    enabled: true,
    ok: false,
    last_tick_age_ms: 12 * 60_000,
    ticks: 3,
  });
  const b = await startProbe(18831, true);
  await freshBackup();
  try {
    const r = await runWatchdog({
      CHARM_SERVER_HEALTH: "http://127.0.0.1:18830/health",
      CHARM_GATEWAY_HEALTH: "http://127.0.0.1:18831/health",
    });
    assert.equal(r.code, 1);
    assert.match(r.out, /Charm 异常：charm-server/);
    assert.match(r.out, /提醒调度停摆/);
    assert.match(r.out, /720 秒/);
  } finally {
    a.close();
    b.close();
  }
});

test("a scheduler that never completed a tick is reported as such", async () => {
  const a = await startDegraded(18832, { enabled: true, ok: false, last_tick_age_ms: null, ticks: 0 });
  const b = await startProbe(18833, true);
  await freshBackup();
  try {
    const r = await runWatchdog({
      CHARM_SERVER_HEALTH: "http://127.0.0.1:18832/health",
      CHARM_GATEWAY_HEALTH: "http://127.0.0.1:18833/health",
    });
    assert.equal(r.code, 1);
    assert.match(r.out, /从未完成一轮/);
  } finally {
    a.close();
    b.close();
  }
});

test("a deliberately disabled scheduler is not a fault", async () => {
  // CHARM_SCHEDULER=0 是合法配置（托管形态就是这样）。真实服务器在这种情况下
  // schedulerHealth() 返回 ok:true，所以健康接口是 200 + ok:true；这里照实构造，
  // 断言 watchdog 保持安静。把它报成故障，等于每次刻意关闭都发一封假告警，
  // 而假告警会让人把整个通道静音。
  const a = await startHealthBody(18834, { ok: true, scheduler: { enabled: false, ok: true, last_tick_age_ms: null } });
  const b = await startProbe(18835, true);
  await freshBackup();
  try {
    const r = await runWatchdog({
      CHARM_SERVER_HEALTH: "http://127.0.0.1:18834/health",
      CHARM_GATEWAY_HEALTH: "http://127.0.0.1:18835/health",
    });
    assert.equal(r.code, 0, "调度刻意关闭时应当安静");
    assert.equal(r.out.includes("[dry-run]"), false);
  } finally {
    a.close();
    b.close();
  }
});

test("alert still fires if the server forgets to fold the scheduler into ok", async () => {
  // 防御性的一条：今天 /health 的 ok 已经包含了调度状态，但两者解耦过一次就可能
  // 再解耦。watchdog 自己看 scheduler 字段，不依赖服务器把 ok 算对——因为「调度
  // 停了」是影响最大的失效，而它在 200 里完全看不出来。
  const a = await startHealthBody(18836, {
    ok: true,
    scheduler: { enabled: true, ok: false, last_tick_age_ms: 900_000 },
  });
  const b = await startProbe(18837, true);
  await freshBackup();
  try {
    const r = await runWatchdog({
      CHARM_SERVER_HEALTH: "http://127.0.0.1:18836/health",
      CHARM_GATEWAY_HEALTH: "http://127.0.0.1:18837/health",
    });
    assert.equal(r.code, 1);
    assert.match(r.out, /提醒调度停摆/);
  } finally {
    a.close();
    b.close();
  }
});

test("a scheduler failing every tick names the failure, not just the age", async () => {
  // 数据库连不上时每轮都失败。只说「多少秒没有完成一轮」读起来像变慢，
  // 实际上这一轮什么都没扫、一条提醒都没排。要把原因和次数写出来。
  const a = await startDegraded(18838, {
    enabled: true,
    ok: false,
    last_tick_age_ms: 130_000,
    ticks: 0,
    consecutive_failures: 4,
    last_error: "connect ECONNREFUSED 127.0.0.1:5432",
  });
  const b = await startProbe(18839, true);
  await freshBackup();
  try {
    const r = await runWatchdog({
      CHARM_SERVER_HEALTH: "http://127.0.0.1:18838/health",
      CHARM_GATEWAY_HEALTH: "http://127.0.0.1:18839/health",
    });
    assert.equal(r.code, 1);
    assert.match(r.out, /连续 4 轮扫描失败/);
    assert.match(r.out, /ECONNREFUSED/);
  } finally {
    a.close();
    b.close();
  }
});

test("the gateway is not judged by a scheduler field it never claimed", async () => {
  // 只有 charm-server 跑提醒调度。拿网关的 scheduler 字段下判断，等于替它声明
  // 一件它没说过的事——真实网关的 /health 里根本没有这个字段。
  const a = await startProbe(18840, true);
  const b = await startHealthBody(18841, { ok: true });
  await freshBackup();
  try {
    const r = await runWatchdog({
      CHARM_SERVER_HEALTH: "http://127.0.0.1:18840/health",
      CHARM_GATEWAY_HEALTH: "http://127.0.0.1:18841/health",
    });
    assert.equal(r.code, 0, "网关没有调度器，不该因此告警");
  } finally {
    a.close();
    b.close();
  }
});

test("every run records lastRunAt, even when everything is healthy", async () => {
  // 这是「看守看守者」唯一的信号：charm-server 读这个时间，发现太久没动就自己发信。
  // 只在出故障时才写的话，一切正常时时间戳永远不动，服务会误判 watchdog 已经停了。
  const a = await startProbe(18842, true);
  const b = await startProbe(18843, true);
  await freshBackup();
  const shared = path.join(dir, "state-lastrun.json");
  try {
    const r = await runWatchdog({
      CHARM_SERVER_HEALTH: "http://127.0.0.1:18842/health",
      CHARM_GATEWAY_HEALTH: "http://127.0.0.1:18843/health",
      CHARM_WATCHDOG_STATE: shared,
    });
    assert.equal(r.code, 0);
    const state = JSON.parse(await readFile(shared, "utf8"));
    assert.equal(typeof state.lastRunAt, "number", "健康的一轮也要留下运行时间");
    assert.ok(Date.now() - state.lastRunAt < 60_000, "时间必须是刚才");
  } finally {
    a.close();
    b.close();
  }
});

test("a stale backup alerts even when everything else is fine", async () => {  const a = await startProbe(18805, true);
  const b = await startProbe(18806, true);
  // 独立目录：别的测试留下的新备份会让「最新一份」变新，这条就测不出来了。
  const staleDir = path.join(dir, "backups-stale");
  await mkdir(staleDir, { recursive: true });
  const f = path.join(staleDir, "charm-old.dump");
  await writeFile(f, "x");
  const old = new Date(Date.now() - 72 * 3_600_000);
  await utimes(f, old, old);
  try {
    const r = await runWatchdog({
      CHARM_SERVER_HEALTH: "http://127.0.0.1:18805/health",
      CHARM_GATEWAY_HEALTH: "http://127.0.0.1:18806/health",
      CHARM_BACKUP_DIR: staleDir,
    });
    assert.equal(r.code, 1);
    assert.match(r.out, /backup: 最近备份 7[12]\./);
  } finally {
    a.close();
    b.close();
  }
});

test("a missing backup directory counts as never backed up", async () => {
  // 之前的 bug：目录不存在时函数返回 null，调用方把它当作「这项没法判断」而跳过，
  // 于是从没备份过的机器永远不告警——恰恰是最该告警的情况。
  const a = await startProbe(18820, true);
  const b = await startProbe(18821, true);
  const missing = path.join(dir, "no-such-backup-dir");
  try {
    const r = await runWatchdog({
      CHARM_SERVER_HEALTH: "http://127.0.0.1:18820/health",
      CHARM_GATEWAY_HEALTH: "http://127.0.0.1:18821/health",
      CHARM_BACKUP_DIR: missing,
    });
    assert.equal(r.code, 1);
    assert.match(r.out, /backup: 没有备份文件/);
  } finally {
    a.close();
    b.close();
  }
});

test("a second run while still broken does not repeat the mail", async () => {
  const a = await startProbe(18807, false);
  const b = await startProbe(18808, false);
  await freshBackup();
  const shared = path.join(dir, "state-repeat.json");
  const env = {
    CHARM_SERVER_HEALTH: "http://127.0.0.1:18807/health",
    CHARM_GATEWAY_HEALTH: "http://127.0.0.1:18808/health",
    CHARM_WATCHDOG_STATE: shared,
  };
  try {
    const first = await runWatchdog(env);
    assert.equal(first.out.includes("[dry-run]"), true, "首次故障必须发信");

    const second = await runWatchdog(env);
    assert.equal(second.code, 1, "故障仍在，退出码非零");
    assert.equal(second.out.includes("[dry-run]"), false, "同一故障不该重复发信");
    assert.match(second.err, /本轮不重复发信/);
  } finally {
    a.close();
    b.close();
  }
});

test("recovery sends one message and then stays quiet", async () => {
  const broken = await startProbe(18809, false);
  const healthy = await startProbe(18810, true);
  await freshBackup();
  const shared = path.join(dir, "state-recover.json");
  const env = {
    CHARM_SERVER_HEALTH: "http://127.0.0.1:18809/health",
    CHARM_GATEWAY_HEALTH: "http://127.0.0.1:18810/health",
    CHARM_WATCHDOG_STATE: shared,
  };
  await runWatchdog(env); // 先记下故障
  broken.close();

  // 换到健康端口
  const fixed = await startProbe(18811, true);
  try {
    const recovered = await runWatchdog({
      CHARM_SERVER_HEALTH: "http://127.0.0.1:18811/health",
      CHARM_GATEWAY_HEALTH: "http://127.0.0.1:18810/health",
      CHARM_WATCHDOG_STATE: shared,
    });
    assert.match(recovered.out, /Charm 恢复正常/);

    const again = await runWatchdog({
      CHARM_SERVER_HEALTH: "http://127.0.0.1:18811/health",
      CHARM_GATEWAY_HEALTH: "http://127.0.0.1:18810/health",
      CHARM_WATCHDOG_STATE: shared,
    });
    assert.equal(again.out.includes("[dry-run]"), false, "恢复信只发一次");
  } finally {
    fixed.close();
    healthy.close();
  }
});

test("low disk alerts", async () => {
  const a = await startProbe(18812, true);
  const b = await startProbe(18813, true);
  await freshBackup();
  try {
    // 阈值设成 100%，任何真实磁盘都「不够」，用它稳定触发这一条。
    const r = await runWatchdog({
      CHARM_SERVER_HEALTH: "http://127.0.0.1:18812/health",
      CHARM_GATEWAY_HEALTH: "http://127.0.0.1:18813/health",
      CHARM_MIN_FREE_DISK_PCT: "100",
    });
    assert.equal(r.code, 1);
    assert.match(r.out, /disk: 剩余 \d+%/);
  } finally {
    a.close();
    b.close();
  }
});

test("real sendAlert runs inside runAs(ownerKey) and survives sendMail exceptions without spamming", async () => {
  // 真实踩过的坑：打开 RLS 后，sendMail 写 charm_mail_sent 必须有 currentSpeaker()；
  // 此前没包 runAs 导致 SMTP 已发但写库抛 42501，watchdog 崩在 saveState 之前，每 5 分钟重发一封。
  const fakeApp = path.join(dir, "fake-app");
  const fakeLib = path.join(fakeApp, "lib");
  await mkdir(fakeLib, { recursive: true });
  await writeFile(
    path.join(fakeLib, "tenant-context.mjs"),
    `import { AsyncLocalStorage } from "node:async_hooks";
const s = new AsyncLocalStorage();
export const runAs = (k, fn) => s.run(k, fn);
export const currentSpeaker = () => s.getStore() || "";
`
  );
  await writeFile(
    path.join(fakeLib, "owner.mjs"),
    `export const ownerWorkspaceKey = () => "ws_owner_test";\n`
  );
  const speakerLog = path.join(dir, "speaker-seen.txt");
  await writeFile(
    path.join(fakeLib, "mail-send.mjs"),
    `import { writeFileSync } from "node:fs";
import { currentSpeaker } from "./tenant-context.mjs";
export const sendConfig = () => ({ configured: true, user: "op@example.com" });
export async function sendMail(userKey) {
  writeFileSync(${JSON.stringify(speakerLog)}, JSON.stringify({ userKey, speaker: currentSpeaker() }));
  if (process.env.FAKE_THROW === "1") throw new Error("42501 simulated rls error");
  return { ok: true };
}
`
  );

  const a = await startProbe(18844, false);
  const b = await startProbe(18845, true);
  await freshBackup();
  const statePath = path.join(dir, "state-rls-throw.json");
  try {
    // 1) 即使 sendMail 抛异常，也必须落盘 watchdog.json，下一轮不重复发信。
    const first = await runWatchdog({
      CHARM_WATCHDOG_DRY_RUN: "0",
      CHARM_APP_DIR: fakeApp,
      FAKE_THROW: "1",
      CHARM_SERVER_HEALTH: "http://127.0.0.1:18844/health",
      CHARM_GATEWAY_HEALTH: "http://127.0.0.1:18845/health",
      CHARM_WATCHDOG_STATE: statePath,
    });
    assert.equal(first.code, 1, "发信异常不应以退出码 2 崩掉跳过 saveState");
    const seen = JSON.parse(await readFile(speakerLog, "utf8"));
    assert.equal(seen.userKey, "ws_owner_test");
    assert.equal(seen.speaker, "ws_owner_test", "sendMail 必须在 runAs(ownerKey) 上下文内执行");
    const saved = JSON.parse(await readFile(statePath, "utf8"));
    assert.equal(saved.failing, true);
    assert.ok(saved.lastNotifiedAt > 0, "必须记录 lastNotifiedAt 防止 5 分钟循环轰炸");

    const second = await runWatchdog({
      CHARM_WATCHDOG_DRY_RUN: "0",
      CHARM_APP_DIR: fakeApp,
      FAKE_THROW: "1",
      CHARM_SERVER_HEALTH: "http://127.0.0.1:18844/health",
      CHARM_GATEWAY_HEALTH: "http://127.0.0.1:18845/health",
      CHARM_WATCHDOG_STATE: statePath,
    });
    assert.match(second.err, /本轮不重复发信/);
  } finally {
    a.close();
    b.close();
  }
});
