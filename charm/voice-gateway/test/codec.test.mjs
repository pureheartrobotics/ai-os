import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ActionFilter,
  SentenceSplitter,
  createDownlinkEncoder,
  createUplinkDecoder,
  pcmToWav,
  resamplePcm16,
} from "../src/codec.mjs";

function pcm16(samples) {
  const buf = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => buf.writeInt16LE(v, i * 2));
  return buf;
}

test("uplink decoder turns 60ms opus frames into 16k pcm", () => {
  const encoder = createDownlinkEncoder();
  const decoder = createUplinkDecoder();
  const pcm = pcm16(Array.from({ length: 960 }, (_, i) => Math.round(6000 * Math.sin(i / 12))));
  for (const frame of encoder.frames(pcm)) {
    decoder.push(frame);
  }
  const out = decoder.finish();
  assert.ok(out.length > 0);
  assert.equal(out.length % 2, 0);
});

test("wav header matches payload length", () => {
  const wav = pcmToWav(pcm16([0, 1, 2, 3]), 16000);
  assert.equal(wav.subarray(0, 4).toString(), "RIFF");
  assert.equal(wav.readUInt32LE(4), 36 + 8);
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt32LE(40), 8);
});

test("resample keeps duration roughly proportional", () => {
  const from = pcm16(Array.from({ length: 1600 }, () => 1000));
  const to = resamplePcm16(from, 16000, 24000);
  assert.equal(to.length / 2, 2400);
});

test("downlink encoder frames are 60ms and non-empty", () => {
  const encoder = createDownlinkEncoder();
  const pcm = pcm16(Array.from({ length: 2880 }, (_, i) => Math.round(4000 * Math.sin(i / 20))));
  const frames = [...encoder.frames(pcm)];
  assert.equal(frames.length, 2);
  for (const f of frames) assert.ok(f.length > 0);
});

test("splitter emits complete sentences and flushes the tail", () => {
  const s = new SentenceSplitter({ minChars: 2 });
  const first = s.push("好的，");
  assert.deepEqual(first, []);
  const more = s.push("我帮你记下来。还有吗？");
  assert.deepEqual(more, ["好的，我帮你记下来。", "还有吗？"]);
  assert.deepEqual(s.flush(), []);

  const pending = s.push("第一句。第二句还没说完");
  assert.deepEqual(pending, ["第一句。"]);
  assert.deepEqual(s.flush(), ["第二句还没说完"]);
});

test("splitter breaks very long runs without punctuation", () => {
  const s = new SentenceSplitter({ minChars: 2, maxChars: 10 });
  const out = s.push("一".repeat(25));
  assert.ok(out.length >= 2);
  assert.ok(out.every((piece) => piece.length <= 10));
});

test("第一句在逗号处先开口，不必等整句写完", () => {
  // 第一声的延迟取决于「第一整句要多久写完」。模型常写「你好，我看了下，今天没有
  // 特别安排。」——等句号才合成，用户就白等那半秒。
  const s = new SentenceSplitter();
  const out = s.push("你好，我看了下，今天没有特别安排。");
  // 在某个逗号处切开就对了：第一块不该是整句。
  assert.notEqual(out[0], "你好，我看了下，今天没有特别安排。", "第一块不该是整句");
  assert.ok(out[0].endsWith("，"), `第一块应当在逗号处结束：${JSON.stringify(out[0])}`);
  assert.ok(out[0].length <= 10, `第一块应当足够短才能早开口：${out[0].length} 字`);
  assert.equal(out.join(""), "你好，我看了下，今天没有特别安排。", "切开后拼回去应当完整");
});

test("第一句太短时不在逗号处切，否则接得很突兀", () => {
  // 「好，」「嗯，」这种切开会让听感断裂，不如等长一点再断。
  const s = new SentenceSplitter();
  const out = s.push("好，今天有两件事要说。");
  assert.equal(out[0], "好，今天有两件事要说。", "3 字以内的开头不该单独成句");
});

test("长句在顿号处切，不把词切断", () => {
  // 原来只找逗号「，」，而中文列举用顿号「、」，于是
  // 「两点开会、三点喝咖啡、四点交报告」被硬切成「三点喝咖」+「啡、四点交报告」。
  const s = new SentenceSplitter({ maxChars: 12 });
  const out = s.push("最近记着的几件事都在明天下午：两点开会、三点喝咖啡、四点交报告。");
  const joined = out.join("|");
  assert.ok(!joined.includes("喝咖|"), `不该在词中间断开：${joined}`);
  assert.ok(out.some((p) => p.endsWith("、")), `应当在顿号处断开：${joined}`);
});

test("没有任何标点时仍然遵守字数十限", () => {
  // 曾经把「没有标点就继续等」写进循环，结果无标点的长串一直不切，直接突破上限。
  const s = new SentenceSplitter({ minChars: 2, maxChars: 8 });
  const out = s.push("字".repeat(20));
  assert.ok(out.every((p) => p.length <= 8), `超出上限：${out.map((p) => p.length)}`);
});

test("action filter strips machine markers across chunk boundaries", () => {
  const f = new ActionFilter();
  assert.equal(f.push("好的。"), "好的。");
  assert.equal(f.push("[[ACT"), "");
  assert.equal(f.push("ION:reminders_add|订桌|周五]]"), "");
  assert.equal(f.push("记下了。"), "记下了。");
  assert.equal(f.flush(), "");
});

test("action filter keeps text that precedes a marker in the same chunk", () => {
  const f = new ActionFilter();
  assert.equal(f.push("马上记。[[ACTION:memory_append|爱喝美式]]"), "马上记。");
  assert.equal(f.push("还有别的吗？"), "还有别的吗？");
  assert.equal(f.flush(), "");
});
