import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { serveStatic } from "@hono/node-server/serve-static";
import { getIdentity } from "./cursor/identity.js";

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

const MAX_TEXT_CHARS = 2000;
const MAX_AUDIO_BYTES = 2 * 1024 * 1024; // 2 MiB
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_TURNS = 20; // chat + voice per viewer per minute
const RATE_MAX_WRITES = 40;

const DEFAULT_PROFILE = `# Profile

- Preferred language: zh-CN
- Timezone: Asia/Shanghai
- Agent name: Charm
`;

const DEFAULT_MEMORY = `# Memory

（Agent 会把你交代过的长期事项记在这里。）
`;

/** @type {Map<string, { windowStart: number, turns: number, writes: number }>} */
const rateBuckets = new Map();

function workspaceKey(identity) {
  const stage = identity.stage === "preview" ? "preview" : "prod";
  const digest = createHash("sha256").update(String(identity.sub)).digest("hex").slice(0, 32);
  return `${stage}_${digest}`;
}

function takeRate(sub, kind) {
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

async function requireViewer(c) {
  const identity = await getIdentity(c.req.raw);
  if (!identity.verified) {
    return c.json(
      { detail: "unauthorized", reason: identity.reason || "missing_header" },
      401,
      { "Cache-Control": "private, no-store" }
    );
  }
  if (identity.kind === "key") {
    // This app is for signed-in people only.
    return c.json(
      { detail: "unauthorized", reason: "person_required" },
      401,
      { "Cache-Control": "private, no-store" }
    );
  }
  return identity;
}

async function ensureUser(workspaceId) {
  const root = path.join(DATA, "users", workspaceId);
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
  return `（样例模式：还没绑定 DeepSeek Key。）我听到了：「${userText}」。绑定 Key 并发布后，我会真的帮你记事和提醒。`;
}

async function runTurn(user, userText, { speak = false } = {}) {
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

const app = new Hono();

app.get("/health", (c) =>
  c.json({
    ok: true,
    model: MODEL,
    has_api_key: Boolean(API_KEY),
    sample_mode: !API_KEY,
  })
);

app.get("/v1/me", async (c) => {
  const identity = await requireViewer(c);
  if (identity instanceof Response) return identity;
  return c.json(
    {
      name: identity.name || "",
      email: identity.email || "",
      simulated: Boolean(identity.simulated),
    },
    200,
    { "Cache-Control": "private, no-store" }
  );
});

app.post("/v1/me/chat", async (c) => {
  const identity = await requireViewer(c);
  if (identity instanceof Response) return identity;
  if (!takeRate(identity.sub, "turn")) {
    return c.json({ detail: "rate_limited" }, 429, {
      "Cache-Control": "private, no-store",
    });
  }
  try {
    const body = await c.req.json();
    const text = String(body.text || "").trim();
    if (!text) return c.json({ detail: "text required" }, 400);
    if (text.length > MAX_TEXT_CHARS) {
      return c.json({ detail: "text too long" }, 413);
    }
    const user = await ensureUser(workspaceKey(identity));
    const result = await runTurn(user, text, { speak: Boolean(body.speak) });
    return c.json(result, 200, { "Cache-Control": "private, no-store" });
  } catch (e) {
    return c.json({ detail: String(e.message || e) }, 502, {
      "Cache-Control": "private, no-store",
    });
  }
});

app.post("/v1/me/voice", async (c) => {
  const identity = await requireViewer(c);
  if (identity instanceof Response) return identity;
  if (!takeRate(identity.sub, "turn")) {
    return c.json({ detail: "rate_limited" }, 429, {
      "Cache-Control": "private, no-store",
    });
  }
  try {
    const speak = c.req.query("speak") !== "false";
    const form = await c.req.parseBody();
    const file = form.file;
    if (!file || typeof file === "string") {
      return c.json({ detail: "file required" }, 400);
    }
    const bytes = Buffer.from(await file.arrayBuffer());
    if (bytes.byteLength > MAX_AUDIO_BYTES) {
      return c.json({ detail: "audio too large" }, 413);
    }
    let transcript;
    if (!API_KEY) {
      transcript = "（样例）帮我周五订四人桌";
    } else {
      transcript = await deepseekAsr(bytes, file.name || "speech.wav");
    }
    if (!transcript) return c.json({ detail: "empty transcript" }, 400);
    if (transcript.length > MAX_TEXT_CHARS) {
      transcript = transcript.slice(0, MAX_TEXT_CHARS);
    }
    const user = await ensureUser(workspaceKey(identity));
    const result = await runTurn(user, transcript, { speak });
    return c.json(
      { ...result, transcript },
      200,
      { "Cache-Control": "private, no-store" }
    );
  } catch (e) {
    return c.json({ detail: String(e.message || e) }, 502, {
      "Cache-Control": "private, no-store",
    });
  }
});

app.get("/v1/me/memory", async (c) => {
  const identity = await requireViewer(c);
  if (identity instanceof Response) return identity;
  const user = await ensureUser(workspaceKey(identity));
  return c.json(
    {
      profile: await readFile(user.profile, "utf8"),
      memory: await readFile(user.memory, "utf8"),
    },
    200,
    { "Cache-Control": "private, no-store" }
  );
});

app.put("/v1/me/memory", async (c) => {
  const identity = await requireViewer(c);
  if (identity instanceof Response) return identity;
  if (!takeRate(identity.sub, "write")) {
    return c.json({ detail: "rate_limited" }, 429, {
      "Cache-Control": "private, no-store",
    });
  }
  const body = await c.req.json();
  const memory = String(body.memory ?? "");
  if (memory.length > 20_000) {
    return c.json({ detail: "memory too large" }, 413);
  }
  const user = await ensureUser(workspaceKey(identity));
  await writeFile(user.memory, memory, "utf8");
  return c.json({ status: "ok" }, 200, { "Cache-Control": "private, no-store" });
});

app.get("/v1/me/approvals", async (c) => {
  const identity = await requireViewer(c);
  if (identity instanceof Response) return identity;
  const user = await ensureUser(workspaceKey(identity));
  const items = await readJson(user.approvals, []);
  return c.json(
    { pending: items.filter((i) => i.status === "pending") },
    200,
    { "Cache-Control": "private, no-store" }
  );
});

app.post("/v1/me/approvals/:approvalId", async (c) => {
  const identity = await requireViewer(c);
  if (identity instanceof Response) return identity;
  if (!takeRate(identity.sub, "write")) {
    return c.json({ detail: "rate_limited" }, 429, {
      "Cache-Control": "private, no-store",
    });
  }
  const approvalId = c.req.param("approvalId");
  if (!/^appr_[a-f0-9]{12}$/.test(approvalId)) {
    return c.json({ detail: "invalid approval id" }, 400);
  }
  const body = await c.req.json();
  const user = await ensureUser(workspaceKey(identity));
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
  return c.json(
    { approval: item, applied },
    200,
    { "Cache-Control": "private, no-store" }
  );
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
