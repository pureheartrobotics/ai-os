/**
 * Repeating reminders.
 *
 * "每天八点叫我起床" should be one reminder that keeps ringing, not seven
 * reminders that pile up. So a reminder can carry a small recurrence rule and
 * we compute just the *next* due time each time it fires.
 *
 * Only patterns we can compute exactly are accepted. Anything else ("时不时",
 * "每个月那几天") is not a recurrence: the reminder stays one-off rather than
 * quietly repeating at a time nobody asked for.
 *
 * Time of day is preserved in the user's zone: a reminder set for 08:00 stays at
 * 08:00 local, including across DST changes in zones that have them.
 */

const DAY_MS = 86_400_000;

const CN_WEEKDAY = [
  { re: /(周日|周天|星期日|星期天|礼拜天|礼拜日)/, day: 0 },
  { re: /(周一|星期一|礼拜一)/, day: 1 },
  { re: /(周二|星期二|礼拜二)/, day: 2 },
  { re: /(周三|星期三|礼拜三)/, day: 3 },
  { re: /(周四|星期四|礼拜四)/, day: 4 },
  { re: /(周五|星期五|礼拜五)/, day: 5 },
  { re: /(周六|星期六|礼拜六)/, day: 6 },
];

const CN_NUM = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

function smallNumber(text) {
  const raw = String(text || "").trim();
  if (/^\d{1,2}$/.test(raw)) return Number(raw);
  if (raw.length === 1) return CN_NUM[raw] ?? null;
  return null;
}

/** Map a single weekday character to its day number. */
const WEEKDAY_CHAR = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0 };

/**
 * Extract every weekday a phrase names, including the ways people actually
 * write them:
 *   每周一、三、五   每周一，三，五   每周一 三 五   每周一三五   周一和周五
 */
function collectWeekdays(raw) {
  const days = new Set();

  // Labelled forms: 周一 / 星期三 / 礼拜五.
  for (const item of CN_WEEKDAY) {
    if (item.re.test(raw)) days.add(item.day);
  }

  // A run of weekday characters immediately after a 周/星期/礼拜 marker:
  // "每周一三五" or "每周一 三 五" or "每周一、三、五".
  const runMatch = /(?:周|星期|礼拜)\s*([一二三四五六日天](?:\s*[、,和与]?\s*[一二三四五六日天])*)/.exec(raw);
  if (runMatch) {
    for (const ch of runMatch[1]) {
      const day = WEEKDAY_CHAR[ch];
      if (day !== undefined) days.add(day);
    }
  }

  return [...days].sort((a, b) => a - b);
}

/**
 * Read a recurrence out of the reminder's time phrase.
 * @returns {{ freq: "daily"|"weekly"|"monthly", interval: number, days?: number[], monthDay?: number } | null}
 */
export function parseRecurrence(text) {
  const raw = String(text || "");
  if (!raw) return null;

  // Every day.
  if (/(每天|每日|天天|每一天)/.test(raw)) return { freq: "daily", interval: 1 };

  // Every N days: 每隔两天 / 每两天 / 每 3 天.
  const everyNDays = /每(?:隔)?\s*([0-9]{1,2}|[一二两三四五六七八九十])\s*天/.exec(raw);
  if (everyNDays) {
    const n = smallNumber(everyNDays[1]);
    if (n && n >= 1 && n <= 365) return { freq: "daily", interval: n };
  }

  // Weekdays only: 工作日 / 每个工作日.
  if (/(工作日|上班日)/.test(raw)) {
    return { freq: "weekly", interval: 1, days: [1, 2, 3, 4, 5] };
  }

  // Every N weeks, optionally on several weekdays.
  const weekPattern = /每(?:隔)?\s*([0-9]{1,2}|[一二两三四五六七八九十])?\s*(?:个)?\s*(?:周|星期|礼拜)/.test(raw);
  if (weekPattern) {
    const nMatch = /每(?:隔)\s*([0-9]{1,2}|[一二两三四五六七八九十])\s*(?:个)?\s*(?:周|星期|礼拜)/.exec(raw);
    const interval = nMatch ? smallNumber(nMatch[1]) : 1;
    if (!interval || interval < 1 || interval > 52) return null;

    const days = collectWeekdays(raw);
    // "每周" with no weekday: repeat on the same weekday as the first occurrence.
    return { freq: "weekly", interval, days: days.length ? days : null };
  }

  // Every month on a given day: 每月 15 号 / 每个月 1 日.
  const monthly = /每(?:个)?月\s*([0-9]{1,2}|[一二三四五六七八九十]{1,3})\s*[号日]/.exec(raw);
  if (monthly) {
    const day = smallNumber(monthly[1]);
    if (day && day >= 1 && day <= 31) return { freq: "monthly", interval: 1, monthDay: day };
    return null;
  }

  return null;
}

function localParts(iso, offsetMinutes) {
  const d = new Date(Date.parse(iso) + offsetMinutes * 60_000);
  return {
    y: d.getUTCFullYear(),
    m: d.getUTCMonth(),
    d: d.getUTCDate(),
    h: d.getUTCHours(),
    mi: d.getUTCMinutes(),
    wd: d.getUTCDay(),
  };
}

function fromLocal(y, m, d, h, mi, offsetMinutes) {
  return new Date(Date.UTC(y, m, d, h, mi) - offsetMinutes * 60_000).toISOString();
}

function daysInMonth(y, m) {
  // m is 0-based; day 0 of the next month is the last day of this one.
  return new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
}

/**
 * The occurrence after `currentIso`.
 *
 * Scans forward rather than assuming the interval lines up, so "每周一、三、五"
 * and a first occurrence that is not a Monday both work.
 */
export function nextOccurrence(currentIso, rule, { offsetMinutes = 480, after = null } = {}) {
  if (!rule) return null;
  const current = Date.parse(currentIso);
  if (Number.isNaN(current)) return null;

  const base = localParts(currentIso, offsetMinutes);
  const floor = after ? Date.parse(after) : current;
  const start = Math.max(current, floor);

  if (rule.freq === "daily") {
    let candidate = current + rule.interval * DAY_MS;
    // Skip anything already past, so a long outage does not fire a burst.
    while (candidate <= start) candidate += rule.interval * DAY_MS;
    return new Date(candidate).toISOString();
  }

  if (rule.freq === "weekly") {
    const days = rule.days?.length ? rule.days : [base.wd];
    const interval = rule.interval || 1;

    // Walk forward day by day. The next hit is at most interval weeks away, so
    // this is bounded and handles "每周一、三、五" and an offset first occurrence
    // without any modular arithmetic to get wrong.
    const horizon = interval * 7 + 8;
    for (let i = 1; i <= horizon; i++) {
      const dayLocal = new Date(Date.UTC(base.y, base.m, base.d) + i * DAY_MS);
      if (!days.includes(dayLocal.getUTCDay())) continue;

      // For multi-week intervals, only accept weeks the interval actually lands on.
      const weeksAhead = Math.floor((i + base.wd) / 7);
      if (interval > 1 && weeksAhead % interval !== 0) continue;

      const iso = fromLocal(
        dayLocal.getUTCFullYear(),
        dayLocal.getUTCMonth(),
        dayLocal.getUTCDate(),
        base.h,
        base.mi,
        offsetMinutes
      );
      if (Date.parse(iso) > start) return iso;
    }
    return null;
  }

  if (rule.freq === "monthly") {
    const day = rule.monthDay || base.d;
    for (let i = 1; i <= 60; i++) {
      const monthIndex = base.m + i;
      const y = base.y + Math.floor(monthIndex / 12);
      const m = ((monthIndex % 12) + 12) % 12;
      // A 31st on a 30-day month does not silently fire on the 30th: skip it.
      if (day > daysInMonth(y, m)) continue;
      const iso = fromLocal(y, m, day, base.h, base.mi, offsetMinutes);
      if (Date.parse(iso) > start) return iso;
    }
    return null;
  }

  return null;
}

/** A short human label for the rule, used in summaries and prompts. */
export function describeRecurrence(rule) {
  if (!rule) return "";
  if (rule.freq === "daily") {
    return rule.interval === 1 ? "每天" : `每 ${rule.interval} 天`;
  }
  if (rule.freq === "weekly") {
    // A Monday-to-Friday rule is "每个工作日", not a recital of five weeknames.
    if (rule.interval === 1 && rule.days?.length === 5 && rule.days.every((d, i) => d === i + 1)) {
      return "每个工作日";
    }
    const base = rule.interval === 1 ? "每周" : `每 ${rule.interval} 周`;
    if (!rule.days?.length) return base;
    const names = ["日", "一", "二", "三", "四", "五", "六"];
    return `${base}${rule.days.map((d) => `周${names[d]}`).join("、")}`;
  }
  if (rule.freq === "monthly") {
    return `每月 ${rule.monthDay} 号`;
  }
  return "";
}
