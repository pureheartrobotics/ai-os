/**
 * 前端里能在 Node 里测的那部分。
 *
 * 这些逻辑都真实出过错，而错在浏览器里只能靠人眼发现：
 *   - 链接被当纯文本写进 textContent，手机上点不了
 *   - 网址被逐字念出来（「h t t p s colon」）
 *   - 逐句合成时停顿很长，最初还猜错了原因
 *
 * 所以把切分与清洗抽到 format.js，在这里断言。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { replySegments, shortTime, speakableText, splitSentences } from "../public/format.js";

test("sentences split on Chinese and ASCII terminators", () => {
  assert.deepEqual(splitSentences("好的。明天再说！可以吗？"), [
    "好的。",
    "明天再说！",
    "可以吗？",
  ]);
});

test("a trailing fragment without punctuation is kept", () => {
  assert.deepEqual(splitSentences("第一句。没结束的第二句"), ["第一句。", "没结束的第二句"]);
});

test("a bare terminator is not its own sentence", () => {
  // 开头的句号不该变成一段空语音；但「好。」本身是完整一句，应该切出来。
  assert.deepEqual(splitSentences("。好的。"), ["。好的。"]);
  assert.deepEqual(splitSentences("好。这样"), ["好。", "这样"]);
});

test("the sentence count is capped so one reply cannot become twenty requests", () => {
  const many = Array.from({ length: 20 }, (_, i) => `第${i}句话。`).join("");
  assert.equal(splitSentences(many).length, 8);
});

test("empty input yields nothing rather than one empty sentence", () => {
  assert.deepEqual(splitSentences(""), []);
  assert.deepEqual(splitSentences("   "), []);
  assert.deepEqual(splitSentences(undefined), []);
});

test("urls are stripped before speaking", () => {
  // 念出网址比静音更糟，而链接就在屏幕上。
  const text = "找到三家。链接在 https://example.com/a 这里。";
  const spoken = speakableText(text);
  assert.equal(spoken.includes("http"), false);
  assert.match(spoken, /找到三家/);
});

test("parentheses emptied by url removal are cleaned up", () => {
  assert.equal(speakableText("看这个（https://a.example/x）就行").includes("（）"), false);
});

test("a reply with links splits into text and link segments", () => {
  const segs = replySegments("第一家在 https://a.example/1 第二家 https://a.example/2");
  assert.equal(segs.filter((s) => s.type === "link").length, 2);
  assert.equal(segs[0].type, "text");
  assert.equal(segs[1].value, "https://a.example/1");
});

test("trailing punctuation is not part of the link", () => {
  // 带着句号点开会是 404。
  const segs = replySegments("见 https://a.example/x。");
  const link = segs.find((s) => s.type === "link");
  assert.equal(link.value, "https://a.example/x");
});

test("chinese punctuation ends a link, ascii inside a link survives", () => {
  const segs = replySegments("看 https://a.example/a_b-c?d=1，然后");
  const link = segs.find((s) => s.type === "link");
  assert.equal(link.value, "https://a.example/a_b-c?d=1");
});

test("plain text without links is one text segment", () => {
  const segs = replySegments("只是文字");
  assert.deepEqual(segs, [{ type: "text", value: "只是文字" }]);
});

test("empty reply produces no segments", () => {
  assert.deepEqual(replySegments(""), []);
});

test("shortTime shows the clock for today and the date for older", () => {
  const now = new Date(2026, 11, 11, 15, 0, 0);
  const today = new Date(2026, 11, 11, 9, 5, 0);
  const older = new Date(2026, 11, 9, 9, 5, 0);
  assert.equal(shortTime(today, { now }), "09:05");
  assert.equal(shortTime(older, { now }), "12-09 09:05");
});

test("an invalid timestamp renders as empty rather than NaN text", () => {
  assert.equal(shortTime("not a date"), "");
  assert.equal(shortTime(undefined), "");
});
