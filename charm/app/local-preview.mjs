/**
 * Local preview server for Grok Build / npm start.
 * Not the publish entrypoint — Vercel serves public/ + api/.
 */
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import health from "./api/health.js";
import me from "./api/me/index.js";
import chat from "./api/me/chat.js";
import voice from "./api/me/voice.js";
import memory from "./api/me/memory.js";
import approvals from "./api/me/approvals/index.js";
import approvalId from "./api/me/approvals/[id].js";
import tts from "./api/me/tts.js";
import calendar from "./api/me/calendar/index.js";
import calendarFeed from "./api/me/calendar/feed.js";
import mail from "./api/me/mail.js";
import auditTrail from "./api/me/audit.js";
import grants from "./api/me/grants.js";
import internalVoice from "./api/internal/voice.js";
import pair from "./api/pair/index.js";
import devices from "./api/me/devices/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, "public");
const PORT = Number(process.env.PORT || 8787);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
};

function match(method, pathname) {
  if (method === "GET" && (pathname === "/health" || pathname === "/api/health")) {
    return health;
  }
  if (method === "GET" && (pathname === "/v1/me" || pathname === "/api/me")) {
    return me;
  }
  if (method === "POST" && (pathname === "/v1/me/chat" || pathname === "/api/me/chat")) {
    return chat;
  }
  if (method === "POST" && (pathname === "/v1/me/voice" || pathname === "/api/me/voice")) {
    return voice;
  }
  if (method === "POST" && (pathname === "/v1/me/tts" || pathname === "/api/me/tts")) {
    return tts;
  }
  if (
    (method === "GET" || method === "PUT") &&
    (pathname === "/v1/me/memory" || pathname === "/api/me/memory")
  ) {
    return memory;
  }
  if (
    method === "GET" &&
    (pathname === "/v1/me/approvals" || pathname === "/api/me/approvals")
  ) {
    return approvals;
  }
  const appr = pathname.match(/^\/(?:v1|api)\/me\/approvals\/([^/]+)$/);
  if (method === "POST" && appr) {
    return (req, res) => {
      req.query = { ...(req.query || {}), id: decodeURIComponent(appr[1]) };
      return approvalId(req, res);
    };
  }
  if (
    (method === "GET" || method === "POST") &&
    (pathname === "/v1/me/calendar" || pathname === "/api/me/calendar")
  ) {
    return calendar;
  }
  if (
    ["GET", "PUT", "POST", "DELETE"].includes(method) &&
    (pathname === "/v1/me/calendar/feed" || pathname === "/api/me/calendar/feed")
  ) {
    return calendarFeed;
  }
  if (
    ["GET", "DELETE"].includes(method) &&
    (pathname === "/v1/me/mail" || pathname === "/api/me/mail")
  ) {
    return mail;
  }
  if (
    method === "GET" &&
    (pathname === "/v1/me/audit" || pathname === "/api/me/audit")
  ) {
    return auditTrail;
  }
  if (
    ["GET", "POST", "DELETE"].includes(method) &&
    (pathname === "/v1/me/grants" || pathname === "/api/me/grants")
  ) {
    return grants;
  }
  if (
    ["GET", "POST", "DELETE"].includes(method) &&
    (pathname === "/v1/me/devices" || pathname === "/api/me/devices")
  ) {
    return devices;
  }
  if (method === "POST" && (pathname === "/v1/pair" || pathname === "/api/pair")) {
    return pair;
  }
  if (pathname === "/api/internal/voice") {
    return internalVoice;
  }
  return null;
}

async function serveStatic(req, res, pathname) {
  let filePath = path.join(PUBLIC, pathname === "/" ? "index.html" : pathname);
  if (!filePath.startsWith(PUBLIC)) {
    res.writeHead(403);
    res.end("forbidden");
    return;
  }
  try {
    const st = await stat(filePath);
    if (st.isDirectory()) filePath = path.join(filePath, "index.html");
    const data = await readFile(filePath);
    const ext = path.extname(filePath);
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
    res.end(data);
  } catch {
    if (pathname.startsWith("/api/") || pathname.startsWith("/v1/")) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ detail: "not found" }));
      return;
    }
    try {
      const data = await readFile(path.join(PUBLIC, "index.html"));
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end("not found");
    }
  }
}

createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);
    const handler = match(req.method || "GET", url.pathname);
    if (handler) {
      // Attach url for handlers that parse query
      req.url = url.pathname + url.search;
      await handler(req, res);
      return;
    }
    await serveStatic(req, res, url.pathname);
  } catch (e) {
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json" });
    }
    res.end(JSON.stringify({ detail: String(e.message || e) }));
  }
}).listen(PORT, "127.0.0.1", () => {
  console.log(`Charm local preview http://127.0.0.1:${PORT}/`);
});
