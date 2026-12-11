/**
 * Local preview server for Grok Build / npm start.
 * Not the publish entrypoint — Vercel serves public/ + api/.
 *
 * The route table lives in src/routes.mjs so this server and the long-running one
 * cannot drift apart.
 */
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isApiPath, match } from "./src/routes.mjs";
import { withRequestContext } from "./lib/tenant-context.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, "public");
const PORT = Number(process.env.PORT || 8787);

/**
 * The local preview is the one place the invented viewer is allowed, so opening
 * http://127.0.0.1:8787/ works without a Cursor sign-in.
 *
 * Explicit here rather than implicit in the identity helper: the long-running
 * server must NOT get this, or a public deployment would accept anonymous
 * callers as that viewer.
 */
process.env.CHARM_ALLOW_SIMULATED_IDENTITY ??= "1";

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
    if (isApiPath(pathname)) {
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
      // 同 server.mjs：上下文必须在请求边界建，身份才能传播到调用方。
      await withRequestContext(() => handler(req, res));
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
