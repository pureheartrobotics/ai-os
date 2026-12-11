/**
 * 看守看守者。
 *
 * 测的重点是「谁会被告知」这一层的边界条件：没有装 watchdog 不能算故障、刚停一会儿
 * 不能算、停了要发信、而且不能每 30 秒发一封。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { checkSelfWatch, resetSelfWatch } from "../lib/self-watch.mjs";
import { watchdogHealth, WATCHDOG_STALE_MIN } from "../lib/watchdog-health.mjs";

const dir = await mkdtemp(path.join(tmpdir(), "charm-selfwatch-"));
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

let counter = 0;
async function stateFile(contents) {
  const f = path.join(dir, `s${counter++}.json`);
  if (contents !== undefined) await writeFile(f, JSON.stringify(contents));
  return f;
}

beforeEach(() => resetSelfWatch());

test("没有状态文件时不算故障", async () => {
  // 托管形态根本没有 watchdog，把它报成故障会让每次托管部署都不停发信。
  const f = path.join(dir, "nope.json");
  const h = watchdogHealth({ file: f });
  assert.equal(h.present, false);
  assert.equal(h.ok, true);

  const r = await checkSelfWatch({ file: f });
  assert.equal(r.alerted, false);
  assert.equal(r.reason, "not-installed");
});

test("刚跑过算健康", async () => {
  const now = 1_700_000_000_000;
  const f = await stateFile({ failing: false, lastRunAt: now - 3 * 60_000 });
  const h = watchdogHealth({ now, file: f });
  assert.equal(h.ok, true);
  assert.equal(h.last_run_age_min, 3);
});

test("超过阈值没跑就是停了", async () => {
  const now = 1_700_000_000_000;
  const f = await stateFile({ failing: false, lastRunAt: now - (WATCHDOG_STALE_MIN + 5) * 60_000 });
  const h = watchdogHealth({ now, file: f });
  assert.equal(h.ok, false);
  assert.match(h.detail, /分钟没有自检/);
});

test("文件在但没有运行时间，说明这个 watchdog 没在记", async () => {
  // 老版本留下的文件就是这样。判成健康等于默认它还在跑。
  const f = await stateFile({ failing: false, failingNames: [] });
  const h = watchdogHealth({ file: f });
  assert.equal(h.ok, false);
  assert.match(h.detail, /没有运行记录/);
});

test("文件内容坏了算健康，不误报", async () => {
  // 读到垃圾不等于 watchdog 停了，可能只是写到一半。误报会训练人忽略告警。
  const f = path.join(dir, "garbage.json");
  await writeFile(f, "{ broken");
  const h = watchdogHealth({ file: f });
  assert.equal(h.present, false);
  assert.equal(h.ok, true);
});

test("停摆时发一封信，并说明为什么这封信来自服务本身", async () => {
  const now = 1_700_000_000_000;
  const f = await stateFile({ failing: false, lastRunAt: now - 60 * 60_000 });
  const sent = [];
  const r = await checkSelfWatch({
    now,
    file: f,
    // 注入发送实现，避免测试依赖真实 SMTP。
    notify: async (subject) => {
      sent.push(subject);
      return true;
    },
  });
  assert.equal(r.alerted, true);
  assert.deepEqual(sent, ["Charm 自检已停止"]);
});

test("持续停摆不重复发信", async () => {
  const now = 1_700_000_000_000;
  const f = await stateFile({ failing: false, lastRunAt: now - 60 * 60_000 });
  let calls = 0;
  const notify = async () => {
    calls += 1;
    return true;
  };

  await checkSelfWatch({ now, file: f, notify });
  const second = await checkSelfWatch({ now: now + 30_000, file: f, notify });
  const third = await checkSelfWatch({ now: now + 60_000, file: f, notify });

  assert.equal(calls, 1, "每 30 秒一封会让人直接把告警静音");
  assert.equal(second.alerted, false);
  assert.equal(third.alerted, false);
});

test("停摆超过六小时会再提醒一次", async () => {
  const now = 1_700_000_000_000;
  const f = await stateFile({ failing: false, lastRunAt: now - 60 * 60_000 });
  let calls = 0;
  const notify = async () => {
    calls += 1;
    return true;
  };
  await checkSelfWatch({ now, file: f, notify });
  await checkSelfWatch({ now: now + 7 * 60 * 60_000, file: f, notify });
  assert.equal(calls, 2);
});

test("恢复后发一封，并且不再重复", async () => {
  const now = 1_700_000_000_000;
  const stale = await stateFile({ failing: false, lastRunAt: now - 60 * 60_000 });
  const sent = [];
  const notify = async (subject) => {
    sent.push(subject);
    return true;
  };

  await checkSelfWatch({ now, file: stale, notify });
  assert.deepEqual(sent, ["Charm 自检已停止"]);

  // watchdog 回来了：文件被刷新。
  const fresh = await stateFile({ failing: false, lastRunAt: now + 60_000 });
  const recovered = await checkSelfWatch({ now: now + 120_000, file: fresh, notify });
  assert.equal(recovered.reason, "recovered");
  assert.deepEqual(sent, ["Charm 自检已停止", "Charm 自检恢复运行"]);

  // 之后保持安静。
  const again = await checkSelfWatch({ now: now + 180_000, file: fresh, notify });
  assert.equal(again.alerted, false);
  assert.equal(sent.length, 2);
});

test("健康接口里的 watchdog 状态不参与 ok 的判定", async () => {
  // 这是刻意的不对称，值得钉住：watchdog 恢复后的第一次探测会发现自己的状态文件
  // 已经过期。如果这算进 ok，它就会发出一封「charm-server 异常」，把一份关于自己
  // 的诊断记在服务头上。发信由 self-watch 负责，健康字段只做展示。
  const { healthPayload } = await import("../lib/agent.mjs");
  const payload = healthPayload();
  assert.equal("watchdog" in payload, true, "要能看到 watchdog 的状态");
  assert.equal(
    payload.ok,
    payload.scheduler.ok,
    "ok 只反映调度器；watchdog 停摆由 self-watch 单独发信"
  );
});
