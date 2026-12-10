/**
 * Reminder due times.
 *
 * A reminder is only worth waking someone for if we know *when*. The model writes
 * free text ("周五晚上"), so we try to turn that into an instant; when we cannot,
 * the reminder is still stored but stays dormant rather than firing at a guessed
 * time.
 *
 * Everything here is idempotent and single-claim: a reminder is marked notified
 * in the same statement that selects it, so two gateways cannot both speak it.
 */
import { randomBytes } from "node:crypto";
import { sql } from "./db.mjs";
import { chineseNumber, resolveWhen } from "./when.mjs";
import { describeRecurrence, nextOccurrence, parseRecurrence } from "./recurrence.mjs";

/** Grace period: a reminder still fires if the gateway reconnects shortly after. */
const LATE_GRACE_MS = 10 * 60 * 1000;
/** Do not fire reminders that are absurdly overdue (e.g. after a long outage). */
const MAX_LATENESS_MS = 6 * 60 * 60 * 1000;

/**
 * Turn a spoken time into an instant.
 *
 * Delegates to `resolveWhen`, so "周五晚上" and "明天下午三点" now resolve too.
 * Anything ambiguous ("三点" with no day, "今天早上" said at night) still returns
 * null: a reminder must never ring at a time nobody said.
 */
export function reminderDueAt(whenText, { offsetMinutes = 480, now = new Date() } = {}) {
  const resolved = resolveWhen(whenText, { now, offsetMinutes });
  return resolved ? resolved.iso : null;
}

/** Normalise a timestamp that may arrive as a Date, ISO string or epoch. */
function toIsoString(value) {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "number") return new Date(value).toISOString();
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

/** Strip the recurrence wording so the clock part can be parsed on its own. */
const RECURRENCE_WORDS =
  /(每天|每日|天天|每一天|每个工作日|工作日|上班日|每隔\s*[0-9一二两三四五六七八九十]{1,3}\s*天|每\s*[0-9一二两三四五六七八九十]{1,3}\s*天|每(?:隔)?\s*[0-9一二两三四五六七八九十]{1,3}?\s*个?\s*(?:周|星期|礼拜)|每周|每星期|每礼拜|每(?:个)?月\s*[0-9一二三四五六七八九十]{1,3}\s*[号日]|每(?:个)?月)/g;

/**
 * Does the leftover text actually name a time of day?
 * Without this, "每天有空的时候" would inherit the resolver's 09:00 default and
 * ring at a time the user never mentioned.
 */
const HAS_TIME_OF_DAY =
  /([0-9零〇一二两三四五六七八九十]{1,3}\s*[点时])|([0-9]{1,2}\s*[:：]\s*[0-9]{2})|(凌晨|早上|早晨|清晨|上午|中午|下午|傍晚|晚上|夜里|晚间|半夜|深夜)/;

/** Minimal hour reader used only for the monthly first-occurrence path. */
function parseHour(text) {
  const raw = String(text || "").trim();
  if (/^\d{1,2}$/.test(raw)) return Number(raw);
  // Handles "十", "十一", "二十" as well as single digits.
  return chineseNumber(raw);
}

/**
 * Work out the first occurrence of a repeating reminder.
 *
 * "每天八点" has no date, so the plain resolver refuses it (correctly — "八点"
 * alone is ambiguous). For a repeating reminder the day is implied: start today,
 * or tomorrow when today's time has already gone.
 */
function firstOccurrenceForRepeat(whenText, rule, { now, offsetMinutes }) {
  // A monthly rule names its own day ("每月15号"), which no date phrase contains;
  // compute the first hit directly instead of looking for a weekday.
  if (rule?.freq === "monthly" && rule.monthDay) {
    const base = new Date(now.getTime() + offsetMinutes * 60_000);

    // Read the clock from the phrase with the day-of-month removed, or "15号"
    // would be mistaken for 15:00 and "下午三点" would be ignored.
    const clockText = String(whenText).replace(/[0-9零〇一二两三四五六七八九十]{1,3}\s*[号日]/, " ");
    const clock = /([0-9]{1,2}|[零〇一二两三四五六七八九十]{1,3})\s*[点时]/.exec(clockText);
    let hour = clock ? parseHour(clock[1]) ?? 9 : 9;
    const isPm = /(下午|傍晚|晚上|夜里|晚间)/.test(clockText);
    if (isPm && clock && hour < 12) hour += 12;
    const minute = /半/.test(clockText) ? 30 : /一刻/.test(clockText) ? 15 : 0;
    if (hour > 23) return null;

    for (let i = 0; i <= 12; i++) {
      const monthIndex = base.getUTCMonth() + i;
      const y = base.getUTCFullYear() + Math.floor(monthIndex / 12);
      const m = ((monthIndex % 12) + 12) % 12;
      const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
      if (rule.monthDay > lastDay) continue;
      const iso = new Date(
        Date.UTC(y, m, rule.monthDay, hour, minute) - offsetMinutes * 60_000
      ).toISOString();
      if (Date.parse(iso) > now.getTime()) return { iso, allDay: false, text: whenText };
    }
    return null;
  }

  const rest = String(whenText)
    .replace(RECURRENCE_WORDS, " ")
    .replace(/[、,，]/g, " ")
    .replace(/\b(周|星期|礼拜)[一二三四五六日天]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  // If a concrete day survived ("每周五晚上" keeps 周五), let the normal resolver
  // handle it; it already knows how to pick the coming weekday.
  const direct = resolveWhen(whenText, { now, offsetMinutes });
  if (direct) return direct;

  if (!rest || !HAS_TIME_OF_DAY.test(rest)) return null;

  for (const prefix of ["今天", "明天"]) {
    const attempt = resolveWhen(`${prefix}${rest}`, { now, offsetMinutes });
    if (attempt) return attempt;
  }
  return null;
}

/** Store a reminder, computing due_at when the wording allows it. */
/**
 * Work out a reminder's first occurrence and repeat rule in one step.
 *
 * Exported so the same answer is used wherever a reminder's time matters: storing
 * it, and deciding whether it is even storable. A plain resolver cannot see
 * "每天八点" — it has a clock but no date — and treating that as unparseable would
 * silently drop every repeating reminder.
 *
 * @returns {{ dueAt: string|null, rule: object|null, allDay: boolean, adjusted: string|null }}
 */
export function resolveReminderTime(whenText, { now = new Date(), offsetMinutes = 480 } = {}) {
  const raw = String(whenText || "").trim();
  if (!raw) return { dueAt: null, rule: null, allDay: false, adjusted: null };

  const rule = parseRecurrence(raw);
  const resolved = rule
    ? firstOccurrenceForRepeat(raw, rule, { now, offsetMinutes })
    : resolveWhen(raw, { now, offsetMinutes });

  const dueAt = resolved ? resolved.iso : null;
  return {
    dueAt,
    // A repeat rule with no starting time cannot step forward, so it is dropped:
    // a dormant reminder beats one that fires at an invented time.
    rule: dueAt ? rule : null,
    allDay: resolved?.allDay ?? false,
    adjusted: resolved?.adjusted || null,
  };
}

export async function addReminder(userKey, { text, when, offsetMinutes = 480, now = new Date() }) {
  const id = `rem_${randomBytes(5).toString("hex")}`;
  const whenText = String(when || "").slice(0, 120);
  const { dueAt, rule, allDay, adjusted } = resolveReminderTime(whenText, { now, offsetMinutes });

  await sql(
    `insert into charm_reminders (id, user_key, text, when_text, due_at, repeat_rule)
     values ($1, $2, $3, $4, $5, $6::jsonb)`,
    [
      id,
      userKey,
      String(text || "").slice(0, 500),
      whenText,
      dueAt,
      rule ? JSON.stringify(rule) : null,
    ]
  );

  return {
    id,
    text,
    when: whenText,
    dueAt,
    adjusted,
    allDay,
    repeat: rule,
    repeatLabel: describeRecurrence(rule),
  };
}

/**
 * Claim the reminders that are due now for this user.
 *
 * A one-off reminder is stamped notified in the same statement that selects it,
 * so it is spoken once even with several gateway processes connected.
 *
 * A repeating reminder is instead advanced to its next occurrence and left
 * unclaimed. That update is guarded on the due time we read (compare-and-swap),
 * so if a second process already advanced it, our update matches nothing and the
 * reminder is not spoken twice.
 */
export async function claimDueReminders(userKey, { now = new Date(), limit = 5, offsetMinutes = 480 } = {}) {
  const nowMs = now.getTime();
  const from = new Date(nowMs - MAX_LATENESS_MS).toISOString();
  const to = new Date(nowMs + LATE_GRACE_MS).toISOString();

  const candidates = await sql(
    `select id, text, when_text as "whenText", due_at as "dueAt", repeat_rule as "repeatRule"
     from charm_reminders
     where user_key = $1
       and due_at is not null
       and notified_at is null
       and done = false
       and due_at <= $2
       and due_at >= $3
     order by due_at asc
     limit $4`,
    [userKey, to, from, limit]
  );

  const claimed = [];
  for (const row of candidates) {
    const rule = row.repeatRule;
    // Normalise once: pg may hand back a Date, and the compare-and-swap below
    // must use exactly the value we read.
    const currentIso = toIsoString(row.dueAt);
    if (!currentIso) continue;
    // The caller needs to know whether this is a series: "做完了" must never
    // cancel a repeating reminder, only acknowledge this occurrence.
    const repeatLabel = describeRecurrence(rule);

    if (!rule) {
      const stamped = await sql(
        `update charm_reminders
         set notified_at = now()
         where id = $2 and user_key = $1
           and notified_at is null
           and date_trunc('milliseconds', due_at) = date_trunc('milliseconds', $3::timestamptz)
         returning id, text, when_text as "whenText", due_at as "dueAt"`,
        [userKey, row.id, currentIso]
      );
      if (stamped.length) claimed.push({ ...stamped[0], repeatLabel: "" });
      continue;
    }

    // Repeating: move it forward, keep it claimable for next time.
    const next = nextOccurrence(currentIso, rule, {
      offsetMinutes,
      after: new Date(nowMs).toISOString(),
    });
    if (!next) {
      // The rule cannot produce another occurrence (bad data): retire it.
      await sql(
        `update charm_reminders set done = true, notified_at = now()
         where id = $2 and user_key = $1 and notified_at is null and date_trunc('milliseconds', due_at) = date_trunc('milliseconds', $3::timestamptz)`,
        [userKey, row.id, currentIso]
      );
      continue;
    }
    const advanced = await sql(
      `update charm_reminders
       set due_at = $4::timestamptz, notified_at = null
       where id = $2 and user_key = $1
         and notified_at is null
         and date_trunc('milliseconds', due_at) = date_trunc('milliseconds', $3::timestamptz)
       returning id, text, when_text as "whenText"`,
      [userKey, row.id, currentIso, next]
    );
    // Announce this occurrence, but the row keeps its next due time.
    if (advanced.length) {
      claimed.push({
        ...advanced[0],
        dueAt: currentIso,
        nextDueAt: next,
        repeatLabel,
      });
    }
  }
  return claimed;
}

/** Upcoming reminders, for the prompt and for "what am I forgetting". */
export async function listUpcomingReminders(userKey, { now = new Date(), days = 7, limit = 10 } = {}) {
  const to = new Date(now.getTime() + days * 24 * 60 * 60 * 1000).toISOString();
  const rows = await sql(
    `select id, text, when_text as "whenText", due_at as "dueAt", repeat_rule as "repeatRule"
     from charm_reminders
     where user_key = $1 and done = false and due_at is not null
       and due_at <= $2
       -- Already announced: do not feed it back, or the model repeats itself.
       and notified_at is null
     order by due_at asc
     limit $3`,
    [userKey, to, limit]
  );
  return rows.map((row) => ({
    ...row,
    repeatLabel: describeRecurrence(row.repeatRule),
  }));
}

/** Reminders that have no usable time, so they never fire on their own. */
export async function listUntimedReminders(userKey, { limit = 20 } = {}) {
  return sql(
    `select id, text, when_text as "whenText"
     from charm_reminders
     where user_key = $1 and done = false and due_at is null
     order by created_at desc
     limit $2`,
    [userKey, limit]
  );
}

/**
 * Give an existing, untimed reminder a real time so it can ring.
 *
 * Matching is deliberately conservative: the user (or the model relaying them)
 * names the reminder in words, and we only act when exactly one untimed reminder
 * matches. Two candidates means we ask instead of guessing, because scheduling
 * the wrong reminder makes it ring at a time nobody asked for.
 *
 * @returns {{ ok: boolean, reason?: string, reminder?: object, candidates?: string[] }}
 */
export async function scheduleReminder(userKey, { match, when, offsetMinutes = 480, now = new Date() } = {}) {
  const wanted = String(match || "").trim();
  const whenText = String(when || "").trim();
  if (!whenText) return { ok: false, reason: "missing-time" };

  const resolved = resolveWhen(whenText, { now, offsetMinutes });
  const rule = parseRecurrence(whenText);
  const first = resolved ? resolved : firstOccurrenceForRepeat(whenText, rule, { now, offsetMinutes });
  if (!first) return { ok: false, reason: "unparsed-time", when: whenText };

  const untimed = await listUntimedReminders(userKey, { limit: 50 });
  if (!untimed.length) return { ok: false, reason: "no-untimed-reminders" };

  const matches = wanted ? pickMatches(untimed, wanted) : untimed;
  if (matches.length === 0) {
    return {
      ok: false,
      reason: "no-match",
      candidates: untimed.map((r) => r.text),
    };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      reason: "ambiguous",
      candidates: matches.map((r) => r.text),
    };
  }

  const target = matches[0];
  const repeatRule = rule ? JSON.stringify(rule) : null;
  const rows = await sql(
    `update charm_reminders
     set when_text = $3, due_at = $4, repeat_rule = $5::jsonb, notified_at = null
     where id = $2 and user_key = $1 and due_at is null and done = false
     returning id, text, when_text as "whenText", due_at as "dueAt"`,
    [userKey, target.id, whenText, first.iso, repeatRule]
  );
  if (!rows.length) return { ok: false, reason: "already-scheduled" };

  return {
    ok: true,
    reminder: {
      ...rows[0],
      // pg hands timestamptz back as a Date; callers compare ISO strings.
      dueAt: toIsoString(rows[0].dueAt),
      repeat: rule,
      repeatLabel: describeRecurrence(rule),
    },
  };
}

/** Loose textual match, biased towards substring containment over overlap. */
function pickMatches(list, wanted) {
  const needle = String(wanted).toLowerCase().replace(/\s+/g, "");
  const contains = list.filter((r) =>
    String(r.text).toLowerCase().replace(/\s+/g, "").includes(needle)
  );
  if (contains.length) return contains;

  // Fall back to character overlap, which handles "买菜那件事" vs "买菜".
  const scored = list
    .map((r) => ({ r, score: overlapRatio(needle, String(r.text).toLowerCase()) }))
    .filter((item) => item.score >= 0.5)
    .sort((a, b) => b.score - a.score);
  if (!scored.length) return [];
  const best = scored[0].score;
  return scored.filter((item) => item.score >= best - 0.01).map((item) => item.r);
}

function overlapRatio(a, b) {
  if (!a || !b) return 0;
  const setA = new Set();
  for (let i = 0; i < a.length - 1; i++) setA.add(a.slice(i, i + 2));
  const setB = new Set();
  for (let i = 0; i < b.length - 1; i++) setB.add(b.slice(i, i + 2));
  if (!setA.size || !setB.size) return a === b ? 1 : 0;
  let shared = 0;
  for (const g of setA) if (setB.has(g)) shared += 1;
  return shared / Math.min(setA.size, setB.size);
}

/**
 * Mark a reminder as done.
 *
 * Two guards, both deliberate:
 *   - `notified_at is not null` means only a reminder that was actually read out
 *     can be closed, so a stray "好了" cannot retire something for next week.
 *   - A repeating reminder has `notified_at = null` after it advances, so this
 *     update cannot match it: "做完了" acknowledges one occurrence, it does not
 *     cancel the series. The gateway checks the same thing before asking; this
 *     is the database-level backstop.
 */
export async function completeReminder(userKey, id) {
  const rows = await sql(
    `update charm_reminders set done = true, notified_at = coalesce(notified_at, now())
     where id = $2 and user_key = $1 and done = false
       and notified_at is not null
     returning id`,
    [userKey, String(id || "")]
  );
  return rows.length > 0;
}

/**
 * Stop a reminder for good, including a repeating one.
 *
 * Separate from [completeReminder] on purpose: "做完了" means "this occurrence is
 * handled" and must not end a series, while "别再提醒我了" means "end it". Mixing
 * the two is how a user loses a reminder they still wanted.
 */
export async function cancelReminder(userKey, id) {
  const rows = await sql(
    `update charm_reminders set done = true
     where id = $2 and user_key = $1 and done = false
     returning id`,
    [userKey, String(id || "")]
  );
  return rows.length > 0;
}
