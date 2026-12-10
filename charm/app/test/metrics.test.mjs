/**
 * Metrics: what has to be true.
 *
 * The real risk with a metrics module is not arithmetic — it is that someone
 * later adds "user" or "text" to a counter, and a harmless-looking line in the
 * log becomes a privacy leak. So the tests check the shape as much as the sums.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DURATION_BUCKETS,
  formatMetricsLine,
  metricsSnapshot,
  recordDeviceAuth,
  recordModelCall,
  recordRemindersQueued,
  recordTurn,
  resetMetrics,
  startMetricsLogging,
} from "../lib/metrics.mjs";

test("a fresh snapshot is all zeros and carries a stable shape", () => {
  resetMetrics();
  const snapshot = metricsSnapshot();
  assert.deepEqual(snapshot.turns, { ok: 0, error: 0, timeout: 0, quota: 0 });
  assert.deepEqual(snapshot.model_calls.chat, { ok: 0, error: 0 });
  assert.deepEqual(snapshot.model_calls.asr, { ok: 0, error: 0 });
  assert.deepEqual(snapshot.model_calls.tts, { ok: 0, error: 0 });
  assert.equal(snapshot.reminders_queued, 0);
  assert.deepEqual(snapshot.device_auth, { ok: 0, rejected: 0 });
  assert.ok(typeof snapshot.since === "string");
  assert.ok(Number.isInteger(snapshot.uptime_s));
});

test("turns are counted by outcome and by duration bucket", () => {
  resetMetrics();
  recordTurn("ok", 120);
  recordTurn("ok", 900);
  recordTurn("quota", 40);
  recordTurn("timeout", 25_000);
  recordTurn("error", 300);

  const snapshot = metricsSnapshot();
  assert.deepEqual(snapshot.turns, { ok: 2, error: 1, timeout: 1, quota: 1 });

  // 120 and 40 fall under the first boundary; 300, 900 under the next two.
  assert.equal(snapshot.turn_duration["0-250ms"], 2);
  assert.equal(snapshot.turn_duration["250-500ms"], 1);
  assert.equal(snapshot.turn_duration["500-1000ms"], 1);
  const largest = DURATION_BUCKETS[DURATION_BUCKETS.length - 1];
  // 25s is inside the last boundary, so it lands in that bucket, not the overflow.
  assert.equal(snapshot.turn_duration["10000-30000ms"], 1);
  assert.equal(snapshot.turn_duration[`>${largest}ms`], 0);
});

test("a turn slower than every boundary lands in the overflow bucket", () => {
  resetMetrics();
  recordTurn("ok", 45_000);
  const largest = DURATION_BUCKETS[DURATION_BUCKETS.length - 1];
  assert.equal(metricsSnapshot().turn_duration[`>${largest}ms`], 1);
});


test("an unknown outcome is counted as an error rather than silently dropped", () => {
  resetMetrics();
  recordTurn("something-made-up", 10);
  assert.equal(metricsSnapshot().turns.error, 1, "a typo must not lose the count");
});

test("a missing duration still counts the turn", () => {
  resetMetrics();
  recordTurn("ok");
  const snapshot = metricsSnapshot();
  assert.equal(snapshot.turns.ok, 1);
  const total = Object.values(snapshot.turn_duration).reduce((a, b) => a + b, 0);
  assert.equal(total, 0, "no duration means no bucket, not a fake one");
});

test("model calls are counted per kind and per result", () => {
  resetMetrics();
  recordModelCall("chat", true);
  recordModelCall("chat", true);
  recordModelCall("chat", false);
  recordModelCall("asr", true);
  recordModelCall("tts", false);

  const snapshot = metricsSnapshot();
  assert.deepEqual(snapshot.model_calls.chat, { ok: 2, error: 1 });
  assert.deepEqual(snapshot.model_calls.asr, { ok: 1, error: 0 });
  assert.deepEqual(snapshot.model_calls.tts, { ok: 0, error: 1 });
});

test("an unknown model kind is ignored instead of inventing a counter", () => {
  resetMetrics();
  recordModelCall("video", true);
  const snapshot = metricsSnapshot();
  assert.deepEqual(Object.keys(snapshot.model_calls).sort(), ["asr", "chat", "tts"]);
});

test("reminders and device auth are counted", () => {
  resetMetrics();
  recordRemindersQueued(3);
  recordRemindersQueued(0);
  recordRemindersQueued(-5);
  recordDeviceAuth(true);
  recordDeviceAuth(false);
  recordDeviceAuth(false);

  const snapshot = metricsSnapshot();
  assert.equal(snapshot.reminders_queued, 3, "only positive counts accumulate");
  assert.deepEqual(snapshot.device_auth, { ok: 1, rejected: 2 });
});

test("the snapshot contains no user keys, text or identifiers", () => {
  resetMetrics();
  recordTurn("ok", 500);
  recordModelCall("chat", true);
  const json = JSON.stringify(metricsSnapshot());

  // Field names and numbers only. If someone later adds a label with a user key
  // or message text, this is the test that fails.
  assert.ok(!/prod_[a-z0-9]{8,}/.test(json), "no workspace keys");
  assert.ok(!/dev_[a-f0-9]{12}/.test(json), "no device ids");
  assert.ok(!/ann_[a-z0-9]{6,}/.test(json), "no announcement ids");
  assert.ok(!/rem_[a-f0-9]{10}/.test(json), "no reminder ids");
  assert.ok(!/sk-[A-Za-z0-9]/.test(json), "no API keys");
  assert.ok(!/[\u4e00-\u9fa5]/.test(json), "no user-written text");
});

test("one log line is valid JSON after the prefix", () => {
  resetMetrics();
  recordTurn("ok", 250);
  const line = formatMetricsLine();
  assert.ok(line.startsWith("metrics "));
  const parsed = JSON.parse(line.slice("metrics ".length));
  assert.equal(parsed.turns.ok, 1);
});

test("periodic logging can be started and stopped", async () => {
  resetMetrics();
  const lines = [];
  const stop = startMetricsLogging({ intervalMs: 10, log: (l) => lines.push(l) });
  await new Promise((r) => setTimeout(r, 45));
  stop();
  const afterStop = lines.length;
  await new Promise((r) => setTimeout(r, 30));

  assert.ok(afterStop >= 1, "at least one line should have been emitted");
  assert.equal(lines.length, afterStop, "no lines after stop()");
  assert.ok(lines.every((l) => l.startsWith("metrics ")));
});

test("a logger that throws does not stop the tick", async () => {
  resetMetrics();
  let calls = 0;
  const stop = startMetricsLogging({
    intervalMs: 10,
    log: () => {
      calls += 1;
      throw new Error("log file full");
    },
  });
  await new Promise((r) => setTimeout(r, 45));
  stop();
  assert.ok(calls >= 2, `the tick must survive a throwing logger, saw ${calls}`);
});

test("an interval of zero disables logging", async () => {
  const lines = [];
  const stop = startMetricsLogging({ intervalMs: 0, log: (l) => lines.push(l) });
  await new Promise((r) => setTimeout(r, 30));
  stop();
  assert.equal(lines.length, 0);
});
