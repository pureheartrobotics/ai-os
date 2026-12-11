/**
 * 调度器心跳。
 *
 * 这里测的是一条容易做错、做错了又看不出来的判断：「进程在」不等于「它在干活」。
 * 一个永不返回的 tick 会让提醒彻底停摆，而 `/health` 仍然 200——所以心跳的年龄
 * 必须能把这种退化变成一次明确的失败。
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import {
  recordSchedulerStart,
  recordTick,
  resetSchedulerHealth,
  schedulerHealth,
  staleAfterMs,
} from "../lib/scheduler-health.mjs";

beforeEach(() => resetSchedulerHealth());

test("关掉调度时永远算健康", () => {
  // CHARM_SCHEDULER=0 是合法配置；把它报成故障会让每次刻意关闭都触发一封告警。
  const h = schedulerHealth({ now: Date.now() + 86_400_000 });
  assert.equal(h.enabled, false);
  assert.equal(h.ok, true);
});

test("刚启动、还没跑完第一轮时不算卡死", () => {
  const now = 1_000_000;
  recordSchedulerStart({ intervalMs: 30_000 });
  const h = schedulerHealth({ now: now + 5_000 });
  assert.equal(h.ok, true);
});

test("超过三个间隔没有完成的 tick 就算卡死", () => {
  recordSchedulerStart({ intervalMs: 30_000 });
  const started = Date.now();
  const h = schedulerHealth({ now: started + 30_000 * 3 + 1 });
  assert.equal(h.ok, false, "三次间隔都没跑完，说明卡住或远慢于设定频率");
  assert.equal(h.enabled, true);
});

test("一个卡住的 tick 会让心跳过期：只记完成，不记开始", () => {
  recordSchedulerStart({ intervalMs: 30_000 });
  const t0 = Date.now();
  recordTick();
  assert.equal(schedulerHealth({ now: t0 + 1000 }).ok, true);

  // 时间流逝但没有任何 tick 完成——正是 await 永不返回的样子。
  const later = schedulerHealth({ now: t0 + 30_000 * 5 });
  assert.equal(later.ok, false);
  assert.ok(later.last_tick_age_ms >= 30_000 * 5 - 1000);
});

test("tick 正常推进时一直健康", () => {
  recordSchedulerStart({ intervalMs: 30_000 });
  let now = Date.now();
  for (let i = 0; i < 10; i++) {
    recordTick();
    now = Date.now();
    assert.equal(schedulerHealth({ now: now + 1 }).ok, true);
  }
  assert.equal(schedulerHealth().ticks, 10);
});

test("抛错的 tick 也更新心跳，但把错误留在健康信息里", () => {
  // 失败的一轮仍然证明循环还活着（区别于卡死）；但连续失败要看得见。
  recordSchedulerStart({ intervalMs: 30_000 });
  recordTick({ error: new Error("connect ECONNREFUSED") });
  const h = schedulerHealth();
  assert.equal(h.ok, true, "能跑完一轮就不算卡死");
  assert.match(h.last_error, /ECONNREFUSED/);
});

test("间隔阈值有下限，短间隔也不会误报", () => {
  recordSchedulerStart({ intervalMs: 1_000 });
  assert.equal(staleAfterMs(), 60_000, "三个 1 秒间隔太敏感，给到 60 秒下限");
});

test("健康信息里没有用户数据", () => {
  // 这个端点不需要认证，所以它只能有计数，不能有任何人的内容。
  recordSchedulerStart({ intervalMs: 30_000 });
  recordTick();
  const keys = Object.keys(schedulerHealth()).sort().join(",");
  assert.equal(keys, "enabled,last_tick_age_ms,ok,stale_after_ms,ticks");
});
