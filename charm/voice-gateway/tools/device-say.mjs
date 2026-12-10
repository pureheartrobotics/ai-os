#!/usr/bin/env node
/**
 * Bench runner for the M1 device protocol.
 *
 * Usage:
 *   CHARM_DEVICE_TOKEN=<token> node tools/device-say.mjs ws://127.0.0.1:8790/xiaozhi/v1/
 *
 * It performs exactly the sequence the firmware will: hello, listen/start, paced
 * Opus frames, listen/stop, then print what came back. Use it to check a gateway
 * or a freshly flashed board's server side without touching a screen.
 */
import { WebSocket } from "ws";
import { sayOnce, tonePcm } from "./device-sim.mjs";

const url = process.argv[2] || process.env.CHARM_GATEWAY_URL || "ws://127.0.0.1:8790/xiaozhi/v1/";
const token = process.env.CHARM_DEVICE_TOKEN || "";
const reattach = process.env.CHARM_SIM_REALTIME === "1";

const ws = new WebSocket(url, {
  headers: {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    "Protocol-Version": "1",
    "Device-Id": process.env.CHARM_SIM_DEVICE_ID || "aa:bb:cc:dd:ee:01",
    "Client-Id": "11111111-2222-3333-4444-555555555555",
  },
});

ws.on("open", async () => {
  const transport = {
    send: (value) => ws.send(value),
    onMessage: (cb) =>
      ws.on("message", (data, isBinary) => cb(isBinary ? Buffer.from(data) : JSON.parse(data.toString()))),
  };

  try {
    const result = await sayOnce(transport, { pcm: tonePcm(), realtime: reattach });
    console.log("--- device heard ---");
    console.log("stt      :", result.stt?.text || "(none)");
    console.log("sentences:", result.sentences.length ? result.sentences : "(none)");
    console.log("audio    :", `${result.audio_frames} opus frames`);
    ws.close();
    process.exit(result.sentences.length ? 0 : 1);
  } catch (e) {
    console.error("failed:", e.message);
    ws.close();
    process.exit(1);
  }
});

ws.on("unexpected-response", (_req, res) => {
  console.error("rejected:", res.statusCode);
  process.exit(1);
});

ws.on("error", (e) => {
  console.error("socket error:", e.message);
  process.exit(1);
});
