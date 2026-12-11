/**
 * 租户上下文：让数据库知道「这条查询代表谁」。
 *
 * 为什么需要它：现在隔离靠 54 处手写 `where user_key = $1`。漏一处就是越权，而且
 * **不会报错**——查出来是别人的数据，看起来一切正常。这是靠人工纪律维持的边界，
 * 而纪律会在第 55 处崩。
 *
 * 有了上下文，数据库自己就能拒绝：RLS 策略要求 `user_key = current_setting('charm.speaker')`，
 * 忘了写条件也漏不出去。
 *
 * 两个刻意的选择：
 *
 *   1. **用 AsyncLocalStorage，不用全局变量。** 一个进程同时处理多个请求，全局变量会
 *      串台；AsyncLocalStorage 跟着异步调用链走，每个请求一条链。
 *   2. **没有上下文时查询返回空，而不是返回全部。** 失败方向必须是「看不到」而不是
 *      「都看得到」——前者会被测试立刻发现，后者会安静地卖出去。
 */
import { AsyncLocalStorage } from "node:async_hooks";

const storage = new AsyncLocalStorage();

/** 当前这条异步链代表谁。空串表示没有身份（此时 RLS 会拒绝一切）。 */
export function currentSpeaker() {
  return storage.getStore()?.userKey || "";
}

/**
 * 在「代表某个人」的上下文里执行。
 *
 * 后台任务用它：调度器本来就逐个用户循环，套一层就自然获得同样的策略。
 */
export function runAs(userKey, fn) {
  return storage.run({ userKey: String(userKey || "") }, fn);
}

/**
 * 把上下文接到**当前**这条异步链上，之后所有 await 都继承。
 *
 * 用于 HTTP 请求：`requireCaller` 解析出身份后调用它，之后的查询自动带上这个人。
 * 每个请求是独立的异步链，所以不会串台——这也是不用全局变量的原因。
 */
export function enterAs(userKey) {
  storage.enterWith({ userKey: String(userKey || "") });
}

/**
 * 明确「这次查询不属于任何个人」。
 *
 * 只用于真正全局的操作：按时间清理过期数据、统计总用量。它不是逃逸口——
 * RLS 策略里没有为它开口子，所以它照样读不到任何人的行。真需要跨用户读写时，
 * 必须逐用户循环，而不是借这个标记绕过。
 */
export function runSystem(fn) {
  return storage.run({ userKey: "", system: true }, fn);
}

/** 当前是否在系统上下文里（供日志与断言使用）。 */
export function inSystemContext() {
  return Boolean(storage.getStore()?.system);
}
