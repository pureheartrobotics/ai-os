import {
  replySegments,
  shortTime,
  speakableText,
  splitSentences,
  pathPrefix as pathPrefixOf,
  tokenStorageKey,
} from "./format.js";

const $ = (id) => document.getElementById(id);

const state = {
  recording: false,
  busy: false,
  abortSpeech: false,
  mediaStream: null,
  audioContext: null,
  processor: null,
  chunks: [],
  sampleRate: 16000,
};

const orb = $("orb");
const statusEl = $("status");
const transcriptEl = $("transcript");
const replyEl = $("reply");
const holdBtn = $("holdBtn");
const textForm = $("textForm");
const textInput = $("textInput");
const approvalSection = $("approvals");
const approvalList = $("approvalList");
const healthLine = $("healthLine");
const viewerLine = $("viewerLine");
const usageLine = $("usageLine");
const todaySection = $("today");
const todayList = $("todayList");
const dueSection = $("dueNow");
const dueList = $("dueList");
const grantsSection = $("grants");
const grantList = $("grantList");
const auditSection = $("audit");
const auditList = $("auditList");
const feedForm = $("feedForm");
const feedUrl = $("feedUrl");
const feedLine = $("feedLine");
const mailLine = $("mailLine");
const sentBox = $("sentBox");
const sentList = $("sentList");
const pairBtn = $("pairBtn");
const pairLine = $("pairLine");
const pairCodeLine = $("pairCodeLine");
const deviceList = $("deviceList");
const ownerTokenInput = $("ownerTokenInput");
const ownerTokenBtn = $("ownerTokenBtn");
const ownerTokenLine = $("ownerTokenLine");
const loginGate = $("loginGate");
const gateToken = $("gateToken");
const gateBtn = $("gateBtn");
const gateLine = $("gateLine");
const mainEl = document.querySelector("main.shell");
const player = $("player");

/**
 * 这个页面挂在哪个路径前缀下。
 *
 * 计算逻辑在 `format.js` 里（纯函数，有测试覆盖）。这里只做一件事：把浏览器当前的
 * pathname 喂进去。
 */
function pathPrefix() {
  return pathPrefixOf(window.location.pathname);
}

function apiBase() {
  return `${window.location.origin}${pathPrefix()}`;
}

/**
 * Owner token for a self-hosted deployment.
 *
 * A self-hosted box has no Cursor sign-in, so the web shell has no identity to
 * send. The token from `/etc/charm/charm.env` is that identity; it is kept in
 * localStorage and attached here rather than at ~40 call sites.
 *
 * Attached only for this origin's own API paths: sending it to any other host
 * would leak the installation's only credential.
 */
const OWNER_TOKEN_KEY = tokenStorageKey(window.location.pathname);

function ownerToken() {
  try {
    return localStorage.getItem(OWNER_TOKEN_KEY) || "";
  } catch {
    return "";
  }
}

function setOwnerToken(value) {
  try {
    if (value) localStorage.setItem(OWNER_TOKEN_KEY, value);
    else localStorage.removeItem(OWNER_TOKEN_KEY);
  } catch {
    /* private mode: the token simply will not persist */
  }
}

const nativeFetch = window.fetch.bind(window);
window.fetch = (input, init = {}) => {
  const url = typeof input === "string" ? input : input?.url || "";
  const sameOrigin = url.startsWith("/") || url.startsWith(window.location.origin);
  const isApi = /\/v1\/|\/api\//.test(url);
  const token = ownerToken();
  if (token && sameOrigin && isApi) {
    const headers = new Headers(init.headers || {});
    if (!headers.has("authorization")) headers.set("authorization", `Bearer ${token}`);
    return nativeFetch(input, { ...init, headers });
  }
  return nativeFetch(input, init);
};

/** Load deferred mascot frames after first paint so idle opens quickly. */
function warmMascotFrames() {
  const frames = document.querySelectorAll(".mascot-frames img[data-src]");
  for (const img of frames) {
    if (img.dataset.src && !img.src) {
      img.src = img.dataset.src;
      img.removeAttribute("data-src");
    }
  }
}

function scheduleMascotWarmup() {
  const run = () => warmMascotFrames();
  if ("requestIdleCallback" in window) {
    requestIdleCallback(run, { timeout: 1200 });
  } else {
    setTimeout(run, 200);
  }
}

scheduleMascotWarmup();

const REQUEST_TIMEOUT_MS = 45_000;

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err?.name === "AbortError") {
      throw new Error("等太久了，请重试或改用打字");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function setMood(mood, label) {
  // Ensure the target frame is present before the CSS crossfade.
  if (mood && mood !== "idle") warmMascotFrames();
  orb.dataset.state = mood;
  orb.className = `orb ${mood}`;
  statusEl.textContent = label;
}

function setBusy(busy) {
  state.busy = busy;
  holdBtn.disabled = busy;
  textInput.disabled = busy;
}

function detailMessage(data, fallback) {
  if (typeof data?.detail === "string") return data.detail;
  return fallback;
}

async function refreshHealth() {
  try {
    const res = await fetch(`${apiBase()}/health`);
    const data = await res.json();
    if (!res.ok) throw new Error("health failed");
    const key = data.has_api_key
      ? "DeepSeek 已连接"
      : "样例模式（未绑定 DeepSeek Key）";
    // The server is reachable either way; `ok:false` means it answers but is
    // degraded — today that is a scheduler that stopped making progress, which
    // means reminders are not being queued. Saying "连不上服务" there would send
    // someone chasing a network problem that does not exist.
    if (data.ok === false) {
      const s = data.scheduler || {};
      const why =
        s.consecutive_failures > 0
          ? `提醒调度连续 ${s.consecutive_failures} 轮失败`
          : "提醒调度停摆";
      healthLine.textContent = `服务在线，但${why}`;
      healthLine.className = "health bad";
      return;
    }
    healthLine.textContent = `服务正常 · ${data.model} · ${key}`;
    healthLine.className = data.has_api_key ? "health ok" : "health bad";
  } catch (err) {
    healthLine.textContent = `连不上服务：${err.message || err}`;
    healthLine.className = "health bad";
  }
}

async function refreshViewer() {
  try {
    const res = await fetch(`${apiBase()}/v1/me`, { cache: "no-store" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      // Not signed in. Show a gate instead of a page that looks usable but
      // rejects every action: on a self-hosted box the browser has no Cursor
      // session, and the only token input used to be buried in settings.
      showLoginGate();
      viewerLine.textContent = "未登录";
      viewerLine.className = "health bad";
      return;
    }
    hideLoginGate();
    const label = data.name || data.email || "已登录";
    const note = data.simulated ? "（本地模拟身份）" : "";
    viewerLine.textContent = `登录身份：${label}${note}`;
    viewerLine.className = "health ok";
    if (data.usage) {
      const { turns_used, turns_limit, writes_used, writes_limit } = data.usage;
      usageLine.textContent = `今日额度：对话 ${turns_used}/${turns_limit}，写入 ${writes_used}/${writes_limit}`;
      const tight =
        turns_used >= turns_limit || writes_used >= writes_limit;
      usageLine.className = tight ? "health bad" : "health";
    } else {
      usageLine.textContent = "今日额度：暂不可用";
      usageLine.className = "health";
    }
  } catch (err) {
    viewerLine.textContent = `身份检查失败：${err.message || err}`;
    viewerLine.className = "health bad";
  }
}

/**
 * The login gate.
 *
 * Hides `main` rather than overlaying it: a voice button that always fails is
 * worse than no voice button. On a self-hosted box there is no Cursor session, so
 * this is the only way in.
 */
function showLoginGate() {
  if (!loginGate) return;
  mainEl?.classList.add("needs-login");
  loginGate.hidden = false;
  gateToken?.focus();
}

function hideLoginGate() {
  if (!loginGate) return;
  loginGate.hidden = true;
  mainEl?.classList.remove("needs-login");
}

async function submitGateToken() {
  const value = (gateToken?.value || "").trim();
  if (!value || !gateBtn) return;
  gateBtn.disabled = true;
  gateLine.textContent = "验证中…";
  gateLine.className = "health";
  try {
    // Verify before storing: an unchecked token would leave the gate closed with
    // no explanation after a reload.
    const res = await fetch(`${apiBase()}/v1/me`, {
      headers: { Authorization: `Bearer ${value}` },
      cache: "no-store",
    });
    if (!res.ok) throw new Error("令牌无效");
    setOwnerToken(value);
    if (gateToken) gateToken.value = "";
    hideLoginGate();
    // Re-run everything that was rejected while unauthenticated, so the page does
    // not stay half-empty after a successful login.
    await refreshViewer();
    await Promise.all([
      refreshApprovals(),
      refreshToday(),
      refreshDevices(),
      refreshMail(),
    ]);
  } catch (err) {
    gateLine.textContent = `登录失败：${err.message || err}`;
    gateLine.className = "health bad";
  } finally {
    gateBtn.disabled = false;
  }
}

async function refreshApprovals() {
  try {
    const res = await fetch(`${apiBase()}/v1/me/approvals`, { cache: "no-store" });
    if (!res.ok) throw new Error(await res.text());
    const data = await res.json();
    const pending = data.pending || [];
    approvalList.innerHTML = "";
    if (!pending.length) {
      approvalSection.hidden = true;
      return;
    }
    approvalSection.hidden = false;
    for (const item of pending) {
      const li = document.createElement("li");
      const p = document.createElement("p");
      p.textContent = item.summary || `${item.connector}.${item.action}`;
      const actions = document.createElement("div");
      actions.className = "approval-actions";

      const allow = document.createElement("button");
      allow.type = "button";
      allow.className = "allow";
      allow.textContent = "允许一次";
      allow.addEventListener("click", () => decideApproval(item.id, true, "once"));

      // Remembering a decision is opt-in: the default stays "this once", so no
      // standing permission is ever created by a single tap.
      const allowSession = document.createElement("button");
      allowSession.type = "button";
      allowSession.className = "allow-mild";
      allowSession.textContent = "本次对话都允许";
      allowSession.addEventListener("click", () => decideApproval(item.id, true, "session"));

      const allowAlways = document.createElement("button");
      allowAlways.type = "button";
      allowAlways.className = "allow-mild";
      allowAlways.textContent = "以后都允许";
      allowAlways.addEventListener("click", () => decideApproval(item.id, true, "always"));

      const deny = document.createElement("button");
      deny.type = "button";
      deny.className = "deny";
      deny.textContent = "拒绝";
      deny.addEventListener("click", () => decideApproval(item.id, false, "once"));

      actions.append(allow, allowSession, allowAlways, deny);
      li.append(p, actions);
      approvalList.append(li);
    }
  } catch (err) {
    console.warn(err);
  }
}

async function decideApproval(id, allow, scope = "once") {
  setBusy(true);
  setMood("thinking", "确认中");
  try {
    const res = await fetch(
      `${apiBase()}/v1/me/approvals/${encodeURIComponent(id)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ allow, scope }),
        cache: "no-store",
      }
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(detailMessage(data, res.statusText));
    // Say what was remembered, so a standing permission is never a surprise.
    const remembered =
      allow && scope === "always"
        ? "已允许，以后这类操作不再问。"
        : allow && scope === "session"
          ? "已允许，这次对话里不再问。"
          : allow
            ? "已确认。"
            : "已拒绝。";
    replyEl.textContent = remembered;
    await refreshApprovals();
    await refreshGrants();
    setMood("idle", "待命");
  } catch (err) {
    replyEl.textContent = `审批失败：${err.message || err}`;
    setMood("error", "出错");
  } finally {
    setBusy(false);
  }
}

/** Standing permissions, with a way to withdraw each one. */
async function refreshGrants() {
  try {
    const res = await fetch(`${apiBase()}/v1/me/grants`, { cache: "no-store" });
    if (!res.ok) return;
    const data = await res.json();
    const grants = data.grants || [];
    grantList.innerHTML = "";
    if (!grants.length) {
      grantsSection.hidden = true;
      return;
    }
    grantsSection.hidden = false;
    for (const grant of grants) {
      const li = document.createElement("li");
      const p = document.createElement("p");
      const scope =
        grant.scope === "always" ? "长期" : "本次对话";
      p.textContent = `${grant.connector}.${grant.action}（${scope}）`;
      const actions = document.createElement("div");
      actions.className = "approval-actions";
      const stop = document.createElement("button");
      stop.type = "button";
      stop.className = "deny";
      stop.textContent = "撤销";
      stop.addEventListener("click", () => revokeGrant(grant.id));
      actions.append(stop);
      li.append(p, actions);
      grantList.append(li);
    }
  } catch {
    /* the settings panel must never break the main UI */
  }
}

async function revokeGrant(id) {
  setBusy(true);
  try {
    const res = await fetch(`${apiBase()}/v1/me/grants`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
      cache: "no-store",
    });
    if (!res.ok) throw new Error(await res.text());
    replyEl.textContent = "已撤销，下次会重新问你。";
    await refreshGrants();
    setMood("idle", "待命");
  } catch (err) {
    replyEl.textContent = `撤销失败：${err.message || err}`;
  } finally {
    setBusy(false);
  }
}

/** The audit trail: what was proposed, decided and actually done. */
async function refreshAudit() {
  try {
    const res = await fetch(`${apiBase()}/v1/me/audit?limit=20`, { cache: "no-store" });
    if (!res.ok) return;
    const data = await res.json();
    const entries = data.entries || [];
    auditList.innerHTML = "";
    if (!entries.length) {
      auditSection.hidden = true;
      return;
    }
    auditSection.hidden = false;
    for (const entry of entries) {
      const li = document.createElement("li");
      const p = document.createElement("p");
      const when = new Date(entry.at).toLocaleString("zh-CN", { hour12: false });
      p.textContent = `${when} · ${AUDIT_LABEL[entry.event] || entry.event}${
        entry.summary ? `：${entry.summary}` : ""
      }`;
      li.append(p);
      auditList.append(li);
    }
  } catch {
    /* optional panel */
  }
}

const AUDIT_LABEL = {
  proposed: "请求写入",
  auto_allowed: "按授权直接执行",
  allowed: "你允许了",
  denied: "你拒绝了",
  applied: "已写入",
  apply_failed: "写入失败",
  grant_created: "记住授权",
  grant_revoked: "撤销授权",
};

/**
 * Speak a reply.
 *
 * The pause between sentences was the network, not the speech: each sentence
 * waited for its own TTS round trip (measured 1.0–2.2 s) before a single sample
 * played, and the waits added up — a three-sentence reply stalled for seconds
 * between each part.
 *
 * So requests are issued up front, all at once, and playback only ever waits for
 * the next one to be ready. With a warm connection the audio is there by the time
 * the previous sentence ends, and the gaps collapse to the natural rhythm.
 *
 * Failures stay per-sentence: one failed fetch is skipped, not fatal.
 */
async function speak(text) {
  if (!text) return;
  // Never read a URL aloud: "h t t p s colon slash slash" is worse than silence,
  // and the link is already on screen to tap.
  const speakable = speakableText(text);
  if (!speakable) return;
  const sentences = splitSentences(speakable);
  if (!sentences.length) return;
  state.abortSpeech = false;

  // Start every request now. The map keeps them in sentence order even though
  // they resolve out of order.
  const pending = sentences.map((sentence) => fetchTts(sentence));

  for (let i = 0; i < sentences.length; i++) {
    if (state.abortSpeech) return;
    let blob = null;
    try {
      blob = await pending[i];
    } catch (_) {
      continue; // this sentence failed; the rest still play
    }
    if (!blob) continue;
    if (state.abortSpeech) return;
    await playBlobAndWait(blob);
  }
  if (!state.abortSpeech) setMood("idle", "待命");
}

/** One TTS round trip. Returns null for "nothing to say", rejects on failure. */
async function fetchTts(sentence) {
  const res = await fetch(`${apiBase()}/v1/me/tts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: sentence }),
    cache: "no-store",
  });
  if (res.status === 204) return null;
  if (!res.ok) throw new Error(`tts ${res.status}`);
  return await res.blob();
}

/** Split on sentence punctuation so the first sentence is spoken right away. */
function playBlobAndWait(blob) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    player.src = url;
    setMood("speaking", "在说");
    const done = () => {
      URL.revokeObjectURL(url);
      player.onended = null;
      player.onerror = null;
      resolve();
    };
    player.onended = done;
    player.onerror = done;
    player.play().catch(done);
  });
}

/**
 * Render a reply, turning bare URLs into real links.
 *
 * The model writes plain text, so a restaurant page it found arrived as an
 * unclickable string — on a phone that is the difference between "here is the
 * booking page" and "go type this in by hand".
 *
 * Built with DOM nodes, never innerHTML: the URL comes from a model that has
 * just read third-party pages, so it is untrusted input. `textContent` for the
 * label and an allowlisted scheme for the href are what keep it from being an
 * injection point.
 */
function renderReply(text) {
  replyEl.textContent = "";
  // 切分逻辑在 format.js 里，由测试覆盖；这里只负责把片段挂成节点。
  // 用 DOM 节点而不是 innerHTML：URL 来自模型刚读过的第三方页面，属于不可信输入。
  for (const seg of replySegments(text)) {
    if (seg.type === "text") {
      replyEl.append(document.createTextNode(seg.value));
      continue;
    }
    const a = document.createElement("a");
    a.href = seg.value;
    a.textContent = seg.value;
    a.target = "_blank";
    // noreferrer: 不把应用地址泄露给链接指向的站点。
    a.rel = "noopener noreferrer";
    a.className = "reply-link";
    replyEl.append(a);
  }
}

async function sendText(text) {
  const trimmed = text.trim();
  if (!trimmed || state.busy) return;
  setBusy(true);
  setMood("thinking", "在想");
  transcriptEl.hidden = false;
  transcriptEl.textContent = trimmed;
  replyEl.textContent = "…";
  try {
    const res = await fetchWithTimeout(`${apiBase()}/v1/me/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: trimmed }),
      cache: "no-store",
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(detailMessage(data, res.statusText));
    renderReply(data.reply || "（没有回复）");
    setMood("idle", "待命");
    await refreshApprovals();
    await speak(data.reply);
  } catch (err) {
    replyEl.textContent = `失败：${err.message || err}`;
    setMood("error", "出错");
  } finally {
    setBusy(false);
  }
}

function encodeWav(float32Arrays, inputSampleRate) {
  const targetRate = 16000;
  const merged = mergeBuffers(float32Arrays);
  const down = downsample(merged, inputSampleRate, targetRate);
  const pcm = floatTo16BitPCM(down);
  const buffer = new ArrayBuffer(44 + pcm.byteLength);
  const view = new DataView(buffer);
  writeString(view, 0, "RIFF");
  view.setUint32(4, 36 + pcm.byteLength, true);
  writeString(view, 8, "WAVE");
  writeString(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, targetRate, true);
  view.setUint32(28, targetRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(view, 36, "data");
  view.setUint32(40, pcm.byteLength, true);
  new Uint8Array(buffer, 44).set(new Uint8Array(pcm));
  return new Blob([buffer], { type: "audio/wav" });
}

function mergeBuffers(chunks) {
  let len = 0;
  for (const c of chunks) len += c.length;
  const out = new Float32Array(len);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function downsample(buffer, from, to) {
  if (to === from) return buffer;
  const ratio = from / to;
  const newLen = Math.round(buffer.length / ratio);
  const result = new Float32Array(newLen);
  for (let i = 0; i < newLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.floor((i + 1) * ratio);
    let sum = 0;
    let count = 0;
    for (let j = start; j < end && j < buffer.length; j++) {
      sum += buffer[j];
      count++;
    }
    result[i] = count ? sum / count : 0;
  }
  return result;
}

function floatTo16BitPCM(float32) {
  const buffer = new ArrayBuffer(float32.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < float32.length; i++) {
    let s = Math.max(-1, Math.min(1, float32[i]));
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buffer;
}

function writeString(view, offset, str) {
  for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
}

async function startRecording() {
  if (state.recording || state.recordingPending || state.busy) return;
  state.recordingPending = true;
  state.recordingCancelled = false;
  // Barge-in: talking over D老师 stops the current playback.
  state.abortSpeech = true;
  try {
    player.pause();
  } catch (_) {
    /* ignore */
  }
  try {
    state.mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
      },
    });
  } catch (err) {
    state.recordingPending = false;
    replyEl.textContent = "无法开麦，请用打字，或允许麦克风权限。";
    return;
  }

  // 用户在麦克风授权弹窗或极短点按期间已松手：立刻释放音轨，避免卡死在录音态。
  if (state.recordingCancelled) {
    state.recordingPending = false;
    state.mediaStream.getTracks().forEach((t) => t.stop());
    state.mediaStream = null;
    return;
  }

  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  state.audioContext = new AudioCtx();
  if (state.audioContext.state === "suspended") {
    await state.audioContext.resume().catch(() => {});
  }
  state.sampleRate = state.audioContext.sampleRate;
  const source = state.audioContext.createMediaStreamSource(state.mediaStream);
  const processor = state.audioContext.createScriptProcessor(4096, 1, 1);
  state.chunks = [];
  processor.onaudioprocess = (e) => {
    if (!state.recording) return;
    state.chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
  };
  const mute = state.audioContext.createGain();
  mute.gain.value = 0;
  source.connect(processor);
  processor.connect(mute);
  mute.connect(state.audioContext.destination);
  state.processor = processor;
  state.recordingPending = false;
  state.recording = true;
  holdBtn.setAttribute("aria-pressed", "true");
  holdBtn.querySelector(".hold-label").textContent = "松开发送";
  setMood("listening", "在听");
}

async function stopRecordingAndSend() {
  if (state.recordingPending) {
    state.recordingCancelled = true;
    return;
  }
  if (!state.recording) return;
  state.recording = false;
  holdBtn.setAttribute("aria-pressed", "false");
  holdBtn.querySelector(".hold-label").textContent = "按住说话";

  try {
    state.processor?.disconnect();
    state.mediaStream?.getTracks().forEach((t) => t.stop());
    await state.audioContext?.close();
  } catch (_) {
    /* ignore */
  }

  if (!state.chunks.length) {
    setMood("idle", "待命");
    return;
  }

  const wav = encodeWav(state.chunks, state.sampleRate);
  state.chunks = [];
  setBusy(true);
  setMood("thinking", "在想");
  transcriptEl.hidden = false;
  transcriptEl.textContent = "（识别中…）";
  replyEl.textContent = "…";

  try {
    const form = new FormData();
    form.append("file", wav, "speech.wav");
    const res = await fetchWithTimeout(`${apiBase()}/v1/me/voice`, {
      method: "POST",
      body: form,
      cache: "no-store",
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(detailMessage(data, res.statusText));
    transcriptEl.textContent = data.transcript || "";
    renderReply(data.reply || "（没有回复）");
    setMood("idle", "待命");
    await refreshApprovals();
    await speak(data.reply);
  } catch (err) {
    replyEl.textContent = `失败：${err.message || err}`;
    setMood("error", "出错");
  } finally {
    setBusy(false);
  }
}

function bindHold() {
  const start = (e) => {
    e.preventDefault();
    try {
      holdBtn.setPointerCapture?.(e.pointerId);
    } catch (_) {
      /* ignore */
    }
    startRecording();
  };
  const end = (e) => {
    e.preventDefault();
    stopRecordingAndSend();
  };
  holdBtn.addEventListener("pointerdown", start);
  holdBtn.addEventListener("pointerup", end);
  holdBtn.addEventListener("pointercancel", end);
  holdBtn.addEventListener("contextmenu", (e) => e.preventDefault());
}

textForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const text = textInput.value;
  textInput.value = "";
  sendText(text);
});

/** "14:30" / "全天", in the viewer's own zone. */
function spokenTime(iso, allDay) {
  if (allDay) return "全天";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

async function refreshToday() {
  try {
    const res = await fetch(`${apiBase()}/v1/me/calendar?days=2`, { cache: "no-store" });
    if (!res.ok) throw new Error(await res.text());
    const data = await res.json();
    const events = data.events || [];
    todayList.innerHTML = "";
    if (!events.length) {
      todaySection.hidden = true;
      return;
    }
    todaySection.hidden = false;
    for (const event of events.slice(0, 8)) {
      const li = document.createElement("li");
      li.className = "today-item";
      const when = document.createElement("span");
      when.className = "when";
      when.textContent = spokenTime(event.start, event.all_day);
      const what = document.createElement("span");
      what.textContent = event.location
        ? `${event.summary}（${event.location}）`
        : event.summary;
      li.append(when, what);
      todayList.append(li);
    }
  } catch {
    /* the calendar is optional; never block the main UI on it */
  }
}

async function refreshFeed() {
  try {
    const res = await fetch(`${apiBase()}/v1/me/calendar/feed`, { cache: "no-store" });
    if (!res.ok) throw new Error(await res.text());
    const data = await res.json();
    if (!data.configured) {
      feedLine.textContent = "日历订阅：未设置（只能看 D老师 里记的日程）";
      feedLine.className = "health";
      return;
    }
    const err = data.last_error ? `，上次抓取失败：${data.last_error}` : "";
    feedLine.textContent = `日历订阅：已连接 ${data.host}${err}`;
    feedLine.className = data.last_error ? "health bad" : "health ok";
  } catch (err) {
    feedLine.textContent = `日历订阅：读取失败（${err.message || err}）`;
    feedLine.className = "health bad";
  }
}

feedForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const url = feedUrl.value.trim();
  if (!url) return;
  feedLine.textContent = "日历订阅：保存中…";
  feedLine.className = "health";
  try {
    const res = await fetch(`${apiBase()}/v1/me/calendar/feed`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || res.statusText);
    feedUrl.value = "";
    feedLine.textContent = "日历订阅：已保存，下次读取时抓取";
    feedLine.className = "health";
    await refreshToday();
  } catch (err) {
    feedLine.textContent = `日历订阅：保存失败（${err.message || err}）`;
    feedLine.className = "health bad";
  }
});

async function refreshMail() {
  try {
    const res = await fetch(`${apiBase()}/v1/me/mail`, { cache: "no-store" });
    if (!res.ok) throw new Error(await res.text());
    const data = await res.json();
    if (!data.configured) {
      const why =
        data.reason === "unknown-provider"
          ? "无法识别邮箱服务商"
          : "未配置（需要服务器上的 MAIL_IMAP_* 变量）";
      mailLine.textContent = `邮箱：${why}；只能读，不能发`;
      mailLine.className = "health";
      return;
    }
    if (!data.ok) {
      mailLine.textContent = `邮箱：连接失败（${data.reason}）；只能读，不能发`;
      mailLine.className = "health bad";
      return;
    }
    // Say what this installation can actually do. The old copy claimed "只读，
    // 不能发信" even when sending was configured, so the user could not tell that
    // asking for a mail to be sent would work.
    const canSend = Boolean(data.capabilities?.send);
    mailLine.textContent = `邮箱：${data.provider} · 未读 ${data.unread} 封${
      canSend ? " · 可以发信（需你确认）" : " · 只读，不能发信"
    }`;
    mailLine.className = "health ok";
    renderSent(data.sent || []);
  } catch (err) {
    mailLine.textContent = `邮箱：状态读取失败（${err.message || err}）`;
    mailLine.className = "health bad";
  }
}

/**
 * Recently sent mail.
 *
 * The record already existed in the database, but nothing on screen showed it, so
 * "did that go out?" could only be answered by the assistant's own claim. This is
 * the evidence, in the place the user would look for it.
 */
function renderSent(rows) {
  if (!sentBox || !sentList) return;
  sentList.innerHTML = "";
  if (!rows.length) {
    sentBox.hidden = true;
    return;
  }
  sentBox.hidden = false;
  for (const row of rows) {
    const li = document.createElement("li");
    li.className = "sent-item";

    const when = document.createElement("span");
    when.className = "sent-when";
    when.textContent = shortTime(row.sent_at);

    const what = document.createElement("span");
    what.className = "sent-subject";
    what.textContent = row.subject || "（无主题）";

    const to = document.createElement("span");
    to.className = "sent-to";
    to.textContent = row.to_addresses || "";

    li.append(when, what, to);
    sentList.append(li);
  }
}

/** Compact timestamp: same day shows the clock, older adds the date. */
/**
 * Paired devices. Only a signed-in person can list, add or revoke — a device
 * token deliberately cannot manage its own siblings.
 */
async function refreshDevices() {
  if (!deviceList) return;
  try {
    const res = await fetch(`${apiBase()}/v1/me/devices`, { cache: "no-store" });
    if (!res.ok) throw new Error("读取失败");
    const data = await res.json();
    const devices = data.devices || [];
    deviceList.innerHTML = "";
    if (!devices.length) {
      pairLine.textContent = "设备令牌：还没有配对过设备。";
      pairLine.className = "health";
      return;
    }
    pairLine.textContent = `设备令牌：已配对 ${devices.length} 台。`;
    pairLine.className = "health ok";
    for (const device of devices) {
      const li = document.createElement("li");
      const label = document.createElement("span");
      const seen = device.last_seen_at
        ? `上次使用 ${shortTime(device.last_seen_at) || "未知时间"}`
        : "还没用过";
      label.textContent = device.revoked
        ? `${device.name || "设备"}（已撤销）`
        : `${device.name || "设备"} · ${seen}`;
      li.append(label);
      if (!device.revoked) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "device-revoke";
        btn.textContent = "撤销";
        btn.addEventListener("click", () => revokeDeviceToken(device.id, btn));
        li.append(btn);
      }
      deviceList.append(li);
    }
  } catch (err) {
    pairLine.textContent = `设备令牌：读取失败（${err.message || err}）`;
    pairLine.className = "health bad";
  }
}

async function revokeDeviceToken(id, btn) {
  btn.disabled = true;
  try {
    const res = await fetch(`${apiBase()}/v1/me/devices`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    if (!res.ok) throw new Error("撤销失败");
    await refreshDevices();
  } catch (err) {
    btn.disabled = false;
    pairLine.textContent = `设备令牌：${err.message || err}`;
    pairLine.className = "health bad";
  }
}

pairBtn?.addEventListener("click", async () => {
  pairBtn.disabled = true;
  // 配对码写在独立的元素里：refreshDevices() 会持续改写 #pairLine，共用一行时
  // 刚显示的码会被它冲掉（实测：页面刚加载就点，码会变回「还没有配对过设备」）。
  if (pairCodeLine) {
    pairCodeLine.hidden = false;
    pairCodeLine.textContent = "配对码：生成中…";
    pairCodeLine.className = "health";
  }
  try {
    const res = await fetch(`${apiBase()}/v1/me/devices`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || "生成失败");
    const minutes = Math.round((data.ttl_ms || 0) / 60000);
    // The code is shown once and never stored, so it must be readable, not
    // selectable-only: a pocket device has to have it typed in by hand.
    const target = pairCodeLine || pairLine;
    target.textContent = `配对码 ${data.code}（${minutes} 分钟内有效，只显示这一次）`;
    target.className = "health ok";
  } catch (err) {
    const target = pairCodeLine || pairLine;
    target.textContent = `配对码：${err.message || err}`;
    target.className = "health bad";
  } finally {
    pairBtn.disabled = false;
  }
});

/**
 * Due reminders.
 *
 * The server queues an announcement when a reminder comes due — whether or not a
 * voice gateway is connected. This shell polls while it is open and acknowledges
 * only after it has shown and spoken one, so a tab closed mid-render does not
 * swallow the reminder.
 */
const ANNOUNCE_POLL_MS = 30_000;

async function pollAnnouncements() {
  if (state.busy || state.recording || player.src) return;
  try {
    const res = await fetch(`${apiBase()}/v1/me/reminders/announcements`, {
      cache: "no-store",
    });
    if (!res.ok) return;
    const data = await res.json();
    const fresh = (data.announcements || []).filter((a) => !a.delivered);
    if (!fresh.length) {
      dueSection.hidden = true;
      return;
    }

    dueList.innerHTML = "";
    dueSection.hidden = false;
    for (const item of fresh) {
      const li = document.createElement("li");
      li.textContent = item.text;
      dueList.append(li);
    }

    // A briefing and a reminder share this outbox but must not share a voice: the
    // briefing is already a complete sentence, so prefixing it with "提醒：" would
    // read as "reminder: good morning. you have two things today."
    const spoken = fresh.map((a) => (a.kind === "briefing" ? a.text : `提醒：${a.text}`)).join("；");
    setMood("speaking", "在说");
    statusEl.textContent = fresh.some((a) => a.kind === "briefing") ? "早上好" : "到点了";
    replyEl.textContent = fresh.map((a) => a.text).join("；");
    await speak(spoken);

    // Acknowledge after speaking, so a failure to speak leaves it queued.
    await fetch(`${apiBase()}/v1/me/reminders/announcements`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: fresh.map((a) => a.id) }),
    }).catch(() => {});
  } catch {
    /* reminders are best-effort on the client; the server still has them queued */
  }
}

/**
 * Briefs that arrive after the alert.
 *
 * The reminder is spoken the moment it fires; its candidate list is looked up
 * behind the scenes and can land a few seconds later. Delivery is therefore not
 * the end of the announcement — a delivered reminder with a brief that has not
 * been shown yet still gets rendered, silently, so a slow lookup is not a lost
 * result.
 */
const shownBriefs = new Set();

function renderBrief(announcement) {
  const items = Array.isArray(announcement.brief) ? announcement.brief : [];
  if (!items.length) return false;

  dueSection.hidden = false;
  const heading = document.createElement("li");
  heading.className = "brief-heading";
  heading.textContent = `${announcement.text} · 候选`;
  dueList.append(heading);

  for (const item of items) {
    const li = document.createElement("li");
    li.className = "brief-item";
    const name = document.createElement("span");
    name.textContent = item.detail ? `${item.title} — ${item.detail}` : item.title;
    li.append(name);
    if (item.url) {
      const a = document.createElement("a");
      a.href = item.url;
      a.textContent = "打开";
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.className = "reply-link";
      li.append(a);
    }
    dueList.append(li);
  }
  shownBriefs.add(announcement.id);
  return true;
}

/** Called from the same poll: show any brief that arrived after its alert. */
async function pollBriefs() {
  if (state.busy || state.recording || player.src) return;
  try {
    const res = await fetch(`${apiBase()}/v1/me/reminders/announcements`, {
      cache: "no-store",
    });
    if (!res.ok) return;
    const data = await res.json();
    const late = (data.announcements || []).filter(
      (a) => a.delivered && !shownBriefs.has(a.id) && (a.brief || []).length
    );
    for (const announcement of late) renderBrief(announcement);
  } catch {
    /* a brief is a bonus; never surface an error for it */
  }
}

/**
 * Poll only while the tab is actually visible: a background tab that speaks
 * would surprise the user, and the server keeps the announcement until delivered.
 */
function refreshAnnouncementsLoop() {
  const tick = () => {
    if (document.visibilityState === "visible") {
      pollAnnouncements();
      pollBriefs();
    }
  };
  tick();
  setInterval(tick, ANNOUNCE_POLL_MS);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") pollAnnouncements();
  });
}

/**
 * Owner token entry for a self-hosted box.
 *
 * Saving it does not trust the input: the next request either resolves or the
 * identity checks below say so, which is why this re-runs the existing refreshers
 * instead of claiming success on its own.
 */
ownerTokenBtn?.addEventListener("click", async () => {
  const value = ownerTokenInput.value.trim();
  if (!value) return;
  ownerTokenBtn.disabled = true;
  ownerTokenLine.textContent = "所有者令牌：验证中…";
  ownerTokenLine.className = "health";
  try {
    const res = await fetch(`${apiBase()}/v1/me`, {
      headers: { Authorization: `Bearer ${value}` },
      cache: "no-store",
    });
    if (!res.ok) throw new Error("令牌不对或已失效");
    setOwnerToken(value);
    ownerTokenInput.value = "";
    ownerTokenLine.textContent = "所有者令牌：已保存，这台设备以后自动登录。";
    ownerTokenLine.className = "health ok";
    await refreshViewer();
    await refreshDevices();
    await refreshToday();
    await refreshApprovals();
  } catch (err) {
    ownerTokenLine.textContent = `所有者令牌：${err.message || err}`;
    ownerTokenLine.className = "health bad";
  } finally {
    ownerTokenBtn.disabled = false;
  }
});

bindHold();

if ("serviceWorker" in navigator && window.isSecureContext) {
  navigator.serviceWorker.register("./sw.js").catch(() => {});
}

// The gate is the only way in on a self-hosted box; wire it before the first
// refreshViewer() so an unauthenticated visit lands on a usable form.
gateBtn?.addEventListener("click", submitGateToken);
gateToken?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") submitGateToken();
});
refreshHealth();
refreshViewer();
refreshApprovals();
refreshToday();
refreshFeed();
refreshMail();
refreshGrants();
refreshAudit();
refreshDevices();
refreshAnnouncementsLoop();
setMood("idle", "待命");
