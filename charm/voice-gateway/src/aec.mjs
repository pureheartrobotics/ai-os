/**
 * Acoustic echo cancellation for the gateway.
 *
 * The device's speaker feeds back into its microphone. We know exactly what we
 * sent to the speaker, so we can hand WebRTC's AEC3 that signal as a reference
 * and keep only what the user actually said. That is what makes barge-in safe:
 * we can listen while playing.
 */
import { create as createAec3 } from "@ai-ecoverse/wasm-webrtc-audio-processing/node";

export function pcm16ToFloat(pcm) {
  const out = new Float32Array(Math.floor(pcm.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = pcm.readInt16LE(i * 2) / 32768;
  return out;
}

export function floatToPcm16(samples) {
  const pcm = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i] || 0));
    pcm.writeInt16LE(Math.round(v < 0 ? v * 0x8000 : v * 0x7fff), i * 2);
  }
  return pcm;
}

export function rmsOfFloat(samples) {
  if (!samples.length) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length) * 32768;
}

/**
 * Feed it what we played; it lines that up with incoming mic frames itself
 * (AEC3 estimates the delay, so device buffering does not need measuring).
 */
export function createEchoCanceller({ sampleRate = 16000, noiseSuppression = true } = {}) {
  const aec = createAec3({ sampleRate, noiseSuppression });
  const reference = [];
  let referenceSamples = 0;
  let cancelledFrames = 0;

  return {
    /** Queue the audio we are sending to the speaker (16 kHz PCM16). */
    pushReference(pcm16) {
      if (!pcm16 || !pcm16.length) return;
      reference.push(pcm16);
      referenceSamples += pcm16.length / 2;
      // Never hold more than two seconds of reference.
      while (referenceSamples > sampleRate * 2 && reference.length > 1) {
        const dropped = reference.shift();
        referenceSamples -= dropped.length / 2;
      }
    },

    /**
     * Cancel echo from one mic frame.
     * `pcm16` is what the device heard; returns the cleaned PCM16 plus its RMS.
     */
    process(pcm16) {
      const wanted = Math.floor(pcm16.length / 2);
      const refSamples = new Float32Array(wanted);

      let filled = 0;
      while (filled < wanted && reference.length) {
        const chunk = reference[0];
        const available = chunk.length / 2;
        const take = Math.min(available, wanted - filled);
        for (let i = 0; i < take; i++) {
          refSamples[filled + i] = chunk.readInt16LE(i * 2) / 32768;
        }
        filled += take;
        if (take === available) {
          reference.shift();
          referenceSamples -= available;
        } else {
          reference[0] = chunk.subarray(take * 2);
          referenceSamples -= take;
        }
      }
      // No reference means nothing should be playing; AEC3 treats it as silence.

      const mic = pcm16ToFloat(pcm16);
      const cleaned = aec.cancel(mic, refSamples);
      cancelledFrames += 1;

      return {
        pcm: floatToPcm16(cleaned),
        rms: rmsOfFloat(cleaned),
        inputRms: rmsOfFloat(mic),
      };
    },

    stats() {
      const s = aec.stats();
      return { ...s, cancelledFrames, referenceQueued: referenceSamples };
    },

    reset() {
      reference.length = 0;
      referenceSamples = 0;
    },

    /**
     * 丢掉还没被用掉的参考音频。
     *
     * 参考队列是按「每来一帧麦克风数据就消一帧」推进的。播报期间如果设备没有
     * 持续上行（按键说话就是如此），队列会一直满着；等下一轮用户开口，AEC 会拿
     * 上一轮的旧音频当参考，把用户的话当成回声消掉——实测「确认」被削成「去。」，
     * 一整句被削成「这个。」。所以一轮播报结束时必须清空。
     */
    flushReference() {
      reference.length = 0;
      referenceSamples = 0;
    },

    destroy() {
      try {
        aec.destroy();
      } catch {
        /* already gone */
      }
    },
  };
}
