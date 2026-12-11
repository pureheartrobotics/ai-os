/**
 * 静音裁剪。
 *
 * 起因是可测的：TTS 每段音频自带约 215 ms 开头静音 + 212 ms 结尾静音，
 * 逐句播放时三句话就多出 1.3 秒空白。裁掉之后听感才正常。
 *
 * 这个函数的风险是切到真声音，所以测的重点是「不该裁的别裁、该保留的边界对」。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { trimWavSilence } from "../lib/wav-trim.mjs";

/** 造一段 16 位单声道 WAV：head 静音 + tone 个有声采样 + tail 静音。 */
function makeWav({ rate = 24000, headFrames = 0, loudFrames = 0, tailFrames = 0, amp = 8000 } = {}) {
  const frames = headFrames + loudFrames + tailFrames;
  const dataSize = frames * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);          // PCM
  buf.writeUInt16LE(1, 22);          // mono
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);   // byte rate
  buf.writeUInt16LE(2, 32);          // block align
  buf.writeUInt16LE(16, 34);         // bits
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < frames; i++) {
    const inTone = i >= headFrames && i < headFrames + loudFrames;
    buf.writeInt16LE(inTone ? amp : 0, 44 + i * 2);
  }
  return buf;
}

/** 读出 wav 里第一段有声采样与最后一段有声采样的位置（帧）。 */
function loudRange(buf) {
  const dataSize = buf.readUInt32LE(40);
  const frames = dataSize / 2;
  let first = -1;
  let last = -1;
  for (let i = 0; i < frames; i++) {
    if (Math.abs(buf.readInt16LE(44 + i * 2)) > 400) {
      if (first < 0) first = i;
      last = i;
    }
  }
  return { first, last, frames };
}

test("head and tail silence are removed, the tone survives", () => {
  // 200 ms 头静音 + 500 ms 有声 + 200 ms 尾静音
  const wav = makeWav({ rate: 1000, headFrames: 200, loudFrames: 500, tailFrames: 200 });
  const out = trimWavSilence(wav);
  const r = loudRange(out);

  assert.ok(out.length < wav.length, "文件应变小");
  // 保留 40 ms 头部 + 60 ms 尾部余量
  assert.ok(r.first >= 25 && r.first <= 45, `头部余量应约 40ms，实际 ${r.first}ms`);
  assert.ok(r.frames - r.last >= 50 && r.frames - r.last <= 70, `尾部余量应约 60ms，实际 ${r.frames - r.last}ms`);
});

test("the RIFF and data sizes are rewritten to match", () => {
  const wav = makeWav({ rate: 1000, headFrames: 200, loudFrames: 500, tailFrames: 200 });
  const out = trimWavSilence(wav);
  assert.equal(out.readUInt32LE(4), out.length - 8, "RIFF 长度必须等于文件长度减 8");
  assert.equal(out.readUInt32LE(40), out.length - 44, "data 长度必须等于实际数据字节");
});

test("a clip with almost no silence is returned untouched", () => {
  // 短到不值得重写：原样返回同一个 Buffer 引用，省一次分配。
  const wav = makeWav({ rate: 1000, headFrames: 5, loudFrames: 500, tailFrames: 5 });
  assert.equal(trimWavSilence(wav), wav);
});

test("an all-silent clip is not trimmed into an empty file", () => {
  const wav = makeWav({ rate: 1000, headFrames: 0, loudFrames: 0, tailFrames: 1000, amp: 0 });
  assert.equal(trimWavSilence(wav), wav, "整段静音时保持原样");
});

test("something that is not a 16-bit PCM wav passes through", () => {
  const junk = Buffer.from("not a wav at all, just bytes");
  assert.equal(trimWavSilence(junk), junk);

  const empty = Buffer.alloc(0);
  assert.equal(trimWavSilence(empty), empty);
});

test("a non-PCM wav is left alone rather than corrupted", () => {
  const wav = makeWav({ rate: 1000, headFrames: 200, loudFrames: 500, tailFrames: 200 });
  wav.writeUInt16LE(3, 20); // IEEE float — 不能按 16 位整数解读
  assert.equal(trimWavSilence(wav), wav);
});
