/**
 * Reminder briefs: the candidate list that arrives with a reminder.
 *
 * "周五订四人桌" is useless as a bare alert — the user then has to go find
 * restaurants themselves. This module turns a reminder into something
 * actionable by looking up real candidates when it fires.
 *
 * Two decisions that shape everything here:
 *
 *   1. **The reminder speaks first, the brief follows.** Searching takes tens of
 *      seconds; making the alert wait for it would make the reminder late, which
 *      defeats the point of a reminder. So the announcement is queued immediately
 *      and the brief attaches to it when ready.
 *   2. **Not every reminder needs a brief.** "交房租" needs no lookup, and
 *      searching for it would burn a paid call for nothing. Only reminders whose
 *      text implies finding something current get one.
 */
import { sql } from "./db.mjs";
import { chatWithOptionalRetry } from "./agent.mjs";

/** Reminder texts that imply "find me something", not just "tell me". */
const BRIEF_HINTS =
  /(订|预约|预订|订座|餐厅|饭店|火锅|日料|咖啡|外卖|酒店|民宿|航班|机票|车次|高铁|火车|门票|挂号|体检|理发|维修|快递|取件|面试|见面|会议|聚餐|生日|礼物|买)/;

export const MAX_BRIEF_ITEMS = 3;
/** Give up rather than hold a request open: a brief is a bonus, not a promise. */
const BRIEF_TIMEOUT_MS = 45_000;

/** Whether this reminder is worth looking something up for. */
export function wantsBrief(text) {
  return BRIEF_HINTS.test(String(text || ""));
}

/**
 * Parse a numbered candidate list out of the model's reply.
 *
 * The model is asked for lines like "1. 名称 — 说明" followed by a link, which is
 * the same shape the recommendation prompt already produces. Parsing is lenient
 * because this is enrichment: a malformed brief should degrade to nothing, never
 * fail the reminder.
 */
export function parseBrief(reply, { max = MAX_BRIEF_ITEMS } = {}) {
  const items = [];
  const lines = String(reply || "").split("\n");
  let current = null;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    const numbered = /^\d+[.、)]\s*(.+)$/.exec(line);
    const urlOnly = /^(https?:\/\/\S+)$/.exec(line);

    if (numbered && items.length < max) {
      // "名称 — 说明" splits on the dash the prompt asks for; if there is none the
      // whole line is the title.
      const body = numbered[1];
      const split = body.split(/\s+[—–-]\s+/);
      current = {
        title: (split[0] || body).slice(0, 80),
        detail: (split.slice(1).join(" — ") || "").slice(0, 160),
        url: "",
      };
      items.push(current);
      continue;
    }
    // A bare URL on its own line belongs to the item above it.
    if (urlOnly && current && !current.url) {
      current.url = urlOnly[1].replace(/[.,;:!?]+$/, "").slice(0, 500);
    }
  }

  return items.filter((item) => item.title);
}

/**
 * Build one brief.
 *
 * Never throws: a failed lookup must not affect the reminder that carries it.
 * Returns `{ ok: true, items }` or `{ ok: false, reason }`.
 */
export async function buildBrief(text, { request } = {}) {
  const subject = String(text || "").trim().slice(0, 200);
  if (!subject) return { ok: false, reason: "empty" };
  if (!wantsBrief(subject)) return { ok: false, reason: "not-needed" };

  const messages = [
    {
      role: "system",
      content: [
        "你是助手的资料员。用户设了一条提醒，需要在提醒响起时给出可执行的候选。",
        "现在联网查真实信息，只输出候选清单，不要寒暄、不要解释过程。",
        "格式严格如下，最多 3 条：",
        "1. 名称 — 一句话关键信息（价格/评分/距离/营业时间里最有用的）",
        "   https://真实链接",
        "规则：",
        "- 链接必须是搜索结果里真实出现的网址。没有就不写链接，不要编造。",
        "- 只写查得到的事实；查不到就写「未查到」。",
        "- 不要输出除清单以外的任何内容。",
      ].join("\n"),
    },
    { role: "user", content: `提醒内容：${subject}\n请给出候选。` },
  ];

  try {
    const reply = await chatWithOptionalRetry(messages, {
      useTools: true,
      timeoutMs: BRIEF_TIMEOUT_MS,
      ...(request ? { request: (opts) => request(messages, opts) } : {}),
    });
    const items = parseBrief(reply);
    if (!items.length) return { ok: false, reason: "no-items" };
    return { ok: true, items };
  } catch (e) {
    return { ok: false, reason: `error:${String(e.message || e).slice(0, 80)}` };
  }
}

/** Attach a brief to an already-queued announcement. */
export async function saveBrief(announcementId, brief) {
  await sql(
    `update charm_reminder_outbox set brief = $2::jsonb, brief_status = $3 where id = $1`,
    [announcementId, JSON.stringify(brief.items || []), brief.ok ? "ready" : "failed"]
  );
}

/**
 * Enrich the newest undelivered announcement for a reminder.
 *
 * Called after the announcement is queued, so the reminder has already been
 * delivered to whatever client is listening; this only adds detail.
 */
export async function attachBriefToAnnouncement(announcementId, text, options = {}) {
  const brief = await buildBrief(text, options);
  await saveBrief(announcementId, brief);
  return brief;
}
