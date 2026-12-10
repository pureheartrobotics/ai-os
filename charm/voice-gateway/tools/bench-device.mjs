#!/usr/bin/env node
/**
 * One-command bench: mock DeepSeek + mock Charm API + real gateway + device sim.
 *
 * The point is that the board's side of the protocol can be exercised without
 * a DeepSeek key or a published app. If this passes, the only remaining unknowns
 * on a real M1 are electrical.
 */
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { sayOnce, tonePcm } from "./device-sim.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(here, "..", "src", "server.mjs");
const MOCK_PORT = 18891;
const GATEWAY_PORT = 18890;
const TOKEN = "bench-paired-token";

function pcm16(samples) {
  const buf = Buffer.alloc(samples.length * 2);
  samples.forEach((s, i) => buf.writeInt16LE(s, i * 2));
  return buf;
}

function startMock() {
  return createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${MOCK_PORT}`);

    if (url.pathname === "/chat/completions") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const chunk of ["好的，", "我帮你记一下。", "周五晚上六点。"]) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunk } }] })}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    if (url.pathname === "/v1/tools/tts") {
      for await (const _ of req) void _;
      const pcm = pcm16(Array.from({ length: 4800 }, (_, i) => Math.round(3000 * Math.sin(i / 15))));
      res.writeHead(200, { "Content-Type": "audio/pcm" });
      res.end(pcm);
      return;
    }
    if (url.pathname === "/v1/tools/asr") {
      for await (const _ of req) void _;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ text: "帮我记一下周五订四人桌" }));
      return;
    }
    if (url.pathname === "/api/internal/voice") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const action = url.searchParams.get("action");
      const json = (payload) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (action === "device_auth") {
        const parsed = JSON.parse(body || "{}");
        if (parsed.token === TOKEN) {
          return json({ user_key: "prod_bench", device_id: "dev_bench000001", name: "bench" });
        }
        res.writeHead(401, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ detail: "unknown device" }));
      }
      if (action === "context") return json({ profile: "# P", memory: "# M" });
      if (action === "usage") return json({ allowed: true });
      if (action === "actions") return json({ pending_approvals: [] });
      if (action === "pending") return json({ pending: [] });
      res.writeHead(404);
      return res.end("{}");
    }
    res.writeHead(404);
    res.end();
  });
}

async function waitForPort(port, ms = 8000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`port ${port} never became ready`);
}

const mock = startMock();
mock.listen(MOCK_PORT);
await once(mock, "listening");

const gateway = spawn(process.execPath, [SERVER], {
  env: {
    ...process.env,
    PORT: String(GATEWAY_PORT),
    DEEPSEEK_API_KEY: "sk-bench-0123456789abcdef",
    DEEPSEEK_BASE_URL: `http://127.0.0.1:${MOCK_PORT}`,
    CHARM_API_BASE: `http://127.0.0.1:${MOCK_PORT}`,
    CHARM_INTERNAL_TOKEN: "internal-bench-0123456789",
    CHARM_REMINDER_POLL_MS: "0",
    CHARM_VOICE_LOG: "1",
  },
  stdio: ["ignore", "inherit", "inherit"],
});

function cleanup(code) {
  gateway.kill("SIGKILL");
  mock.close();
  process.exit(code);
}

try {
  await waitForPort(GATEWAY_PORT);

  const ws = new WebSocket(`ws://127.0.0.1:${GATEWAY_PORT}/xiaozhi/v1/`, {
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Protocol-Version": "1",
      "Device-Id": "aa:bb:cc:dd:ee:99",
      "Client-Id": "11111111-2222-3333-4444-555555555599",
    },
  });
  await once(ws, "open");

  const transport = {
    send: (value) => ws.send(value),
    onMessage: (cb) =>
      ws.on("message", (data, isBinary) =>
        cb(isBinary ? Buffer.from(data) : JSON.parse(data.toString()))
      ),
  };

  const result = await sayOnce(transport, { pcm: tonePcm({ ms: 900 }) });

  console.log("\n=== 设备模拟结果 ===");
  console.log("识别     :", result.stt?.text || "(无)");
  console.log("逐句回复 :", result.sentences);
  console.log("音频帧   :", `${result.audio_frames} 帧 Opus`);

  const ok = result.sentences.length >= 2 && result.audio_frames > 0 && result.stt?.text;
  ws.close();
  console.log(ok ? "\n结果：通过" : "\n结果：失败");
  cleanup(ok ? 0 : 1);
} catch (e) {
  console.error("bench failed:", e.message);
  cleanup(1);
}
