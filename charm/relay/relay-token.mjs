#!/usr/bin/env node
/**
 * 中转令牌管理。
 *
 * 用法（在目标机器上以 root 运行）：
 *   node relay-token.mjs issue <租户id>     签发一个令牌，只打印一次
 *   node relay-token.mjs revoke <租户id>    吊销这个租户的全部令牌
 *   node relay-token.mjs list               列出谁有令牌（不含令牌本身）
 *   node relay-token.mjs usage [天数]       最近的调用量
 *
 * 令牌只存哈希，明文只在签发时出现一次。它只在本机的中转上有效——泄漏一个人的令牌，
 * 影响面限于那个人的额度，而不是平台密钥能花的所有钱。
 */
import { randomBytes, createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";

const ENV_FILE = process.env.CHARM_RELAY_ENV || "/etc/charm/relay.env";

function readEnv(file) {
  if (!existsSync(file)) return {};
  const out = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i <= 0) continue;
    out[t.slice(0, i).trim()] = t.slice(i + 1).trim();
  }
  return out;
}

const env = readEnv(ENV_FILE);
const DATABASE_URL = env.CHARM_RELAY_DATABASE_URL || process.env.CHARM_RELAY_DATABASE_URL || "";
if (!DATABASE_URL) {
  console.error(`缺少 CHARM_RELAY_DATABASE_URL（在 ${ENV_FILE} 或环境变量里）`);
  process.exit(1);
}

function hashToken(token) {
  return createHash("sha256").update(String(token)).digest("hex");
}

const { default: pg } = await import("pg");
const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });

try {
  const [cmd, arg] = process.argv.slice(2);

  if (cmd === "issue") {
    const tenantId = String(arg || "").trim();
    if (!/^[a-z][a-z0-9_-]{1,30}$/.test(tenantId)) {
      throw new Error(`租户 id 不合法：${tenantId}`);
    }
    const token = `relay_${randomBytes(32).toString("base64url")}`;
    // 一个租户可以有多把（轮换时新老并存），但签发新的时候旧的不删——
    // 删了会让正在跑的实例当场失效，而它的 env 里还存着旧令牌。
    await pool.query(
      `insert into relay_tokens (token_hash, tenant_id) values ($1, $2)`,
      [hashToken(token), tenantId]
    );
    console.log(`tenant=${tenantId}`);
    console.log(`token=${token}`);
    console.log(`（只显示这一次。写进 /etc/charm/tenants/${tenantId}.env 的 DEEPSEEK_API_KEY）`);
  } else if (cmd === "revoke") {
    const tenantId = String(arg || "").trim();
    if (!tenantId) throw new Error("用法：relay-token.mjs revoke <租户id>");
    const res = await pool.query(
      `update relay_tokens set revoked_at = now() where tenant_id = $1 and revoked_at is null`,
      [tenantId]
    );
    console.log(`已吊销 ${res.rowCount} 个令牌（租户 ${tenantId}）`);
  } else if (cmd === "list") {
    const rows = await pool.query(
      `select tenant_id,
              count(*) filter (where revoked_at is null)::int as active,
              count(*) filter (where revoked_at is not null)::int as revoked,
              max(created_at) as last_issued
       from relay_tokens group by tenant_id order by tenant_id`
    );
    if (!rows.rows.length) {
      console.log("还没有任何中转令牌。");
    } else {
      for (const r of rows.rows) {
        console.log(
          `${r.tenant_id.padEnd(16)} 有效=${String(r.active).padEnd(4)} 已吊销=${String(r.revoked).padEnd(4)} 最近签发=${r.last_issued?.toISOString?.().slice(0, 16) || "-"}`
        );
      }
    }
  } else if (cmd === "usage") {
    const days = Math.max(1, Number(arg) || 7);
    const rows = await pool.query(
      `select tenant_id, day::text as day, count(*)::int as calls,
              count(*) filter (where status >= 400)::int as errors
       from relay_usage
       where at > now() - ($1 || ' days')::interval
       group by tenant_id, day order by day desc, tenant_id`,
      [String(days)]
    );
    if (!rows.rows.length) {
      console.log(`最近 ${days} 天没有调用。`);
    } else {
      for (const r of rows.rows) {
        console.log(`${r.day}  ${r.tenant_id.padEnd(16)} 调用=${String(r.calls).padEnd(6)} 失败=${r.errors}`);
      }
    }
  } else {
    console.log(`用法：
  node relay-token.mjs issue <租户id>
  node relay-token.mjs revoke <租户id>
  node relay-token.mjs list
  node relay-token.mjs usage [天数]`);
    process.exit(cmd ? 1 : 0);
  }
} catch (e) {
  console.error(`失败：${e.message}`);
  process.exitCode = 1;
} finally {
  await pool.end().catch(() => {});
}
