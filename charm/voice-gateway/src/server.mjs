import { WebSocketServer } from "ws";
import { EnergyVad } from "./vad.mjs";
import { AudioPacer, isEcho, rememberSpoken } from "./speech.mjs";
import {
  ActionFilter,
  SentenceSplitter,
  createDownlinkEncoder,
  createUplinkDecoder,
  pcmToWav,
  resamplePcm16,
  streamChat,
  synthesizePcm,
} from "./codec.mjs";

const PORT = Number(process.env.PORT || 8790);
const DEEPSEEK_API_KEY = (process.env.DEEPSEEK_API_KEY || "").trim();
const DEEPSEEK_BASE = (process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com").replace(/\/$/, "");
const MODEL = process.env.CHARM_MODEL || "deepseek-flash";
const VOICE_ID = process.env.CHARM_VOICE_ID || "stella";
const CHARM_API = (process.env.CHARM_API_BASE || "").replace(/\/$/, "");
const INTERNAL_TOKEN = (process.env.CHARM_INTERNAL_TOKEN || "").trim();
const DEVICE_TOKEN = (process.env.CHARM_DEVICE_TOKEN || "").trim();
const MAX_UTTERANCE_MS = 60_000;
const VAD_ENABLED = process.env.CHARM_VAD !== "0";

class CharmsideError extends Error {}

async function charmApi(action, { method = "GET", query = {}, body } = {}) {
  const url = new URL(`${CHARM_API}/api/internal/voice`);
  url.searchParams.set("action", action);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  const res = await fetch(url, {
    method,
    headers: {
      "x-charm-internal": INTERNAL_TOKEN,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new CharmsideError(`${action} ${res.status}: ${data.detail || ""}`);
  return data;
}

/** Device -> Charm user. One device, one workspace, keyed by the signed-in user id. */
function userKeyFor(deviceId) {
  const mapped = process.env[`CHARM_USER_KEY_${deviceId.replace(/[^A-Za-z0-9]/g, "_")}`];
  if (mapped) return mapped;
  return process.env.CHARM_DEFAULT_USER_KEY || "";
}

function sendJson(ws, payload) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(payload));
}

function sendAudio(ws, packet) {
  if (ws.readyState === ws.OPEN) ws.send(packet, { binary: true });
}

function log(...args) {
  if (process.env.CHARM_VOICE_LOG === "0") return;
  console.log("[gateway]", ...args);
}

async function transcribe(wav) {
  const form = new FormData();
  form.append("file", new Blob([wav], { type: "audio/wav" }), "speech.wav");
  const res = await fetch(`${DEEPSEEK_BASE}/v1/tools/asr`, {
    method: "POST",
    headers: { Authorization: `Bearer ${DEEPSEEK_API_KEY}` },
    body: form,
    signal: AbortSignal.timeout(25_000),
  });
  if (!res.ok) throw new Error(`asr ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  return String(data.text || "").trim();
}

async function handleTurn(ws, session, userKey, transcript) {
  const { id: session_id } = session;

  const usage = await charmApi("usage", {
    method: "POST",
    body: { user_key: userKey, kind: "turn" },
  }).catch((e) => {
    log("usage", e.message);
    return { allowed: false };
  });
  if (usage.allowed === false) {
    sendJson(ws, { session_id, type: "tts", state: "start" });
    await speakChunks(ws, session, ["今天聊得有点多，歇一会儿再说吧。"]);
    sendJson(ws, { session_id, type: "tts", state: "stop" });
    return;
  }

  const context = await charmApi("context", { query: { user_key: userKey } });
  const messages = [
    { role: "system", content: contextPrompt(context.profile, context.memory) },
    { role: "user", content: transcript },
  ];

  const splitter = new SentenceSplitter();
  const filter = new ActionFilter();
  const spoken = [];
  let full = "";

  sendJson(ws, { session_id, type: "tts", state: "start" });

  const chain = { promise: Promise.resolve() };
  const enqueue = (sentence) => {
    spoken.push(sentence);
    chain.promise = chain.promise
      .then(() => speakChunks(ws, session, [sentence]))
      .catch((e) => log("tts", e.message));
  };

  try {
    for await (const delta of streamChat(messages, {
      apiKey: DEEPSEEK_API_KEY,
      model: MODEL,
      base: DEEPSEEK_BASE,
    })) {
      if (session.aborted) break;
      full += delta;
      const speakable = filter.push(delta);
      if (speakable) {
        for (const sentence of splitter.push(speakable)) enqueue(sentence);
      }
    }
    if (!session.aborted) {
      const tail = filter.flush();
      if (tail) {
        for (const sentence of splitter.push(tail)) enqueue(sentence);
      }
      for (const sentence of splitter.flush()) enqueue(sentence);
      if (!spoken.length) enqueue("好的。");
    }
    await chain.promise;

    const { actions } = extractActions(full);
    if (actions.length && !session.aborted) {
      try {
        await charmApi("actions", {
          method: "POST",
          body: { user_key: userKey, actions },
        });
        log("queued approval", actions[0].summary);
        await speakChunks(ws, session, [
          `这条要你确认一下：${actions[0].summary}。说「确认」我就记下。`,
        ]);
      } catch (e) {
        log("actions", e.message);
      }
    }
  } catch (e) {
    log("llm", e.message);
    if (!spoken.length) {
      await speakChunks(ws, session, ["我这边有点卡，再说一次好吗？"]);
    }
  }

  sendJson(ws, { session_id, type: "tts", state: "stop" });
}

function extractActions(text) {
  const re = /\[\[ACTION:(notes_write|reminders_add|memory_append)\|([^\]]*)\]\]/g;
  const actions = [];
  let m;
  while ((m = re.exec(text))) {
    const [, name, rest] = m;
    const parts = rest.split("|");
    if (name === "notes_write") {
      actions.push({
        name,
        payload: { title: parts[0] || "笔记", body: parts.slice(1).join("|") || "" },
        summary: `写笔记：${parts[0] || ""}`,
      });
    } else if (name === "reminders_add") {
      actions.push({
        name,
        payload: { text: parts[0] || "", when: parts[1] || "" },
        summary: `提醒：${parts[0] || ""} (${parts[1] || "未指定时间"})`,
      });
    } else {
      actions.push({
        name,
        payload: { line: parts[0] || "" },
        summary: `写入记忆：${parts[0] || ""}`,
      });
    }
  }
  return { text: text.replace(re, "").trim(), actions };
}

const encoder = createDownlinkEncoder();

async function speakChunks(ws, session, sentences) {
  for (const sentence of sentences) {
    if (session.aborted) return;
    sendJson(ws, { session_id: session.id, type: "tts", state: "sentence_start", text: sentence });
    let pcm;
    try {
      pcm = await synthesizePcm(sentence, {
        apiKey: DEEPSEEK_API_KEY,
        voiceId: VOICE_ID,
        base: DEEPSEEK_BASE,
      });
    } catch (e) {
      log("tts failed", e.message);
      continue;
    }
    const pcm16k = resamplePcm16(pcm, 24000, 16000);
    const pcm24k = resamplePcm16(pcm16k, 16000, 24000);
    rememberSpoken(session.spokenLog, sentence);
    // Real-time pacing keeps our speaking window honest, so the VAD can ignore itself.
    await session.pacer.play(encoder.frames(pcm24k));
  }
}

function contextPrompt(profile, memory) {
  return `你是 Charm，用户的随身个人助手。现在是语音对话，请用很短的口语短句回答，一般不超过三句。
不要使用 markdown、列表或表情符号。

## 用户档案
${profile}

## 长期记忆
${memory}

## 工具规则
- 若用户要记笔记、提醒或长期记忆，在回复最后单独一行输出机器指令：
  [[ACTION:notes_write|标题|正文]]
  [[ACTION:reminders_add|内容|时间]]
  [[ACTION:memory_append|一句话]]
- 这些写入要用户确认后才生效，不要说你已经写好了。
`;
}

const wss = new WebSocketServer({ port: PORT, path: "/xiaozhi/v1/" });

wss.on("connection", (ws, req) => {
  const auth = req.headers.authorization || "";
  const deviceId = String(req.headers["device-id"] || "unknown");
  if (DEVICE_TOKEN && auth !== `Bearer ${DEVICE_TOKEN}`) {
    log("rejected device", deviceId);
    ws.close(1008, "unauthorized");
    return;
  }
  const userKey = userKeyFor(deviceId);
  if (!userKey) {
    log("no user mapping for", deviceId);
    ws.close(1011, "device not provisioned");
    return;
  }

  const session = {
    id: `sess_${Math.random().toString(36).slice(2, 10)}`,
    deviceId,
    userKey,
    listening: false,
    decoder: null,
    vad: VAD_ENABLED ? new EnergyVad() : null,
    vadDelimited: false,
    busy: false,
    spokenLog: [],
    pacer: new AudioPacer({ frameMs: 60, tailMs: 280, send: (frame) => sendAudio(ws, frame) }),
    frames: 0,
    aborted: false,
    echoDropped: 0,
  };

  log("connected", deviceId, "->", userKey);

  ws.on("message", async (data, isBinary) => {
    try {
      if (isBinary) {
        if (!session.listening || !session.decoder) return;
        session.frames += 1;
        const hardLimit = session.frames * 60 > MAX_UTTERANCE_MS;

        const framePcm = session.decoder.push(data);

        if (session.vad && framePcm.length) {
          const { event, pcm } = session.vad.push(framePcm);
          const speaking = session.busy || session.pacer.isSpeaking();
          if (event === "start") {
            if (speaking) {
              // Half duplex: never listen into our own playback.
              session.vad.reset();
              session.echoDropped += 1;
            } else {
              log("speech start", deviceId);
            }
          } else if (event === "end") {
            if (speaking) {
              session.vad.reset();
              session.echoDropped += 1;
            } else if (pcm && pcm.length) {
              session.decoder = createUplinkDecoder();
              session.frames = 0;
              session.vadDelimited = true;
              await startTurn(ws, session, pcm);
            }
          }
        }

        if (hardLimit) {
          session.listening = false;
          sendJson(ws, { session_id: session.id, type: "stt", text: "" });
          await abortSpeaking(ws, session);
        }
        return;
      }

      const msg = JSON.parse(data.toString());
      if (msg.type === "hello") {
        sendJson(ws, {
          type: "hello",
          transport: "websocket",
          session_id: session.id,
          audio_params: { format: "opus", sample_rate: 24000, channels: 1, frame_duration: 60 },
        });
        return;
      }

      if (msg.type === "listen" && msg.state === "start") {
        session.listening = true;
        session.aborted = false;
        session.decoder = createUplinkDecoder();
        session.vad?.reset();
        session.vadDelimited = false;
        session.frames = 0;
        return;
      }

      if (msg.type === "listen" && msg.state === "stop") {
        await finishTurn(ws, session);
        return;
      }

      if (msg.type === "abort") {
        session.listening = false;
        session.decoder = null;
        session.vad?.reset();
        await abortSpeaking(ws, session);
        return;
      }
    } catch (e) {
      log("message error", e.message);
      sendJson(ws, { session_id: session.id, type: "stt", text: "" });
    }
  });

  ws.on("close", () => log("closed", deviceId));
  ws.on("error", (e) => log("socket error", e.message));
});

async function abortSpeaking(ws, session) {
  session.aborted = true;
  session.pacer?.stop();
  sendJson(ws, { session_id: session.id, type: "tts", state: "stop" });
}

async function finishTurn(ws, session) {
  if (!session.listening || !session.decoder) return;
  session.listening = false;
  const pcm = session.decoder.finish();
  session.decoder = null;
  session.vad?.reset();
  if (pcm.length < 16000) {
    // The VAD already answered this utterance; the device's "stop" is just bookkeeping.
    if (session.vadDelimited) {
      session.vadDelimited = false;
      return;
    }
    sendJson(ws, { session_id: session.id, type: "stt", text: "" });
    return;
  }
  session.vadDelimited = false;
  await startTurn(ws, session, pcm);
}

/** One utterance, however it was delimited (button release or VAD). */
async function startTurn(ws, session, pcm) {
  if (session.busy) return;
  session.busy = true;
  try {
    let transcript = "";
    try {
      transcript = await transcribe(pcmToWav(pcm, 16000));
    } catch (e) {
      log("asr", e.message);
    }
    if (!transcript) {
      sendJson(ws, { session_id: session.id, type: "stt", text: "" });
      await speakChunks(ws, session, ["我没听清，再说一遍好吗？"]);
      return;
    }

    if (isEcho(transcript, session.spokenLog.map((item) => item.text))) {
      // The microphone picked up our own voice; ignore it silently.
      log("echo dropped:", transcript);
      session.echoDropped += 1;
      sendJson(ws, { session_id: session.id, type: "stt", text: "" });
      return;
    }

    sendJson(ws, { session_id: session.id, type: "stt", text: transcript });

    const intent = matchApprovalIntent(transcript);
    if (intent && (await handleConfirmation(ws, session, intent))) return;

    await handleTurn(ws, session, session.userKey, transcript);
  } finally {
    session.busy = false;
  }
}

const AFFIRM = /^(确认一下|确认|同意|好的|好|可以|行|允许|批准|yes|ok)[。！!，,\s]*$/i;
const DENY = /^(取消|不要|拒绝|算了|不用了|no|cancel)[。！!，,\s]*$/i;

function matchApprovalIntent(text) {
  const trimmed = text.trim();
  if (AFFIRM.test(trimmed)) return "allow";
  if (DENY.test(trimmed)) return "deny";
  return null;
}

/** Returns true when the utterance was an approval decision that we handled. */
async function handleConfirmation(ws, session, decision) {
  try {
    const pending = await charmApi("pending", {
      method: "POST",
      body: { user_key: session.userKey },
    });
    const first = (pending.pending || [])[0];
    if (!first) return false;

    sendJson(ws, { session_id: session.id, type: "tts", state: "start" });
    const result = await charmApi("resolve_approval", {
      method: "POST",
      body: { user_key: session.userKey, id: first.id, allow: decision === "allow" },
    });
    const ok = decision === "allow" && result?.applied?.ok;
    await speakChunks(ws, session, [ok ? "好的，已经记下了。" : "好，这次就不记了。"]);
    sendJson(ws, { session_id: session.id, type: "tts", state: "stop" });
    return true;
  } catch (e) {
    log("confirmation", e.message);
    return false;
  }
}

log(`listening on ws://127.0.0.1:${PORT}/xiaozhi/v1/`);
