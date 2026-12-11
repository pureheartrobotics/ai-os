/**
 * 口头确认。
 *
 * 语音设备上，用户说「确认」就会批准待确认项；网页端却只能去点按钮，
 * 说「确认」会被当成普通对话，于是模型又提交一次同样的写入——实测出现过
 * 同一件事被提交两遍。
 *
 * 同一套系统不该因为入口不同而行为不同，所以这份判断放在应用侧，
 * 网页和语音共用同一组词表。
 *
 * 刻意保守：只认独立的短句。「确认一下明天天气」不是批准，「好的」单独成句才是。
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

/** 意图映射到存储的作用域。只有肯定的决定才谈得上「记住」。 */
export function scopeForIntent(intent) {
  if (intent === "allow-always") return "always";
  if (intent === "allow-session") return "session";
  return "once";
}

/**
 * 批准后给人看的一句话。
 *
 * 要如实：写入成功就说成功，写入失败必须说失败，不能笼统一句「好了」。
 */
export function confirmationLine({ allowed, applied }) {
  if (!allowed) return "好，那就不做。";
  if (applied?.ok) return "好，办好了。";
  return "确认了，但执行失败了。";
}
