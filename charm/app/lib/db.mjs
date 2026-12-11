import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { currentSpeaker } from "./tenant-context.mjs";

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
create table if not exists charm_messages (
  id bigserial primary key,
  user_key text not null,
  role text not null,
  content text not null,
  created_at timestamptz not null default now()
);
create index if not exists charm_messages_user
  on charm_messages (user_key, id desc);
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
  resolved_at timestamptz,
  session_id text
);
create index if not exists charm_approvals_user on charm_approvals (user_key, status, created_at desc);
create table if not exists charm_approval_grants (
  id text primary key,
  user_key text not null,
  connector text not null,
  action text not null,
  -- 'always' persists until revoked; 'session' expires with its window.
  scope text not null,
  session_id text,
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  revoked_at timestamptz
);
create index if not exists charm_approval_grants_lookup
  on charm_approval_grants (user_key, connector, action)
  where revoked_at is null;
create table if not exists charm_audit_log (
  id bigserial primary key,
  user_key text not null,
  at timestamptz not null default now(),
  -- proposed / allowed / denied / auto_allowed / applied / apply_failed /
  -- grant_created / grant_revoked / reminder_announced
  event text not null,
  connector text,
  action text,
  summary text,
  decision text,
  scope text,
  detail jsonb not null default '{}'::jsonb
);
create index if not exists charm_audit_log_user on charm_audit_log (user_key, at desc);
create index if not exists charm_audit_log_event on charm_audit_log (user_key, event, at desc);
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
create table if not exists charm_devices (
  id text primary key,
  user_key text not null,
  name text not null default '',
  token_hash text not null unique,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz,
  expires_at timestamptz,
  revoked_at timestamptz
);
create index if not exists charm_devices_user on charm_devices (user_key, created_at desc);
create table if not exists charm_pairing_codes (
  code_hash text primary key,
  user_key text not null,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);
create table if not exists charm_pairing_attempts (
  ip_hash text primary key,
  window_start timestamptz not null default now(),
  attempts int not null default 0
);
create table if not exists charm_reminder_outbox (
  id text primary key,
  user_key text not null,
  reminder_id text not null,
  text text not null,
  due_at timestamptz,
  repeat_label text not null default '',
  created_at timestamptz not null default now(),
  delivered_at timestamptz,
  brief jsonb,
  brief_status text,
  -- 'reminder' speaks as "提醒你：…", 'briefing' speaks as itself. Without this
  -- the morning briefing would be announced as if a reminder had come due.
  kind text not null default 'reminder'
);
create index if not exists charm_reminder_outbox_user
  on charm_reminder_outbox (user_key, created_at desc);
-- One morning briefing per person per day. The primary key is what makes
-- "already sent today" a single atomic insert rather than a read-then-write
-- race between two scheduler ticks.
create table if not exists charm_briefings (
  user_key text not null,
  day date not null,
  created_at timestamptz not null default now(),
  primary key (user_key, day)
);
-- 播报邮件按「收件地址」去重，不按 workspace。
--
-- 真机上第一次播报寄了两封到同一个邮箱：库里有两个 workspace（一个是早期测试留下的），
-- 而邮件是发给配置里那个地址的——于是同一个人收到两遍「早上好」。收件人是人，不是
-- workspace，所以去重必须按地址来。
create table if not exists charm_briefing_emails (
  address text not null,
  day date not null,
  created_at timestamptz not null default now(),
  primary key (address, day)
);
create table if not exists charm_mail_sent (
  id text primary key,
  user_key text not null,
  to_addresses text not null,
  subject text not null,
  body_preview text not null default '',
  message_id text,
  sent_at timestamptz not null default now()
);
create index if not exists charm_mail_sent_user on charm_mail_sent (user_key, sent_at desc);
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
  "alter table charm_approvals add column if not exists session_id text",
  `create index if not exists charm_reminders_due
     on charm_reminders (due_at) where due_at is not null and notified_at is null`,
  // Daily counters sit beside the rolling-minute ones: the minute window bounds
  // bursts, the day window bounds total spend on a paid model.
  // A reminder brief is enrichment attached after the alert is queued; existing
  // databases need the columns before the scheduler writes them.
  "alter table charm_reminder_outbox add column if not exists brief jsonb",
  "alter table charm_reminder_outbox add column if not exists brief_status text",
  "alter table charm_reminder_outbox add column if not exists kind text not null default 'reminder'",
  `
  alter table charm_usage add column if not exists day_start date not null default current_date;
  alter table charm_usage add column if not exists day_turns int not null default 0;
  alter table charm_usage add column if not exists day_writes int not null default 0;
  `,
];

/**
 * 行级安全的表清单：所有「属于某个人」的表。
 *
 * 两张全局表**刻意不在此列**：
 *   - `charm_pairing_attempts`：按 IP 限流，不属于任何用户；
 *   - `charm_briefing_emails`：按收件地址去重，同一个人可能有多个 workspace。
 * 给它们加按 user_key 的策略会让功能直接失效（策略过滤掉所有行）。
 */
export const RLS_TABLES = [
  "charm_profile",
  "charm_messages",
  "charm_notes",
  "charm_reminders",
  "charm_approvals",
  "charm_approval_grants",
  "charm_audit_log",
  "charm_usage",
  "charm_calendar_feed",
  "charm_calendar_events",
  "charm_mail_owner",
  "charm_devices",
  "charm_pairing_codes",
  "charm_reminder_outbox",
  "charm_briefings",
  "charm_mail_sent",
];

/**
 * 生成建策略的语句。
 *
 * 三个要点，缺一个这个机制就是摆设：
 *
 *   1. **`force row level security`。** 只写 `enable` 时，**表所有者绕过策略**——
 *      而应用连库用的 `charm` 角色正是这些表的所有者。漏了 force，开关打开、策略建好、
 *      然后一切照旧，比没有更危险，因为它看起来是安全的。
 *   2. **`using` 和 `with check` 都要。** 只有 `using` 时能挡住读，但可以插入一行
 *      属于别人的数据；`with check` 才管住写的方向。
 *   3. **`current_setting(..., true)` 的第二个参数。** 没有它，上下文未设置时会抛错；
 *      有了它返回 NULL，比较结果为 NULL，于是**看不到任何行**——失败方向是「什么都
 *      看不到」，会被测试立刻发现，而不是「什么都看得到」被安静地卖出去。
 */
export function rlsStatements(tables = RLS_TABLES) {
  const out = [];
  for (const table of tables) {
    out.push(`alter table ${table} enable row level security`);
    // 表所有者默认绕过策略，必须显式 force。
    out.push(`alter table ${table} force row level security`);
    out.push(`drop policy if exists tenant_isolation on ${table}`);
    out.push(
      `create policy tenant_isolation on ${table}
         using (user_key = current_setting('charm.speaker', true))
         with check (user_key = current_setting('charm.speaker', true))`
    );
  }
  return out;
}

/**
 * 用户目录：谁是这台机器上的使用者。
 *
 * 为什么单独一张表，而不是 `select distinct user_key from charm_profile`：
 * RLS 一旦打开，那条查询什么都查不到（它的上下文里没有身份）——这恰恰是对的，因为
 * 业务表不该被用来回答「有哪些人」。
 *
 * 名单是目录，不是业务数据：它不含任何人的内容，所以不需要 RLS，也不该从任何人的
 * 记录里推导。调度器读这份名单，然后**逐个用户**进入他的上下文处理——这样每次读写
 * 都受 RLS 约束，而名单本身只是一串 id。
 */
const TENANTS_SCHEMA = `
create table if not exists charm_tenants (
  user_key text primary key,
  created_at timestamptz not null default now()
);
`;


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
  await pool.query(TENANTS_SCHEMA);
  await applyMigrations((text) => pool.query(text));
  // RLS **不在这里开**。
  //
  // 这个进程连库用的 `charm` 是这些表的所有者，而 RLS 一旦 force，连它自己建的
  // `security definer` 函数都会被挡住。那意味着「策略开了、认证函数不存在」这个
  // 半套状态——设备令牌全部判无效、配对码全部失效，而且不报错，只是一直 401。
  //
  // 实测踩到过：新建的租户库 16 张表都开了 RLS，但认证函数数 = 0，配对直接失败。
  //
  // 所以 RLS 只由 `deploy/rls.sql` 应用：它用超级用户建角色、授只读权限、建函数，
  // 再逐表开策略。`tenant.mjs create` 会在建表后立刻调用它。
  // 下面在建池时检查一遍：发现「半套状态」就拒绝继续，防止悄悄吐 401/500。
  const status = await rlsStatus(pool);
  const assessment = assessRlsStatus(status);
  if (assessment.state === "broken") {
    console.error(`[charm] ${assessment.reason}`);
    await pool.end().catch(() => {});
    throw new Error(assessment.reason);
  }
  if (assessment.state === "unconfigured") {
    console.warn(`[charm] ${assessment.reason}`);
  }
  return makeClient(pool);
}

/**
 * 这个库的 RLS 是否已完整就位。
 *
 * 「完整」指三件事同时成立：所有用户表开了 FORCE RLS、两个认证函数存在且由带
 * BYPASSRLS 的角色拥有、`charm_auth` 真的有两张认证表的 SELECT 权限。
 */
export async function rlsStatus(pool) {
  const rows = await pool.query(
    `select
       (select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relname = any($1::text[])
          and c.relkind = 'r' and c.relrowsecurity and c.relforcerowsecurity) as forced,
       (select count(*)::int from pg_proc p
          join pg_namespace n on n.oid = p.pronamespace
          join pg_roles r on r.oid = p.proowner
        where n.nspname = 'public'
          and p.proname in ('charm_device_owner', 'charm_pairing_owner')
          and p.prosecdef and r.rolbypassrls) as fns,
       case when exists(select 1 from pg_roles where rolname = 'charm_auth')
         then has_table_privilege('charm_auth', 'public.charm_devices', 'SELECT')
          and has_table_privilege('charm_auth', 'public.charm_pairing_codes', 'SELECT')
         else false
       end as auth_readable`,
    [RLS_TABLES]
  );
  const { forced, fns, auth_readable } = rows.rows[0] || {
    forced: 0,
    fns: 0,
    auth_readable: false,
  };
  const authReadable = Boolean(auth_readable);
  return {
    forcedTables: forced,
    authFunctions: fns,
    authReadable,
    ready: forced >= RLS_TABLES.length && fns >= 2 && authReadable,
  };
}

/**
 * 判断 RLS 状态是否一致（纯函数，便于单测）。
 *
 * 允许两种干净状态：
 *   - ready：全套 RLS 就位；
 *   - unconfigured：新库或本地测试库，还没跑 rls.sql（策略与函数都为 0）。
 *
 * 介于两者之间的「半套状态」（开了策略却缺函数、或函数缺表权限、或漏了表）一律判
 * broken——半套策略会让设备认证与配对静默失败或报 500，必须大声拦截。
 */
export function assessRlsStatus(
  { forcedTables = 0, authFunctions = 0, authReadable = false },
  expectedTables = RLS_TABLES.length
) {
  if (forcedTables === 0 && authFunctions === 0) {
    return {
      state: "unconfigured",
      reason: "RLS 未启用（生产库请运行 sudo -u postgres psql -d <库名> -f deploy/rls.sql）",
    };
  }
  if (forcedTables >= expectedTables && authFunctions >= 2 && authReadable) {
    return { state: "ready", reason: "" };
  }
  const missing = [];
  if (forcedTables < expectedTables) {
    missing.push(`强制 RLS 表 ${forcedTables}/${expectedTables}`);
  }
  if (authFunctions < 2) {
    missing.push(`BYPASSRLS 认证函数 ${authFunctions}/2`);
  }
  if (!authReadable) {
    missing.push("charm_auth 缺少 charm_devices / charm_pairing_codes 的 SELECT 权限");
  }
  return {
    state: "broken",
    reason: `RLS 半套状态（${missing.join("，")}），请用超级用户执行 deploy/rls.sql 修复`,
  };
}

function makeClient(pool) {
  return {
    /**
     * 每条查询都在「代表谁」的事务里跑。
     *
     * 为什么必须包事务：`set_config(..., true)` 的作用域是**当前事务**。连接池里
     * 一个连接会被不同请求复用，如果用会话级设置，上一个人的身份会留给下一个人——
     * 那是最坏的越权方式，因为它是间歇性的、看不出规律的。
     *
     * 代价是每条查询多两个往返（begin / commit）。对一个人的助理这是可接受的；
     * 真要优化，就得让整个请求共用一个连接，那是更大的改动，等有性能数据再说。
     */
    async query(text, params = []) {
      const speaker = currentSpeaker();
      const client = await pool.connect();
      try {
        await client.query("begin");
        // 空串表示没有身份。RLS 策略此时匹配不到任何行——这是刻意的失败方向。
        await client.query("select set_config('charm.speaker', $1, true)", [speaker]);
        const res = await client.query(text, params);
        await client.query("commit");
        return res.rows;
      } catch (e) {
        await client.query("rollback").catch(() => {});
        throw e;
      } finally {
        client.release();
      }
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
  await db.exec(TENANTS_SCHEMA);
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

/**
 * 登记一个使用者。
 *
 * 幂等：重复调用不会报错，所以「每次登录都登记一次」是安全的做法——这样即使目录
 * 丢了也能自愈，而不需要单独的迁移脚本。
 */
export async function registerTenant(userKey) {
  const key = String(userKey || "").trim();
  if (!key) return false;
  await sql(`insert into charm_tenants (user_key) values ($1) on conflict do nothing`, [key]);
  return true;
}

/** 这台机器上的全部使用者。只返回 id，不含任何内容。 */
export async function listTenants() {
  const rows = await sql(`select user_key from charm_tenants order by created_at`);
  return rows.map((r) => r.user_key);
}

/** 移出一个使用者。只删目录条目，数据留在各自的表里（要不要删是另一件事）。 */
export async function removeTenant(userKey) {
  await sql(`delete from charm_tenants where user_key = $1`, [String(userKey || "")]);
}

