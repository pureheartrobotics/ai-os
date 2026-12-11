import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { EnergyVad } from "./vad.mjs";
import { createEchoCanceller } from "./aec.mjs";
import {
  AudioPacer,
  approvalPrompt,
  clarificationLine,
  completionReply,
  confirmationLine,
  followUpPrompt,
  isEcho,
  matchApprovalIntent,
  matchCompletionIntent,
  rememberedLine,
  scopeForIntent,
  rememberSpoken,
} from "./speech.mjs";
import { runPreflight } from "./preflight.mjs";
import { contextPrompt } from "./prompt.mjs";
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

// 端口：优先读自己的键。
//
// app 和网关用的是同一个 env 文件（一个人的全部配置），而 app 读 `PORT`。
// 如果这里也只看 `PORT`，网关会去抢 app 的端口，报 EADDRINUSE——所以网关认
// `CHARM_GATEWAY_PORT`，`PORT` 只作为单实例部署时的兜底。
const PORT = Number(process.env.CHARM_GATEWAY_PORT || process.env.PORT || 8790);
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

/** Device -> Charm user.
 *
 * The device's bearer token is the one it received at pairing; the app resolves
 * it to a workspace and answers with the user key. The old
 * `CHARM_USER_KEY_<device-id>` environment map is kept only as a single-device
 * fallback for local development, because it cannot express per-device revoke.
 */
async function resolveDevice(authHeader) {
  const match = /^Bearer\s+(.+)$/i.exec(String(authHeader || "").trim());
  const token = match ? match[1].trim() : "";
  if (!token) return null;
  try {
    const resolved = await charmApi("device_auth", {
      method: "POST",
      body: { token },
    });
    if (!resolved?.user_key) return null;
    return {
      userKey: resolved.user_key,
      deviceId: resolved.device_id || "paired",
      name: resolved.name || "",
    };
  } catch (e) {
    log("device auth failed", e.message);
    return null;
  }
}

/** Local-only escape hatch: one fixed workspace for a bench device. */
function fallbackUserKey() {
  return (process.env.CHARM_DEFAULT_USER_KEY || "").trim();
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

  sendJson(ws, { session_id: session.id, type: "tts", state: "start" });

  // 整轮共用一个播放器：句子一到就排进合成队列，下一句的 TTS 与当前句的播放重叠。
  // 原来每句单独 speakChunks()，等于强制串行——实测整段 12.8 秒里有 4 秒是干等。
  const speaker = createSpeaker(ws, session);
  const enqueue = (sentence) => {
    spoken.push(sentence);
    speaker.push(sentence);
  };
  const drain = () => speaker.done;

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
    speaker.close();
    await drain();

    const { actions } = extractActions(full);
    if (actions.length && session.abortGen === gen) {
      try {
        const queued = await charmApi("actions", {
          method: "POST",
          body: { user_key: userKey, actions },
        });

        // A reminder with no usable time was not stored. Ask for the time now,
        // rather than promising a reminder that could never ring. The sentence
        // comes from the app so the voice and web paths cannot drift apart.
        const needsTime = queued?.clarification_needed || [];
        if (needsTime.length) {
          log("clarification needed", needsTime[0]?.when || "(empty)");
          await speakChunks(ws, session, [
            queued?.clarification_text || clarificationLine(needsTime),
          ]);
        } else if ((queued?.pending_approvals || []).length) {
          log("queued approval", actions[0].summary);
          // 用 spokenAction 而不是 summary：后者是给审批列表看的，
          // `提醒：开会 (明天早上八点  )` 念出来像机器。
          await speakChunks(ws, session, [approvalPrompt(actions)]);
        }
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
    // 这一轮播完了，把没用掉的回声参考丢掉。
    //
    // 参考队列靠「每来一帧麦克风数据就消一帧」推进；按键说话时设备在上行结束就
    // 停了，队列里会一直压着剩下的旧音频。下一轮用户开口，AEC 拿上一轮的声音当
    // 参考，把用户的话削成碎片。实测「确认」→「去。」、一整句→「这个。」。
    session.aec?.flushReference?.();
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
  /\[\[ACTION:(notes_write|reminders_add|memory_append|calendar_add|reminder_schedule|mail_send)\|([^\]]*)\]\]/g;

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
    } else if (name === "mail_send") {
      actions.push({
        name,
        payload: {
          to: parts[0] || "",
          subject: parts[1] || "",
          body: parts.slice(2).join("|") || "",
        },
        summary: `发邮件给 ${parts[0] || "（未写收件人）"}：${parts[1] || "（无主题）"}`,
      });
    }
  }
  return { text: text.replace(ACTION_RE, "").trim(), actions };
}

export { extractActions, ACTION_RE };

const encoder = createDownlinkEncoder();

/**
 * 边说边合成：让下一句的 TTS 与当前句的播放重叠。
 *
 * 原来的做法是「合成 → 播完 → 再合成下一句」，于是每句话的开头都白白等一次
 * 约 1 秒的合成往返。实测整段回答 12.8 秒里有 4 秒花在这种等待上。
 *
 * 现在句子一到达就开始合成（最多 2 句并行），播放按顺序取已合成好的那一句。
 * 合成（约 1 秒）远快于一句 24 字音频的播放时长，所以取的时候通常已经好了。
 */
function createSpeaker(ws, session, { maxInflight = 2 } = {}) {
  const gen = session.abortGen;
  const stop = () => session.abortGen !== gen || session.aborted;
  const items = []; // { text, promise, settled, result }
  let closed = false;
  let wakeUp = null;
  let stopped = false;

  const notify = () => {
    const w = wakeUp;
    wakeUp = null;
    if (w) w();
  };

  const synth = (text) =>
    synthesizePcm(text, { apiKey: DEEPSEEK_API_KEY, voiceId: VOICE_ID, base: DEEPSEEK_BASE })
      .then((pcm) => ({ ok: true, pcm, text }))
      .catch((e) => ({ ok: false, error: e, text }));

  const schedule = () => {
    let running = items.filter((i) => i.promise && !i.settled).length;
    for (const item of items) {
      if (running >= maxInflight) break;
      if (item.promise) continue;
      item.promise = synth(item.text).then((r) => {
        item.settled = true;
        item.result = r;
        notify();
        return r;
      });
      running += 1;
    }
  };

  const play = async (result) => {
    const pcm16k = resamplePcm16(result.pcm, 24000, 16000);
    const pcm24k = resamplePcm16(pcm16k, 16000, 24000);
    rememberSpoken(session.spokenLog, result.text);

    // 回声参考必须**逐帧**喂，和实际播放同节奏。
    //
    // 原来是一次性把整句 pushReference 进去，而 pacer 是每 60ms 播一帧。于是参考
    // 队列里始终压着「还没播到的未来音频」：设备没有持续上行时它一直不清，下一轮
    // 用户说话，AEC 拿上一轮的旧音频去对消，把用户的话削成碎片——实测「确认」变成
    // 「去。」，一长句变成「这个。」。改成一帧一帧喂，参考和播放就对齐了。
    const frameList = Array.from(encoder.frames(pcm24k));
    const frameSamples16k = Math.round((pcm16k.length / frameList.length) || 0);
    const g = session.abortGen;
    await session.pacer.play(frameList, {
      shouldStop: () => session.abortGen !== g,
      onFrame: (i) => {
        if (!session.aec) return;
        const from = i * frameSamples16k;
        const to = Math.min(from + frameSamples16k, pcm16k.length);
        if (to > from) session.aec.pushReference(pcm16k.subarray(from, to));
      },
    });
  };

  const loop = async () => {
    while (true) {
      if (stop()) return;
      if (!items.length) {
        if (closed) return;
        await new Promise((resolve) => {
          wakeUp = resolve;
        });
        continue;
      }
      const item = items[0];
      if (!item.promise) schedule();
      const result = await item.promise;
      items.shift();
      // A finished item frees a slot, so the next sentence can start synthesizing
      // while this one is still playing.
      schedule();
      if (stop()) return;
      if (!result.ok) {
        log("tts failed", result.error?.message || "unknown");
        continue;
      }
      // 文本在真正播报时才下发：让字幕和声音对齐，而不是提前 1 秒出现在屏幕上。
      sendJson(ws, { session_id: session.id, type: "tts", state: "sentence_start", text: result.text });
      await play(result);
    }
  };

  return {
    push(text) {
      if (stopped || !text) return;
      items.push({ text, promise: null, settled: false, result: null });
      schedule();
      notify();
    },
    close() {
      closed = true;
      notify();
    },
    abort() {
      stopped = true;
      notify();
    },
    done: loop(),
  };
}

async function speakChunks(ws, session, sentences) {
  const speaker = createSpeaker(ws, session);
  for (const sentence of sentences) speaker.push(sentence);
  speaker.close();
  await speaker.done;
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

wss.on("connection", async (ws, req) => {
  const auth = req.headers.authorization || "";
  const deviceHeader = String(req.headers["device-id"] || "");

  // Listeners are attached before any await. A device starts with `hello` the
  // moment the socket opens, so anything awaiting identity resolution would drop
  // the first frames — which is exactly the audio of a short first word.
  let session = null;
  const early = [];
  let closedEarly = false;

  const pump = (data, isBinary) => {
    if (!session) {
      early.push([data, isBinary]);
      return;
    }
    onMessage(data, isBinary).catch((e) => log("message error", e.message));
  };

  ws.on("message", pump);
  ws.on("error", (e) => log("socket error", e.message));
  ws.on("close", () => {
    closedEarly = true;
    if (session) {
      stopReminderLoop(session);
      session.aec?.destroy();
    }
    log("closed", deviceIdForLog);
  });

  let deviceIdForLog = deviceHeader || "unknown";

  const device = await resolveDevice(auth);
  let userKey = device?.userKey || "";
  let deviceId = device?.deviceId || deviceHeader || "unknown";
  if (!userKey && DEVICE_TOKEN && auth === `Bearer ${DEVICE_TOKEN}`) {
    // Legacy shared-secret mode, kept for bench setups only.
    userKey = fallbackUserKey();
    deviceId = deviceHeader || "bench";
  }
  deviceIdForLog = deviceId;
  if (!userKey) {
    log("rejected device", deviceHeader || "unknown");
    ws.close(1008, "unauthorized");
    return;
  }
  if (closedEarly) return;

  session = {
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
    // Announcement ids whose candidate list has already been spoken. "Spoken" is
    // a property of this device, not of the row: another device may still need to
    // say it, so the server never marks a brief as consumed.
    spokenBriefs: new Set(),
  };

  log("connected", deviceId, "->", userKey);

  startReminderLoop(ws, session);

  // Replay whatever arrived while the token was being resolved, in order.
  while (early.length) {
    const [data, isBinary] = early.shift();
    await onMessage(data, isBinary);
  }

  async function onMessage(data, isBinary) {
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
  }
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
    // Separate pass: the candidate list is filled in behind the reminder, so it
    // is usually not ready when the reminder is spoken.
    speakReadyBriefs(ws, session).catch((e) => log("brief", e.message));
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

      const isBriefing = reminder.kind === "briefing";

      // Record it before speaking: the user often answers while we are still
      // talking, and if this were set afterwards that answer would be lost.
      // Only the most recent one is kept — a stack of open questions is worse.
      //
      // 播报不登记：它没有 id（不是一条提醒），也不会有人对它说「做完了」。
      // 登记进去会让下一句话被当成对播报的回答。
      if (!isBriefing) {
        session.openReminder = {
          id: reminder.id,
          text: String(reminder.text || ""),
          repeatLabel: reminder.repeatLabel || "",
          at: Date.now(),
        };
      }

      // speakChunks sends sentence_start itself; sending it here too would
      // duplicate the subtitle and synthesise the audio twice.
      //
      // 播报本身已经是一句完整的话（「早上好。今天有两个安排…」），再加「提醒你：」
      // 会变成「提醒你：早上好」。两者共用发件箱，但说话的口气必须分开。
      const line = isBriefing
        ? String(reminder.text || "").slice(0, 300)
        : `提醒你：${String(reminder.text || "").slice(0, 120)}`;
      await speakChunks(ws, session, [line]);
      log(isBriefing ? "spoke briefing" : "announced reminder", reminder.id || reminder.announcement_id);
    }

    // A single light invitation, not a question: at the moment it rings the
    // answer is almost always "还没".
    //
    // 播报之后不问：早上刚说完今天有什么，紧接着问「做完了吗」很突兀，而且用户
    // 还没来得及做。只在真的有提醒到点时才问。
    const last = due[due.length - 1];
    if (session.abortGen === gen && last && last.kind !== "briefing") {
      await speakChunks(ws, session, [followUpPrompt(last.text)]);
    }
  } finally {
    if (session.abortGen === gen) {
      sendJson(ws, { session_id: session.id, type: "tts", state: "stop" });
    }
  }
}

/**
 * Say the candidate list for a reminder whose brief finished generating.
 *
 * A reminder fires the moment it is due; the candidates are a web lookup that
 * lands tens of seconds later. Speaking them in the same breath would delay the
 * reminder, so they are said on a later tick — the device user hears "提醒你…"
 * on time and "我查了几家…" shortly after.
 *
 * Only names and the most useful fact are spoken. A device has a speaker, not a
 * screen: reading a URL aloud is noise.
 */
async function speakReadyBriefs(ws, session) {
  if (session.busy || session.listening || session.pacer?.isSpeaking()) return;
  if (ws.readyState !== ws.OPEN) return;

  const result = await charmApi("ready_briefs", {
    method: "POST",
    body: { user_key: session.userKey },
  }).catch((e) => {
    log("ready_briefs", e.message);
    return { briefs: [] };
  });

  const fresh = (result.briefs || []).filter((b) => !session.spokenBriefs.has(b.announcementId));
  if (!fresh.length) return;

  session.abortGen += 1;
  session.aborted = false;
  const gen = session.abortGen;
  sendJson(ws, { session_id: session.id, type: "tts", state: "start" });
  try {
    for (const brief of fresh) {
      if (session.abortGen !== gen) break;
      session.spokenBriefs.add(brief.announcementId);

      const names = brief.brief
        .slice(0, 3)
        .map((item) => String(item.title || "").trim())
        .filter(Boolean);
      if (!names.length) continue;

      // Spoken form: the names only. Details and links belong on a screen.
      const line = `我查了几家，${names.join("、")}。详情在网页上，链接已经放在下面了。`;
      await speakChunks(ws, session, [line]);
      log("spoke brief", brief.announcementId, names.length);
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
    const scope = scopeForIntent(decision);
    const allow = decision !== "deny";
    const result = await charmApi("resolve_approval", {
      method: "POST",
      body: {
        user_key: session.userKey,
        id: first.id,
        allow,
        scope,
        // A remembered answer is bound to this conversation, not to the device.
        session_id: scope === "session" ? session.id : undefined,
      },
    });
    const ok = allow && result?.applied?.ok;
    const line = confirmationLine({ allowed: ok, applied: result?.applied });
    // Say plainly that the answer was remembered, so the user can object.
    const remembered = ok ? rememberedLine(decision) : "";
    await speakChunks(ws, session, remembered ? [line, remembered] : [line]);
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

const HOST = process.env.HOST || "0.0.0.0";

httpServer.listen(PORT, HOST, () => {
  log(`listening on ws://${HOST}:${PORT}/xiaozhi/v1/ (health: /health)`);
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
