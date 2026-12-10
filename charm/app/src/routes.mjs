/**
 * The route table, shared by the local preview server and the long-running one.
 *
 * It lives here rather than inside a server file because both servers must route
 * identically: a route that works locally but 404s in production is the kind of
 * bug that only shows up after a deploy.
 */
import health from "../api/health.js";
import me from "../api/me/index.js";
import chat from "../api/me/chat.js";
import voice from "../api/me/voice.js";
import memory from "../api/me/memory.js";
import approvals from "../api/me/approvals/index.js";
import approvalId from "../api/me/approvals/[id].js";
import tts from "../api/me/tts.js";
import calendar from "../api/me/calendar/index.js";
import calendarFeed from "../api/me/calendar/feed.js";
import mail from "../api/me/mail.js";
import auditTrail from "../api/me/audit.js";
import grants from "../api/me/grants.js";
import internalVoice from "../api/internal/voice.js";
import pair from "../api/pair/index.js";
import devices from "../api/me/devices/index.js";
import announcements from "../api/me/reminders/announcements.js";

/**
 * Return the handler for a request, or null when nothing matches.
 *
 * Matched on method as well as path: a wrong method should fall through to the
 * static handler's 404 for JSON paths, not run a handler that ignores methods.
 */
export function match(method, pathname) {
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
  if (
    ["GET", "POST"].includes(method) &&
    (pathname === "/v1/me/reminders/announcements" ||
      pathname === "/api/me/reminders/announcements")
  ) {
    return announcements;
  }
  if (method === "POST" && (pathname === "/v1/pair" || pathname === "/api/pair")) {
    return pair;
  }
  if (pathname === "/api/internal/voice") {
    return internalVoice;
  }
  return null;
}

/** True when a path is part of the API, so a static miss must be JSON, not HTML. */
export function isApiPath(pathname) {
  return pathname.startsWith("/api/") || pathname.startsWith("/v1/");
}
