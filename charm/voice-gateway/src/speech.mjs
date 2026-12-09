/**
 * Half-duplex helpers: pace downlink audio at real time so we know exactly how
 * long the device is speaking, and recognise our own words coming back.
 */

export class AudioPacer {
  constructor({ frameMs = 60, tailMs = 280, send, sleep } = {}) {
    this.frameMs = frameMs;
    this.tailMs = tailMs;
    this.send = send;
    this.sleep = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.until = 0;
  }

  isSpeaking(now = Date.now()) {
    return now < this.until;
  }

  remainingMs(now = Date.now()) {
    return Math.max(0, this.until - now);
  }

  /** Sends frames one per frameMs and holds the speaking window open until the tail. */
  async play(frames, { now = Date.now(), shouldStop } = {}) {
    const list = Array.from(frames);
    if (!list.length) return;
    this.until = Math.max(this.until, now + list.length * this.frameMs + this.tailMs);
    for (let i = 0; i < list.length; i++) {
      if (shouldStop && shouldStop()) return;
      this.send(list[i]);
      if (i < list.length - 1) await this.sleep(this.frameMs);
    }
  }

  stop() {
    this.until = 0;
  }
}

export function normalizeSpeech(text) {
  return String(text || "")
    .replace(/[\s，。、！？!?；;,.…~～"'“”‘’()（）]/g, "")
    .toLowerCase();
}

function bigrams(value) {
  const set = new Set();
  for (let i = 0; i < value.length - 1; i++) set.add(value.slice(i, i + 2));
  return set;
}

function overlapRatio(a, b) {
  const setA = bigrams(a);
  const setB = bigrams(b);
  if (!setA.size || !setB.size) return 0;
  let shared = 0;
  for (const gram of setA) if (setB.has(gram)) shared += 1;
  return shared / Math.min(setA.size, setB.size);
}

/**
 * True when a transcript looks like the assistant hearing itself.
 *
 * - An exact match on a sentence we just said is dropped from 4 characters up
 *   ("好记下了" is our whole sentence coming back).
 * - Fuzzy overlap needs 6 characters, so genuine short replies such as
 *   "好的" or "确认" always reach the model.
 */
export function isEcho(
  transcript,
  recentSpoken,
  { minChars = 6, minExactChars = 4, threshold = 0.6 } = {}
) {
  const heard = normalizeSpeech(transcript);
  for (const spoken of recentSpoken) {
    const said = normalizeSpeech(spoken);
    if (!said) continue;
    if (said === heard) {
      if (heard.length >= minExactChars) return true;
      continue;
    }
    if (heard.length < minChars) continue;
    if (said.includes(heard) || heard.includes(said)) {
      if (Math.min(said.length, heard.length) >= minChars) return true;
    }
    if (overlapRatio(heard, said) >= threshold) return true;
  }
  return false;
}

/** Keeps only recent, still-relevant sentences. */
export function rememberSpoken(list, sentence, { keep = 8, ttlMs = 90_000, now = Date.now() } = {}) {
  list.push({ text: sentence, at: now });
  const fresh = list.filter((item) => now - item.at <= ttlMs);
  const trimmed = fresh.slice(-keep);
  list.length = 0;
  list.push(...trimmed);
  return list;
}

/**
 * What to say after a memory/reminder write is approved or denied.
 *
 * Three distinct outcomes need three distinct sentences: a denied write, a
 * reminder that will never ring, and a repeating reminder the user should know
 * will come back.
 */
export function confirmationLine({ allowed, applied }) {
  if (!allowed || !applied?.ok) {
    return allowed ? "这次没记成功，稍后再试。" : "好，这次就不记了。";
  }
  const reminder = applied.reminder;
  if (reminder) {
    if (!reminder.dueAt) {
      return "记下了，不过这条没有具体时间，到点不会主动响。";
    }
    if (reminder.repeatLabel) {
      return `好的，已经记下了，${reminder.repeatLabel}都会提醒你。`;
    }
  }
  if (applied.skipped === "already remembered") {
    return "这条之前已经记过了。";
  }
  if (applied.skipped) {
    return "记下了。";
  }
  return "好的，已经记下了。";
}
