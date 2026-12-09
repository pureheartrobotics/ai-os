/**
 * Spoken time → absolute instant.
 *
 * People say "周五晚上" or "明天下午三点". Storing that verbatim means a reminder
 * that never rings, because nothing can tell when it was meant.
 *
 * The resolver is deterministic on purpose: it runs on every write, it must be
 * fast, and a wrong guess is worse than admitting we do not know. Anything it
 * cannot resolve returns null and the caller asks the user instead.
 */

const CN_DIGITS = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4,
  五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

/** "十"=10, "十一"=11, "二十"=20, "二十三"=23, "三"=3 */
export function chineseNumber(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return Number(raw);
  if (!/^[\u4e00-\u9fff]+$/.test(raw)) return null;

  const ten = raw.indexOf("十");
  if (ten === -1) {
    if (raw.length !== 1) return null;
    return CN_DIGITS[raw] ?? null;
  }
  const head = raw.slice(0, ten);
  const tail = raw.slice(ten + 1);
  if (head.length > 1 || tail.length > 1) return null;
  const tens = head ? CN_DIGITS[head] : 1;
  const ones = tail ? CN_DIGITS[tail] : 0;
  if (tens === undefined || ones === undefined) return null;
  return tens * 10 + ones;
}

/** Default hour for a part of day, used when only "晚上" is given. */
const PERIOD_HOUR = [
  { re: /凌晨/, hour: 5, pm: false },
  { re: /(早上|早晨|清晨|明早|今早)/, hour: 8, pm: false },
  { re: /上午/, hour: 9, pm: false },
  { re: /中午/, hour: 12, pm: false },
  { re: /下午/, hour: 15, pm: true },
  { re: /傍晚/, hour: 18, pm: true },
  { re: /(晚上|夜里|晚间|明晚|今晚|夜间)/, hour: 20, pm: true },
  { re: /(半夜|深夜)/, hour: 23, pm: true },
];

const WEEKDAY = [
  { re: /(周日|周天|星期日|星期天|礼拜天|礼拜日)/, day: 0 },
  { re: /(周一|星期一|礼拜一)/, day: 1 },
  { re: /(周二|星期二|礼拜二)/, day: 2 },
  { re: /(周三|星期三|礼拜三)/, day: 3 },
  { re: /(周四|星期四|礼拜四)/, day: 4 },
  { re: /(周五|星期五|礼拜五)/, day: 5 },
  { re: /(周六|星期六|礼拜六)/, day: 6 },
];

const DAY_MS = 86_400_000;
/** A resolved time this far in the past is treated as "already gone". */
const PAST_SLACK_MS = 5 * 60_000;

function localParts(nowMs, offsetMinutes) {
  const d = new Date(nowMs + offsetMinutes * 60_000);
  return {
    y: d.getUTCFullYear(),
    m: d.getUTCMonth(),
    d: d.getUTCDate(),
    wd: d.getUTCDay(),
  };
}

function toIso(y, m, d, h, mi, offsetMinutes) {
  return new Date(Date.UTC(y, m, d, h, mi) - offsetMinutes * 60_000).toISOString();
}

/** Absolute forms: 2026-12-10, 2026-12-10 15:00, ISO with a zone. */
function parseAbsolute(text) {
  const day = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?$/.exec(text);
  if (day) {
    const [, y, mo, d, hh, mm] = day;
    const year = Number(y);
    const month = Number(mo);
    const date = Number(d);
    const hour = hh === undefined ? 9 : Number(hh);
    const minute = mm === undefined ? 0 : Number(mm);

    // Reject 2026-13-01 or 25:00 instead of letting Date.UTC roll them into
    // another day: a reminder must never fire on a date nobody said.
    if (month < 1 || month > 12) return null;
    if (date < 1 || date > 31) return null;
    if (hour > 23 || minute > 59) return null;
    const check = new Date(Date.UTC(year, month - 1, date));
    if (
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== date
    ) {
      return null;
    }
    return { y: year, m: month - 1, d: date, h: hour, mi: minute, hasClock: hh !== undefined };
  }

  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(text)) {
    const ms = Date.parse(text);
    if (Number.isNaN(ms)) return null;
    return { iso: new Date(ms).toISOString(), hasClock: true };
  }

  return null;
}

/** "三点" / "15点" / "3点半" / "15:30" / "八点一刻" / "九点二十" */
function parseClock(text) {
  const colon = /(\d{1,2})[:：](\d{2})/.exec(text);
  if (colon) {
    const hour = Number(colon[1]);
    const minute = Number(colon[2]);
    if (hour > 23 || minute > 59) return null;
    return { hour, minute };
  }

  // Only numeral characters may form the hour, or "早上八点半" would parse as
  // hour "早上八" and silently lose the minutes.
  const NUM = "[零〇一二两三四五六七八九十0-9]";
  const found = new RegExp(
    `(${NUM}{1,3})\\s*[点时](?:\\s*(半|一刻|三刻)|(?:\\s*(${NUM}{1,3})\\s*分?))?`
  ).exec(text);
  if (!found) return null;

  const hour = chineseNumber(found[1]);
  if (hour === null || hour > 23) return null;

  const word = found[2] || "";
  const digits = found[3] || "";
  let minute = 0;
  if (word === "半") minute = 30;
  else if (word === "一刻") minute = 15;
  else if (word === "三刻") minute = 45;
  else if (digits) {
    const parsed = chineseNumber(digits);
    if (parsed === null || parsed > 59) return null;
    minute = parsed;
  }
  return { hour, minute };
}

/**
 * Resolve a spoken time against "now".
 *
 * Understood: "2026-12-10 15:00", "明天下午三点", "周五晚上", "下周一十点",
 * "后天早上八点半", "今天晚上", "周三".
 * Everything else returns null — the caller must ask rather than guess.
 *
 * @returns {{ iso: string, allDay: boolean, text: string, adjusted?: string } | null}
 */
export function resolveWhen(input, { now = new Date(), offsetMinutes = 480 } = {}) {
  const raw = String(input || "").trim();
  if (!raw) return null;

  const absolute = parseAbsolute(raw);
  if (absolute) {
    if (absolute.iso) {
      return { iso: absolute.iso, allDay: false, text: raw };
    }
    return {
      iso: toIso(absolute.y, absolute.m, absolute.d, absolute.h, absolute.mi, offsetMinutes),
      allDay: !absolute.hasClock,
      text: raw,
    };
  }

  // Relative forms only from here on: arbitrary prose is never a date.
  if (/(昨天|前天|上周|上个?星期|上礼拜)/.test(raw)) return null;

  const nowMs = now.getTime();
  const today = localParts(nowMs, offsetMinutes);
  const midnight = Date.UTC(today.y, today.m, today.d);

  let dayOffset = null;
  if (/大后天/.test(raw)) dayOffset = 3;
  else if (/后天/.test(raw)) dayOffset = 2;
  else if (/(明天|明日|明晚|明早|明儿)/.test(raw)) dayOffset = 1;
  else if (/(今天|今日|今晚|今早|今儿)/.test(raw)) dayOffset = 0;

  let weekday = null;
  let nextWeek = false;
  for (const item of WEEKDAY) {
    if (item.re.test(raw)) {
      weekday = item.day;
      nextWeek = /(下个?周|下个?星期|下个?礼拜)/.test(raw);
      break;
    }
  }

  if (dayOffset === null && weekday === null) return null;

  const period = PERIOD_HOUR.find((p) => p.re.test(raw));
  const clock = parseClock(raw);

  let targetMidnight;
  if (weekday !== null) {
    // "周五" is the next Friday at or after today; "下周五" skips a whole week.
    let delta = (weekday - today.wd + 7) % 7;
    if (nextWeek) delta += 7;
    targetMidnight = midnight + delta * DAY_MS;
  } else {
    targetMidnight = midnight + dayOffset * DAY_MS;
  }

  let hour = clock ? clock.hour : period ? period.hour : 9;
  let minute = clock ? clock.minute : 0;

  // "下午三点" is 15:00, but "下午十五点" must not become 27:00.
  if (period?.pm && clock && hour < 12) hour += 12;
  if (hour > 23) return null;

  const target = new Date(targetMidnight);
  let iso = toIso(
    target.getUTCFullYear(),
    target.getUTCMonth(),
    target.getUTCDate(),
    hour,
    minute,
    offsetMinutes
  );

  const resolvedMs = Date.parse(iso);
  const allDay = !clock && !period;
  const result = { iso, allDay, text: raw };

  if (resolvedMs < nowMs - PAST_SLACK_MS) {
    if (weekday !== null) {
      // A weekday that already passed means the coming one, not last week's.
      result.iso = new Date(resolvedMs + 7 * DAY_MS).toISOString();
      result.adjusted = "next-week";
      return result;
    }
    if (dayOffset === 0) {
      // "今天早上" said in the evening: ask instead of firing something stale.
      return null;
    }
  }

  return result;
}

/** True when this wording can become a reminder that actually rings. */
export function isRingable(value, options) {
  return resolveWhen(value, options) !== null;
}

/** Rewrite a spoken time as a plain "YYYY-MM-DD HH:MM" for storage. */
export function formatWhen(value, { now = new Date(), offsetMinutes = 480 } = {}) {
  const resolved = resolveWhen(value, { now, offsetMinutes });
  if (!resolved) return null;
  const local = new Date(Date.parse(resolved.iso) + offsetMinutes * 60_000);
  const y = local.getUTCFullYear();
  const mo = String(local.getUTCMonth() + 1).padStart(2, "0");
  const d = String(local.getUTCDate()).padStart(2, "0");
  const hh = String(local.getUTCHours()).padStart(2, "0");
  const mm = String(local.getUTCMinutes()).padStart(2, "0");
  return `${y}-${mo}-${d} ${hh}:${mm}`;
}
