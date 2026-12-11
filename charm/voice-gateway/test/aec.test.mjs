import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createEchoCanceller,
  floatToPcm16,
  pcm16ToFloat,
  rmsOfFloat,
} from "../src/aec.mjs";

function tone({ hz, ms, rate = 16000, amplitude = 0.3 }) {
  const samples = Math.round((rate * ms) / 1000);
  const out = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    out[i] = amplitude * Math.sin((2 * Math.PI * hz * i) / rate);
  }
  return out;
}

function mix(a, b) {
  const out = new Float32Array(Math.max(a.length, b.length));
  for (let i = 0; i < out.length; i++) out[i] = (a[i] || 0) + (b[i] || 0);
  return out;
}

test("pcm helpers round-trip and measure loudness", () => {
  const floats = tone({ hz: 440, ms: 20, amplitude: 0.5 });
  const pcm = floatToPcm16(floats);
  assert.equal(pcm.length, floats.length * 2);

  const back = pcm16ToFloat(pcm);
  assert.equal(back.length, floats.length);
  assert.ok(Math.abs(back[10] - floats[10]) < 0.001);
  assert.ok(rmsOfFloat(back) > 1000);
  assert.equal(rmsOfFloat(new Float32Array(0)), 0);
});

test("canceller removes the reference it played from the mic", () => {
  const rate = 16000;
  const aec = createEchoCanceller({ sampleRate: rate });
  const ref = tone({ hz: 300, ms: 60, rate, amplitude: 0.35 });
  const refPcm = floatToPcm16(ref);

  const before = [];
  const after = [];
  // Let AEC3 adapt over a second of steady echo.
  for (let i = 0; i < 20; i++) {
    aec.pushReference(refPcm);
    const micPcm = floatToPcm16(ref.map((v) => v * 0.6));
    const { pcm, rms, inputRms } = aec.process(micPcm);
    before.push(inputRms);
    if (i >= 12) after.push(rms);
    assert.equal(pcm.length, micPcm.length);
  }

  const meanBefore = before.slice(-8).reduce((a, b) => a + b, 0) / 8;
  const meanAfter = after.reduce((a, b) => a + b, 0) / after.length;
  assert.ok(meanAfter < meanBefore * 0.6, `echo should drop (${meanBefore} -> ${meanAfter})`);

  const stats = aec.stats();
  assert.equal(stats.cancelledFrames, 20);
  aec.destroy();
});

test("canceller keeps the user's own voice", () => {
  const rate = 16000;
  const aec = createEchoCanceller({ sampleRate: rate });
  const ref = tone({ hz: 300, ms: 60, rate, amplitude: 0.05 });
  const user = tone({ hz: 900, ms: 60, rate, amplitude: 0.4 });

  let last = null;
  for (let i = 0; i < 20; i++) {
    aec.pushReference(floatToPcm16(ref));
    last = aec.process(floatToPcm16(mix(ref, user)));
  }
  // Near-end speech survives: output stays loud relative to the quiet reference.
  assert.ok(last.rms > 2000, `near-end speech should survive, got ${last.rms}`);
  aec.destroy();
});

test("reference queue is bounded and survives many frames", () => {
  const aec = createEchoCanceller({ sampleRate: 16000 });
  const chunk = floatToPcm16(tone({ hz: 200, ms: 60, amplitude: 0.2 }));
  for (let i = 0; i < 400; i++) {
    aec.pushReference(chunk);
    aec.process(chunk);
  }
  const stats = aec.stats();
  assert.ok(stats.referenceQueued <= 16000 * 2, "reference must not grow without bound");
  aec.destroy();
});

test("reset clears the reference queue", () => {
  const aec = createEchoCanceller({ sampleRate: 16000 });
  const chunk = floatToPcm16(tone({ hz: 200, ms: 60 }));
  aec.pushReference(chunk);
  assert.ok(aec.stats().referenceQueued > 0);
  aec.reset();
  assert.equal(aec.stats().referenceQueued, 0);
  aec.destroy();
});

test("flushReference 丢掉没用掉的参考，避免污染下一轮", () => {
  // 真机复现的 bug：按键说话时设备在上行结束就停了，参考队列里压着上一轮的旧音频。
  // 下一轮用户开口，AEC 拿旧参考去对消，把用户的话削成碎片——
  // 实测「确认」变成「去。」，一整句变成「这个。」。
  const rate = 16000;
  const aec = createEchoCanceller({ sampleRate: rate });
  const ref = floatToPcm16(tone({ hz: 300, ms: 60, rate, amplitude: 0.05 }));

  // 模拟播报：参考塞满队列，但设备没有持续上行，所以只消费几帧。
  for (let i = 0; i < 40; i++) aec.pushReference(ref);
  for (let i = 0; i < 3; i++) aec.process(ref);
  assert.ok(aec.stats().referenceQueued > 0, "前提：队列里还有残留参考");

  aec.flushReference();
  assert.equal(aec.stats().referenceQueued, 0, "flush 之后不该再有残留");
  aec.destroy();
});
