import OpusScript from "opusscript";

const FRAME_MS = 60;
const RATE = 16000;
const SAMPLES = (RATE * FRAME_MS) / 1000; // 960

/** Encode PCM16 16 kHz into 60 ms Opus frames, like the device does. */
export function createUplinkEncoder() {
  const encoder = new OpusScript(RATE, 1, OpusScript.Application.AUDIO, SAMPLES);
  return {
    *frames(pcm) {
      const total = Math.floor(pcm.length / 2);
      for (let offset = 0; offset < total; offset += SAMPLES) {
        const slice = Buffer.alloc(SAMPLES * 2);
        const available = Math.min(SAMPLES, total - offset) * 2;
        pcm.copy(slice, 0, offset * 2, offset * 2 + available);
        const packet = encoder.encode(slice, SAMPLES);
        if (packet && packet.length) yield Buffer.from(packet);
      }
    },
  };
}
