import OpusScript from "opusscript";

export const SAMPLE_RATE_UP = 16000;
export const SAMPLE_RATE_DOWN = 24000;
export const FRAME_MS = 60;
const DOWN_SAMPLES = (SAMPLE_RATE_DOWN * FRAME_MS) / 1000; // 1440

/** Decode inbound 16 kHz Opus frames into one PCM16LE buffer. */
export function createUplinkDecoder() {
  const decoder = new OpusScript(
    SAMPLE_RATE_UP,
    1,
    OpusScript.Application.AUDIO,
    SAMPLE_RATE_UP / 50
  );
  const chunks = [];
  return {
    /** Returns this frame's PCM16LE so a VAD can look at it. */
    push(packet) {
      const pcm = decoder.decode(packet, SAMPLE_RATE_UP / 50);
      if (!pcm || !pcm.length) return Buffer.alloc(0);
      const frame = Buffer.from(pcm);
      chunks.push(frame);
      return frame;
    },
    finish() {
      return Buffer.concat(chunks);
    },
  };
}

/** Encode PCM16 16 kHz into 60 ms Opus frames, the way a device sends it. */
export function createUplinkEncoder() {
  const samples = (SAMPLE_RATE_UP * FRAME_MS) / 1000; // 960
  const encoder = new OpusScript(
    SAMPLE_RATE_UP,
    1,
    OpusScript.Application.AUDIO,
    samples
  );
  return {
    *frames(pcm) {
      const total = Math.floor(pcm.length / 2);
      for (let offset = 0; offset < total; offset += samples) {
        const slice = Buffer.alloc(samples * 2);
        const available = Math.min(samples, total - offset) * 2;
        pcm.copy(slice, 0, offset * 2, offset * 2 + available);
        const packet = encoder.encode(slice, samples);
        if (packet && packet.length) yield Buffer.from(packet);
      }
    },
  };
}

/** Wrap PCM16 mono into a WAV container at the given rate. */
export function pcmToWav(pcm, sampleRate = SAMPLE_RATE_UP) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** Encode PCM16 24 kHz into 60 ms Opus frames for the device. */
export function createDownlinkEncoder() {
  const encoder = new OpusScript(
    SAMPLE_RATE_DOWN,
    1,
    OpusScript.Application.AUDIO,
    DOWN_SAMPLES
  );
  return {
    *frames(pcm) {
      const total = Math.floor(pcm.length / 2);
      for (let offset = 0; offset < total; offset += DOWN_SAMPLES) {
        const slice = Buffer.alloc(DOWN_SAMPLES * 2);
        const available = Math.min(DOWN_SAMPLES, total - offset) * 2;
        pcm.copy(slice, 0, offset * 2, offset * 2 + available);
        const packet = encoder.encode(slice, DOWN_SAMPLES);
        if (packet && packet.length) yield Buffer.from(packet);
      }
    },
  };
}

/** Resample PCM16 mono between rates with simple linear interpolation. */
export function resamplePcm16(pcm, from, to) {
  if (from === to) return pcm;
  const inSamples = Math.floor(pcm.length / 2);
  const outSamples = Math.max(1, Math.round((inSamples * to) / from));
  const out = Buffer.alloc(outSamples * 2);
  const ratio = from / to;
  for (let i = 0; i < outSamples; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = pcm.readInt16LE(Math.min(idx, inSamples - 1) * 2);
    const b = pcm.readInt16LE(Math.min(idx + 1, inSamples - 1) * 2);
    out.writeInt16LE(Math.round(a + (b - a) * frac), i * 2);
  }
  return out;
}

const SENTENCE_END = /([。！？!?；;\n])/;
const MARKER = "[[ACTION:";

/**
 * Split streaming text into speakable sentences.
 * Keeps deltas small so TTS can start before the reply finishes.
 */
/**
 * Hold back action markers so they are never handed to TTS.
 * Complete [[ACTION:...]] tags are dropped; a trailing partial tag stays buffered.
 */
export class ActionFilter {
  constructor() {
    this.buffer = "";
  }

  push(delta) {
    const combined = this.buffer + delta;
    let out = "";
    let cursor = 0;

    while (true) {
      const start = combined.indexOf(MARKER, cursor);
      if (start === -1) break;
      const end = combined.indexOf("]]", start);
      if (end === -1) {
        out += combined.slice(cursor, start);
        this.buffer = combined.slice(start);
        return out;
      }
      out += combined.slice(cursor, start);
      cursor = end + 2;
    }

    const tail = combined.slice(cursor);
    const keep = this.partialMarkerLength(tail);
    this.buffer = keep > 0 ? tail.slice(tail.length - keep) : "";
    return out + tail.slice(0, tail.length - keep);
  }

  /** A dangling marker prefix such as "[[ACT" must not be spoken. */
  partialMarkerLength(tail) {
    for (let len = Math.min(tail.length, MARKER.length - 1); len > 0; len--) {
      if (MARKER.startsWith(tail.slice(tail.length - len))) return len;
    }
    return 0;
  }

  flush() {
    const rest = this.buffer;
    this.buffer = "";
    const cut = rest.indexOf(MARKER);
    return cut === -1 ? rest : rest.slice(0, cut);
  }
}

export class SentenceSplitter {
  constructor({ minChars = 4, maxChars = 60 } = {}) {
    this.buffer = "";
    this.minChars = minChars;
    this.maxChars = maxChars;
  }

  push(delta) {
    this.buffer += delta;
    const out = [];
    let match;
    while ((match = SENTENCE_END.exec(this.buffer)) && match.index >= this.minChars) {
      const end = match.index + match[1].length;
      const sentence = this.buffer.slice(0, end).trim();
      this.buffer = this.buffer.slice(end);
      if (sentence) out.push(sentence);
    }
    // Long unpunctuated runs still get spoken in pieces.
    while (this.buffer.length > this.maxChars) {
      const cut = this.buffer.lastIndexOf("，", this.maxChars);
      const end = cut > this.minChars ? cut + 1 : this.maxChars;
      out.push(this.buffer.slice(0, end).trim());
      this.buffer = this.buffer.slice(end);
    }
    return out;
  }

  flush() {
    const rest = this.buffer.trim();
    this.buffer = "";
    return rest ? [rest] : [];
  }
}

/** DeepSeek TTS returns raw PCM16 mono 24 kHz when format is "pcm". */
export async function synthesizePcm(text, { apiKey, voiceId = "stella", base, timeoutMs = 15000 }) {
  const res = await fetch(`${base}/v1/tools/tts`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      text,
      voice_id: voiceId,
      format: "pcm",
      filter_markdown: true,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`tts ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

/** DeepSeek chat, streaming text deltas. */
export async function* streamChat(messages, { apiKey, model, base, timeoutMs = 30000 }) {
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      messages,
      stream: true,
      thinking: { type: "disabled" },
      safety_check: { level: "high" },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`chat ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const data = trimmed.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      let parsed;
      try {
        parsed = JSON.parse(data);
      } catch {
        continue;
      }
      const delta = parsed?.choices?.[0]?.delta?.content;
      if (typeof delta === "string" && delta) yield delta;
    }
  }
}
