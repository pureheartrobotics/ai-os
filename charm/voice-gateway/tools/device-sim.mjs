/**
 * M1 device simulator: the firmware's protocol half, runnable on a laptop.
 *
 * Why this exists: the ESP32-S3 board is not in hand yet, but the thing most
 * likely to be wrong on first power-up is the protocol sequencing — hello,
 * listen start, paced Opus frames, stop, then consume server messages. This
 * module has no hardware in it, so it can be exercised now and then ported
 * line by line to the firmware.
 *
 * Two rules it encodes that are easy to get wrong on a slow MCU:
 *   - pace uplink frames at the real 60 ms cadence; a board that pushes a
 *     second of audio in 50 ms trips the server VAD into declaring silence.
 *   - never send `listen/stop` before the last frame is written, or the tail of
 *     the sentence is cut off.
 */
import { createUplinkEncoder, SAMPLE_RATE_UP, FRAME_MS } from "../src/codec.mjs";

/** Frames the device must send for `ms` of audio. */
export function framesForMs(ms) {
  return Math.max(1, Math.round(ms / FRAME_MS));
}

/** A sine tone standing in for a spoken word; 16 kHz mono PCM16LE. */
export function tonePcm({ ms = 900, hz = 220, amplitude = 5000, sampleRate = SAMPLE_RATE_UP } = {}) {
  const total = Math.round((sampleRate * ms) / 1000);
  const pcm = Buffer.alloc(total * 2);
  for (let i = 0; i < total; i++) {
    const value = Math.round(amplitude * Math.sin((2 * Math.PI * hz * i) / sampleRate));
    pcm.writeInt16LE(Math.max(-32000, Math.min(32000, value)), i * 2);
  }
  return pcm;
}

/**
 * Drive one utterance over an injected transport.
 *
 * `transport` is the smallest surface the firmware also has: `send(value)` and
 * `onMessage(cb)`. The returned promise resolves with what the server said, so a
 * test can assert on it and a bench run can print it.
 */
export async function sayOnce(transport, {
  pcm,
  frameMs = FRAME_MS,
  realtime = false,
  timeoutMs = 20_000,
} = {}) {
  const encoder = createUplinkEncoder();
  const frames = encoder.frames(pcm || tonePcm());

  const seen = [];
  const pending = [];

  transport.onMessage((value) => {
    seen.push(value);
    // Copy before iterating: a resolved waiter may remove itself.
    for (const entry of [...pending]) {
      if (!entry.predicate(value)) continue;
      pending.splice(pending.indexOf(entry), 1);
      clearTimeout(entry.timer);
      entry.resolve(value);
    }
  });

  const next = (predicate, ms) =>
    new Promise((resolve, reject) => {
      const found = seen.find(predicate);
      if (found) return resolve(found);
      const entry = { predicate, resolve };
      entry.timer = setTimeout(() => {
        const at = pending.indexOf(entry);
        if (at >= 0) pending.splice(at, 1);
        reject(new Error("device-sim: timed out"));
      }, ms);
      pending.push(entry);
    });

  transport.send(JSON.stringify({ type: "hello", version: 1, transport: "websocket" }));
  await next((m) => m.type === "hello", timeoutMs);

  transport.send(JSON.stringify({ type: "listen", state: "start", mode: "manual" }));
  for (const frame of frames) {
    transport.send(frame);
    if (realtime) await new Promise((r) => setTimeout(r, frameMs));
  }
  transport.send(JSON.stringify({ type: "listen", state: "stop" }));

  const done = await next((m) => m.type === "tts" && m.state === "stop", timeoutMs);
  return {
    messages: seen,
    stt: seen.find((m) => m.type === "stt") || null,
    sentences: seen.filter((m) => m.type === "tts" && m.state === "sentence_start").map((m) => m.text),
    audio_frames: seen.filter((m) => Buffer.isBuffer(m) || m instanceof Uint8Array).length,
    done,
  };
}
