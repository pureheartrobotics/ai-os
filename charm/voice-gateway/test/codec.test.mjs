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
