import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";

const API_KEY = (process.env.DEEPSEEK_API_KEY || "").trim();
const MODEL = process.env.CHARM_MODEL || "deepseek-flash";
const VOICE = process.env.CHARM_VOICE_ID || "stella";
const BASE = (process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com").replace(
  /\/$/,
  ""
);

export const MAX_TEXT_CHARS = 2000;
export const MAX_AUDIO_BYTES = 2 * 1024 * 1024;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_TURNS = 20;
const RATE_MAX_WRITES = 40;
const MAX_PENDING_APPROVALS = 30;
const APPROVAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const DEFAULT_PROFILE = `# Profile

- Preferred language: zh-CN
- Timezone: Asia/Shanghai
- Agent name: Charm
`;

const DEFAULT_MEMORY = `# Memory

（Agent 会把你交代过的长期事项记在这里。）
`;

const DATA_ROOT =
  process.env.CHARM_DATA_DIR ||
  path.join(os.tmpdir(), "charm-data");

/** @type {Map<string, { windowStart: number, turns: number, writes: number }>} */
const rateBuckets = new Map();

export function healthPayload() {
  return {
    ok: true,
    model: MODEL,
    has_api_key: Boolean(API_KEY),
    sample_mode: !API_KEY,
  };
}

export function workspaceKey(identity) {
  const stage = identity.stage === "preview" ? "preview" : "prod";
  const digest = createHash("sha256")
    .update(String(identity.sub))
    .digest("hex")
    .slice(0, 32);
  return `${stage}_${digest}`;
}

export function takeRate(sub, kind) {
  const now = Date.now();
  let bucket = rateBuckets.get(sub);
  if (!bucket || now - bucket.windowStart > RATE_WINDOW_MS) {
    bucket = { windowStart: now, turns: 0, writes: 0 };
    rateBuckets.set(sub, bucket);
  }
  if (kind === "turn") {
    if (bucket.turns >= RATE_MAX_TURNS) return false;
    bucket.turns += 1;
    return true;
  }
  if (bucket.writes >= RATE_MAX_WRITES) return false;
  bucket.writes += 1;
  return true;
}

export async function ensureUser(workspaceId) {
  const root = path.join(DATA_ROOT, "users", workspaceId);
  const notes = path.join(root, "notes");
  await mkdir(notes, { recursive: true });
  const profile = path.join(root, "profile.md");
  const memory = path.join(root, "memory.md");
  const approvals = path.join(root, "approvals.json");
  const reminders = path.join(root, "reminders.json");
  if (!existsSync(profile)) await writeFile(profile, DEFAULT_PROFILE, "utf8");
  if (!existsSync(memory)) await writeFile(memory, DEFAULT_MEMORY, "utf8");
  if (!existsSync(approvals)) await writeFile(approvals, "[]", "utf8");
  if (!existsSync(reminders)) await writeFile(reminders, "[]", "utf8");
  return { root, notes, profile, memory, approvals, reminders };
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return fallback;
  }
}

async function writeJson(file, value) {
  await writeFile(file, JSON.stringify(value, null, 2), "utf8");
}

function systemPrompt(profile, memory) {
  return `你是 Charm，用户的随身个人助手。模型后端是 DeepSeek。
用简洁、口语化的中文回复，适合语音播报（短句，少用 markdown）。

## 用户档案
${profile}

## 长期记忆
${memory}

## 工具规则
- 若用户要记笔记、提醒或长期记忆，在回复末尾单独一行输出机器指令：
  [[ACTION:notes_write|标题|正文]]
  [[ACTION:reminders_add|内容|时间]]
  [[ACTION:memory_append|一句话]]
- 不要假装已经完成尚未确认的写入。
`;
}

const ACTION_RE =
  /\[\[ACTION:(notes_write|reminders_add|memory_append)\|([^\]]*)\]\]/g;

function stripActions(text) {
  return text.replace(ACTION_RE, "").trim();
}

function parseActions(text) {
  const out = [];
  let m;
  const re = new RegExp(ACTION_RE.source, "g");
  while ((m = re.exec(text))) {
    const [, name, rest] = m;
    const parts = rest.split("|");
    if (name === "notes_write") {
      out.push({
        name,
        payload: { title: parts[0] || "笔记", body: parts.slice(1).join("|") || "" },
        summary: `写笔记：${parts[0] || ""}`,
      });
    } else if (name === "reminders_add") {
      out.push({
        name,
        payload: { text: parts[0] || "", when: parts[1] || "" },
        summary: `提醒：${parts[0] || ""} (${parts[1] || "未指定时间"})`,
      });
    } else if (name === "memory_append") {
      out.push({
        name,
        payload: { line: parts[0] || "" },
        summary: `写入记忆：${parts[0] || ""}`,
      });
    }
  }
  return out;
}

async function enqueueApprovals(user, actions) {
  const all = await readJson(user.approvals, []);
  const now = Date.now();
  const kept = all.filter((i) => {
    const ts = Date.parse(i.resolved_at || i.created_at || "") || now;
    return now - ts < APPROVAL_TTL_MS;
  });
  const pendingCount = kept.filter((i) => i.status === "pending").length;
  const room = Math.max(0, MAX_PENDING_APPROVALS - pendingCount);
  const ids = [];
  for (const a of actions.slice(0, room)) {
    const id = `appr_${crypto.randomUUID().slice(0, 12)}`;
    kept.push({
      id,
      connector:
        a.name === "notes_write"
          ? "notes"
          : a.name === "reminders_add"
            ? "reminders"
            : "memory",
      action:
        a.name === "notes_write"
          ? "write"
          : a.name === "reminders_add"
            ? "add"
            : "append",
      payload: a.payload,
      summary: a.summary,
      status: "pending",
      created_at: new Date().toISOString(),
      resolved_at: null,
    });
    ids.push(id);
  }
  await writeJson(user.approvals, kept);
  return ids;
}

const CHAT_TIMEOUT_MS = 18_000;
const ASR_TIMEOUT_MS = 20_000;
const TTS_TIMEOUT_MS = 12_000;

const SEARCH_HINTS =
  /(搜索|搜一下|查一下|查查|最新|新闻|天气|汇率|股价|官网|链接|网址|是谁|多少钱|search|latest|news|weather)/i;

function wantsWebTools(text) {
  return SEARCH_HINTS.test(text);
}

async function deepseekChat(messages, { tools = true, timeoutMs = CHAT_TIMEOUT_MS } = {}) {
  const body = {
    model: MODEL,
    messages,
    stream: false,
    thinking: { type: "disabled" },
    safety_check: { level: "high" },
  };
  if (tools) {
    body.tools = [{ type: "deepseek_web_search" }, { type: "deepseek_read_url" }];
  }
  const res = await fetch(`${BASE}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`chat ${res.status}: ${t.slice(0, 400)}`);
  }
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((b) => (b?.type === "text" ? b.text : typeof b === "string" ? b : ""))
      .join("")
      .trim();
  }
  return String(content || "").trim();
}

async function deepseekAsr(bytes, filename = "speech.wav") {
  const form = new FormData();
  form.append("file", new Blob([bytes]), filename);
  const res = await fetch(`${BASE}/v1/tools/asr`, {
    method: "POST",
    headers: { Authorization: `Bearer ${API_KEY}` },
    body: form,
    signal: AbortSignal.timeout(ASR_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`asr ${res.status}: ${(await res.text()).slice(0, 400)}`);
  const data = await res.json();
  return String(data.text || "").trim();
}

async function deepseekTts(text) {
  const res = await fetch(`${BASE}/v1/tools/tts`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      text,
      voice_id: VOICE,
      format: "wav",
      filter_markdown: true,
    }),
    signal: AbortSignal.timeout(TTS_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`tts ${res.status}: ${(await res.text()).slice(0, 400)}`);
  return Buffer.from(await res.arrayBuffer());
}

function mockReply(userText) {
  return `（样例模式：还没绑定 DeepSeek Key。）我听到了：「${userText}」。绑定 Key 并发布后，我会真的帮你记事和提醒。`;
}

export async function runTurn(user, userText) {
  const profile = await readFile(user.profile, "utf8");
  const memory = await readFile(user.memory, "utf8");
  let raw;
  if (!API_KEY) {
    raw = mockReply(userText);
  } else {
    const messages = [
      { role: "system", content: systemPrompt(profile, memory) },
      { role: "user", content: userText },
    ];
    const useTools = wantsWebTools(userText);
    try {
      raw = await deepseekChat(messages, { tools: useTools });
    } catch (e) {
      // One retry without search tools: they are the usual source of slow turns.
      raw = await deepseekChat(messages, { tools: false });
    }
  }
  const actions = parseActions(raw);
  const reply = stripActions(raw) || "好的。";
  const pending = actions.length ? await enqueueApprovals(user, actions) : [];
  return {
    reply,
    pending_approvals: pending,
    tool_trace: actions.map((a) => ({ name: a.name, pending: true })),
    sample_mode: !API_KEY,
    used_web_tools: API_KEY ? wantsWebTools(userText) : false,
  };
}

export async function getMemory(user) {
  return {
    profile: await readFile(user.profile, "utf8"),
    memory: await readFile(user.memory, "utf8"),
  };
}

export async function putMemory(user, memory) {
  await writeFile(user.memory, memory, "utf8");
}

export async function listPendingApprovals(user) {
  const items = await readJson(user.approvals, []);
  return items.filter((i) => i.status === "pending");
}

async function applyApproval(user, item) {
  if (item.connector === "notes" && item.action === "write") {
    const title = String(item.payload?.title || "untitled").slice(0, 80);
    const body = String(item.payload?.body || "").slice(0, 4000);
    const stem = title.replace(/[^\w\u4e00-\u9fff-]+/g, "-").slice(0, 40) || "note";
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    await writeFile(
      path.join(user.notes, `${stamp}-${stem}.md`),
      `# ${title}\n\n${body}\n`,
      "utf8"
    );
    return { ok: true };
  }
  if (item.connector === "reminders" && item.action === "add") {
    const items = await readJson(user.reminders, []);
    items.push({
      id: `rem_${crypto.randomUUID().slice(0, 10)}`,
      text: String(item.payload?.text || "").slice(0, 500),
      when: String(item.payload?.when || "").slice(0, 120),
      created_at: new Date().toISOString(),
      done: false,
    });
    await writeJson(user.reminders, items);
    return { ok: true };
  }
  if (item.connector === "memory" && item.action === "append") {
    const line = String(item.payload?.line || "").trim().slice(0, 500);
    if (line) {
      const cur = (await readFile(user.memory, "utf8")).replace(/\s*$/, "");
      await writeFile(user.memory, `${cur}\n- ${line}\n`, "utf8");
    }
    return { ok: true };
  }
  return { ok: false, error: "unknown" };
}

export async function resolveApproval(user, approvalId, allow) {
  if (!/^appr_[a-f0-9]{12}$/.test(approvalId)) {
    const err = new Error("invalid approval id");
    err.status = 400;
    throw err;
  }
  const items = await readJson(user.approvals, []);
  const item = items.find((i) => i.id === approvalId);
  if (!item) {
    const err = new Error("approval not found");
    err.status = 404;
    throw err;
  }
  if (item.status !== "pending") {
    const err = new Error("approval already resolved");
    err.status = 409;
    throw err;
  }
  item.status = allow ? "allowed" : "denied";
  item.resolved_at = new Date().toISOString();
  await writeJson(user.approvals, items);
  let applied = null;
  if (allow) applied = await applyApproval(user, item);
  return { approval: item, applied };
}

export async function asrBytes(bytes, filename) {
  if (!API_KEY) return "（样例）帮我周五订四人桌";
  return deepseekAsr(bytes, filename);
}

export async function speakText(text) {
  if (!API_KEY) return null;
  return deepseekTts(text);
}
