import { test } from "node:test";
import assert from "node:assert/strict";
import { AudioPacer, isEcho, normalizeSpeech, rememberSpoken } from "../src/speech.mjs";

test("pacer holds the speaking window for the audio length plus tail", async () => {
  const sent = [];
  const sleeps = [];
  const pacer = new AudioPacer({
    frameMs: 60,
    tailMs: 280,
    send: (f) => sent.push(f),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  const now = 1_000_000;
  await pacer.play(["a", "b", "c"], { now });

  assert.deepEqual(sent, ["a", "b", "c"]);
  assert.deepEqual(sleeps, [60, 60]);
  // 3 frames of 60 ms + 280 ms tail = 460 ms window
  assert.ok(pacer.isSpeaking(now + 459));
  assert.equal(pacer.isSpeaking(now + 460), false);

  pacer.stop();
  assert.equal(pacer.isSpeaking(now), false);
});

test("normalizeSpeech drops punctuation and case", () => {
  assert.equal(normalizeSpeech("好的，我记下了！"), "好的我记下了");
  assert.equal(normalizeSpeech("OK  OK"), "okok");
});

test("isEcho recognises our own sentence coming back", () => {
  const spoken = [{ text: "这条要你确认一下：提醒：周五订四人桌。" }];
  const list = spoken.map((s) => s.text);
  assert.equal(isEcho("这条要你确认一下提醒周五订四人桌", list), true);
});

test("isEcho ignores short user replies that could legitimately be ours", () => {
  const list = ["好的，已经记下了。"];
  assert.equal(isEcho("好的", list), false);
  assert.equal(isEcho("确认", list), false);
});

test("isEcho keeps genuinely different user speech", () => {
  const list = ["这条要你确认一下：提醒：周五订四人桌。"];
  assert.equal(isEcho("帮我看看明天天气怎么样", list), false);
});

test("isEcho drops a short sentence of ours that comes back verbatim", () => {
  const list = ["好，记下了。"];
  assert.equal(isEcho("好记下了", list), true);
});

test("rememberSpoken keeps a bounded recent window", () => {
  const list = [];
  for (let i = 0; i < 12; i++) rememberSpoken(list, `句子${i}`, { keep: 5, now: 1000 + i });
  assert.equal(list.length, 5);
  assert.equal(list.at(-1).text, "句子11");
});

test("rememberSpoken expires stale sentences", () => {
  const list = [];
  rememberSpoken(list, "很久以前", { now: 0 });
  rememberSpoken(list, "刚刚", { now: 200_000, ttlMs: 90_000 });
  assert.deepEqual(
    list.map((i) => i.text),
    ["刚刚"]
  );
});
