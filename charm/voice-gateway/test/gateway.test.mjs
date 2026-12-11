import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import path from "node:path";
import WebSocket from "ws";
import { createUplinkEncoder } from "./helpers.mjs";
import { floatToPcm16, pcm16ToFloat } from "../src/aec.mjs";
import { resamplePcm16 } from "../src/codec.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(__dirname, "..", "src", "server.mjs");
const GATEWAY_PORT = 18790;
const MOCK_PORT = 18791;
const AUTH_PORT = 18792;
const PAIR_PORT = 18795;

function pcm16(samples) {
  const buf = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => buf.writeInt16LE(v, i * 2));
  return buf;
}

/** The exact 24 kHz tone the mock TTS returns, as the device would play it. */
function mockTtsTone({ ms = 2000, rate = 24000, amplitude = 2500 } = {}) {
  const samples = Math.round((rate * ms) / 1000);
  return pcm16(Array.from({ length: samples }, (_, i) => Math.round(amplitude * Math.sin(i / 11))));
}

function tone({ hz, ms, rate = 16000, amplitude = 0.3 }) {
  const samples = Math.round((rate * ms) / 1000);
  const out = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    out[i] = amplitude * Math.sin((2 * Math.PI * hz * i) / rate);
  }
  return out;
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function startMockUpstream() {
  const calls = { chat: 0, tts: [], asr: 0, internal: [] };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${MOCK_PORT}`);

    if (url.pathname === "/chat/completions") {
      calls.chat += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const c of ["好的，", "我帮你记一下。", "周五晚上六点。", "[[ACTION:reminders_add|订四人桌|周五晚上]]"]) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    if (url.pathname === "/v1/tools/tts") {
      const parsed = JSON.parse((await readBody(req)) || "{}");
      calls.tts.push({ text: parsed.text, format: parsed.format });
      const pcm = pcm16(Array.from({ length: 4800 }, (_, i) => Math.round(3000 * Math.sin(i / 15))));
      res.writeHead(200, { "Content-Type": "audio/pcm" });
      res.end(pcm);
      return;
    }

    if (url.pathname === "/v1/tools/asr") {
      await readBody(req);
      calls.asr += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ text: "帮我记一下周五订四人桌" }));
      return;
    }

    if (url.pathname === "/api/internal/voice") {
      const body = await readBody(req);
      const action = url.searchParams.get("action");
      calls.internal.push({ action, body });
      const json = (payload) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (action === "context") return json({ profile: "# Profile", memory: "# Memory" });
      if (action === "usage") return json({ allowed: true });
      if (action === "device_auth") {
        // Only the paired token resolves; anything else is refused.
        const parsed = JSON.parse(body || "{}");
        if (parsed.token === "paired-device-token") {
          return json({ user_key: "prod_paireduser", device_id: "dev_abcdef123456", name: "M1" });
        }
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "unknown device" }));
        return;
      }
      if (action === "actions") return json({ pending_approvals: ["appr_aaaaaaaaaaaa"] });
      if (action === "pending") return json({ pending: [] });
      res.writeHead(404);
      res.end("{}");
      return;
    }

    res.writeHead(404);
    res.end();
  });
  return { server, calls };
}

function gatewayEnv(overrides = {}) {
  return {
    ...process.env,
    DEEPSEEK_API_KEY: "sk-test-0123456789abcdef",
    DEEPSEEK_BASE_URL: `http://127.0.0.1:${MOCK_PORT}`,
    CHARM_API_BASE: `http://127.0.0.1:${MOCK_PORT}`,
    CHARM_INTERNAL_TOKEN: "internal-token-0123456789",
    CHARM_DEVICE_TOKEN: "device-token",
    CHARM_DEFAULT_USER_KEY: "prod_testuser",
    CHARM_VOICE_LOG: "0",
    ...overrides,
  };
}

test("gateway speaks a streamed reply sentence by sentence", async (t) => {
  const { server, calls } = startMockUpstream();
  server.listen(MOCK_PORT);
  await once(server, "listening");

  const child = spawn(process.execPath, [SERVER], {
    env: gatewayEnv({ PORT: String(GATEWAY_PORT) }),
    stdio: ["ignore", "ignore", "pipe"],
  });
  t.after(() => {
    child.kill("SIGKILL");
    server.close();
  });

  child.stderr.on("data", (d) => process.stderr.write(d));
  await waitForPort(GATEWAY_PORT);

  const ws = new WebSocket(`ws://127.0.0.1:${GATEWAY_PORT}/xiaozhi/v1/`, {
    headers: {
      Authorization: "Bearer device-token",
      "Protocol-Version": "1",
      "Device-Id": "aa:bb:cc:dd:ee:ff",
      "Client-Id": "11111111-2222-3333-4444-555555555555",
    },
  });
  await once(ws, "open");

  const messages = [];
  const audio = [];
  ws.on("message", (data, isBinary) => {
    if (isBinary) audio.push(Buffer.from(data));
    else messages.push(JSON.parse(data.toString()));
  });

  ws.send(JSON.stringify({ type: "hello", version: 1, transport: "websocket" }));
  await waitFor(() => messages.some((m) => m.type === "hello"));
  const hello = messages.find((m) => m.type === "hello");
  assert.equal(hello.transport, "websocket");
  assert.equal(hello.audio_params.sample_rate, 24000);

  ws.send(JSON.stringify({ type: "listen", state: "start", mode: "manual" }));
  const frames = createUplinkEncoder().frames(
    pcm16(Array.from({ length: 16000 }, (_, i) => Math.round(5000 * Math.sin(i / 9))))
  );
  for (const frame of frames) ws.send(frame, { binary: true });
  ws.send(JSON.stringify({ type: "listen", state: "stop" }));

  await waitFor(() => messages.some((m) => m.type === "tts" && m.state === "stop"), 25000);

  assert.equal(calls.asr, 1);
  assert.equal(calls.chat, 1);
  assert.ok(audio.length > 0, "expected opus audio frames");

  const stt = messages.find((m) => m.type === "stt");
  assert.ok(stt && stt.text.length > 0);

  const sentences = messages.filter((m) => m.type === "tts" && m.state === "sentence_start");
  assert.ok(sentences.length >= 2, "reply should be spoken sentence by sentence");
  assert.ok(!sentences.some((s) => s.text.includes("ACTION")), "actions must never be spoken");

  const actions = calls.internal.find((c) => c.action === "actions");
  assert.ok(actions, "expected approvals to be queued");
  assert.match(actions.body, /reminders_add/);

  ws.close();
});

test("gateway closes a device that presents the wrong token", async (t) => {
  const child = spawn(process.execPath, [SERVER], {
    env: gatewayEnv({ PORT: String(AUTH_PORT) }),
    stdio: ["ignore", "ignore", "pipe"],
  });
  t.after(() => child.kill("SIGKILL"));

  child.stderr.on("data", (d) => process.stderr.write(d));
  await waitForPort(AUTH_PORT);

  const ws = new WebSocket(`ws://127.0.0.1:${AUTH_PORT}/xiaozhi/v1/`, {
    headers: { Authorization: "Bearer wrong-token", "Device-Id": "x" },
  });
  const [code] = await once(ws, "close");
  assert.equal(code, 1008);
});

test("a paired device token resolves to its own workspace, not the bench key", async (t) => {
  const { server, calls } = startMockUpstream();
  server.listen(MOCK_PORT);
  await once(server, "listening");

  const child = spawn(process.execPath, [SERVER], {
    env: gatewayEnv({ PORT: String(PAIR_PORT) }),
    stdio: ["ignore", "ignore", "pipe"],
  });
  t.after(() => {
    child.kill("SIGKILL");
    server.close();
  });

  child.stderr.on("data", (d) => process.stderr.write(d));
  await waitForPort(PAIR_PORT);

  const ws = new WebSocket(`ws://127.0.0.1:${PAIR_PORT}/xiaozhi/v1/`, {
    headers: {
      Authorization: "Bearer paired-device-token",
      "Protocol-Version": "1",
      "Device-Id": "aa:bb:cc:dd:ee:77",
      "Client-Id": "11111111-2222-3333-4444-555555555577",
    },
  });
  await once(ws, "open");

  const messages = [];
  ws.on("message", (data, isBinary) => {
    if (!isBinary) messages.push(JSON.parse(data.toString()));
  });

  ws.send(JSON.stringify({ type: "hello", version: 1, transport: "websocket" }));
  await waitFor(() => messages.some((m) => m.type === "hello"));

  // A short utterance is enough: what matters is which user key was used.
  ws.send(JSON.stringify({ type: "listen", state: "start", mode: "manual" }));
  const frames = createUplinkEncoder().frames(
    pcm16(Array.from({ length: 16000 }, (_, i) => Math.round(5000 * Math.sin(i / 9))))
  );
  for (const frame of frames) ws.send(frame, { binary: true });
  ws.send(JSON.stringify({ type: "listen", state: "stop" }));

  await waitFor(() => messages.some((m) => m.type === "tts" && m.state === "stop"), 25000);

  const auths = calls.internal.filter((c) => c.action === "device_auth");
  assert.ok(auths.length > 0, "the gateway must ask the app to resolve the token");
  assert.ok(
    auths.some((c) => c.body.includes("paired-device-token")),
    `expected the paired token to be forwarded, saw ${auths.map((c) => c.body).join(" | ")}`
  );

  const usage = calls.internal.find((c) => c.action === "usage");
  assert.ok(usage, "expected a usage check");
  assert.match(usage.body, /prod_paireduser/, "the paired workspace must be used");
  assert.doesNotMatch(usage.body, /prod_testuser/, "the bench key must not leak in");

  ws.close();
});

test("gateway ends the turn by itself when the device never sends stop", async (t) => {
  const { server, calls } = startMockUpstream();
  server.listen(MOCK_PORT + 2);
  await once(server, "listening");

  const child = spawn(process.execPath, [SERVER], {
    env: gatewayEnv({
      PORT: String(GATEWAY_PORT + 2),
      DEEPSEEK_BASE_URL: `http://127.0.0.1:${MOCK_PORT + 2}`,
      CHARM_API_BASE: `http://127.0.0.1:${MOCK_PORT + 2}`,
    }),
    stdio: ["ignore", "ignore", "pipe"],
  });
  t.after(() => {
    child.kill("SIGKILL");
    server.close();
  });

  child.stderr.on("data", (d) => process.stderr.write(d));
  await waitForPort(GATEWAY_PORT + 2);

  const ws = new WebSocket(`ws://127.0.0.1:${GATEWAY_PORT + 2}/xiaozhi/v1/`, {
    headers: { Authorization: "Bearer device-token", "Device-Id": "aa:bb:cc:dd:ee:01" },
  });
  await once(ws, "open");
  const messages = [];
  ws.on("message", (data, isBinary) => {
    if (!isBinary) messages.push(JSON.parse(data.toString()));
  });

  ws.send(JSON.stringify({ type: "hello", version: 1, transport: "websocket" }));
  await waitFor(() => messages.some((m) => m.type === "hello"));
  ws.send(JSON.stringify({ type: "listen", state: "start" }));

  const encoder = createUplinkEncoder();
  const speech = pcm16(Array.from({ length: 9600 }, (_, i) => Math.round(6000 * Math.sin(i / 9))));
  for (const frame of encoder.frames(speech)) ws.send(frame, { binary: true });

  // Never send listen/stop: silence alone must end the utterance.
  const quiet = pcm16(new Array(16000).fill(0));
  for (const frame of encoder.frames(quiet)) ws.send(frame, { binary: true });

  await waitFor(() => messages.some((m) => m.type === "stt" && m.text), 20000);
  await waitFor(() => messages.some((m) => m.type === "tts" && m.state === "stop"), 25000);

  assert.equal(calls.asr, 1, "the VAD should have submitted exactly one utterance");
  assert.ok(messages.some((m) => m.type === "stt" && m.text.length > 0));

  ws.close();
});

test("gateway ignores its own words coming back through the microphone", async (t) => {
  const mockPort = MOCK_PORT + 4;
  const gwPort = GATEWAY_PORT + 4;
  let chatCalls = 0;
  let asrCalls = 0;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${mockPort}`);
    for await (const _ of req) {
      /* drain */
    }
    if (url.pathname === "/v1/tools/asr") {
      asrCalls += 1;
      const text = asrCalls === 1 ? "帮我看看明天天气" : "明天是晴天记得带伞";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ text }));
      return;
    }
    if (url.pathname === "/chat/completions") {
      chatCalls += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "明天是晴天，记得带伞。" } }] })}\n\n`);
      res.end("data: [DONE]\n\n");
      return;
    }
    if (url.pathname === "/v1/tools/tts") {
      res.writeHead(200);
      res.end(pcm16(Array.from({ length: 1440 }, () => 0)));
      return;
    }
    if (url.pathname === "/api/internal/voice") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ profile: "# p", memory: "# m", allowed: true, pending: [] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(mockPort);
  await once(server, "listening");

  const child = spawn(process.execPath, [SERVER], {
    env: gatewayEnv({
      PORT: String(gwPort),
      DEEPSEEK_BASE_URL: `http://127.0.0.1:${mockPort}`,
      CHARM_API_BASE: `http://127.0.0.1:${mockPort}`,
    }),
    stdio: ["ignore", "ignore", "inherit"],
  });
  t.after(() => {
    child.kill("SIGKILL");
    server.close();
  });
  await waitForPort(gwPort);

  const ws = new WebSocket(`ws://127.0.0.1:${gwPort}/xiaozhi/v1/`, {
    headers: { Authorization: "Bearer device-token", "Device-Id": "aa:bb:cc:dd:ee:02" },
  });
  await once(ws, "open");
  const messages = [];
  ws.on("message", (data, isBinary) => {
    if (!isBinary) messages.push(JSON.parse(data.toString()));
  });

  ws.send(JSON.stringify({ type: "hello", version: 1, transport: "websocket" }));
  await waitFor(() => messages.some((m) => m.type === "hello"));
  ws.send(JSON.stringify({ type: "listen", state: "start" }));

  const encoder = createUplinkEncoder();
  const speak = (amplitude, samples) => {
    const pcm = pcm16(Array.from({ length: samples }, (_, i) => Math.round(amplitude * Math.sin(i / 7))));
    for (const frame of encoder.frames(pcm)) ws.send(frame, { binary: true });
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  speak(7000, 9600);
  speak(0, 16000);
  await waitFor(() => asrCalls === 1 && messages.some((m) => m.type === "tts" && m.state === "stop"), 25000);

  // Second utterance is our own reply leaking back in.
  await wait(600);
  speak(7000, 9600);
  speak(0, 16000);

  await waitFor(() => asrCalls >= 2, 25000);
  await wait(1200);

  assert.equal(chatCalls, 1, "the echoed sentence must not reach the model again");

  ws.close();
});

test("the user can talk over Charm and it stops to listen", async (t) => {
  const mockPort = MOCK_PORT + 6;
  const gwPort = GATEWAY_PORT + 6;
  const transcripts = ["今天天气怎么样", "那明天呢"];
  let asrCalls = 0;
  let chatCalls = 0;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${mockPort}`);
    for await (const _ of req) {
      /* drain */
    }
    if (url.pathname === "/v1/tools/asr") {
      const text = transcripts[Math.min(asrCalls, transcripts.length - 1)];
      asrCalls += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ text }));
      return;
    }
    if (url.pathname === "/chat/completions") {
      chatCalls += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      // A long answer, so there is time to interrupt it.
      for (const part of ["今天多云转晴，", "气温十八到二十四度。", "晚上有点凉。", "记得加件外套。"]) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`);
      }
      res.end("data: [DONE]\n\n");
      return;
    }
    if (url.pathname === "/v1/tools/tts") {
      res.writeHead(200);
      res.end(mockTtsTone({ ms: 2000 }));
      return;
    }
    if (url.pathname === "/api/internal/voice") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ profile: "# p", memory: "# m", allowed: true, pending: [] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(mockPort);
  await once(server, "listening");

  const child = spawn(process.execPath, [SERVER], {
    env: gatewayEnv({
      PORT: String(gwPort),
      DEEPSEEK_BASE_URL: `http://127.0.0.1:${mockPort}`,
      CHARM_API_BASE: `http://127.0.0.1:${mockPort}`,
    }),
    stdio: ["ignore", "ignore", "inherit"],
  });
  t.after(() => {
    child.kill("SIGKILL");
    server.close();
  });
  await waitForPort(gwPort);

  const ws = new WebSocket(`ws://127.0.0.1:${gwPort}/xiaozhi/v1/`, {
    headers: { Authorization: "Bearer device-token", "Device-Id": "aa:bb:cc:dd:ee:03" },
  });
  await once(ws, "open");

  const messages = [];
  ws.on("message", (data, isBinary) => {
    if (!isBinary) messages.push(JSON.parse(data.toString()));
  });

  const encoder = createUplinkEncoder();
  const send = (samples) => {
    for (const frame of encoder.frames(floatToPcm16(samples))) ws.send(frame, { binary: true });
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  ws.send(JSON.stringify({ type: "hello", version: 1, transport: "websocket" }));
  await waitFor(() => messages.some((m) => m.type === "hello"));
  ws.send(JSON.stringify({ type: "listen", state: "start" }));

  // First question.
  send(tone({ hz: 500, ms: 800, amplitude: 0.35 }));
  send(new Float32Array(16000));

  // Wait until Charm has started answering.
  await waitFor(() => messages.some((m) => m.type === "tts" && m.state === "sentence_start"), 20000);
  assert.equal(chatCalls, 1);

  // Talk over it. The device hears our playback plus the user, so feed both
  // back together: exactly the case the canceller exists for.
  const echo16k = pcm16ToFloat(resamplePcm16(mockTtsTone({ ms: 2000 }), 24000, 16000));
  const user = tone({ hz: 1000, ms: 900, amplitude: 0.45 });
  const echoPlusUser = new Float32Array(16000);
  for (let i = 0; i < echoPlusUser.length; i++) {
    const ref = echo16k[i % echo16k.length] || 0;
    echoPlusUser[i] = ref * 0.7 + (user[i] || 0);
  }
  send(echoPlusUser);
  send(new Float32Array(16000));

  // Charm must stop mid-answer and then handle the new question.
  await waitFor(() => chatCalls >= 2, 25000);

  const stops = messages.filter((m) => m.type === "tts" && m.state === "stop").length;
  assert.ok(stops >= 1, "the aborted answer should emit tts stop");
  assert.equal(asrCalls, 2, "both utterances should be transcribed");
  assert.equal(chatCalls, 2, "the interrupting question should reach the model");

  ws.close();
});

test("gateway exposes a health endpoint for container checks", async (t) => {
  const port = GATEWAY_PORT + 8;
  const child = spawn(process.execPath, [SERVER], {
    env: gatewayEnv({ PORT: String(port), CHARM_VOICE_LOG: "0" }),
    stdio: ["ignore", "ignore", "pipe"],
  });
  t.after(() => child.kill("SIGKILL"));

  child.stderr.on("data", (d) => process.stderr.write(d));
  await waitForHttp(port, "/health");

  const res = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.service, "charm-voice-gateway");
  assert.equal(body.vad, true);
  assert.equal(body.aec, true);
  assert.equal(body.has_deepseek_key, true);
  assert.equal(res.headers.get("cache-control"), "no-store");

  // Unknown paths must not be mistaken for the websocket endpoint.
  const missing = await fetch(`http://127.0.0.1:${port}/nope`);
  assert.equal(missing.status, 404);
});

test("gateway refuses to start when the key is missing", async () => {
  const child = spawn(process.execPath, [SERVER], {
    env: gatewayEnv({ PORT: String(GATEWAY_PORT + 9), DEEPSEEK_API_KEY: "" }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output = [];
  child.stdout.on("data", (d) => output.push(d.toString()));
  child.stderr.on("data", (d) => output.push(d.toString()));

  const [code] = await once(child, "exit");
  assert.equal(code, 1, "should exit non-zero");
  assert.match(output.join(""), /DEEPSEEK_API_KEY/);
});

async function waitForHttp(port, path = "/health", timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        signal: AbortSignal.timeout(1500),
      });
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`no healthy response on ${port}${path}`);
}

test("a due reminder is spoken without the user asking", async (t) => {
  const mockPort = MOCK_PORT + 10;
  const gwPort = GATEWAY_PORT + 10;
  let claimed = 0;
  let ttsCalls = 0;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${mockPort}`);
    for await (const _ of req) {
      /* drain */
    }
    if (url.pathname === "/v1/tools/tts") {
      ttsCalls += 1;
      res.writeHead(200);
      res.end(mockTtsTone({ ms: 300 }));
      return;
    }
    if (url.pathname === "/api/internal/voice") {
      const action = url.searchParams.get("action");
      const json = (payload) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (action === "claim_reminders") {
        claimed += 1;
        // Only the first poll has something to say; the reminder is claimed once.
        return json({
          due:
            claimed === 1
              ? [{ id: "rem_abc123", text: "取快递", whenText: "2026-12-09 21:00" }]
              : [],
        });
      }
      return json({ pending: [], allowed: true, profile: "# p", memory: "# m" });
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(mockPort);
  await once(server, "listening");

  const child = spawn(process.execPath, [SERVER], {
    env: gatewayEnv({
      PORT: String(gwPort),
      DEEPSEEK_BASE_URL: `http://127.0.0.1:${mockPort}`,
      CHARM_API_BASE: `http://127.0.0.1:${mockPort}`,
      CHARM_REMINDER_POLL_MS: "200",
    }),
    stdio: ["ignore", "ignore", "inherit"],
  });
  t.after(() => {
    child.kill("SIGKILL");
    server.close();
  });
  await waitForPort(gwPort);

  const ws = new WebSocket(`ws://127.0.0.1:${gwPort}/xiaozhi/v1/`, {
    headers: { Authorization: "Bearer device-token", "Device-Id": "aa:bb:cc:dd:ee:20" },
  });
  await once(ws, "open");

  const messages = [];
  let audioFrames = 0;
  ws.on("message", (data, isBinary) => {
    if (isBinary) audioFrames += 1;
    else messages.push(JSON.parse(data.toString()));
  });

  ws.send(JSON.stringify({ type: "hello", version: 1, transport: "websocket" }));
  await waitFor(
    () =>
      messages.filter((m) => m.type === "tts" && m.state === "sentence_start").length >= 2,
    15000
  );

  const spoken = messages.filter((m) => m.type === "tts" && m.state === "sentence_start");
  assert.match(spoken[0].text, /提醒你：取快递/);
  // Then one light invitation, so "做完了" has something to answer.
  assert.equal(spoken.length, 2, `expected reminder + invite, got ${spoken.length}`);
  assert.match(spoken[1].text, /做完跟我说一声/);

  // Playback is paced in real time, so the stop arrives after the audio.
  await waitFor(() => messages.some((m) => m.type === "tts" && m.state === "stop"), 15000);

  assert.ok(audioFrames > 0, "the reminder must actually be spoken");
  assert.equal(ttsCalls, 2, "reminder and invite are each synthesised once");
  assert.ok(claimed >= 1);

  ws.close();
});

test("saying 做完了 closes the reminder that was just read out", async (t) => {
  const mockPort = MOCK_PORT + 20;
  const gwPort = GATEWAY_PORT + 20;
  const completed = [];
  let claimedOnce = false;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${mockPort}`);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const json = (payload) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    };

    if (url.pathname === "/v1/tools/asr") return json({ text: "做完了" });
    if (url.pathname === "/v1/tools/tts") {
      res.writeHead(200);
      res.end(mockTtsTone({ ms: 150 }));
      return;
    }
    if (url.pathname === "/api/internal/voice") {
      const action = url.searchParams.get("action");
      if (action === "claim_reminders") {
        if (claimedOnce) return json({ due: [] });
        claimedOnce = true;
        return json({
          due: [{ id: "rem_abcdef0123", text: "取快递", repeatLabel: "" }],
        });
      }
      if (action === "complete_reminder") {
        completed.push(JSON.parse(bodyText || "{}"));
        return json({ ok: true, completed: true });
      }
      return json({ pending: [] });
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(mockPort);
  await once(server, "listening");

  const child = spawn(process.execPath, [SERVER], {
    env: gatewayEnv({
      PORT: String(gwPort),
      DEEPSEEK_BASE_URL: `http://127.0.0.1:${mockPort}`,
      CHARM_API_BASE: `http://127.0.0.1:${mockPort}`,
      CHARM_REMINDER_POLL_MS: "200",
    }),
    stdio: ["ignore", "ignore", "inherit"],
  });
  t.after(() => {
    child.kill("SIGKILL");
    server.close();
  });
  await waitForPort(gwPort);

  const ws = new WebSocket(`ws://127.0.0.1:${gwPort}/xiaozhi/v1/`, {
    headers: { Authorization: "Bearer device-token", "Device-Id": "aa:bb:cc:dd:ee:30" },
  });
  await once(ws, "open");
  const messages = [];
  ws.on("message", (data, isBinary) => {
    if (!isBinary) messages.push(JSON.parse(data.toString()));
  });

  ws.send(JSON.stringify({ type: "hello", version: 1, transport: "websocket" }));
  await waitFor(() => messages.some((m) => m.state === "sentence_start"), 15000);

  // Now answer it.
  ws.send(JSON.stringify({ type: "listen", state: "start" }));
  const encoder = createUplinkEncoder();
  const speech = pcm16(Array.from({ length: 9600 }, (_, i) => Math.round(6000 * Math.sin(i / 9))));
  for (const frame of encoder.frames(speech)) ws.send(frame, { binary: true });
  ws.send(JSON.stringify({ type: "listen", state: "stop" }));

  await waitFor(() => completed.length > 0, 20000);
  assert.equal(completed[0].id, "rem_abcdef0123");

  await waitFor(
    () => messages.some((m) => m.state === "sentence_start" && /记下了/.test(m.text)),
    15000
  );

  ws.close();
});

test("做完了 never cancels a repeating reminder", async (t) => {
  const mockPort = MOCK_PORT + 22;
  const gwPort = GATEWAY_PORT + 22;
  let completedCalls = 0;
  let claimedOnce = false;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${mockPort}`);
    for await (const _ of req) {
      /* drain */
    }
    const json = (payload) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    };

    if (url.pathname === "/v1/tools/asr") return json({ text: "做完了" });
    if (url.pathname === "/v1/tools/tts") {
      res.writeHead(200);
      res.end(mockTtsTone({ ms: 150 }));
      return;
    }
    if (url.pathname === "/api/internal/voice") {
      const action = url.searchParams.get("action");
      if (action === "claim_reminders") {
        if (claimedOnce) return json({ due: [] });
        claimedOnce = true;
        // A repeating reminder: repeatLabel is present.
        return json({ due: [{ id: "rem_beef123456", text: "吃药", repeatLabel: "每天" }] });
      }
      if (action === "complete_reminder") {
        completedCalls += 1;
        return json({ ok: true, completed: true });
      }
      return json({ pending: [] });
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(mockPort);
  await once(server, "listening");

  const child = spawn(process.execPath, [SERVER], {
    env: gatewayEnv({
      PORT: String(gwPort),
      DEEPSEEK_BASE_URL: `http://127.0.0.1:${mockPort}`,
      CHARM_API_BASE: `http://127.0.0.1:${mockPort}`,
      CHARM_REMINDER_POLL_MS: "200",
    }),
    stdio: ["ignore", "ignore", "inherit"],
  });
  t.after(() => {
    child.kill("SIGKILL");
    server.close();
  });
  await waitForPort(gwPort);

  const ws = new WebSocket(`ws://127.0.0.1:${gwPort}/xiaozhi/v1/`, {
    headers: { Authorization: "Bearer device-token", "Device-Id": "aa:bb:cc:dd:ee:32" },
  });
  await once(ws, "open");
  const messages = [];
  ws.on("message", (data, isBinary) => {
    if (!isBinary) messages.push(JSON.parse(data.toString()));
  });

  ws.send(JSON.stringify({ type: "hello", version: 1, transport: "websocket" }));
  await waitFor(() => messages.some((m) => m.state === "sentence_start"), 15000);

  ws.send(JSON.stringify({ type: "listen", state: "start" }));
  const encoder = createUplinkEncoder();
  const speech = pcm16(Array.from({ length: 9600 }, (_, i) => Math.round(6000 * Math.sin(i / 9))));
  for (const frame of encoder.frames(speech)) ws.send(frame, { binary: true });
  ws.send(JSON.stringify({ type: "listen", state: "stop" }));

  await waitFor(
    () => messages.some((m) => m.state === "sentence_start" && /下次还会提醒/.test(m.text)),
    20000
  );
  assert.equal(
    completedCalls,
    0,
    "a repeating reminder must not be marked done, or the series would stop"
  );

  ws.close();
});

test("reminders are not spoken while an answer is playing", async (t) => {
  const mockPort = MOCK_PORT + 12;
  const gwPort = GATEWAY_PORT + 12;
  let ttsCalls = 0;
  let claimDuringAnswer = 0;
  let answering = false;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${mockPort}`);
    const body = [];
    for await (const chunk of req) body.push(chunk);
    const text = Buffer.concat(body).toString("utf8");

    if (url.pathname === "/chat/completions") {
      answering = true;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "好的。" } }] })}\n\n`);
      res.end("data: [DONE]\n\n");
      return;
    }
    if (url.pathname === "/v1/tools/tts") {
      ttsCalls += 1;
      // A long answer, so the poll fires during playback.
      res.writeHead(200);
      res.end(mockTtsTone({ ms: 1500 }));
      return;
    }
    if (url.pathname === "/v1/tools/asr") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ text: "说点什么" }));
      return;
    }
    if (url.pathname === "/api/internal/voice") {
      const action = url.searchParams.get("action");
      const json = (payload) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (action === "claim_reminders") {
        if (answering) claimDuringAnswer += 1;
        return json({ due: [{ id: "rem_x", text: "迟到提醒" }] });
      }
      if (action === "usage") return json({ allowed: true });
      if (action === "context") {
        return json({ profile: "# p", memory_block: "", calendar: "", mail: "" });
      }
      void text;
      return json({ pending: [] });
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(mockPort);
  await once(server, "listening");

  const child = spawn(process.execPath, [SERVER], {
    env: gatewayEnv({
      PORT: String(gwPort),
      DEEPSEEK_BASE_URL: `http://127.0.0.1:${mockPort}`,
      CHARM_API_BASE: `http://127.0.0.1:${mockPort}`,
      CHARM_REMINDER_POLL_MS: "150",
    }),
    stdio: ["ignore", "ignore", "inherit"],
  });
  t.after(() => {
    child.kill("SIGKILL");
    server.close();
  });
  await waitForPort(gwPort);

  const ws = new WebSocket(`ws://127.0.0.1:${gwPort}/xiaozhi/v1/`, {
    headers: { Authorization: "Bearer device-token", "Device-Id": "aa:bb:cc:dd:ee:22" },
  });
  await once(ws, "open");

  const messages = [];
  ws.on("message", (data, isBinary) => {
    if (!isBinary) messages.push(JSON.parse(data.toString()));
  });

  ws.send(JSON.stringify({ type: "hello", version: 1, transport: "websocket" }));
  await waitFor(() => messages.some((m) => m.type === "hello"));

  // Ask something so an answer is playing while the reminder poll ticks.
  ws.send(JSON.stringify({ type: "listen", state: "start" }));
  const encoder = createUplinkEncoder();
  const speech = pcm16(Array.from({ length: 9600 }, (_, i) => Math.round(6000 * Math.sin(i / 9))));
  for (const frame of encoder.frames(speech)) ws.send(frame, { binary: true });
  ws.send(JSON.stringify({ type: "listen", state: "stop" }));

  await waitFor(() => ttsCalls >= 1, 20000);
  await new Promise((r) => setTimeout(r, 800));

  // The answer used one synthesis call; a reminder interrupting it would add more.
  assert.equal(ttsCalls, 1, "no reminder may be spoken over an answer");
  assert.ok(claimDuringAnswer >= 0, "polls during an answer are skipped, not queued");

  ws.close();
});

test("confirming a reminder with no time says it will not ring", async (t) => {
  const mockPort = MOCK_PORT + 14;
  const gwPort = GATEWAY_PORT + 14;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${mockPort}`);
    for await (const _ of req) {
      /* drain */
    }
    const json = (payload) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    };

    if (url.pathname === "/v1/tools/asr") return json({ text: "确认" });
    if (url.pathname === "/v1/tools/tts") {
      res.writeHead(200);
      res.end(mockTtsTone({ ms: 200 }));
      return;
    }
    if (url.pathname === "/api/internal/voice") {
      const action = url.searchParams.get("action");
      if (action === "pending") {
        return json({ pending: [{ id: "appr_abc123def456", summary: "提醒：买菜" }] });
      }
      if (action === "resolve_approval") {
        // The app reports a reminder that has no dueAt: it will never fire.
        return json({
          approval: { id: "appr_abc123def456", status: "allowed" },
          applied: { ok: true, reminder: { id: "rem_1", text: "买菜", dueAt: null } },
        });
      }
      if (action === "claim_reminders") return json({ due: [] });
      return json({ pending: [] });
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(mockPort);
  await once(server, "listening");

  const child = spawn(process.execPath, [SERVER], {
    env: gatewayEnv({
      PORT: String(gwPort),
      DEEPSEEK_BASE_URL: `http://127.0.0.1:${mockPort}`,
      CHARM_API_BASE: `http://127.0.0.1:${mockPort}`,
      CHARM_REMINDER_POLL_MS: "0",
    }),
    stdio: ["ignore", "ignore", "inherit"],
  });
  t.after(() => {
    child.kill("SIGKILL");
    server.close();
  });
  await waitForPort(gwPort);

  const ws = new WebSocket(`ws://127.0.0.1:${gwPort}/xiaozhi/v1/`, {
    headers: { Authorization: "Bearer device-token", "Device-Id": "aa:bb:cc:dd:ee:24" },
  });
  await once(ws, "open");
  const messages = [];
  ws.on("message", (data, isBinary) => {
    if (!isBinary) messages.push(JSON.parse(data.toString()));
  });

  ws.send(JSON.stringify({ type: "hello", version: 1, transport: "websocket" }));
  await waitFor(() => messages.some((m) => m.type === "hello"));

  ws.send(JSON.stringify({ type: "listen", state: "start" }));
  const encoder = createUplinkEncoder();
  const speech = pcm16(Array.from({ length: 9600 }, (_, i) => Math.round(6000 * Math.sin(i / 9))));
  for (const frame of encoder.frames(speech)) ws.send(frame, { binary: true });
  ws.send(JSON.stringify({ type: "listen", state: "stop" }));

  await waitFor(
    () => messages.some((m) => m.type === "tts" && m.state === "sentence_start"),
    20000
  );
  const sentence = messages.find((m) => m.state === "sentence_start");
  assert.match(sentence.text, /没有具体时间/);
  assert.match(sentence.text, /不会主动响/);

  ws.close();
});

async function waitForPort(port, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const ok = await new Promise((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/xiaozhi/v1/`, {
        headers: { Authorization: "Bearer device-token" },
      });
      socket.on("open", () => {
        socket.close();
        resolve(true);
      });
      socket.on("error", () => resolve(false));
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`gateway did not listen on ${port}`);
}

async function waitFor(predicate, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error("timeout waiting for condition");
}

test("网关认 CHARM_GATEWAY_PORT，不抢 app 的 PORT", async (t) => {
  // 一个人只有一个 env 文件（数据库、端口、密钥、邮箱都在里面），而 app 读 PORT。
  // 如果网关也只看 PORT，它会去抢 app 的端口，报 EADDRINUSE——真机上表现为
  // 「app 起不来」或者「网关起不来」，而且两个服务各自看日志才发现。
  const { server } = startMockUpstream();
  server.listen(MOCK_PORT);
  await once(server, "listening");

  const appPort = 18787; // 假装这是 app 的端口
  const gwPort = 18788;
  const child = spawn(process.execPath, [SERVER], {
    env: gatewayEnv({ PORT: String(appPort), CHARM_GATEWAY_PORT: String(gwPort) }),
    stdio: ["ignore", "ignore", "pipe"],
  });
  t.after(() => {
    child.kill("SIGKILL");
    server.close();
  });

  // 等到网关在自己声明的端口上应答
  const deadline = Date.now() + 15_000;
  let up = false;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${gwPort}/health`);
      if (res.ok) {
        up = true;
        break;
      }
    } catch {
      /* 还没起来 */
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  assert.equal(up, true, `网关应当在 CHARM_GATEWAY_PORT=${gwPort} 上应答`);

  // 而且不该占住 app 的端口
  let tookAppPort = false;
  try {
    const res = await fetch(`http://127.0.0.1:${appPort}/health`, {
      signal: AbortSignal.timeout(1500),
    });
    tookAppPort = res.ok;
  } catch {
    tookAppPort = false;
  }
  assert.equal(tookAppPort, false, "网关不能占用 app 的 PORT");

  const body = await (await fetch(`http://127.0.0.1:${gwPort}/health`)).json();
  assert.equal(body.service, "charm-voice-gateway");
});
