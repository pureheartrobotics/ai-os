/**
 * 调度器心跳。
 *
 * 为什么单独一条：提醒是这台机器存在的主要理由，而它失败时**没有任何外部迹象**。
 * 一个退化的调度器——await 永不返回、连接池耗尽、数据库连不上——进程照样活着，
 * `/health` 照样回 200，watchdog 照样认为一切正常。用户那边只是「它今天没提醒我」，
 * 而那听起来像运气，不像故障。
 *
 * 所以这里记录的是**成功完成**的时间，不是「尝试过」的时间。这个区别是全部重点：
 * 数据库挂掉时每轮 tick 都会抛错，如果抛错也刷新心跳，心跳会一直新鲜，而提醒
 * 一条都发不出去——最需要告警的时候，健康检查最安静。
 *
 * 进程内状态，重启归零——这没问题：重启后的第一次成功 tick 会立刻写进来，所以
 * 「刚重启」和「卡死了」能被区分开，靠的是年龄而不是存在性。
 */

const state = {
  /** 是否启用了调度器。关掉调度（CHARM_SCHEDULER=0）时不该被判为故障。 */
  enabled: false,
  /** 间隔，用来判断「多久没动静才算卡住」。 */
  intervalMs: 0,
  /** 上一次**成功完成**的 tick。0 表示还没有成功过。 */
  lastSuccessAt: 0,
  /** 上一次尝试的时间，任何结果都算。用来区分「一直没跑」和「一直在失败」。 */
  lastAttemptAt: 0,
  /** 成功完成的 tick 数。 */
  ticks: 0,
  /** 连续失败次数。一次成功就清零。 */
  consecutiveFailures: 0,
  lastError: "",
};

export function recordSchedulerStart({ intervalMs, now = Date.now() }) {
  state.enabled = intervalMs > 0;
  state.intervalMs = intervalMs;
  // 以启动时刻作为基线：否则「刚重启、第一次 tick 还没跑完」会被立刻判成卡死，
  // 每次重启都发一封假告警。真正卡死仍会在 3 个间隔之后被识别出来。
  if (state.enabled && !state.lastSuccessAt) state.lastSuccessAt = now;
}

export function recordTick({ error = null, now = Date.now() } = {}) {
  state.lastAttemptAt = now;
  if (error) {
    // 刻意**不**更新 lastSuccessAt。失败的 tick 意味着这一轮没有扫描、没有排队任何
    // 提醒；把心跳续上就等于声称它在工作。
    state.consecutiveFailures += 1;
    state.lastError = String(error.message || error).slice(0, 200);
    return;
  }
  state.lastSuccessAt = now;
  state.ticks += 1;
  state.consecutiveFailures = 0;
  state.lastError = "";
}

/** 测试用：把状态清回初始值。 */
export function resetSchedulerHealth() {
  state.enabled = false;
  state.intervalMs = 0;
  state.lastSuccessAt = 0;
  state.lastAttemptAt = 0;
  state.ticks = 0;
  state.consecutiveFailures = 0;
  state.lastError = "";
}

/**
 * 多久没有成功完成一次 tick 就算卡住。
 *
 * 给 3 个间隔的余量：一次慢 tick（积压多）不该被误判，但连续三次都没成功，说明要么
 * 卡住了，要么远慢于设定频率，两种情况都该有人知道。
 */
export function staleAfterMs() {
  return Math.max(state.intervalMs * 3, 60_000);
}

export function schedulerHealth({ now = Date.now() } = {}) {
  if (!state.enabled) {
    return { enabled: false, ok: true, ticks: state.ticks, last_tick_age_ms: null };
  }
  const age = state.lastSuccessAt ? now - state.lastSuccessAt : null;
  const stale = age === null || age > staleAfterMs();
  // 连续失败本身就是明确的失败，不该等时间下限。
  //
  // 时间下限（至少 60 秒）是为了容忍一次慢 tick，而失败的 tick 不慢——它已经
  // 返回了，只是什么都没扫到。等满 90 秒才承认等于白白多漏一段提醒。三轮连续
  // 失败说明这不是抖动。
  const broken = state.consecutiveFailures >= 3;
  return {
    enabled: true,
    ok: !stale && !broken,
    ticks: state.ticks,
    last_tick_age_ms: age,
    stale_after_ms: staleAfterMs(),
    ...(state.consecutiveFailures > 0
      ? { consecutive_failures: state.consecutiveFailures, last_error: state.lastError }
      : {}),
  };
}
