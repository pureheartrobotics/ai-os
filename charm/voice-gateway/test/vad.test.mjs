import { test } from "node:test";
import assert from "node:assert/strict";
import { EnergyVad, rmsOf } from "../src/vad.mjs";

function frame(amplitude, samples = 960) {
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(Math.round(amplitude * Math.sin(i / 8)), i * 2);
  }
  return buf;
}

const silence = () => frame(0);

test("rms of a silent frame is zero and of speech is non-trivial", () => {
  assert.equal(rmsOf(silence()), 0);
  assert.ok(rmsOf(frame(4000)) > 1000);
});

test("vad fires start after enough speech and end after a pause", () => {
  const vad = new EnergyVad();
  const events = [];

  for (let i = 0; i < 10; i++) events.push(vad.push(silence()).event);
  assert.ok(!events.includes("start"), "silence alone must not start");

  for (let i = 0; i < 6; i++) events.push(vad.push(frame(6000)).event);
  assert.ok(events.includes("start"), "speech should start the utterance");

  let end = null;
  for (let i = 0; i < 20 && !end; i++) {
    const r = vad.push(silence());
    if (r.event === "end") end = r;
  }
  assert.ok(end, "a pause should end the utterance");
  assert.ok(end.pcm.length > 0);
});

test("vad keeps the speech and drops the trailing silence", () => {
  const vad = new EnergyVad();
  for (let i = 0; i < 5; i++) vad.push(silence());
  for (let i = 0; i < 8; i++) vad.push(frame(6000));

  let result = null;
  for (let i = 0; i < 30 && !result; i++) {
    const r = vad.push(silence());
    if (r.event === "end") result = r;
  }
  assert.ok(result);
  // Trailing silence is trimmed, so the clip is close to the spoken part only.
  assert.ok(result.pcm.length < 16 * 960 * 2, "should not include the whole silence tail");
  assert.ok(result.pcm.length >= 6 * 960 * 2, "should keep the spoken frames");
});

test("continuous noise does not trigger an utterance", () => {
  const vad = new EnergyVad();
  const seen = [];
  for (let i = 0; i < 200; i++) {
    seen.push(vad.push(frame(200)).event);
  }
  assert.ok(!seen.includes("end"), "steady background must never end a turn");
});

test("max speech length forces an end so a turn can never hang", () => {
  const vad = new EnergyVad({ maxSpeechMs: 600 });
  for (let i = 0; i < 5; i++) vad.push(silence());
  let sawEnd = false;
  for (let i = 0; i < 40 && !sawEnd; i++) {
    const r = vad.push(frame(6000));
    if (r.event === "end") sawEnd = true;
  }
  assert.ok(sawEnd);
});
