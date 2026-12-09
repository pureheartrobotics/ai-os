import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { EnergyVad } from "./vad.mjs";
import { createEchoCanceller } from "./aec.mjs";
import {
  AudioPacer,
  completionReply,
  confirmationLine,
  followUpPrompt,
  isEcho,
  matchCompletionIntent,
  rememberSpoken,
} from "./speech.mjs";
import { runPreflight } from "./preflight.mjs";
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
const AEC_ENABLED = process.env.CHARM_AEC !== "0";
const FRAME_MS = 60;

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
  const context = await charmApi("context", {
    query: { user_key: userKey, q: transcript },
  });
  const messages = [
    {
      role: "system",
      content: contextPrompt(
        context.profile,
        context.memory_block ?? context.memory ?? "",
        context.calendar ?? "",
        context.mail ?? "",
        context.reminders ?? ""
      ),
    },
    { role: "user", content: transcript },
  ];

  const splitter = new SentenceSplitter();
  const filter = new ActionFilter();
  const spoken = [];
  const gen = session.abortGen;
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
      if (session.abortGen !== gen) break;
      full += delta;
      const speakable = filter.push(delta);
      if (speakable) {
        for (const sentence of splitter.push(speakable)) enqueue(sentence);
      }
    }
    if (session.abortGen === gen) {
      const tail = filter.flush();
      if (tail) {
        for (const sentence of splitter.push(tail)) enqueue(sentence);
      }
      for (const sentence of splitter.flush()) enqueue(sentence);
      if (!spoken.length) enqueue("好的。");
    }
    await chain.promise;

    const { actions } = extractActions(full);
    if (actions.length && session.abortGen === gen) {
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
    if (!spoken.length && session.abortGen === gen) {
      await speakChunks(ws, session, ["我这边有点卡，再说一次好吗？"]);
    }
  }

  if (session.abortGen === gen) {
    sendJson(ws, { session_id, type: "tts", state: "stop" });
  }
}

/**
 * Parse the machine-instruction lines the model appends to a reply.
 *
 * The same syntax is parsed by the app (`charm/app/lib/agent.mjs`). The list of
 * names cannot be shared at runtime — separate deployments — but it must never
 * drift: a name one side knows and the other does not gets silently stored as
 * something else. `test/actions.test.mjs` here and its counterpart in the app
 * assert the same set of names for that reason.
 */
const ACTION_RE =
  /\[\[ACTION:(notes_write|reminders_add|memory_append|calendar_add|reminder_schedule)\|([^\]]*)\]\]/g;

function extractActions(text) {
  const actions = [];
  let m;
  const re = new RegExp(ACTION_RE.source, "g");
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
    } else if (name === "memory_append") {
      actions.push({
        name,
        payload: { line: parts[0] || "" },
        summary: `写入记忆：${parts[0] || ""}`,
      });
    } else if (name === "calendar_add") {
      actions.push({
        name,
        payload: {
          summary: parts[0] || "日程",
          when: parts[1] || "",
          location: parts[2] || "",
        },
        summary: `加日程：${parts[0] || ""}${parts[1] ? `（${parts[1]}）` : ""}`,
      });
    } else if (name === "reminder_schedule") {
      actions.push({
        name,
        payload: { match: parts[0] || "", when: parts[1] || "" },
        summary: `给「${parts[0] || ""}」定时间：${parts[1] || ""}`,
      });
    }
  }
  return { text: text.replace(ACTION_RE, "").trim(), actions };
}

export { extractActions, ACTION_RE };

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
    // Full duplex: tell the canceller what the speaker is about to play.
    session.aec?.pushReference(pcm16k);
    // Pace in real time so the reference and the mic stay aligned, and stop
    // instantly if the user starts talking over us.
    const gen = session.abortGen;
    await session.pacer.play(encoder.frames(pcm24k), {
      shouldStop: () => session.abortGen !== gen,
    });
  }
}

function contextPrompt(profile, memory, calendar = "", mail = "", reminders = "") {
  // Static instructions first, the per-turn blocks last, so prefix caching
  // covers as much of the prompt as possible.
  const memorySection = memory ? `\n## 长期记忆\n${memory}\n` : "";
  const calendarSection = calendar ? `\n## 最近日程\n${calendar}\n` : "";
  const mailSection = mail ? `\n## 收件箱（只读，仅有发件人与主题）\n${mail}\n` : "";
  const reminderSection = reminders ? `\n## 未完成提醒\n${reminders}\n` : "";
  return `你是 Charm，用户的随身个人助手。现在是语音对话，请用很短的口语短句回答，一般不超过三句。
不要使用 markdown、列表或表情符号。

## 工具规则
- 若用户要记笔记、提醒或长期记忆，在回复最后单独一行输出机器指令：
  [[ACTION:notes_write|标题|正文]]
  [[ACTION:reminders_add|内容|时间]]
  [[ACTION:memory_append|一句话]]
  [[ACTION:calendar_add|标题|YYYY-MM-DD HH:MM|地点]]
  [[ACTION:reminder_schedule|提醒原文|时间]]
- memory_append 只写一条长期有用的事实（不超过 24 字）；寒暄和一次性请求不要写。
- calendar_add 的时间优先写成 YYYY-MM-DD HH:MM；用户只说「明天」「周五」也可以照原话写。
- reminders_add 的时间照原话写即可（「明天下午三点」「周五晚上」都认）；「晚点」「有空的时候」这种要先问清。
- 用户说要反复提醒（「每天八点」「每个工作日九点」「每周一三五」「每月15号」）时，原样写进时间，系统存成一条重复提醒，不要拆成多条。
- 想给一条没有时间的旧提醒补时间（「买菜那件定在周六上午」）用 reminder_schedule，第一个字段要能和那条原文对上。
- 用户问日程时看下面「最近日程」，不要编造。
- 邮件只能读：拿不到正文，也不能回复、删除或标记已读。用户要发信时说明做不到。
- 这些写入要用户确认后才生效，不要说你已经写好了。

## 用户档案
${String(profile || "").replace(/\s*$/, "")}
${memorySection}${calendarSection}${reminderSection}${mailSection}`;
}

const httpServer = createServer((req, res) => {
  if (req.url === "/health" || req.url === "/healthz") {
    const body = JSON.stringify({
      ok: true,
      service: "charm-voice-gateway",
      vad: VAD_ENABLED,
      aec: AEC_ENABLED,
      has_deepseek_key: Boolean(DEEPSEEK_API_KEY),
      upstream: CHARM_API || null,
      uptime_s: Math.round(process.uptime()),
    });
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    res.end(body);
    return;
  }
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ detail: "not found" }));
});

const wss = new WebSocketServer({ server: httpServer, path: "/xiaozhi/v1/" });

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
    aec: AEC_ENABLED ? createEchoCanceller({ sampleRate: 16000 }) : null,
    // Bumped on barge-in so an in-flight answer stops generating and playing.
    abortGen: 0,
    pendingUtterance: null,
    busy: false,
    spokenLog: [],
    pacer: new AudioPacer({ frameMs: 60, tailMs: 280, send: (frame) => sendAudio(ws, frame) }),
    frames: 0,
    aborted: false,
    echoDropped: 0,
    // The reminder we last read out, so "做完了" has something to close.
    openReminder: null,
  };

  log("connected", deviceId, "->", userKey);

  startReminderLoop(ws, session);

  ws.on("message", async (data, isBinary) => {
    try {
      if (isBinary) {
        if (!session.listening || !session.decoder) return;
        session.frames += 1;
        const hardLimit = session.frames * 60 > MAX_UTTERANCE_MS;

        const framePcm = session.decoder.push(data);
        if (!framePcm.length) return;

        // Without echo cancellation the audio was never cleaned, but the device's
        // explicit stop still delimits a turn, so keep collecting all of it.
        const cleaned = session.aec ? session.aec.process(framePcm) : null;
        const analysed = cleaned ? cleaned.pcm : framePcm;
        session.utterance.push(analysed);
        // Bound memory if the device never sends stop and VAD never fires.
        if (session.utterance.length > Math.ceil(MAX_UTTERANCE_MS / FRAME_MS) + 60) {
          session.utterance.shift();
        }

        if (session.vad) {
          const speaking = session.busy || session.pacer.isSpeaking();
          const { event, pcm } = session.vad.push(analysed);

          if (event === "start" && speaking) {
            if (session.aec) {
              log("barge-in", deviceId);
              await abortSpeaking(ws, session);
              session.aborted = false;
            } else {
              // Without echo cancellation we cannot safely listen to ourselves.
              session.vad.reset();
              session.echoDropped += 1;
            }
          } else if (event === "end") {
            if (speaking && !session.aec) {
              session.vad.reset();
              session.echoDropped += 1;
            } else if (pcm && pcm.length) {
              session.vadDelimited = true;
              session.frames = 0;
              queueUtterance(ws, session, pcm);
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
        session.utterance = [];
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

  ws.on("close", () => {
    stopReminderLoop(session);
    session.aec?.destroy();
    log("closed", deviceId);
  });
  ws.on("error", (e) => log("socket error", e.message));
});

/** How often the gateway checks for due reminders. */
const REMINDER_POLL_MS = Number(process.env.CHARM_REMINDER_POLL_MS || 30_000);

/**
 * Speak reminders when they come due.
 *
 * The reminder is claimed only after we have decided we can speak it, so a
 * device that is mid-conversation or gone does not swallow the reminder.
 * Claiming is atomic on the server, so two gateways cannot both announce it.
 */
function startReminderLoop(ws, session) {
  if (REMINDER_POLL_MS <= 0) return;
  const timer = setInterval(() => {
    announceDueReminders(ws, session).catch((e) => log("reminder", e.message));
  }, REMINDER_POLL_MS);
  timer.unref?.();
  session.reminderTimer = timer;
}

function stopReminderLoop(session) {
  if (session.reminderTimer) {
    clearInterval(session.reminderTimer);
    session.reminderTimer = null;
  }
}

async function announceDueReminders(ws, session) {
  // Never talk over the user, and never start while an answer is playing.
  if (session.busy || session.listening || session.pacer?.isSpeaking()) return;
  if (ws.readyState !== ws.OPEN) return;

  const result = await charmApi("claim_reminders", {
    method: "POST",
    body: { user_key: session.userKey },
  }).catch((e) => {
    log("claim_reminders", e.message);
    return { due: [] };
  });

  const due = result.due || [];
  if (!due.length) return;

  session.abortGen += 1;
  session.aborted = false; // an earlier barge-in must not silence the reminder
  const gen = session.abortGen;
  sendJson(ws, { session_id: session.id, type: "tts", state: "start" });
  try {
    for (const reminder of due) {
      if (session.abortGen !== gen) break;

      // Record it before speaking: the user often answers while we are still
      // talking, and if this were set afterwards that answer would be lost.
      // Only the most recent one is kept — a stack of open questions is worse.
      session.openReminder = {
        id: reminder.id,
        text: String(reminder.text || ""),
        repeatLabel: reminder.repeatLabel || "",
        at: Date.now(),
      };

      // speakChunks sends sentence_start itself; sending it here too would
      // duplicate the subtitle and synthesise the audio twice.
      const line = `提醒你：${String(reminder.text || "").slice(0, 120)}`;
      await speakChunks(ws, session, [line]);
      log("announced reminder", reminder.id);
    }

    // A single light invitation, not a question: at the moment it rings the
    // answer is almost always "还没".
    const last = due[due.length - 1];
    if (session.abortGen === gen && last) {
      await speakChunks(ws, session, [followUpPrompt(last.text)]);
    }
  } finally {
    if (session.abortGen === gen) {
      sendJson(ws, { session_id: session.id, type: "tts", state: "stop" });
    }
  }
}

async function abortSpeaking(ws, session) {
  session.abortGen += 1;
  session.aborted = true;
  session.pacer?.stop();
  sendJson(ws, { session_id: session.id, type: "tts", state: "stop" });
}

async function finishTurn(ws, session) {
  if (!session.listening || !session.decoder) return;
  session.listening = false;
  session.decoder.finish();
  session.decoder = null;
  session.vad?.reset();

  const pcm = Buffer.concat(session.utterance);
  session.utterance = [];

  if (session.vadDelimited) {
    // The VAD already answered this utterance; the device's "stop" is only bookkeeping.
    session.vadDelimited = false;
    return;
  }
  if (pcm.length < 16000) return;
  queueUtterance(ws, session, pcm);
}

/**
 * Serialise turns: one utterance is answered at a time, and speech captured
 * during an answer is kept and handled right after it.
 */
function queueUtterance(ws, session, pcm) {
  session.utterance = [];
  if (session.turnChain) {
    // A turn is already running (or about to); hand this one to it instead of
    // dropping it. The loop picks it up as soon as the current turn finishes.
    session.pendingUtterance = pcm;
    return;
  }
  session.turnChain = (async () => {
    let next = pcm;
    while (next) {
      await startTurn(ws, session, next).catch((e) => log("turn", e.message));
      next = session.pendingUtterance;
      session.pendingUtterance = null;
      if (next && next.length < 16000) next = null;
    }
  })().finally(() => {
    session.turnChain = null;
  });
}

/** One utterance, however it was delimited (button release or VAD). */
async function startTurn(ws, session, pcm) {
  if (session.busy) return;
  session.busy = true;
  session.aborted = false;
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

    // Close the reminder loop first: "做完了" answers the reminder we just read,
    // not a pending write, and those two must never be confused.
    if (await handleCompletion(ws, session, transcript)) return;

    const intent = matchApprovalIntent(transcript);
    if (intent && (await handleConfirmation(ws, session, intent))) return;

    await handleTurn(ws, session, session.userKey, transcript);
  } finally {
    session.busy = false;
  }
}

/** How long a reminder stays open for "做完了". */
const OPEN_REMINDER_TTL_MS = 30 * 60 * 1000;

/**
 * Handle an answer to the reminder we just announced.
 * @returns true when the utterance was consumed here.
 */
async function handleCompletion(ws, session, transcript) {
  const open = session.openReminder;
  if (!open) return false;
  if (Date.now() - open.at > OPEN_REMINDER_TTL_MS) {
    session.openReminder = null;
    return false;
  }

  const intent = matchCompletionIntent(transcript);
  if (!intent) return false;

  if (intent === "done") {
    if (open.repeatLabel) {
      // A repeating reminder is already scheduled for its next occurrence.
      // Marking it done would silently cancel the whole series, so only this
      // occurrence is acknowledged.
      session.openReminder = null;
    } else {
      const result = await charmApi("complete_reminder", {
        method: "POST",
        body: { user_key: session.userKey, id: open.id },
      }).catch((e) => {
        log("complete_reminder", e.message);
        return { ok: false };
      });
      // Only clear it if the server actually closed it.
      if (result?.completed) session.openReminder = null;
    }
  } else if (intent === "cancel") {
    // "不用了" ends the series, repeating or not.
    const result = await charmApi("cancel_reminder", {
      method: "POST",
      body: { user_key: session.userKey, id: open.id },
    }).catch((e) => {
      log("cancel_reminder", e.message);
      return { ok: false };
    });
    if (result?.cancelled) session.openReminder = null;
  } else {
    // "还没" leaves it open, so the user can still close it later.
    session.openReminder = { ...open, at: Date.now() };
  }

  sendJson(ws, { session_id: session.id, type: "tts", state: "start" });
  await speakChunks(ws, session, [
    completionReply(intent, { repeatLabel: open.repeatLabel }),
  ]);
  sendJson(ws, { session_id: session.id, type: "tts", state: "stop" });
  return true;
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
    await speakChunks(ws, session, [
      confirmationLine({ allowed: ok, applied: result?.applied }),
    ]);
    sendJson(ws, { session_id: session.id, type: "tts", state: "stop" });
    return true;
  } catch (e) {
    log("confirmation", e.message);
    return false;
  }
}

// Configuration problems must be visible even with logging turned down: a
// gateway that dies silently is impossible to debug on a device.
const preflight = runPreflight({
  log: (...args) => console.log("[gateway]", ...args),
});
if (!preflight.ok) {
  console.error("[gateway] refusing to start due to configuration above");
  process.exit(1);
}

httpServer.listen(PORT, "0.0.0.0", () => {
  log(`listening on ws://0.0.0.0:${PORT}/xiaozhi/v1/ (health: /health)`);
});

const shutdown = (signal) => {
  // stderr is synchronous for files and pipes, so this line survives exit.
  console.error(`[gateway] received ${signal}, closing`);

  // Stop the conversations first; close callbacks only fire once they are gone.
  for (const client of wss.clients) {
    try {
      client.close(1001, "server shutting down");
    } catch {
      /* ignore */
    }
  }

  let closed = 0;
  const done = () => {
    closed += 1;
    if (closed >= 2) process.exit(0);
  };

  try {
    wss.close(done);
  } catch {
    done();
  }
  try {
    httpServer.close(done);
  } catch {
    done();
  }

  // Never hang on a stuck socket; let node exit on its own otherwise so any
  // buffered output still gets flushed.
  setTimeout(() => {
    console.error("[gateway] shutdown timed out, forcing exit");
    process.exit(0);
  }, 5000).unref();
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
