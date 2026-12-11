/**
 * 口头确认。
 *
 * 语音端一直能说「确认」批准，网页端不能——说「确认」被当成普通对话，
 * 模型于是把同一件事又提交一次。实测出现过同一提醒排队两遍。
 *
 * 词表本身很窄，这个测试主要是钉住「窄」：误判成批准会让不该执行的写入直接落地。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { confirmationLine, matchApprovalIntent, scopeForIntent } from "../lib/confirm.mjs";

test("a bare confirmation approves", () => {
  for (const text of ["确认", "确认一下", "同意", "好的", "可以", "OK", "yes", "确认。"]) {
    assert.equal(matchApprovalIntent(text), "allow", text);
  }
});

test("a bare refusal denies", () => {
  for (const text of ["取消", "不要", "拒绝", "算了", "no"]) {
    assert.equal(matchApprovalIntent(text), "deny", text);
  }
});

test("remembering the decision is a separate, more explicit phrase", () => {
  assert.equal(matchApprovalIntent("以后都同意"), "allow-always");
  assert.equal(matchApprovalIntent("以后不用确认"), "allow-always");
  assert.equal(matchApprovalIntent("这次都同意"), "allow-session");
});

test("a sentence that merely contains a confirmation word is not a decision", () => {
  // This is the case that matters: mistaking one of these for approval would
  // execute a write the user never agreed to.
  for (const text of [
    "确认一下明天天气",
    "好的话就订了吧",
    "我想取消明天的会",
    "确认明天有没有会",
    "不要忘记买牛奶",
    "可以帮我查查吗",
  ]) {
    assert.equal(matchApprovalIntent(text), null, text);
  }
});

test("empty input is not a decision", () => {
  assert.equal(matchApprovalIntent(""), null);
  assert.equal(matchApprovalIntent("   "), null);
  assert.equal(matchApprovalIntent(undefined), null);
});

test("only a positive decision can be remembered", () => {
  assert.equal(scopeForIntent("allow-always"), "always");
  assert.equal(scopeForIntent("allow-session"), "session");
  assert.equal(scopeForIntent("allow"), "once");
  assert.equal(scopeForIntent("deny"), "once", "a refusal must not create a scope");
});

test("the reply says so when the write failed", () => {
  // "好了" for a failed write is the kind of false reassurance that makes a user
  // think a reminder exists when it does not.
  assert.match(confirmationLine({ allowed: true, applied: { ok: true } }), /办好/);
  assert.match(confirmationLine({ allowed: true, applied: { ok: false } }), /失败/);
  assert.match(confirmationLine({ allowed: false, applied: null }), /不做/);
});
