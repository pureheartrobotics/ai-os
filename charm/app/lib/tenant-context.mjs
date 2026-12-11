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
 * 把上下文接到当前请求上。
 *
 * **这个实现是关键，前两版都是错的。** `enterWith` 的语义是「设置当前异步资源的
 * store」，但它**不会传播回调用者**：`requireCaller` 里 enterWith 之后 return，
 * 调用方那条链上仍然没有身份。表现为读也读不到、写也被拒（RLS 报 violates policy），
 * 而单元测试因为调用恰好在同一层而「通过」——最坏的一类假绿。
 *
 * 正确的做法：请求边界用 `run()` 建一个**可变的** store 对象（见 `withRequestContext`），
 * 这里只改它的字段。对象是共享引用，改一次整棵异步树都看得到。
 *
 * 没有 store 时（serverless 单次调用、或直接调用库函数）退回 `enterWith`，这样
 * 非请求场景也能工作，只是传播范围限于当前链。
 */
export function enterAs(userKey) {
  const store = storage.getStore();
  if (store && typeof store === "object") {
    store.userKey = String(userKey || "");
    return;
  }
  storage.enterWith({ userKey: String(userKey || "") });
}

/**
 * 在「一个请求」的上下文里执行。
 *
 * 必须在请求边界调用（server.mjs 的 dispatch）。它建的 store 对象会被后续所有
 * `enterAs` 就地修改，所以身份在任意深度的异步调用里都能读到。
 */
export function withRequestContext(fn) {
  return storage.run({ userKey: "" }, fn);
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
