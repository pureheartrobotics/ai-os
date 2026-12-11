/**
 * 看守看守者。
 *
 * watchdog 每 5 分钟跑一次，靠 cron 触发。它最大的弱点是自己：cron 停掉、条目被
 * 改坏、脚本抛错退出，它就不再检查任何东西——而那段时间里一切看起来都正常。
 * 一个从不运行的守护检查，和不存在的守护检查一样，但它会让人以为有人在看。
 *
 * 所以 watchdog 每轮都把自己的时间写进状态文件，服务端把这个时间放进 `/health`。
 * 于是「检查本身停了」变成一个能被看到的状态，而不是一种沉默。
 *
 * 反过来依赖是安全的：watchdog 读服务，服务只读一个 JSON 文件。谁先死都能说清楚，
 * 而不会互相等待。
 */
import { readFileSync } from "node:fs";

/** 超过这个年龄没有跑过就算停了。cron 每 5 分钟一次，20 分钟意味着漏了 4 次。 */
export const WATCHDOG_STALE_MIN = 20;

export const WATCHDOG_STATE_FILE =
  process.env.CHARM_WATCHDOG_STATE || "/var/backups/charm/watchdog.json";

/**
 * @param {object} [options]
 * @param {number} [options.now]  注入时间，让测试不依赖真实时钟
 * @param {string} [options.file] 状态文件路径
 */
export function watchdogHealth({ now = Date.now(), file = WATCHDOG_STATE_FILE } = {}) {
  let state;
  try {
    state = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    // 文件不在是正常情况：托管形态根本没有 watchdog，不该因此报故障。
    // 「有文件但里面没有时间」才是真的异常，下面单独处理。
    return { present: false, ok: true };
  }

  const last = Number(state.lastRunAt || 0);
  if (!last) {
    // 文件在、但没记过时间：说明这个版本的 watchdog 没在跑（或者刚装上还没跑过）。
    return { present: true, ok: false, detail: "状态文件里没有运行记录" };
  }

  const ageMin = Math.round((now - last) / 60_000);
  const stale = ageMin > WATCHDOG_STALE_MIN;
  return {
    present: true,
    ok: !stale,
    last_run_age_min: ageMin,
    stale_after_min: WATCHDOG_STALE_MIN,
    ...(stale ? { detail: `已经 ${ageMin} 分钟没有自检` } : {}),
    ...(state.failing ? { reported_failing: true } : {}),
  };
}
