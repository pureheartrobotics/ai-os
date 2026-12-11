/**
 * 调度器心跳。
 *
 * 为什么单独一条：提醒是这台机器存在的主要理由，而它失败时**没有任何外部迹象**。
 * 一个退化的调度器——await 永不返回、连接池耗尽、tick 抛错被吞——进程照样活着，
 * `/health` 照样回 200，watchdog 照样认为一切正常。用户那边只是「它今天没提醒我」，
 * 而那听起来像运气，不像故障。
 *
 * 所以这里记录「上一次 tick 是什么时候完成的」，让健康检查能回答一个更强的问题：
 * 不只是「进程还在吗」，而是「它还在干活吗」。
 *
 * 进程内状态，重启归零——这没问题：重启后的第一次 tick 会立刻写进来（server.mjs
 * 在启动时就跑一次），所以「刚重启」和「卡死了」能被区分开，靠的是年龄而不是存在性。
 */

const state = {
  /** 是否启用了调度器。关掉调度（CHARM_SCHEDULER=0）时不该被判为故障。 */
  enabled: false,
  /** 间隔，用来判断「多久没动静才算卡住」。 */
  intervalMs: 0,
  /** 上一次 tick 完成的时间戳（毫秒）。0 表示还没有跑过。 */
  lastTickAt: 0,
  /** 上一次 tick 是否抛错。抛错不一定是卡死，但连续抛错值得报出来。 */
  lastErrorAt: 0,
  lastError: "",
  /** 累计完成的 tick 数，用来确认它确实在推进而不是停在一个旧时间戳上。 */
  ticks: 0,
};

export function recordSchedulerStart({ intervalMs }) {
  state.enabled = intervalMs > 0;
  state.intervalMs = intervalMs;
  // 以启动时刻作为心跳基线：否则「刚重启、第一次 tick 还没跑完」会被立刻判成卡死，
  // 每次重启都发一封假告警。真正卡死仍会在 3 个间隔之后被识别出来。
  if (state.enabled && !state.lastTickAt) state.lastTickAt = Date.now();
}

export function recordTick({ error = null } = {}) {
  state.lastTickAt = Date.now();
  state.ticks += 1;
  if (error) {
    state.lastErrorAt = state.lastTickAt;
    state.lastError = String(error.message || error).slice(0, 200);
  }
}

/** 测试用：把状态清回初始值。 */
export function resetSchedulerHealth() {
  state.enabled = false;
  state.intervalMs = 0;
  state.lastTickAt = 0;
  state.lastErrorAt = 0;
  state.lastError = "";
  state.ticks = 0;
}

/**
 * 多久没有完成一次 tick 就算卡住。
 *
 * 给 3 个间隔的余量：一次慢 tick（积压多）不该被误判，但连续三次都没跑完，说明要么
 * 卡住了，要么远慢于设定频率，两种情况都该有人知道。
 */
export function staleAfterMs() {
  return Math.max(state.intervalMs * 3, 60_000);
}

export function schedulerHealth({ now = Date.now() } = {}) {
  if (!state.enabled) {
    return { enabled: false, ok: true, ticks: state.ticks, last_tick_age_ms: null };
  }
  const age = state.lastTickAt ? now - state.lastTickAt : null;
  const stale = age === null || age > staleAfterMs();
  return {
    enabled: true,
    ok: !stale,
    ticks: state.ticks,
    last_tick_age_ms: age,
    stale_after_ms: staleAfterMs(),
    ...(state.lastError ? { last_error: state.lastError } : {}),
  };
}
