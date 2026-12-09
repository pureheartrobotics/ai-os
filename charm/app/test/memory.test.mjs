import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseMemory,
  renderMemoryBlocks,
  scoreEntry,
  selectMemory,
} from "../lib/memory.mjs";

const MEMORY = `# Memory

- 用户叫小林
- 住在上海
- 喜欢美式咖啡
- 周五晚上常去健身房
- 对花生过敏
- 车是蓝色的
- 公司在前滩
- 每年三月体检
- 常用外卖是沙拉
- 周末喜欢爬山
`;

test("parseMemory keeps entries, drops headings and bullets", () => {
  const entries = parseMemory(MEMORY);
  assert.ok(entries.length >= 10);
  assert.ok(entries.every((e) => !e.text.startsWith("#")));
  assert.equal(entries[0].text, "用户叫小林");
});

test("parseMemory understands numbered lists and pins", () => {
  const entries = parseMemory("1. 第一件事\n2. 第二件事 [[pin]]\n");
  assert.deepEqual(entries.map((e) => e.text), ["第一件事", "第二件事"]);
  assert.equal(entries[1].pinned, true);
});

test("scoreEntry prefers entries sharing words with the query", () => {
  const coffee = { text: "喜欢美式咖啡" };
  const car = { text: "车是蓝色的" };
  assert.ok(scoreEntry(coffee, "帮我点一杯美式") > scoreEntry(car, "帮我点一杯美式"));
});

test("scoreEntry matches ascii words too", () => {
  assert.ok(scoreEntry({ text: "API key 放在 1Password" }, "where is my API key") > 0);
});

test("core block is bounded and stable across queries", () => {
  const a = selectMemory(MEMORY, "今天天气", { coreChars: 60 });
  const b = selectMemory(MEMORY, "帮我订咖啡", { coreChars: 60 });
  assert.equal(a.core, b.core, "core must not depend on the query");
  assert.ok(a.core.length <= 60);
});

test("relevant block only carries matching entries", () => {
  const picked = selectMemory(MEMORY, "帮我点一杯美式咖啡", { coreChars: 10 });
  const block = renderMemoryBlocks(picked);
  assert.match(block, /美式/, "the matching entry should be present");
  assert.ok(!block.includes("蓝色的"), "unrelated entries should stay out");
  assert.ok(picked.stats.coreEntries + picked.stats.relevantEntries < picked.stats.entries);
});

test("unrelated query sends little or no extra memory", () => {
  const picked = selectMemory(MEMORY, "今天几号", { coreChars: 30 });
  assert.ok(picked.stats.relevantChars < 60, `got ${picked.relevant}`);
});

test("relevant block never exceeds its budget", () => {
  const long = Array.from({ length: 50 }, (_, i) => `- 关于咖啡的第${i}条很长的记忆内容`.repeat(2)).join("\n");
  const picked = selectMemory(long, "咖啡", { coreChars: 20, relevantChars: 100 });
  assert.ok(picked.relevant.length <= 100, `got ${picked.relevant.length}`);
});

test("a huge memory file no longer means a huge prompt", () => {
  const huge = Array.from({ length: 500 }, (_, i) => `- 记忆条目第${i}条，包含一些内容`).join("\n");
  const picked = selectMemory(huge, "第42条是什么", {});
  assert.ok(picked.stats.totalChars > 5000);
  assert.ok(picked.core.length + picked.relevant.length < 1000);
});

test("pinned facts survive even when unrelated", () => {
  const memory = "- 普通第一条\n- 我对花生过敏 [[pin]]\n- 普通第三条";
  const picked = selectMemory(memory, "明天开会", { coreChars: 10 });
  const block = renderMemoryBlocks(picked);
  assert.match(block, /花生过敏/);
});

test("a word shared by every entry does not drag noise into the prompt", () => {
  const memory = [
    "- 用户叫小林",
    "- 喜欢美式咖啡",
    ...Array.from({ length: 100 }, (_, i) => `- 琐事第${i}条`),
  ].join("\n");

  const coffee = selectMemory(memory, "帮我点一杯美式", { coreChars: 5 });
  const block = renderMemoryBlocks(coffee);
  assert.match(block, /美式/);
  assert.ok(!/琐事第\d+条/.test(block), `noise leaked: ${block}`);

  const oneNote = selectMemory(memory, "琐事第80条是什么", { coreChars: 5 });
  const picked = renderMemoryBlocks(oneNote);
  assert.match(picked, /琐事第80条/);
  const noiseCount = (picked.match(/琐事第/g) || []).length;
  assert.ok(noiseCount <= 3, `expected a tight match, got ${noiseCount} entries`);
});

test("renderMemoryBlocks puts core first for prefix caching", () => {
  const block = renderMemoryBlocks({ core: "- 甲", relevant: "- 乙" });
  assert.ok(block.indexOf("- 甲") < block.indexOf("- 乙"));
  assert.equal(renderMemoryBlocks({ core: "", relevant: "" }), "");
});

test("numbers in the query boost matching entries", () => {
  const picked = selectMemory("- 周三下午开会\n- 周五晚上健身房", "周五几点健身", {
    coreChars: 5,
  });
  assert.match(renderMemoryBlocks(picked), /周五/);
});
