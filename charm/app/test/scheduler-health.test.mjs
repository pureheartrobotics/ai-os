/**
 * 调度器心跳。
 *
 * 这里测的是一条容易做错、做错了又看不出来的判断：「进程在」不等于「它在干活」。
 * 一个永不返回的 tick 会让提醒彻底停摆，而 `/health` 仍然 200——所以心跳的年龄
 * 必须能把这种退化变成一次明确的失败。
 *
 * 最容易做错的一点：抛错的 tick 不能刷新心跳。数据库挂掉时每轮都抛错，如果抛错
 * 也算「活着」，健康检查会在最需要报警的时候最安静。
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
  recordSchedulerStart({ intervalMs: 30_000 });
  const h = schedulerHealth({ now: Date.now() + 5_000 });
  assert.equal(h.ok, true);
});

test("超过三个间隔没有成功的一轮就算卡死", () => {
  recordSchedulerStart({ intervalMs: 30_000 });
  const started = Date.now();
  const h = schedulerHealth({ now: started + 30_000 * 3 + 1 });
  assert.equal(h.ok, false, "三次间隔都没跑完，说明卡住或远慢于设定频率");
  assert.equal(h.enabled, true);
});

test("一个卡住的 tick 会让心跳过期：只记完成，不记开始", () => {
  const t0 = 1_000_000;
  recordSchedulerStart({ intervalMs: 30_000, now: t0 });
  recordTick({ now: t0 + 1000 });
  assert.equal(schedulerHealth({ now: t0 + 2000 }).ok, true);

  // 时间流逝但没有任何 tick 完成——正是 await 永不返回的样子。
  const later = schedulerHealth({ now: t0 + 30_000 * 5 });
  assert.equal(later.ok, false);
  assert.equal(later.last_tick_age_ms, 30_000 * 5 - 1000);
});

test("tick 正常推进时一直健康", () => {
  let now = 1_000_000;
  recordSchedulerStart({ intervalMs: 30_000, now });
  for (let i = 0; i < 10; i++) {
    now += 30_000;
    recordTick({ now });
    assert.equal(schedulerHealth({ now }).ok, true);
  }
  assert.equal(schedulerHealth({ now }).ticks, 10);
});

test("抛错的 tick 不刷新心跳：一直失败就是一直没扫描", () => {
  // 这条是整个模块存在的理由。数据库连不上时，每轮 tick 都抛错；如果抛错也续心跳，
  // 心跳永远新鲜，健康检查永远正常，而提醒一条也发不出去。
  let now = 1_000_000;
  recordSchedulerStart({ intervalMs: 30_000, now });
  // 连续四轮，每轮都失败，时间真的过去了。
  for (let i = 0; i < 4; i++) {
    now += 30_000;
    recordTick({ error: new Error("connect ECONNREFUSED"), now });
  }
  const h = schedulerHealth({ now });
  assert.equal(h.ok, false, "四轮都失败了，不能算健康");
  assert.equal(h.ticks, 0, "没有一次成功，成功计数不能涨");
  assert.equal(h.consecutive_failures, 4);
});

test("连续三轮失败立刻算不健康，不等时间下限", () => {
  // 时间下限是为了容忍一次慢 tick。失败的 tick 不慢，它已经返回了，只是什么都没
  // 扫到。等满 90 秒才承认，等于白漏一段提醒——而数据库连不上时，这 90 秒里
  // 一条提醒都没排。
  let now = 1_000_000;
  recordSchedulerStart({ intervalMs: 30_000, now });
  recordTick({ error: new Error("ECONNREFUSED"), now: now + 1000 });
  assert.equal(schedulerHealth({ now: now + 2000 }).ok, true, "一次抖动不该告警");
  recordTick({ error: new Error("ECONNREFUSED"), now: now + 2000 });
  assert.equal(schedulerHealth({ now: now + 3000 }).ok, true, "两次仍可能是抖动");
  recordTick({ error: new Error("ECONNREFUSED"), now: now + 3000 });
  const h = schedulerHealth({ now: now + 4000 });
  assert.equal(h.ok, false, "三轮连续失败就是明确的故障，不该再等");
  assert.equal(h.consecutive_failures, 3);
});

test("失败信息会出现在健康信息里，且注明连续失败次数", () => {
  recordSchedulerStart({ intervalMs: 30_000 });
  recordTick({ error: new Error("connect ECONNREFUSED") });
  recordTick({ error: new Error("connect ECONNREFUSED") });
  const h = schedulerHealth();
  assert.equal(h.consecutive_failures, 2);
  assert.match(h.last_error, /ECONNREFUSED/);
});

test("一次成功就把连续失败清零，心跳重新变新", () => {
  recordSchedulerStart({ intervalMs: 30_000 });
  recordTick({ error: new Error("boom") });
  recordTick({ error: new Error("boom") });
  assert.equal(schedulerHealth().consecutive_failures, 2);

  recordTick();
  const h = schedulerHealth();
  assert.equal(h.consecutive_failures, undefined, "成功后不该再报连续失败");
  assert.equal(h.last_error, undefined, "过期的错误会误导排查");
  assert.equal(h.ok, true);
});

test("短暂失败后恢复，不会因为历史记录被判不健康", () => {
  recordSchedulerStart({ intervalMs: 30_000 });
  recordTick({ error: new Error("blip") });
  recordTick();
  assert.equal(schedulerHealth({ now: Date.now() + 1000 }).ok, true);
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
