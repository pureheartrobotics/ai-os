import { createServer } from "node:http";
import { mkdir, readFile, writeFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { serveStatic } from "@hono/node-server/serve-static";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, "public");
const DATA = process.env.CHARM_DATA_DIR
  ? path.resolve(process.env.CHARM_DATA_DIR)
  : path.join(__dirname, "data");
const PORT = Number(process.env.PORT || 8787);
const API_KEY = (process.env.DEEPSEEK_API_KEY || "").trim();
const MODEL = process.env.CHARM_MODEL || "deepseek-flash";
const VOICE = process.env.CHARM_VOICE_ID || "stella";
const BASE = (process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com").replace(
  /\/$/,
  ""
);

const SAFE_USER = /^[a-zA-Z0-9_-]{1,64}$/;

const DEFAULT_PROFILE = `# Profile

- Preferred language: zh-CN
- Timezone: Asia/Shanghai
- Agent name: Charm
`;

const DEFAULT_MEMORY = `# Memory

（Agent 会把你交代过的长期事项记在这里。）
`;

async function ensureUser(userId) {
  if (!SAFE_USER.test(userId)) throw new Error("bad user_id");
  const root = path.join(DATA, "users", userId);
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
- 若用户要记笔记、提醒或长期记忆，在回复末尾单独一行输出机器指令（用户看不到也没关系，服务端会解析）：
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
  const items = await readJson(user.approvals, []);
  const ids = [];
  for (const a of actions) {
    const id = `appr_${crypto.randomUUID().slice(0, 12)}`;
    items.push({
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
  await writeJson(user.approvals, items);
  return ids;
}

async function deepseekChat(messages) {
  const res = await fetch(`${BASE}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: MODEL,
      messages,
      stream: false,
      thinking: { type: "disabled" },
      safety_check: { level: "high" },
      tools: [{ type: "deepseek_web_search" }, { type: "deepseek_read_url" }],
    }),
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
  });
  if (!res.ok) throw new Error(`tts ${res.status}: ${(await res.text()).slice(0, 400)}`);
  return Buffer.from(await res.arrayBuffer());
}

function mockReply(userText) {
  return `（样例模式：还没绑定 DeepSeek Key。）我听到了：「${userText}」。在设置里配好 Key 并发布后，我会真的帮你记事和提醒。`;
}

async function runTurn(userId, userText, { speak = false } = {}) {
  const user = await ensureUser(userId);
  const profile = await readFile(user.profile, "utf8");
  const memory = await readFile(user.memory, "utf8");
  let raw;
  if (!API_KEY) {
    raw = mockReply(userText);
  } else {
    raw = await deepseekChat([
      { role: "system", content: systemPrompt(profile, memory) },
      { role: "user", content: userText },
    ]);
  }
  const actions = parseActions(raw);
  const reply = stripActions(raw) || "好的。";
  const pending = actions.length ? await enqueueApprovals(user, actions) : [];
  const out = {
    user_id: userId,
    reply,
    pending_approvals: pending,
    tool_trace: actions.map((a) => ({ name: a.name, pending: true })),
    sample_mode: !API_KEY,
  };
  if (speak && reply && API_KEY) {
    try {
      const wav = await deepseekTts(reply);
      out.audio_wav_base64 = wav.toString("base64");
    } catch (e) {
      out.tts_error = String(e.message || e);
    }
  }
  return out;
}

async function applyApproval(user, item) {
  if (item.connector === "notes" && item.action === "write") {
    const title = String(item.payload?.title || "untitled");
    const body = String(item.payload?.body || "");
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
      text: String(item.payload?.text || ""),
      when: String(item.payload?.when || ""),
      created_at: new Date().toISOString(),
      done: false,
    });
    await writeJson(user.reminders, items);
    return { ok: true };
  }
  if (item.connector === "memory" && item.action === "append") {
    const line = String(item.payload?.line || "").trim();
    if (line) {
      const cur = (await readFile(user.memory, "utf8")).replace(/\s*$/, "");
      await writeFile(user.memory, `${cur}\n- ${line}\n`, "utf8");
    }
    return { ok: true };
  }
  return { ok: false, error: "unknown" };
}

const app = new Hono();

app.get("/health", (c) =>
  c.json({
    ok: true,
    model: MODEL,
    has_api_key: Boolean(API_KEY),
    sample_mode: !API_KEY,
  })
);

app.post("/v1/users/:userId/chat", async (c) => {
  try {
    const userId = c.req.param("userId");
    const body = await c.req.json();
    const text = String(body.text || "").trim();
    if (!text) return c.json({ detail: "text required" }, 400);
    const result = await runTurn(userId, text, { speak: Boolean(body.speak) });
    return c.json(result);
  } catch (e) {
    return c.json({ detail: String(e.message || e) }, 502);
  }
});

app.post("/v1/users/:userId/voice", async (c) => {
  try {
    const userId = c.req.param("userId");
    const speak = c.req.query("speak") !== "false";
    const form = await c.req.parseBody();
    const file = form.file;
    if (!file || typeof file === "string") {
      return c.json({ detail: "file required" }, 400);
    }
    const bytes = Buffer.from(await file.arrayBuffer());
    let transcript;
    if (!API_KEY) {
      transcript = "（样例）帮我周五订四人桌";
    } else {
      transcript = await deepseekAsr(bytes, file.name || "speech.wav");
    }
    if (!transcript) return c.json({ detail: "empty transcript" }, 400);
    const result = await runTurn(userId, transcript, { speak });
    return c.json({ ...result, transcript });
  } catch (e) {
    return c.json({ detail: String(e.message || e) }, 502);
  }
});

app.get("/v1/users/:userId/memory", async (c) => {
  try {
    const user = await ensureUser(c.req.param("userId"));
    return c.json({
      profile: await readFile(user.profile, "utf8"),
      memory: await readFile(user.memory, "utf8"),
    });
  } catch (e) {
    return c.json({ detail: String(e.message || e) }, 400);
  }
});

app.put("/v1/users/:userId/memory", async (c) => {
  try {
    const user = await ensureUser(c.req.param("userId"));
    const body = await c.req.json();
    await writeFile(user.memory, String(body.memory ?? ""), "utf8");
    return c.json({ status: "ok" });
  } catch (e) {
    return c.json({ detail: String(e.message || e) }, 400);
  }
});

app.get("/v1/users/:userId/approvals", async (c) => {
  try {
    const user = await ensureUser(c.req.param("userId"));
    const items = await readJson(user.approvals, []);
    return c.json({ pending: items.filter((i) => i.status === "pending") });
  } catch (e) {
    return c.json({ detail: String(e.message || e) }, 400);
  }
});

app.post("/v1/users/:userId/approvals/:approvalId", async (c) => {
  try {
    const user = await ensureUser(c.req.param("userId"));
    const approvalId = c.req.param("approvalId");
    const body = await c.req.json();
    const items = await readJson(user.approvals, []);
    const item = items.find((i) => i.id === approvalId);
    if (!item) return c.json({ detail: "approval not found" }, 404);
    if (item.status !== "pending") {
      return c.json({ detail: "approval already resolved" }, 409);
    }
    item.status = body.allow ? "allowed" : "denied";
    item.resolved_at = new Date().toISOString();
    await writeJson(user.approvals, items);
    let applied = null;
    if (body.allow) applied = await applyApproval(user, item);
    return c.json({ approval: item, applied });
  } catch (e) {
    return c.json({ detail: String(e.message || e) }, 400);
  }
});

app.use("/*", serveStatic({ root: PUBLIC }));

await mkdir(DATA, { recursive: true });

serve(
  {
    fetch: app.fetch,
    port: PORT,
    hostname: "127.0.0.1",
    createServer,
  },
  (info) => {
    console.log(`Charm app http://127.0.0.1:${info.port}`);
  }
);
