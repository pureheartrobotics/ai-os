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
import { mkdtemp, rm, mkdir, writeFile, utimes } from "node:fs/promises";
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

test("a stale backup alerts even when everything else is fine", async () => {
  const a = await startProbe(18805, true);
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
