import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const dir = await mkdtemp(path.join(tmpdir(), "charm-cal-limit-"));
process.env.CHARM_PGLITE_DIR = dir;

const { sql } = await import("../lib/db.mjs");
const {
  addLocalEvent,
  countLocalEvents,
  MAX_LOCAL_EVENTS,
} = await import("../lib/calendar-store.mjs");

const KEY = "prod_cal_limit_user";

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("local calendar rows are capped per user", async () => {
  await sql("delete from charm_calendar_events where user_key = $1", [KEY]);
  assert.equal(await countLocalEvents(KEY), 0);

  // Pad with a bulk insert so the suite does not spend seconds on 200 round trips.
  const pad = MAX_LOCAL_EVENTS - 1;
  for (let i = 0; i < pad; i++) {
    await sql(
      `insert into charm_calendar_events (id, user_key, summary, location, starts_at, ends_at, all_day, source)
       values ($1, $2, $3, '', $4, null, false, 'local')`,
      [
        `evt_pad_${i}`,
        KEY,
        `pad-${i}`,
        new Date(Date.UTC(2027, 0, 1, 0, 0, i)).toISOString(),
      ]
    );
  }
  assert.equal(await countLocalEvents(KEY), pad);

  await addLocalEvent(KEY, {
    summary: "last-slot",
    startsAt: "2027-06-01T00:00:00.000Z",
  });
  assert.equal(await countLocalEvents(KEY), MAX_LOCAL_EVENTS);

  await assert.rejects(
    () =>
      addLocalEvent(KEY, {
        summary: "one-too-many",
        startsAt: "2027-06-02T00:00:00.000Z",
      }),
    (err) => err?.status === 409
  );
});
