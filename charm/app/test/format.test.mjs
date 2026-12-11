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
import { replySegments, shortTime, speakableText, splitSentences,
  pathPrefix,
  tokenStorageKey,
} from "../public/format.js";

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

// ---------- 多人入口：前缀与令牌键 ----------

test("pathPrefix 从不同路径算出前缀", () => {
  // 根路径必须是空串——现有用户升级后地址不变、令牌键也不变。
  assert.equal(pathPrefix("/"), "");
  assert.equal(pathPrefix("/u/alice/"), "/u/alice");
  assert.equal(pathPrefix("/u/alice"), "/u/alice", "没有结尾斜杠也要对");
  assert.equal(pathPrefix("/u/alice/index.html"), "/u/alice", "带文件名时取目录");
  assert.equal(pathPrefix("/u/bob"), "/u/bob");
});

test("pathPrefix 不会把深度路径截错", () => {
  // 万一以后前缀更深，也不能退化成根。
  assert.equal(pathPrefix("/a/b/c/"), "/a/b/c");
  // 带扩展名的最后一段才当文件名——静态资源就是这么来的。
  assert.equal(pathPrefix("/u/alice/format.js"), "/u/alice");
});

test("没有扩展名的最后一段当目录，不当文件", () => {
  // 这一条是真踩到的：第一版无条件截掉最后一段，`/u/alice`（用户手打时常常不带
  // 结尾斜杠）被算成 `/u`，于是 apiBase() 指向 `/u`，请求打到别人的实例上。
  assert.equal(pathPrefix("/u/alice"), "/u/alice");
  assert.equal(pathPrefix("/d"), "/d", "单段目录也不能被截成根");
});

test("令牌键在根路径保持原样，带前缀时按人区分", () => {
  // 这一条是整套多人入口能不能用的关键：localStorage 按 origin 隔离、不看路径。
  // 键名不带前缀的话，同一个浏览器里先登录 default 再登录 alice，前者会被覆盖，
  // 用户看到的是「我的数据变成别人的了」。
  assert.equal(tokenStorageKey("/"), "charm.ownerToken", "根路径沿用旧键名，升级后不用重新登录");
  assert.equal(tokenStorageKey("/u/alice/"), "charm.ownerToken:/u/alice");
  assert.equal(tokenStorageKey("/u/bob/"), "charm.ownerToken:/u/bob");
  assert.notEqual(tokenStorageKey("/u/alice/"), tokenStorageKey("/u/bob/"));
});

test("两个人令牌键互不相同，同一个人的各种路径写法一致", () => {
  const alice = new Set([
    tokenStorageKey("/u/alice/"),
    tokenStorageKey("/u/alice"),
    tokenStorageKey("/u/alice/index.html"),
  ]);
  assert.equal(alice.size, 1, "同一个人的不同入口写法必须落到同一个键");
  assert.notEqual(tokenStorageKey("/u/alice/"), tokenStorageKey("/u/alice2/"));
});
