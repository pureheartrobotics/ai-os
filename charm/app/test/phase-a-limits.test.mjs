/**
 * Daily spend limits and calendar feed fetch throttling.
 *
 * Both exist because each turn is a paid model call and each feed refresh is an
 * outbound HTTP request to a host someone else named. A rolling-minute window
 * alone bounds neither.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const dir = await mkdtemp(path.join(tmpdir(), "charm-phase-a-"));
process.env.CHARM_PGLITE_DIR = dir;
process.env.CHARM_MAX_DAILY_TURNS = "3";
process.env.CHARM_MAX_DAILY_WRITES = "3";

const { sql } = await import("../lib/db.mjs");
const { getUsage, takeTurn, takeWrite } = await import("../lib/agent.mjs");
const {
  FEED_MIN_FETCH_GAP_MS,
  getFeed,
  refreshFeedIfStale,
  setFeed,
} = await import("../lib/calendar-store.mjs");

const KEY = "prod_phase_a_user";

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("the day window refuses a turn once the daily budget is spent", async () => {
  await sql("delete from charm_usage where user_key = $1", [KEY]);

  assert.equal(await takeTurn(KEY), true);
  assert.equal(await takeTurn(KEY), true);
  assert.equal(await takeTurn(KEY), true);
  assert.equal(await takeTurn(KEY), false, "the fourth turn exceeds the cap");

  const usage = await getUsage(KEY);
  assert.equal(usage.turns_used, 3);
  assert.equal(usage.turns_limit, 3);
});

test("writes are counted separately from turns", async () => {
  await sql("delete from charm_usage where user_key = $1", [KEY]);

  assert.equal(await takeWrite(KEY), true);
  assert.equal(await takeTurn(KEY), true, "a write must not consume a turn");

  const usage = await getUsage(KEY);
  assert.equal(usage.writes_used, 1);
  assert.equal(usage.turns_used, 1);
});

test("a new day resets both counters without losing the row", async () => {
  await sql("delete from charm_usage where user_key = $1", [KEY]);
  await takeTurn(KEY);
  await takeWrite(KEY);

  // Pretend the last count happened yesterday.
  await sql(
    "update charm_usage set day_start = current_date - 1, day_turns = 99, day_writes = 99 where user_key = $1",
    [KEY]
  );

  assert.equal(await takeTurn(KEY), true, "a stale day must not block today");
  const usage = await getUsage(KEY);
  assert.equal(usage.turns_used, 1, "yesterday's count is not carried over");
  assert.equal(usage.writes_used, 0);
});

test("saving a feed does no network work and leaves it pending", async () => {
  await sql("delete from charm_calendar_feed where user_key = $1", [KEY]);
  const saved = await setFeed(KEY, "https://example.com/calendar.ics");
  assert.equal(saved.ok, true);

  const feed = await getFeed(KEY);
  assert.equal(feed.fetched_at, null, "saving must not fetch");
  assert.equal(feed.cached_ics, null);
});

test("a forced refresh is still throttled inside the minimum gap", async () => {
  await sql("delete from charm_calendar_feed where user_key = $1", [KEY]);
  await setFeed(KEY, "https://example.com/calendar.ics");
  // Mark it as just fetched, so the next forced refresh is inside the gap.
  await sql(
    "update charm_calendar_feed set fetched_at = now(), cached_ics = 'cached' where user_key = $1",
    [KEY]
  );

  const refreshed = await refreshFeedIfStale(KEY, { force: true });
  assert.equal(refreshed.ok, true);
  assert.equal(refreshed.throttled, true, "force must not bypass the floor");
  assert.equal(refreshed.ics, "cached");
  assert.ok(refreshed.retry_in_ms <= FEED_MIN_FETCH_GAP_MS);
});

test("past the gap, the floor no longer applies (cache path, no network)", async () => {
  await sql("delete from charm_calendar_feed where user_key = $1", [KEY]);
  await setFeed(KEY, "https://example.com/calendar.ics");
  await sql(
    "update charm_calendar_feed set fetched_at = now() - interval '5 minutes', cached_ics = 'cached' where user_key = $1",
    [KEY]
  );

  // Five minutes is past the 60s floor but inside the 10-minute TTL, so a normal
  // read is served from cache with no outbound request and no throttle flag.
  const refreshed = await refreshFeedIfStale(KEY);
  assert.equal(refreshed.ok, true);
  assert.equal(refreshed.cached, true);
  assert.equal(refreshed.throttled, undefined);
  assert.equal(refreshed.ics, "cached");
});
