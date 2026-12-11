/**
 * Reminder briefs.
 *
 * The interesting cases are the parsing (the model's output is loosely
 * formatted) and the refusal to look anything up when a reminder does not need
 * it — a search per reminder would be a paid call for "交房租".
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_BRIEF_ITEMS, buildBrief, parseBrief, wantsBrief } from "../lib/reminder-brief.mjs";

test("reminders that imply finding something get a brief", () => {
  for (const text of [
    "订四人桌",
    "周五聚餐",
    "预约体检",
    "取快递",
    "查一下航班",
    "买生日礼物",
    "面试",
    "会议",
  ]) {
    assert.equal(wantsBrief(text), true, text);
  }
});

test("reminders that are just a task do not", () => {
  // Searching for these would spend a paid call to produce nothing useful.
  for (const text of ["交房租", "吃药", "写周报", "还信用卡", "喝水"]) {
    assert.equal(wantsBrief(text), false, text);
  }
});

test("a well-formed list is parsed into items with links", () => {
  const reply = `1. 鸿姐老火锅 — 人均 90，评分 4.5，营业到凌晨
   https://example.com/hongjie
2. 杨同兴 — 清真涮肉，人均 86
   https://example.com/yang
3. 朱光玉 — 人均 150，排队久
   https://example.com/zhu`;

  const items = parseBrief(reply);
  assert.equal(items.length, 3);
  assert.equal(items[0].title, "鸿姐老火锅");
  assert.match(items[0].detail, /人均 90/);
  assert.equal(items[0].url, "https://example.com/hongjie");
  assert.equal(items[1].url, "https://example.com/yang");
});

test("chinese numbering and a missing dash still parse", () => {
  const items = parseBrief(`1、老王烧烤 人均60\n2) 小李面馆 — 便宜`);
  assert.equal(items.length, 2);
  assert.equal(items[0].title, "老王烧烤 人均60", "no dash means the line is the title");
  assert.equal(items[1].title, "小李面馆");
});

test("the item count is capped", () => {
  const reply = Array.from({ length: 6 }, (_, i) => `${i + 1}. 店${i} — 说明`).join("\n");
  assert.equal(parseBrief(reply).length, MAX_BRIEF_ITEMS);
});

test("prose around the list is dropped, not attached to an item", () => {
  const reply = `好的，我查到了几家：\n\n1. 甲店 — 人均 50\n   https://a.example\n\n需要我帮你订吗？`;
  const items = parseBrief(reply);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, "甲店");
});

test("a link with trailing punctuation is cleaned", () => {
  const items = parseBrief("1. 甲 — 说明\n   https://a.example/x.");
  assert.equal(items[0].url, "https://a.example/x");
});

test("garbage produces nothing rather than fake items", () => {
  assert.deepEqual(parseBrief(""), []);
  assert.deepEqual(parseBrief("我先查一下。"), []);
  assert.deepEqual(parseBrief("1. "), [], "an empty title is not an item");
});

test("buildBrief skips a reminder that needs no lookup", async () => {
  let called = 0;
  const result = await buildBrief("交房租", { request: async () => { called += 1; return ""; } });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "not-needed");
  assert.equal(called, 0, "must not spend a model call");
});

test("buildBrief returns items when the model answers a list", async () => {
  const result = await buildBrief("订四人桌", {
    request: async () => "1. 甲餐厅 — 人均 80，评分 4.6\n   https://a.example",
  });
  assert.equal(result.ok, true);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].title, "甲餐厅");
});

test("a model failure degrades to a reason instead of throwing", async () => {
  const result = await buildBrief("订四人桌", {
    request: async () => {
      throw new Error("upstream 500");
    },
  });
  // A brief is enrichment: the reminder has already been spoken, so a failure
  // here must never surface as an error to the user.
  assert.equal(result.ok, false);
  assert.match(result.reason, /error/);
});

test("an empty answer is reported, not treated as success", async () => {
  const result = await buildBrief("订四人桌", { request: async () => " " });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "no-items");
});
