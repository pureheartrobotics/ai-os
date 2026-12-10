/**
 * In-process counters for a self-hosted deployment.
 *
 * Design constraints, in order of importance:
 *
 *   1. **No user data.** Counters are global aggregates: counts and duration
 *      buckets. No user key, no message text, no email, no reminder text. A
 *      metrics line that lands in a log file must stay safe to read aloud.
 *   2. **Cheap.** Incrementing a number on every turn is free. Writing a row per
 *      request would double the database load to measure it, which is the wrong
 *      trade for a box that also serves the model calls.
 *   3. **Honest about scope.** These live in one process. With two instances you
 *      sum them; nothing here tries to be a distributed aggregator.
 *
 * Counters reset when the process restarts, so the emitted line is always
 * "since start" plus the wall clock — enough to compute rates, and no pretence
 * of being a time series database.
 */

/** Duration buckets in milliseconds: "how slow was it", not "what was p95". */
export const DURATION_BUCKETS = [250, 500, 1000, 2000, 5000, 10000, 30000];

function emptyCounters() {
  return {
    turns: { ok: 0, error: 0, timeout: 0, quota: 0 },
    model_calls: { chat: { ok: 0, error: 0 }, asr: { ok: 0, error: 0 }, tts: { ok: 0, error: 0 } },
    reminders_queued: 0,
    device_auth: { ok: 0, rejected: 0 },
    // One bucket per boundary plus a final overflow; indexed the same as
    // DURATION_BUCKETS with one extra slot at the end.
    turn_duration_ms: [...DURATION_BUCKETS, Infinity].map(() => 0),
  };
}

let counters = emptyCounters();
let startedAt = Date.now();

/** Reset everything. For tests, and for a process that wants to start a window. */
export function resetMetrics() {
  counters = emptyCounters();
  startedAt = Date.now();
}

const TURN_OUTCOMES = new Set(["ok", "error", "timeout", "quota"]);
const MODEL_KINDS = new Set(["chat", "asr", "tts"]);

/** Record one finished turn and how long it took. */
export function recordTurn(outcome, durationMs = null) {
  const key = TURN_OUTCOMES.has(outcome) ? outcome : "error";
  counters.turns[key] += 1;
  if (typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0) {
    const index = DURATION_BUCKETS.findIndex((bound) => durationMs < bound);
    counters.turn_duration_ms[index === -1 ? DURATION_BUCKETS.length : index] += 1;
  }
}

/** Record one outbound model call. `kind` is chat, asr or tts. */
export function recordModelCall(kind, ok) {
  if (!MODEL_KINDS.has(kind)) return;
  counters.model_calls[kind][ok ? "ok" : "error"] += 1;
}

/** Record that the scheduler queued announcements. */
export function recordRemindersQueued(n) {
  const count = Number(n);
  if (Number.isFinite(count) && count > 0) counters.reminders_queued += count;
}

/** Record a device token resolution attempt. */
export function recordDeviceAuth(ok) {
  counters.device_auth[ok ? "ok" : "rejected"] += 1;
}

/**
 * A snapshot for logging or for the metrics endpoint.
 *
 * Returned as a plain object with a fixed shape so a log consumer can rely on
 * the field names; nothing in here varies with who called.
 */
export function metricsSnapshot({ now = Date.now() } = {}) {
  return {
    since: new Date(startedAt).toISOString(),
    uptime_s: Math.round((now - startedAt) / 1000),
    turns: { ...counters.turns },
    model_calls: {
      chat: { ...counters.model_calls.chat },
      asr: { ...counters.model_calls.asr },
      tts: { ...counters.model_calls.tts },
    },
    reminders_queued: counters.reminders_queued,
    device_auth: { ...counters.device_auth },
    turn_duration: durationBuckets(),
  };
}

/** Readable duration histogram: "<500ms": 3, ... */
function durationBuckets() {
  const out = {};
  let lower = 0;
  for (let i = 0; i < DURATION_BUCKETS.length; i++) {
    out[`${lower}-${DURATION_BUCKETS[i]}ms`] = counters.turn_duration_ms[i];
    lower = DURATION_BUCKETS[i];
  }
  out[`>${lower}ms`] = counters.turn_duration_ms[DURATION_BUCKETS.length];
  return out;
}

/** One line, for a log file or journald. */
export function formatMetricsLine(snapshot = metricsSnapshot()) {
  return `metrics ${JSON.stringify(snapshot)}`;
}

/**
 * Start periodic emission; returns a stop function.
 *
 * Logging on an interval rather than per request keeps the log readable and the
 * write path free: with per-request lines, a busy minute buries the one line
 * that matters.
 */
export function startMetricsLogging({ intervalMs = 60_000, log = console.log } = {}) {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return () => {};
  const timer = setInterval(() => {
    try {
      log(formatMetricsLine());
    } catch {
      /* a logger that throws must not stop the tick */
    }
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
