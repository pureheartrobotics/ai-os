-- 行级安全：让数据库自己拒绝越权，而不是靠 54 处手写 where。
--
-- 用超级用户跑一次（bootstrap 会调用）：
--   sudo -u postgres psql -d charm -f rls.sql
--
-- 为什么必须由超级用户来建，而不是应用自己启动时建：
--
-- 应用连库用的是 `charm` 角色，而它正是这些表的**所有者**。Postgres 里表所有者默认
-- 绕过 RLS，所以策略必须配 `force row level security`；但 `force` 一旦打开，连
-- `charm` 自己建的 `security definer` 函数也会被挡住——实测：函数能建，调用返回 NULL，
-- 于是**所有设备令牌都被判成无效，全站认证失败**。
--
-- 所以认证用的那两个函数必须由一个带 BYPASSRLS 的角色拥有，而建这个角色需要超级用户。
-- 这一步放在部署脚本里，不能让应用在运行时自己碰。

-- ---------- 1. 认证角色 ----------
-- 只用来拥有那两个函数，不用于任何连接。nologin 确保它不能登进来干别的。
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'charm_auth') then
    create role charm_auth nologin bypassrls;
  end if;
end
$$;

-- BYPASSRLS 只跳过行级策略，不跳过表权限。
-- 少了下面两条 grant，调用 charm_device_owner / charm_pairing_owner 时会直接抛
-- `permission denied for table charm_devices`，把本该 401 的认证请求打成 500。
grant usage on schema public to charm_auth;
grant select on charm_devices, charm_pairing_codes to charm_auth;

-- ---------- 2. 认证用的窄口子 ----------
--
-- RLS 打开后认证自己也撞墙：要判断「这个设备令牌属于谁」必须跨用户查，但那一刻
-- 还不知道是谁，上下文为空，策略过滤掉所有行。
--
-- 这两个函数只回答一个问题：这把钥匙属于谁。输入哈希，输出 user_key，读不到任何
-- 内容，也改不了任何东西。search_path 固定，防止被注入同名对象劫持。
--
-- 由超级用户创建再把所有权交给 charm_auth（而不是 set role charm_auth 后建）：
-- Postgres 15+ 默认收回了 PUBLIC 在 public 模式上的 CREATE，直接 set role 会失败。
create or replace function charm_device_owner(h text) returns text
  language sql security definer set search_path = public, pg_temp
as $$
  select user_key from charm_devices
  where token_hash = h and revoked_at is null
    and (expires_at is null or expires_at > now())
$$;

create or replace function charm_pairing_owner(h text) returns text
  language sql security definer set search_path = public, pg_temp
as $$
  select user_key from charm_pairing_codes
  where code_hash = h and used_at is null and expires_at > now()
$$;

alter function charm_device_owner(text) owner to charm_auth;
alter function charm_pairing_owner(text) owner to charm_auth;

revoke all on function charm_device_owner(text) from public;
revoke all on function charm_pairing_owner(text) from public;
grant execute on function charm_device_owner(text) to charm;
grant execute on function charm_pairing_owner(text) to charm;

-- ---------- 3. 逐表打开策略 ----------
--
-- 两个要点，缺一个这个机制就是摆设：
--
--   a) `force row level security`：只写 enable 时表所有者绕过策略，而 charm 正是
--      所有者。漏了 force，开关打开、策略建好、然后一切照旧——比没有更危险，因为它
--      看起来是安全的。
--   b) `using` 与 `with check` 都要：只有 using 时能挡读，但可以插入一行属于别人的
--      数据；with check 才管住写的方向。
--
-- `current_setting(..., true)` 的第二参数让未设置时返回 NULL 而不是报错，比较结果为
-- NULL，于是**看不到任何行**。失败方向是「什么都看不到」，会被测试立刻发现；
-- 反过来「什么都看得到」会安静地卖出去。
do $$
declare
  t text;
  tables text[] := array[
    'charm_profile','charm_messages','charm_notes','charm_reminders','charm_approvals',
    'charm_approval_grants','charm_audit_log','charm_usage','charm_calendar_feed',
    'charm_calendar_events','charm_mail_owner','charm_devices','charm_pairing_codes',
    'charm_reminder_outbox','charm_briefings','charm_mail_sent'
  ];
begin
  foreach t in array tables loop
    -- 表不存在就跳过：这个脚本可能在部分表建好之前跑过。
    if not exists (select 1 from pg_tables where schemaname = 'public' and tablename = t) then
      raise notice '跳过（表不存在）: %', t;
      continue;
    end if;
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('drop policy if exists tenant_isolation on %I', t);
    execute format(
      'create policy tenant_isolation on %I
         using (user_key = current_setting(''charm.speaker'', true))
         with check (user_key = current_setting(''charm.speaker'', true))', t);
  end loop;
end
$$;

-- 应用要能读到「有哪些使用者」来做定时任务，但那是目录表而不是业务数据。
-- charm_tenants 刻意不开 RLS：它只有 id 和时间，不含任何人的内容。
grant select, insert, delete on charm_tenants to charm;
