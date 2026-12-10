/**
 * The device simulator is the stand-in for M1 firmware, so its pacing rules are
 * worth pinning down here rather than discovering them on a bench.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { framesForMs, sayOnce, tonePcm } from "../tools/device-sim.mjs";
import { FRAME_MS } from "../src/codec.mjs";

test("frame counts follow the real 60 ms cadence", () => {
  assert.equal(framesForMs(60), 1);
  assert.equal(framesForMs(600), 10);
  assert.equal(framesForMs(960), 16);
  assert.equal(framesForMs(0), 1, "never ask for zero frames");
  assert.equal(FRAME_MS, 60);
});

test("a tone is 16 kHz mono PCM16 at the requested length", () => {
  const pcm = tonePcm({ ms: 120 });
  assert.equal(pcm.length, 120 * 16 * 2, "120 ms at 16 kHz, two bytes per sample");
  // Non-silent, and clipped into the PCM16 range.
  let peak = 0;
  for (let i = 0; i < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)));
  assert.ok(peak > 1000, `expected an audible tone, peak was ${peak}`);
  assert.ok(peak <= 32000);
});

test("sayOnce sends hello, listens, then stops — in that order", async () => {
  const sent = [];
  let onMessage = () => {};
  const transport = {
    send: (value) => {
      sent.push(value);
      if (typeof value !== "string") return;
      const parsed = JSON.parse(value);
      if (parsed.type === "hello") {
        queueMicrotask(() =>
          onMessage({
            type: "hello",
            transport: "websocket",
            session_id: "sess_test",
            audio_params: { format: "opus", sample_rate: 24000, channels: 1, frame_duration: 60 },
          })
        );
        return;
      }
      // Pretend the server answers the moment the sequence completes.
      if (parsed.type === "listen" && parsed.state === "stop") {
        queueMicrotask(() => {
          onMessage({ type: "stt", text: "帮我记一下" });
          onMessage({ type: "tts", state: "start" });
          onMessage({ type: "tts", state: "sentence_start", text: "好的。" });
          onMessage({ type: "tts", state: "stop" });
        });
      }
    },
    onMessage: (cb) => {
      onMessage = cb;
    },
  };

  const result = await sayOnce(transport, { pcm: tonePcm({ ms: 600 }) });

  const types = sent.map((v) => (typeof v === "string" ? JSON.parse(v).type : "audio"));
  assert.equal(types[0], "hello", "hello must come first");
  assert.ok(types.includes("audio"), "audio frames must be sent");
  assert.equal(types[types.length - 1], "listen", "listen/stop must come last");
  assert.equal(JSON.parse(sent[sent.length - 1]).state, "stop");

  assert.equal(result.stt.text, "帮我记一下");
  assert.deepEqual(result.sentences, ["好的。"]);
});

test("sayOnce rejects instead of hanging when the server never answers", async () => {
  const transport = { send: () => {}, onMessage: () => {} };
  await assert.rejects(
    () => sayOnce(transport, { pcm: tonePcm({ ms: 60 }), timeoutMs: 150 }),
    /timed out/
  );
});
