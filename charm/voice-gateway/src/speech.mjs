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

  /**
   * Sends frames one per frameMs and holds the speaking window open until the tail.
   *
   * `onFrame(i)` 在每帧真正发出的时刻被调用。回声参考必须按这个节奏逐帧喂：
   * 一次性把整句塞进去，AEC 会拿「还没播到的未来音频」当参考，把用户真实说的话
   * 当成回声消掉（实测「确认」被削成「去。」）。
   */
  async play(frames, { now = Date.now(), shouldStop, onFrame } = {}) {
    const list = Array.from(frames);
    if (!list.length) return;
    this.until = Math.max(this.until, now + list.length * this.frameMs + this.tailMs);
    for (let i = 0; i < list.length; i++) {
      if (shouldStop && shouldStop()) return;
      this.send(list[i]);
      if (onFrame) onFrame(i);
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
 * Did the user answer the "did you finish that reminder?" question?
 *
 * Kept narrow on purpose: a false "done" would quietly retire a reminder the
 * user still needs, so only clear, direct answers count.
 */
const DONE_ANSWERS =
  /^(做完了|做完了吗|完成了|好了|搞定了|办了|弄好了|已经做完了|已经好了|done|finished)[。！!，,\s]*$/i;
const NOT_DONE_ANSWERS =
  /^(还没|还没有|还没做完|还没做|还没弄|没做完|没做完呢|没呢|没弄完|先不用|not yet)[。！!，,\s]*$/i;
const CANCEL_ANSWERS =
  /^(不用了|不用提醒了|别再提醒|别再提醒了|别提醒了|取消|取消这个提醒|取消提醒|算了|以后不用了|stop reminding|cancel)[。！!，,\s]*$/i;

export function matchCompletionIntent(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return null;
  // Cancel is checked first: "不用了" is a request to stop, not "not done yet".
  if (CANCEL_ANSWERS.test(trimmed)) return "cancel";
  if (DONE_ANSWERS.test(trimmed)) return "done";
  if (NOT_DONE_ANSWERS.test(trimmed)) return "not-done";
  return null;
}

/**
 * Invite the user to close the loop, without asking a question that is almost
 * always answered "还没" the instant a reminder fires.
 */
export function followUpPrompt(reminderText) {
  const text = String(reminderText || "").trim();
  if (!text) return "";
  return `做完跟我说一声，我就把「${text.length > 16 ? `${text.slice(0, 16)}…` : text}」划掉。`;
}

/** The reply for a settled reminder. */
export function completionReply(intent, { repeatLabel = "" } = {}) {
  if (intent === "done") {
    return repeatLabel ? "好，这次记下了，下次还会提醒你。" : "好，这次记下了。";
  }
  if (intent === "not-done") return "好，那我先留着。";
  if (intent === "cancel") {
    return repeatLabel ? "好，以后不再提醒了。" : "好，这条就不留了。";
  }
  return "";
}

/**
 * Approval answers, and how long the answer should last.
 *
 * "以后都不用问我" is a different request from "好": it creates a standing
 * permission. Treating them the same either annoys the user forever or silently
 * grants more than they meant, so the distinction is explicit here.
 *
 * The trailing particle is optional because people say "以后都不用问了" and
 * "以后不用问" about equally often.
 */
const AFFIRM_ALWAYS =
  /^(以后都(不用|别|不要)?问(我)?了?|以后都同意|一直同意|以后不用确认|记住这个同意|always)[。！!，,\s]*$/i;
const AFFIRM_SESSION =
  /^(这次对话都(不用|别|不要)?问(我)?了?|这次都同意|本次都同意)[。！!，,\s]*$/i;
const AFFIRM = /^(确认一下|确认|同意|好的|好|可以|行|允许|批准|yes|ok)[。！!，,\s]*$/i;
const DENY = /^(取消|不要|拒绝|算了|不用了|no|cancel)[。！!，,\s]*$/i;

/** @returns {"allow-always"|"allow-session"|"allow"|"deny"|null} */
export function matchApprovalIntent(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return null;
  if (AFFIRM_ALWAYS.test(trimmed)) return "allow-always";
  if (AFFIRM_SESSION.test(trimmed)) return "allow-session";
  if (AFFIRM.test(trimmed)) return "allow";
  if (DENY.test(trimmed)) return "deny";
  return null;
}

/** Map an intent to the stored scope. Only a positive decision can remember. */
export function scopeForIntent(intent) {
  if (intent === "allow-always") return "always";
  if (intent === "allow-session") return "session";
  return "once";
}

/**
 * The line that tells the user their answer was remembered.
 * Empty for a one-off decision: saying "记住了" there would be a lie.
 */
export function rememberedLine(intent) {
  const scope = scopeForIntent(intent);
  if (scope === "always") return "以后这类操作我不再问了，想改可以跟我说。";
  if (scope === "session") return "这次对话里我不再问了。";
  return "";
}

/**
 * The line to say when a reminder needs a real time before it can be saved.
 *
 * Mirrors the app's wording: a reminder with no time is asked about, never stored
 * silently, because it would never ring.
 */
export function clarificationLine(untimed = []) {
  const first = untimed[0]?.text || "";
  const subject = first ? `「${first}」` : "这条提醒";
  const more = untimed.length > 1 ? `（另外 ${untimed.length - 1} 条也一样）` : "";
  return `这条我先没存：${subject}还没有具体时间，到点没法提醒你${more}。你想定在什么时候？`;
}

/**
 * 把待确认的动作说成一句人话。
 *
 * 这里刻意不复用 `summary`：那是给审批列表看的（`提醒：开会 (明天早上八点)`），
 * 括号和冒号念出来很像机器。实测用户听到的是「这条要你确认一下：提醒：开会
 * 左括号明天早上八点右括号」——信息没错，但不该从音箱里出来。
 */
export function spokenAction(action) {
  if (!action) return "";
  const p = action.payload || {};
  const when = String(p.when || "").trim();
  switch (action.name) {
    case "reminders_add":
      return when ? `提醒你「${p.text}」，${when}` : `提醒你「${p.text}」`;
    case "reminder_schedule":
      return `把「${p.match}」定在${when}`;
    case "calendar_add":
      return `加到日程：${p.summary}${when ? `，${when}` : ""}`;
    case "notes_write":
      return `记一条笔记：${p.title}`;
    case "memory_append":
      return `记住：${p.line}`;
    case "mail_send":
      return `发邮件给${p.to}，主题是${p.subject}`;
    default:
      return String(action.summary || "").trim();
  }
}

/**
 * 请用户确认的那句话。
 *
 * **只有网关说这一句。** 原来提示词让模型先说「要现在记下来吗」，网关再补一句
 * 「说「确认」我就记下」，同一件事问了两遍——用户听到的是「好的，明天早上八点开会，
 * 要现在记下来吗？……说「确认」我就记下」。确认是系统流程，不该由模型再问一次。
 */
export function approvalPrompt(actions = []) {
  const list = (Array.isArray(actions) ? actions : []).filter(Boolean);
  if (!list.length) return "";
  if (list.length === 1) {
    const what = spokenAction(list[0]);
    return what ? `${what}。说「确认」我就记下，说「取消」就算了。` : "";
  }
  const names = list.slice(0, 2).map(spokenAction).filter(Boolean);
  const head = names.length ? `${names.join("；")}，一共 ${list.length} 件` : `这 ${list.length} 件事`;
  return `${head}。说「确认」我就都记下，说「取消」就算了。`;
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
