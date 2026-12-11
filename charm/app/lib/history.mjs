/**
 * 对话历史。
 *
 * 为什么必须有：此前每轮只发 system + 当前这句，模型完全不知道上一句说了什么。
 * 实测「帮我查明天天气，然后提醒我带伞」之后追问「那后天呢」，它答不上来因为
 * 不知道「那」指天气。这不是记忆功能的问题，是缺上下文。
 *
 * 三条约束：
 *
 *   1. **只留最近几轮。** 全量历史会让每轮 token 线性增长，几轮之后费用和延迟
 *      都不可接受。上下文够接上话即可，长期事实属于 memory，不属于 transcript。
 *   2. **只存文本。** 不存机器指令（`[[ACTION:…]]`）—— 那是内部协议，回灌给模型
 *      会让它把旧指令当成新的再执行一次。
 *   3. **按用户隔离。** 每条查询都带 user_key，一个 id 猜不出别人的对话。
 */
import { sql } from "./db.mjs";

/** 保留的轮数。一轮 = 一问一答，即 2 条消息。 */
export const KEEP_TURNS = 6;
/** 单条内容上限：长回答不必整段回灌。 */
export const MAX_STORED_CHARS = 600;

/** 存一条消息。role 只允许 user / assistant。 */
export async function appendMessage(userKey, role, content) {
  const r = role === "assistant" ? "assistant" : "user";
  const text = String(content || "").trim().slice(0, MAX_STORED_CHARS);
  if (!text) return null;
  const rows = await sql(
    `insert into charm_messages (user_key, role, content) values ($1, $2, $3) returning id`,
    [userKey, r, text]
  );
  return rows[0]?.id ?? null;
}

/**
 * 最近若干轮，按时间正序返回，直接可拼进 messages。
 *
 * `before` 传当前这句的时间点即可排除自身；这里用「取最新 N 条再反转」，
 * 因为按 id 倒序能吃到索引，正序扫全表在大表上会慢。
 */
export async function recentMessages(userKey, { turns = KEEP_TURNS } = {}) {
  const limit = Math.max(1, turns) * 2;
  const rows = await sql(
    `select role, content from charm_messages
     where user_key = $1
     order by id desc
     limit $2`,
    [userKey, limit]
  );
  return rows.reverse().map((r) => ({ role: r.role, content: r.content }));
}

/**
 * 只保留最近 N 轮，删掉更早的。
 *
 * 不删的话这张表会无限长；但也不能每轮都删（写放大）。调用方按需触发，
 * 这里做成顺手清理：删掉超出保留量的部分。
 */
export async function trimHistory(userKey, { turns = KEEP_TURNS } = {}) {
  const keep = Math.max(1, turns) * 2;
  await sql(
    `delete from charm_messages
     where user_key = $1
       and id <= (
         select id from charm_messages
         where user_key = $1
         order by id desc
         offset $2 limit 1
       )`,
    [userKey, keep]
  ).catch(() => {
    // 清理失败不该影响这一轮的回答。
  });
}

/** 清空某人的对话历史。设置页给一个「清空上下文」用。 */
export async function clearHistory(userKey) {
  await sql("delete from charm_messages where user_key = $1", [userKey]);
}
