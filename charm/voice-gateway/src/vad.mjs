/**
 * Energy-based voice activity detection for 60 ms PCM16 frames.
 * The device can then just stream continuously: we decide where the
 * utterance starts and ends instead of relying on a button release.
 */

export function rmsOf(pcm) {
  const samples = Math.floor(pcm.length / 2);
  if (!samples) return 0;
  let sum = 0;
  for (let i = 0; i < samples; i++) {
    const v = pcm.readInt16LE(i * 2) / 32768;
    sum += v * v;
  }
  return Math.sqrt(sum / samples) * 32768;
}

export class EnergyVad {
  constructor({
    frameMs = 60,
    prerollMs = 320,
    minSpeechMs = 180,
    endSilenceMs = 720,
    floorRms = 320,
    noiseMultiplier = 3,
    maxNoise = 4000,
    maxSpeechMs = 60_000,
    noiseAdapt = 0.06,
  } = {}) {
    this.frameMs = frameMs;
    this.prerollFrames = Math.max(1, Math.round(prerollMs / frameMs));
    this.minSpeechMs = minSpeechMs;
    this.endSilenceMs = endSilenceMs;
    this.floorRms = floorRms;
    this.noiseMultiplier = noiseMultiplier;
    this.maxNoise = maxNoise;
    this.maxSpeechMs = maxSpeechMs;
    this.noiseAdapt = noiseAdapt;
    this.reset();
  }

  reset() {
    this.noise = this.floorRms;
    this.preroll = [];
    this.frames = [];
    this.candidateMs = 0;
    this.silenceMs = 0;
    this.speechMs = 0;
    this.active = false;
  }

  get threshold() {
    return Math.max(this.floorRms, this.noise * this.noiseMultiplier);
  }

  /** Feed one frame. Returns { event: "start" | "end" | null, pcm? }. */
  push(pcm) {
    const rms = rmsOf(pcm);
    const threshold = this.threshold;

    if (!this.active) {
      // Track the room while nobody is talking.
      this.noise = Math.min(
        this.maxNoise,
        this.noise * (1 - this.noiseAdapt) + rms * this.noiseAdapt
      );
      this.preroll.push(pcm);
      if (this.preroll.length > this.prerollFrames) this.preroll.shift();

      this.candidateMs = rms >= threshold ? this.candidateMs + this.frameMs : 0;
      if (this.candidateMs >= this.minSpeechMs) {
        this.active = true;
        this.frames = this.preroll.slice();
        this.preroll = [];
        this.silenceMs = 0;
        this.speechMs = this.frames.length * this.frameMs;
        return { event: "start" };
      }
      return { event: null };
    }

    this.frames.push(pcm);
    this.speechMs += this.frameMs;

    if (rms < threshold * 0.7) {
      this.silenceMs += this.frameMs;
    } else {
      this.silenceMs = 0;
    }

    if (this.silenceMs >= this.endSilenceMs || this.speechMs >= this.maxSpeechMs) {
      const pcmOut = Buffer.concat(this.frames);
      const trimmed = this.trimTrailingSilence(this.frames);
      this.reset();
      return { event: "end", pcm: trimmed.length ? trimmed : pcmOut };
    }
    return { event: null };
  }

  /** Drop the trailing silence so ASR does not see a long dead tail. */
  trimTrailingSilence(frames) {
    let end = frames.length - 1;
    const limit = Math.max(0, frames.length - Math.ceil(this.endSilenceMs / this.frameMs));
    while (end >= limit && rmsOf(frames[end]) < this.threshold * 0.7) end -= 1;
    return Buffer.concat(frames.slice(0, end + 1));
  }
}
