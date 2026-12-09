import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const DATABASE_URL = (process.env.DATABASE_URL || "").trim();

// Cache on globalThis: serverless/dev hosts may evaluate this module more than once.
const cache = globalThis;

const SCHEMA = `
create table if not exists charm_profile (
  user_key text primary key,
  profile text not null default '',
  memory text not null default '',
  updated_at timestamptz not null default now()
);
create table if not exists charm_notes (
  id bigserial primary key,
  user_key text not null,
  title text not null,
  body text not null,
  created_at timestamptz not null default now()
);
create index if not exists charm_notes_user on charm_notes (user_key, created_at desc);
create table if not exists charm_reminders (
  id text primary key,
  user_key text not null,
  text text not null,
  when_text text not null default '',
  due_at timestamptz,
  notified_at timestamptz,
  repeat_rule jsonb,
  done boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists charm_reminders_user on charm_reminders (user_key, created_at desc);
create table if not exists charm_approvals (
  id text primary key,
  user_key text not null,
  connector text not null,
  action text not null,
  payload jsonb not null default '{}'::jsonb,
  summary text not null default '',
  status text not null default 'pending',
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);
create index if not exists charm_approvals_user on charm_approvals (user_key, status, created_at desc);
create table if not exists charm_usage (
  user_key text primary key,
  window_start timestamptz not null default now(),
  turns int not null default 0,
  writes int not null default 0
);
create table if not exists charm_calendar_feed (
  user_key text primary key,
  url text not null,
  cached_ics text,
  fetched_at timestamptz,
  last_error text,
  updated_at timestamptz not null default now()
);
create table if not exists charm_calendar_events (
  id text primary key,
  user_key text not null,
  summary text not null,
  location text not null default '',
  starts_at timestamptz not null,
  ends_at timestamptz,
  all_day boolean not null default false,
  source text not null default 'local',
  created_at timestamptz not null default now()
);
create index if not exists charm_calendar_events_user on charm_calendar_events (user_key, starts_at);
create table if not exists charm_mail_owner (
  user_key text primary key,
  email text not null,
  created_at timestamptz not null default now()
);
`;

/**
 * Additive migrations for databases created before a column existed.
 * Kept separate from SCHEMA so an existing table picks them up safely: every
 * statement is idempotent and no column is ever dropped or renamed.
 */
const MIGRATIONS = [
  "alter table charm_reminders add column if not exists due_at timestamptz",
  "alter table charm_reminders add column if not exists notified_at timestamptz",
  "alter table charm_reminders add column if not exists repeat_rule jsonb",
  `create index if not exists charm_reminders_due
     on charm_reminders (due_at) where due_at is not null and notified_at is null`,
];

async function applyMigrations(run) {
  for (const statement of MIGRATIONS) {
    await run(statement);
  }
}

async function startPostgres(url) {
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({
    connectionString: url,
    max: 3,
    idleTimeoutMillis: 10_000,
  });
  await pool.query(SCHEMA);
  await applyMigrations((text) => pool.query(text));
  return {
    async query(text, params = []) {
      const res = await pool.query(text, params);
      return res.rows;
    },
  };
}

async function startLocal() {
  const { PGlite } = await import("@electric-sql/pglite");
  // CHARM_PGLITE_DIR lets tests and throwaway runs use their own database
  // instead of sharing the developer's.
  const override = (process.env.CHARM_PGLITE_DIR || "").trim();
  const dir = override || path.join(here, "..", ".pglite");
  const db = override || existsSync(dir) || process.env.NODE_ENV !== "production"
    ? new PGlite(dir)
    : new PGlite();
  await db.exec(SCHEMA);
  await applyMigrations((text) => db.exec(text));
  return {
    async query(text, params = []) {
      const res = await db.query(text, params);
      return res.rows;
    },
  };
}

async function getDb() {
  if (!cache.__charmDb) {
    cache.__charmDb = DATABASE_URL ? startPostgres(DATABASE_URL) : startLocal();
    cache.__charmDb.catch(() => {
      cache.__charmDb = undefined;
    });
  }
  return cache.__charmDb;
}

export async function sql(text, params = []) {
  const db = await getDb();
  return db.query(text, params);
}
