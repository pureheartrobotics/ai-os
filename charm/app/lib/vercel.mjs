const PRIVATE = { "Cache-Control": "private, no-store" };

export function sendJson(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...PRIVATE,
    ...headers,
  });
  res.end(payload);
}

export async function readJsonBody(req, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const err = new Error("body too large");
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  return JSON.parse(raw);
}

export async function readRawBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const err = new Error("body too large");
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Minimal multipart file extractor for a single "file" field. */
export function extractMultipartFile(buffer, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || "");
  if (!m) return null;
  const boundary = m[1] || m[2];
  const parts = buffer.toString("binary").split(`--${boundary}`);
  for (const part of parts) {
    if (!part.includes("Content-Disposition") || part === "--\r\n" || part === "--") {
      continue;
    }
    const nameMatch = /name="([^"]+)"/.exec(part);
    const fileMatch = /filename="([^"]*)"/.exec(part);
    if (!nameMatch || nameMatch[1] !== "file") continue;
    const idx = part.indexOf("\r\n\r\n");
    if (idx < 0) continue;
    let body = part.slice(idx + 4);
    if (body.endsWith("\r\n")) body = body.slice(0, -2);
    return {
      filename: fileMatch?.[1] || "speech.wav",
      bytes: Buffer.from(body, "binary"),
    };
  }
  return null;
}
