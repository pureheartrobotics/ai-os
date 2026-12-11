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
/**
 * 第一句还能在逗号处提前切开。
 *
 * 第一声延迟由「模型写出第一整句」决定，而一整句常常是「你好，我看了下，今天没有
 * 特别安排。」——等它写完才合成，用户就多等半秒。在第一个逗号处先开口，听起来仍然
 * 自然（「你好，我看了下」本身就是完整的一句口语）。
 */
const FIRST_CLAUSE_END = /[。！？!?；;\n，,]/g;
/** 太短就切会变成「你好」单独一句，之后接得很突兀。 */
const FIRST_CLAUSE_MIN = 6;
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
  /**
   * @param {object} [options]
   * @param {number} [options.minChars] 一句话至少多长才值得单独合成。
   * @param {number} [options.maxChars] 没有标点时，长句最多切到多长。
   *
   * `minChars` 原本对每一句都生效（4 字），于是「你好。」这种 3 字短句不算句子，
   * 被粘到后面一大段，TTS 必须合成长句才开口。实测第一声因此晚了 1.3 秒。
   * 第一句的权衡和后面不同：它决定用户多久听到第一个字，所以短也值得切。
   */
  constructor({ minChars = 4, maxChars = 24 } = {}) {
    this.buffer = "";
    this.minChars = minChars;
    this.maxChars = maxChars;
    this.emitted = 0;
  }

  push(delta) {
    this.buffer += delta;
    const out = [];
    // 逐个切，直到这一块再也切不动为止。
    //
    // 优先级很重要，之前把顺序写反了：先找句末标点，于是「…两点开会、三点喝咖啡、
    // 四点交报告。」在句号处被整句吞下，长度上限和首句切分都没机会执行——实测
    // 第一声因此晚了 940ms，而且长句仍是一整段。
    for (;;) {
      const floor = this.emitted === 0 ? 1 : this.minChars;
      let end = -1;

      // ① 长度上限。超过就必须在这里断开，否则 TTS 要等整段写完才开口。
      if (this.buffer.length > this.maxChars) {
        // 在略宽于上限的窗口里找标点：宁可多几个字，也不要把一个词切开。
        // 「三点喝咖啡」被切成「三点喝咖」的原因就是只在窗口里找逗号，没找顿号。
        const window = this.buffer.slice(0, this.maxChars * 2);
        const cut = Math.max(
          window.lastIndexOf("，"),
          window.lastIndexOf("、"),
          window.lastIndexOf("："),
          window.lastIndexOf(" ")
        );
        end = cut >= this.minChars ? cut + 1 : this.maxChars;
      } else {
        // ② 第一句允许在逗号处先开口，不必等整句写完。
        if (this.emitted === 0) {
          for (const m of this.buffer.matchAll(FIRST_CLAUSE_END)) {
            if (m.index >= FIRST_CLAUSE_MIN) {
              end = m.index + 1;
              break;
            }
          }
        }
        // ③ 否则按句末标点切。
        if (end === -1) {
          const se = SENTENCE_END.exec(this.buffer);
          if (se && se.index >= floor) end = se.index + 1;
        }
      }

      if (end === -1 || end > this.buffer.length) break;
      const piece = this.buffer.slice(0, end).trim();
      this.buffer = this.buffer.slice(end);
      if (!piece) break;
      out.push(piece);
      this.emitted += 1;
    }
    return out;
  }

  flush() {
    const rest = this.buffer.trim();
    this.buffer = "";
    if (rest) this.emitted += 1;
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
