/**
 * When a turn gets the model's own search.
 *
 * This one predicate decides whether an answer can be current at all. Getting it
 * too narrow does not produce an error — it produces a confident invention about
 * a restaurant's hours or a flight's price, which is worse than saying nothing.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { wantsWebTools } from "../lib/agent.mjs";

test("explicit search verbs still search", () => {
  for (const q of ["搜一下附近的火锅", "帮我查一下今天的汇率", "最新新闻", "查查高铁票"]) {
    assert.equal(wantsWebTools(q), true, q);
  }
});

test("recommendation requests search, because the answer is always live data", () => {
  for (const q of [
    "附近有什么好吃的",
    "推荐一家能坐四个人的餐厅",
    "周边哪家咖啡好",
    "什么火锅好吃",
    "帮我找一家日料",
  ]) {
    assert.equal(wantsWebTools(q), true, q);
  }
});

test("opening hours, address and phone need the web too", () => {
  for (const q of [
    "这家店几点关门",
    "那个餐厅的地址在哪",
    "电话是多少",
    "怎么走多远",
    "人均多少钱",
    "有评价吗",
  ]) {
    assert.equal(wantsWebTools(q), true, q);
  }
});

test("booking vocabulary triggers a search so the link is real", () => {
  for (const q of ["帮我预订明晚的位子", "能订座吗", "想预约周五", "看看这家酒店的报价"]) {
    assert.equal(wantsWebTools(q), true, q);
  }
});

test("travel and lodging questions search", () => {
  for (const q of ["明天北京飞上海的航班", "高铁车次", "找附近的酒店"]) {
    assert.equal(wantsWebTools(q), true, q);
  }
});

test("ordinary conversation does not search", () => {
  // Searching on every turn would cost money and slow every trivial reply.
  for (const q of [
    "你好",
    "记住我喜欢美式",
    "提醒我明天下午三点开会",
    "我周五有什么安排",
    "谢谢",
    "帮我记一条笔记",
  ]) {
    assert.equal(wantsWebTools(q), false, q);
  }
});
