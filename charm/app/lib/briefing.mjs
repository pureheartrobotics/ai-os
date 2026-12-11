/**
 * 早晨播报：不用问就把今天的安排说出来。
 *
 * 提醒是「到点了叫你」，播报是「早上先告诉你今天有什么」。差别在于它由时间触发，
 * 不由事件触发——没有这一层，助理永远是等人开口的。
 *
 * 三个决定，都是为了「每天都真的会到」：
 *
 *   1. **不调用模型。** 播报的可靠性比措辞的新鲜感重要。一次超时、一次额度用尽都会
 *      让今天没有播报，而用户看到的只是「今天它没说话」。模板由日程、提醒、未读
 *      邮件这些确定性数据拼出来，不会失败、不花钱、没有延迟。
 *   2. **一人一天一条。** 由 `charm_briefings` 的主键保证：插入成功才排队，插入冲突
 *      就说明今天已经发过了。调度器每 30 秒跑一次，靠的是这个原子插入而不是先读后写。
 *   3. **迟到自己会补。** 服务器 07:30 可能正关机或重启，所以在配置时间之后的一段时间
 *      内仍会补发；超过就不发——中午十二点说「早上好，今天有两件事」很奇怪。
 */
import { sql } from "./db.mjs";
import { localDateString, localTimeString } from "./calendar.mjs";
import { eventsForDay } from "./calendar-store.mjs";
import { listUpcomingReminders } from "./reminders.mjs";
import { mailConfig, cachedSummary } from "./mail.mjs";
import { neutralizeField } from "./untrusted.mjs";

/** 默认播报时间，用户本地时区。 */
export const DEFAULT_BRIEFING_TIME = "07:30";
/**
 * 最晚补发到配置时间之后多久。
 *
 * 四个小时：足够覆盖一次重启、一次半夜部署、一次睡过头，又不至于让「早上好」
 * 出现在下午。超过就放弃今天，明天照常。
 */
export const CATCH_UP_MS = 4 * 60 * 60 * 1000;
/** 播报记录保留天数，过期清掉，表不该变成日志。 */
const KEEP_DAYS = 60;

/**
 * 未读数超过这个数就不念了。
 *
 * 真机上第一次播报念的是「邮箱有2024封未读」——那是多年积压，不是今天的信号。
 * 每天念同一个大数字只会让整条播报被忽略，而且它不带来任何可行动的信息。小数目
 * 才是「今天有点事」的提醒。
 */
const MAX_BRIEFING_UNREAD = 50;

/**
 * 周末要不要播报。默认不要。
 *
 * 用 `=1` 才开，而不是「有值就算开」：写错成 `CHARM_BRIEFING_WEEKENDS=0` 时仍然按
 * 默认关处理，不会反过来在周末吵人。
 */
export function weekendsFromEnv(env = process.env) {
  return String(env.CHARM_BRIEFING_WEEKENDS || "").trim() === "1";
}

/**
 * 只在真有安排的日子播报。**默认开启。**
 *
 * 这条默认值和周末那条相反，因为它是被明确要求的行为：早上把人叫起来说「今天没有
 * 日程安排」，是这条链路最没价值的一种输出。要恢复每天都播，设
 * `CHARM_BRIEFING_ONLY_WITH_EVENTS=0`。
 */
export function onlyWithEventsFromEnv(env = process.env) {
  return String(env.CHARM_BRIEFING_ONLY_WITH_EVENTS || "").trim() !== "0";
}

/**
 * 今天有没有值得播报的内容。
 *
 * 判据是「日程或提醒」——两者都是具体的事。**未读邮件不算**：它没有时间点，
 * 单独一封「你有 3 封未读」当早安的正文，正是这条开关要消掉的那种噪音。
 *
 * 抽成纯函数是为了能断言边界：只有未读邮件、只有明天的提醒、只有全天日程。
 */
export function hasSomethingToSay({ events = [], reminders = [] } = {}) {
  if (Array.isArray(events) && events.length > 0) return true;
  if (Array.isArray(reminders) && reminders.length > 0) return true;
  return false;
}

/** 解析 "HH:MM"，非法值退回默认，而不是让整个功能消失。 */export function parseBriefingTime(raw, fallback = DEFAULT_BRIEFING_TIME) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(raw || "").trim());
  if (!m) {
    const [fh, fm] = fallback.split(":").map(Number);
    return { hour: fh, minute: fm, text: fallback };
  }
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour > 23 || minute > 59) {
    const [fh, fm] = fallback.split(":").map(Number);
    return { hour: fh, minute: fm, text: fallback };
  }
  return { hour, minute, text: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}` };
}

/**
 * 现在是否该播报了。
 *
 * 纯函数，时间与配置都可注入——这条判断是本模块唯一容易错的地方（时区、跨天、
 * 补发窗口、星期几），必须在测试里能不依赖真实时钟地推演。
 *
 * `weekends` 默认关：周末早上多数人不想起床就被念一遍日程。想开的人设
 * `CHARM_BRIEFING_WEEKENDS=1`，因为「周末」对有些人反而更忙。
 *
 * @returns {{ due: boolean, day: string, reason: string }}
 */
export function briefingDue({
  now = new Date(),
  offsetMinutes = 480,
  at = DEFAULT_BRIEFING_TIME,
  catchUpMs = CATCH_UP_MS,
  weekends = false,
} = {}) {
  const { hour, minute } = parseBriefingTime(at);
  const shifted = new Date(now.getTime() + offsetMinutes * 60_000);
  const nowMinutes = shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
  const target = hour * 60 + minute;
  const day = localDateString(now.toISOString(), offsetMinutes);

  // 星期几必须按用户时区算，不能按 UTC：北京周日晚 9 点，UTC 还是周日下午。
  const weekday = shifted.getUTCDay(); // 0 = 周日, 6 = 周六
  if (!weekends && (weekday === 0 || weekday === 6)) {
    return { due: false, day, reason: "weekend" };
  }

  if (nowMinutes < target) return { due: false, day, reason: "too-early" };
  const lateMs = (nowMinutes - target) * 60_000;
  if (lateMs > catchUpMs) return { due: false, day, reason: "too-late" };
  return { due: true, day, reason: "due" };
}

/** 认领今天的播报名额。返回 true 表示这一轮该发，false 表示今天已经发过了。 */
export async function claimBriefing(userKey, day) {
  // 用 `on conflict do nothing` 而不是「先查后插」：调度器每 30 秒问一次，一天里
  // 会有几十次调用。先查后插是典型的竞态，两次调用可能都查到「没发过」然后都发。
  //
  // 表上的主键 (user_key, day) 是第二道防线：即使这段代码将来被写错，重复插入也
  // 会失败而不是悄悄发两条。测试里两种保护都验过。
  const rows = await sql(
    `insert into charm_briefings (user_key, day) values ($1, $2::date)
     on conflict (user_key, day) do nothing
     returning user_key`,
    [userKey, day]
  );
  return rows.length > 0;
}

/** 放弃名额：拼不出内容时不占位，否则今天永远不会再试。 */
export async function releaseBriefing(userKey, day) {
  await sql(`delete from charm_briefings where user_key = $1 and day = $2::date`, [userKey, day]);
}

/** 时刻的简短口语形式：「9点」「9点半」「下午3点」。 */
export function spokenTime(iso, offsetMinutes = 480) {
  const hhmm = localTimeString(iso, offsetMinutes);
  if (!hhmm) return "";
  const [h, m] = hhmm.split(":").map(Number);
  const period = h < 6 ? "凌晨" : h < 12 ? "上午" : h < 13 ? "中午" : h < 18 ? "下午" : "晚上";
  const hour12 = h === 0 ? 12 : h > 12 ? h - 12 : h;
  // 「上午9点」里的上午在中文口语里常省掉，但下午/晚上必须说，否则会歧义。
  const prefix = period === "上午" ? "" : period;
  if (m === 0) return `${prefix}${hour12}点`;
  if (m === 30) return `${prefix}${hour12}点半`;
  return `${prefix}${hour12}点${m}分`;
}

/**
 * 把种子稳定地映射到 `[0, n)`。
 *
 * 为什么不用随机：播报在补发窗口里可能被重试（一次 SMTP 抖动就会重来一轮）。随机
 * 会让同一天的两条播报措辞不同，用户看到「怎么说了两遍不一样的话」，测试也没法断言。
 * 用日期当种子，同一天永远挑到同一句，换一天才换说法。
 */
export function pickIndex(seed, n) {
  if (!n || n <= 0) return 0;
  const s = String(seed ?? "");
  let h = 2166136261; // FNV-1a 起点，够散且稳定
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h % n;
}

/** 从一组说法里按种子挑一句。空数组返回空串，调用方自己兜底。 */
export function pickVariant(list, seed) {
  if (!Array.isArray(list) || list.length === 0) return "";
  return list[pickIndex(seed, list.length)];
}

/**
 * 播报里那些每天重复的句式。
 *
 * 第 0 项是原来的写法，保留它有两个作用：老测试仍然成立；万一变体被改坏，
 * 默认值也还是通顺的一句。
 *
 * 措辞会变，但**结构不变**——每个变体都带同样的信息（几个安排、哪几条提醒、
 * 多少未读）。多样化只改说法，不改事实。
 */
const PHRASES = {
  eventsLead: [
    (n) => `今天有${n}个安排：`,
    (n) => `今天安排了${n}件事：`,
    (n) => `今天要处理${n}件事：`,
  ],
  allDayLead: [
    () => "另外全天：",
    () => "另外还有全天的：",
  ],
  remindersLead: [
    (n) => `还有${n}条待办提醒：`,
    (n) => `另外记着${n}件事：`,
    (n) => `顺便提一下${n}条提醒：`,
  ],
  unread: [
    (n) => `邮箱有${n}封未读。`,
    (n) => `另外邮箱有${n}封未读。`,
    (n) => `邮箱还压着${n}封未读。`,
  ],
  empty: [
    () => "今天没有日程安排。",
    () => "今天日程是空的。",
  ],
};

/**
 * 取一个句式。每个小节用自己的子种子，让问候、日程、提醒各自独立变化，
 * 而不是整条播报共用一个索引（那样会显得像「整套换了一套模板」）。
 *
 * 空种子固定返回第 0 项（原始写法）。这是刻意的：调用方没传 seed 时（老代码、
 * 测试）得到的必须还是原来那句，而不是碰巧哈希到某个变体——否则「默认行为不变」
 * 就成了靠运气的说法。
 */
function phrase(key, seed, n) {
  const list = PHRASES[key] || [];
  if (!list.length) return "";
  if (!seed) return list[0](n);
  const fn = list[pickIndex(`${seed}:${key}`, list.length)] || list[0];
  return fn(n);
}
/**
 * 拼出播报正文。
 *
 * 纯函数：传入已经取好的数据，返回一句话。这样「空的日子怎么说」「三条日程怎么
 * 排序」都能在测试里断言，而不是靠某天早上碰巧看到。
 *
 * `seed` 决定用哪一套措辞。默认空串就是原来的固定写法，所以老测试仍然成立；
 * 实际调用时传日期，同一天永远得到同一句（见 pickIndex 的注释）。
 */
export function composeBriefing({
  events = [],
  reminders = [],
  unread = null,
  offsetMinutes = 480,
  maxItems = 5,
  greeting = "",
  seed = "",
} = {}) {
  const parts = [];

  // 标题和地点来自别人的日历邀请，提醒文字来自用户自己的话。两者都会被念出来，
  // 所以都过一遍 neutralizeField：它会把 `[[` 打断、压掉换行。念一句「方括号方括号
  // ACTION 冒号」既难听，也说明这段文字本来就不该原样进 TTS。
  const clean = (value, max) => neutralizeField(value, { maxLength: max });

  const timed = events.filter((e) => !e.allDay).slice(0, maxItems);
  const allDay = events.filter((e) => e.allDay).slice(0, maxItems);

  if (timed.length) {
    const spoken = timed.map((e) => {
      const when = spokenTime(e.occurrenceStart || e.start, offsetMinutes);
      const where = e.location ? `在${clean(e.location, 40)}` : "";
      const title = clean(e.summary, 60);
      return `${when ? `${when} ` : ""}${title}${where}`;
    });
    parts.push(`${phrase("eventsLead", seed, timed.length)}${spoken.join("；")}。`);
  }
  if (allDay.length) {
    const names = allDay.map((e) => clean(e.summary, 40)).join("、");
    parts.push(`${phrase("allDayLead", seed, allDay.length)}${names}。`);
  }
  if (!timed.length && !allDay.length) {
    // 说「没有安排」而不是什么都不说：用户问的正是这件事，沉默不是答案。
    parts.push(phrase("empty", seed, 0));
  }

  const upcoming = reminders.slice(0, 3);
  if (upcoming.length) {
    const names = upcoming.map((r) => clean(r.text, 40)).join("；");
    parts.push(`${phrase("remindersLead", seed, upcoming.length)}${names}。`);
  }

  if (typeof unread === "number" && unread > 0 && unread <= MAX_BRIEFING_UNREAD) {
    parts.push(phrase("unread", seed, unread));
  }

  return `${greeting}${parts.join("")}`.trim();
}

/** 早上好 / 上午好 / 你好——按现在的钟点，而不是固定一句「早上好」。 */
export function greetingFor(now = new Date(), offsetMinutes = 480) {
  const shifted = new Date(now.getTime() + offsetMinutes * 60_000);
  const h = shifted.getUTCHours();
  if (h < 9) return "早上好。";
  if (h < 12) return "上午好。";
  return "你好。";
}

/**
 * 收集这一天的素材。
 *
 * 每一项都独立兜底：日程拿不到不该让播报消失，邮件连不上不该让日程也丢掉。
 * 播报是「有总比没有好」的东西，任何一项失败都只让它少说一句。
 */
export async function gatherBriefing(userKey, { now = new Date() } = {}) {
  let events = [];
  try {
    const data = await eventsForDay(userKey, { date: now, days: 1 });
    events = data.events || [];
  } catch {
    events = [];
  }

  let reminders = [];
  try {
    reminders = await listUpcomingReminders(userKey, { now, days: 1, limit: 5 });
  } catch {
    reminders = [];
  }

  let unread = null;
  try {
    const config = mailConfig();
    if (config.configured) {
      const summary = await cachedSummary(config);
      if (summary?.ok) unread = summary.unread;
    }
  } catch {
    unread = null;
  }

  return { events, reminders, unread };
}

/**
 * 该给谁播报。
 *
 * 自建部署是单人的，但托管形态可能有多个 workspace，所以不能写死。取并集：
 *
 *   - 有 owner token 时算上这个 owner —— 它可能还没写过任何东西，但人就在这儿；
 *   - 任何在 `charm_profile` 里留下过记录的人 —— 用过这个产品的人才值得早上被打扰。
 *
 * 刻意不取「所有 user_key」：设备、审批、审计里都有 user_key，把那些也算进来会让
 * 从没说过话的 workspace 收到播报。
 */
export async function briefingUsers({ limit = 200 } = {}) {
  const keys = new Set();
  try {
    const { ownerTokenConfigured, ownerWorkspaceKey } = await import("./owner.mjs");
    if (ownerTokenConfigured()) keys.add(ownerWorkspaceKey());
  } catch {
    /* 托管形态没有 owner 模块，忽略 */
  }
  try {
    const rows = await sql(`select distinct user_key from charm_profile limit $1`, [limit]);
    for (const row of rows) if (row.user_key) keys.add(row.user_key);
  } catch {
    /* 表还没建好时按空处理，下一轮再来 */
  }
  return [...keys].slice(0, limit);
}

/**
 * 一轮播报：只在这台机器确实到点时，才去查有哪些人。
 *
 * 调度器每 30 秒跑一次，而播报一天只有一次。把「现在到点了吗」放在最前面，这个
 * 判断是纯计算，不碰数据库；不然一天里每 30 秒都要查一遍用户表，纯属浪费。
 */
export async function runBriefings({
  now = new Date(),
  offsetMinutes = Number(process.env.CHARM_TZ_OFFSET_MINUTES || 480),
  at = process.env.CHARM_BRIEFING_TIME || DEFAULT_BRIEFING_TIME,
  enabled = process.env.CHARM_BRIEFING !== "0",
  weekends = weekendsFromEnv(),
  onlyWithEvents = onlyWithEventsFromEnv(),
  enqueue,
} = {}) {
  if (!enabled) return { due: false, sent: [] };
  const due = briefingDue({ now, offsetMinutes, at, weekends });
  // 补发窗口内每一轮都值得看一次：可能第一个人已经发过了，而第二个人是刚注册的。
  if (!due.due) return { due: false, sent: [] };

  const users = await briefingUsers();
  const sent = [];
  for (const userKey of users) {
    const result = await maybeSendBriefing({
      userKey,
      now,
      offsetMinutes,
      at,
      enabled,
      weekends,
      onlyWithEvents,
      enqueue,
    }).catch((e) => ({ sent: false, reason: `error:${String(e.message || e).slice(0, 60)}` }));
    if (result.sent) sent.push({ userKey, text: result.text });
  }
  return { due: true, sent };
}

/**
 * 到点就排一条播报。
 *
 * 返回 `{ sent, reason, text? }`，调用方只用来打日志。
 *
 * 播报**同时**走两条通道：发件箱（网页和设备在线时念出来）和邮件（离线也能收到）。
 * 只进发件箱的话，早上七点半没人开着网页，这条播报就会在四小时后无声过期——那不算
 * 主动播报，只是「打开页面时顺便看到」。邮件是这里唯一能真正送到人手上的通道。
 */
export async function maybeSendBriefing({
  userKey,
  now = new Date(),
  offsetMinutes = Number(process.env.CHARM_TZ_OFFSET_MINUTES || 480),
  at = process.env.CHARM_BRIEFING_TIME || DEFAULT_BRIEFING_TIME,
  enabled = process.env.CHARM_BRIEFING !== "0",
  weekends = weekendsFromEnv(),
  onlyWithEvents = onlyWithEventsFromEnv(),
  email = process.env.CHARM_BRIEFING_EMAIL !== "0",
  enqueue,
  sendEmail = sendBriefingEmail,
} = {}) {
  if (!enabled) return { sent: false, reason: "disabled" };
  if (!userKey) return { sent: false, reason: "no-user" };
  if (typeof enqueue !== "function") return { sent: false, reason: "no-enqueue" };

  const due = briefingDue({ now, offsetMinutes, at, weekends });
  if (!due.due) return { sent: false, reason: due.reason };

  // 先占名额再干活：两个调度 tick 同时到这里时，只有一个能插入成功。反过来
  // （先拼内容后占位）会让两条播报同时排队。
  const claimed = await claimBriefing(userKey, due.day);
  if (!claimed) return { sent: false, reason: "already-sent" };

  let data;
  let text;
  try {
    data = await gatherBriefing(userKey, { now });

    // 「只在有安排的日子播报」。判断放在拼正文之前，这样空日子的处理只有一处。
    //
    // 名额已经占掉了，这是刻意的，也是这条开关的代价：早上七点半确实没有安排，
    // 就不该每 30 秒再查一遍直到补发窗口结束。代价是——如果日历订阅在九点才同步
    // 出今天的会议，今天不会补播。这一点可以接受：那条会议自己的提醒仍会按时响，
    // 而中午突然收到一封「早上好，今天三点有会」更奇怪。
    if (onlyWithEvents && !hasSomethingToSay(data)) {
      return { sent: false, reason: "nothing-today" };
    }

    text = composeBriefing({
      ...data,
      offsetMinutes,
      greeting: greetingFor(now, offsetMinutes),
      // 用日期做种子：同一天永远同一句措辞，换一天才换说法。
      seed: due.day,
    });
  } catch (e) {
    // 拼不出来就退回名额，让下一轮再试——今天还没过完，不该因为一次数据库抖动
    // 就整天没有播报。
    await releaseBriefing(userKey, due.day).catch(() => {});
    return { sent: false, reason: `compose-failed:${String(e.message || e).slice(0, 60)}` };
  }

  if (!text) {
    await releaseBriefing(userKey, due.day).catch(() => {});
    return { sent: false, reason: "empty" };
  }

  try {
    await enqueue(userKey, text);
  } catch (e) {
    await releaseBriefing(userKey, due.day).catch(() => {});
    return { sent: false, reason: `enqueue-failed:${String(e.message || e).slice(0, 60)}` };
  }

  // 邮件发不出去不算失败：发件箱里那条还在，网页一打开就能看到。所以这里只记录，
  // 不回滚名额——否则会为了一封邮件的临时故障把已经排好的播报撤掉。
  let mailed = false;
  if (email) {
    mailed = await sendEmail(userKey, text, { now }).catch(() => false);
  }

  // 顺手清理过期记录。便宜，且让这张表只是「今天发过没有」而不是日志。
  const cutoff = new Date(now.getTime() - KEEP_DAYS * 24 * 60 * 60 * 1000).toISOString();
  await sql(`delete from charm_briefings where created_at < $1`, [cutoff]).catch(() => {});

  return { sent: true, reason: "sent", text, mailed };
}

/**
 * 认领「这个地址今天还没收到播报邮件」。
 *
 * 单独抽出来是为了能测：在测试里重写一遍同样的 SQL 只能证明测试自己的逻辑是对的，
 * 证明不了生产代码。返回 true 表示可以寄。
 */
export async function claimBriefingEmail(address, day) {
  const key = String(address || "").trim().toLowerCase();
  if (!key) return false;
  const rows = await sql(
    `insert into charm_briefing_emails (address, day) values ($1, $2::date)
     on conflict (address, day) do nothing
     returning address`,
    [key, day]
  );
  return rows.length > 0;
}

/** 寄失败时退回占位，让下一轮还能试。 */
export async function releaseBriefingEmail(address, day) {
  const key = String(address || "").trim().toLowerCase();
  if (!key) return;
  await sql(`delete from charm_briefing_emails where address = $1 and day = $2::date`, [key, day]);
}

/**
 * 把播报寄到邮箱。
 *
 * 这是「主动」和「被动」的分界：发件箱要有人在看才会说话，邮件不用。
 *
 * 标题带日期，因为收件箱里一叠「早上好」是无法区分的。发送走的是与提醒告警同一条
 * SMTP 通道，所以不需要额外配置——`MAIL_ALLOW_SEND=1` 时就能用。
 *
 * **按收件地址去重，不按 workspace。** 真机上第一次播报寄了两封到同一个邮箱：库里
 * 有两个 workspace（一个是早期测试留下的），而邮件发给的是配置里那个地址。收件人是
 * 人，不是 workspace——同一个人不该收到两遍「早上好」。
 */
export async function sendBriefingEmail(
  userKey,
  text,
  { now = new Date(), claim = claimBriefingEmail, deliver } = {}
) {
  const { sendConfig, sendMail } = await import("./mail-send.mjs");
  const config = sendConfig();
  if (!config.configured) return false;

  const to = config.ownerEmail || config.user;
  const day = localDateString(now.toISOString(), 480);

  if (!(await claim(to, day))) return false;

  const [, m, d] = day.split("-");
  const subject = `${Number(m)}月${Number(d)}日 早上好`;
  // `deliver` 可注入，只为了测试能走完整的去重路径而不真发信。默认就是生产路径。
  const result = deliver
    ? await deliver({ userKey, to, subject, body: text })
    : await sendMail(userKey, { to, subject, body: text });

  if (!result || !result.ok) {
    // 没寄出去就把占位退掉，让下一轮还能试——否则一次 SMTP 抖动会让今天彻底没有邮件。
    await releaseBriefingEmail(to, day).catch(() => {});
    return false;
  }
  return true;
}
