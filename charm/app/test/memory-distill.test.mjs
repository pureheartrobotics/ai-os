import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildDistillMessages,
  factKey,
  interpretDistilled,
  mergeFact,
  normalizeFact,
  planWrite,
  readEntries,
  renderEntries,
} from "../lib/memory-distill.mjs";

const BASE = `# Memory

- 用户叫小林
- 喜欢美式咖啡
`;

test("normalizeFact strips spoken fillers and the record verb", () => {
  assert.equal(normalizeFact("嗯，那个，帮我记一下明天下午三点见张总"), "明天下午三点见张总");
  assert.equal(normalizeFact("- 喜欢美式咖啡"), "喜欢美式咖啡");
  assert.equal(normalizeFact("对了，我车是蓝色的"), "我车是蓝色的");
});

test("normalizeFact keeps meaningful content intact", () => {
  assert.equal(normalizeFact("周五晚上常去健身房"), "周五晚上常去健身房");
  assert.equal(normalizeFact("对花生过敏啊"), "对花生过敏");
});

test("normalizeFact removes pins and bullets but nothing else", () => {
  assert.equal(normalizeFact("* 住在上海 [[pin]]"), "住在上海");
});

test("factKey ignores punctuation and case", () => {
  assert.equal(factKey("喜欢美式咖啡。"), factKey("喜欢 美式咖啡"));
  assert.equal(factKey("API Key 在 1Password"), factKey("api key 在 1password"));
});

test("readEntries parses lines and marks pins", () => {
  const entries = readEntries("- 甲\n- 乙 [[pin]]\n# heading\n");
  assert.deepEqual(entries.map((e) => e.text), ["甲", "乙"]);
  assert.equal(entries[1].pinned, true);
});

test("readEntries ignores the seeded placeholder", () => {
  const entries = readEntries("# Memory\n\n（Agent 会把你交代过的长期事项记在这里。）\n");
  assert.deepEqual(entries, []);
});

test("planWrite appends a genuinely new fact", () => {
  const entries = readEntries(BASE);
  const plan = planWrite(entries, "对花生过敏");
  assert.equal(plan.kind, "append");
});

test("planWrite treats an exact restatement as duplicate", () => {
  const entries = readEntries(BASE);
  const plan = planWrite(entries, "喜欢美式咖啡。");
  assert.equal(plan.kind, "duplicate");
});

test("planWrite updates a near-duplicate instead of stacking it", () => {
  const entries = readEntries(BASE);
  const plan = planWrite(entries, "用户叫小林，住在上海");
  assert.equal(plan.kind, "update");
  assert.equal(plan.index, 0);
});

test("mergeFact appends while keeping the header", () => {
  const out = mergeFact(BASE, "对花生过敏");
  assert.equal(out.kind, "append");
  assert.match(out.memory, /^# Memory/);
  assert.match(out.memory, /对花生过敏/);
  assert.match(out.memory, /喜欢美式咖啡/);
});

test("mergeFact does not grow memory when the fact repeats", () => {
  const once = mergeFact(BASE, "对花生过敏");
  const twice = mergeFact(once.memory, "对花生过敏");
  assert.equal(twice.kind, "duplicate");
  assert.equal(twice.memory, once.memory);
});

test("mergeFact replaces a near-duplicate in place", () => {
  const once = mergeFact(BASE, "用户叫小林");
  const updated = mergeFact(once.memory, "用户叫小林，住在上海");
  assert.equal(updated.kind, "update");
  const entries = readEntries(updated.memory);
  assert.equal(entries.length, readEntries(once.memory).length);
  assert.ok(entries.some((e) => e.text.includes("住在上海")));
});

test("mergeFact keeps pinned entries when trimming", () => {
  let memory = renderEntries([
    { text: "重要的过敏信息", pinned: true },
    ...Array.from({ length: 5 }, (_, i) => ({ text: `旧条目${i}`, pinned: false })),
  ]);
  for (let i = 0; i < 6; i++) {
    memory = mergeFact(memory, `新条目${i}`, { maxEntries: 4 }).memory;
  }
  const entries = readEntries(memory);
  assert.ok(entries.length <= 4);
  assert.ok(entries.some((e) => e.text.includes("过敏")));
});

test("interpretDistilled reads the model's one-line answer", () => {
  assert.deepEqual(interpretDistilled("明天下午三点见张总"), {
    kind: "fact",
    text: "明天下午三点见张总",
  });
  assert.equal(interpretDistilled("DUPLICATE").kind, "duplicate");
  assert.equal(interpretDistilled("NONE").kind, "none");
  assert.equal(interpretDistilled("").kind, "none");
});

test("interpretDistilled tolerates chatter around the line", () => {
  const parsed = interpretDistilled("好的\n「明天下午三点见张总」\n其他话");
  assert.equal(parsed.kind, "fact");
  assert.equal(parsed.text, "明天下午三点见张总");
});

test("buildDistillMessages includes recent memory and the raw line", () => {
  const messages = buildDistillMessages("那个明天三点见张总", readEntries(BASE));
  assert.equal(messages.length, 2);
  assert.match(messages[1].content, /喜欢美式咖啡/);
  assert.match(messages[1].content, /明天三点见张总/);
  assert.match(messages[0].content, /DUPLICATE/);
});

test("a rambling utterance ends up shorter than what was said", () => {
  const rambling = "嗯，那个，就是帮我记一下，我明天下午三点吧，去国贸见张总那个人";
  const merged = mergeFact(BASE, rambling);
  assert.ok(merged.text.length < rambling.length);
  assert.match(merged.text, /明天下午三点/);
});
