/**
 * 行级安全：证明数据库自己会拒绝越权。
 *
 * 这个文件存在的理由和 RLS 本身一样：隔离的主张不能靠在代码里读 54 个 `where user_key`
 * 来相信。必须有东西在每次改动后重新回答「漏写条件会怎样」。
 *
 * 两条限制决定了这里怎么写：
 *
 *   1. **PGlite 验证不了。** 它以超级用户运行，而超级用户永远绕过 RLS（连 `force`
 *      也管不住）。所以在 PGlite 上建策略、查数据，四条断言全都会「通过」——因为根本
 *      没有过滤。那种测试比没有更危险。
 *   2. **真库才有结论。** 有 `CHARM_TEST_DATABASE_URL` 时连真 Postgres 跑完整验证；
 *      没有时**明确跳过并说明原因**，而不是伪装成通过。
 *
 * 另外这里验证上下文模块本身：`runAs` / `enterAs` 的行为不依赖数据库，随时可测。
 */
import assert from "node:assert/strict";
import { after, test } from "node:test";

const { runAs, enterAs, currentSpeaker, runSystem, inSystemContext } = await import(
  "../lib/tenant-context.mjs"
);
const { rlsStatements, RLS_TABLES, assessRlsStatus } = await import("../lib/db.mjs");

// ---------- 上下文：与数据库无关，总是跑 ----------

test("runAs 在回调内提供身份，回调外恢复", async () => {
  assert.equal(currentSpeaker(), "", "外层不该有身份");
  await runAs("alice", async () => {
    assert.equal(currentSpeaker(), "alice");
    // 跨 await 仍然有效——这是它必须做到的，否则异步查询会丢身份。
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(currentSpeaker(), "alice");
  });
  assert.equal(currentSpeaker(), "", "回调结束后必须恢复");
});

test("嵌套 runAs 各自独立，内层不污染外层", async () => {
  await runAs("alice", async () => {
    await runAs("bob", async () => {
      assert.equal(currentSpeaker(), "bob");
    });
    assert.equal(currentSpeaker(), "alice", "内层结束后应回到外层身份");
  });
});

test("两个并发链不会串台", async () => {
  // 这是用 AsyncLocalStorage 而不是全局变量的全部理由。真实场景里一个进程同时处理
  // 多个请求；如果身份是全局的，A 的查询会读到 B 的身份——间歇性的越权，最难查。
  const seen = [];
  await Promise.all([
    runAs("alice", async () => {
      for (let i = 0; i < 5; i++) {
        await new Promise((r) => setTimeout(r, 1));
        seen.push(["alice", currentSpeaker()]);
      }
    }),
    runAs("bob", async () => {
      for (let i = 0; i < 5; i++) {
        await new Promise((r) => setTimeout(r, 1));
        seen.push(["bob", currentSpeaker()]);
      }
    }),
  ]);
  for (const [expected, actual] of seen) {
    assert.equal(actual, expected, `${expected} 的链读到了 ${actual}`);
  }
});

test("enterWith 让当前链后续都继承身份", async () => {
  // 认证路径用它：`requireCaller` 解析出身份后接上去，之后所有查询自动带上。
  assert.equal(currentSpeaker(), "");
  enterAs("carol");
  assert.equal(currentSpeaker(), "carol");
  await new Promise((r) => setTimeout(r, 1));
  assert.equal(currentSpeaker(), "carol");
});

test("系统上下文不是身份，不会被误当成某个用户", async () => {
  await runSystem(async () => {
    assert.equal(inSystemContext(), true);
    assert.equal(currentSpeaker(), "", "系统上下文没有 user_key，查询会被策略全部拒绝");
  });
  assert.equal(inSystemContext(), false);
});

// ---------- 策略语句：结构与覆盖 ----------

test("每张用户表都拿到 enable + force + 双向策略", () => {
  const stmts = rlsStatements();
  // 每张表四条：enable、force、drop policy、create policy。
  assert.equal(stmts.length, RLS_TABLES.length * 4);
  for (const table of RLS_TABLES) {
    const mine = stmts.filter((s) => s.includes(table));
    assert.ok(
      mine.some((s) => s.includes("enable row level security")),
      `${table} 少了 enable`
    );
    // force 是最容易漏、也最致命的一条：只写 enable 时表所有者绕过策略，
    // 而应用连库的角色正是所有者——开关打开、策略建好，然后一切照旧。
    assert.ok(
      mine.some((s) => s.includes("force row level security")),
      `${table} 少了 force（表所有者会绕过策略）`
    );
    const policy = mine.find((s) => s.includes("create policy"));
    assert.ok(policy, `${table} 少了 create policy`);
    assert.ok(policy.includes("using"), `${table} 策略缺 using（挡不住读）`);
    assert.ok(policy.includes("with check"), `${table} 策略缺 with check（挡不住越权写）`);
  }
});

test("策略用 current_setting 的宽松形式，未设置时看不到任何行", () => {
  // `current_setting('charm.speaker', true)` 的第二参数让未设置时返回 NULL 而不是报错。
  // 少了它，没有上下文的查询会抛异常；有了它，比较结果为 NULL，一行都看不到。
  // 失败方向必须是「看不到」，不能是「都看得到」。
  for (const stmt of rlsStatements(["charm_messages"])) {
    if (!stmt.includes("create policy")) continue;
    assert.ok(
      stmt.includes("current_setting('charm.speaker', true)"),
      "必须用两参数形式，否则无上下文时抛错而不是返回空"
    );
  }
});

test("全局表刻意不在 RLS 名单里", () => {
  // 这两张表不属于任何个人：按 IP 限流、按收件地址去重。给它们套 user_key 策略
  // 会让功能直接失效（策略过滤掉所有行）。
  assert.ok(!RLS_TABLES.includes("charm_pairing_attempts"));
  assert.ok(!RLS_TABLES.includes("charm_briefing_emails"));
  assert.ok(!RLS_TABLES.includes("charm_tenants"), "目录表只含 id，不该被策略挡住");
});

// ---------- 真库验证：有库才跑 ----------

const TEST_URL = (process.env.CHARM_TEST_DATABASE_URL || "").trim();

test(
  "真实 Postgres 上：跨用户读不到、越权写被拒",
  { skip: TEST_URL ? false : "需要 CHARM_TEST_DATABASE_URL（PGlite 是超级用户，绕过 RLS，验证不了）" },
  async () => {
    const { default: pg } = await import("pg");
    const pool = new pg.Pool({ connectionString: TEST_URL, max: 2 });
    const t = "rls_selftest";
    try {
      await pool.query(`drop table if exists ${t}`);
      await pool.query(`create table ${t} (user_key text, v text)`);
      await pool.query(`insert into ${t} values ('alice','a1'),('bob','b1')`);
      for (const stmt of rlsStatements([t]).map((s) => s.split(t).join(t))) {
        await pool.query(stmt);
      }

      const asSpeaker = async (speaker) => {
        const c = await pool.connect();
        try {
          await c.query("begin");
          if (speaker) await c.query("select set_config('charm.speaker',$1,true)", [speaker]);
          const r = await c.query(`select v from ${t} order by v`);
          await c.query("commit");
          return r.rows.map((x) => x.v);
        } finally {
          c.release();
        }
      };

      assert.deepEqual(await asSpeaker("alice"), ["a1"], "alice 只该看到自己的行");
      assert.deepEqual(await asSpeaker("bob"), ["b1"], "bob 只该看到自己的行");
      assert.deepEqual(await asSpeaker(""), [], "没有身份时一行都看不到");

      // 越权写：alice 试图插入属于 bob 的行，数据库必须拒绝。
      const c = await pool.connect();
      try {
        await c.query("begin");
        await c.query("select set_config('charm.speaker','alice',true)");
        await assert.rejects(
          () => c.query(`insert into ${t} values ('bob','steal')`),
          /row-level security/,
          "越权插入必须被数据库拒绝"
        );
        await c.query("rollback");
      } finally {
        c.release();
      }
    } finally {
      await pool.query(`drop table if exists ${t}`).catch(() => {});
      await pool.end().catch(() => {});
    }
  }
);

after(() => {
  // 无全局资源需要释放；保留这个钩子是为了以后加连接时不用改结构。
});

test("身份能跨函数边界传播（enterWith 做不到，这是真踩过的坑）", async () => {
  // 第一版用 enterWith，单元测试全过、生产却全站写失败。
  //
  // 原因：enterWith 设置的是**当前异步资源**的 store，`requireCaller` 里设完之后
  // return，调用方那条链上仍然没有身份。在 PGlite 上看不出来（超级用户绕过 RLS），
  // 在真库上表现为 "new row violates row-level security policy"。
  //
  // 正确做法是请求边界用 withRequestContext 建一个可变 store，enterAs 就地改字段。
  const { withRequestContext } = await import("../lib/tenant-context.mjs");

  // 模拟真实结构：handler → requireCaller（设身份）→ 之后的查询
  const query = async () => currentSpeaker();

  const requireCaller = async () => {
    await new Promise((r) => setTimeout(r, 1));
    enterAs("alice");
    return { ok: true, userKey: "alice" };
  };

  const result = await withRequestContext(async () => {
    const auth = await requireCaller();
    const immediately = await query();
    await new Promise((r) => setTimeout(r, 2));
    const later = await query();
    return { auth: auth.userKey, immediately, later };
  });

  assert.equal(result.immediately, "alice", "调用方必须立刻看到身份");
  assert.equal(result.later, "alice", "更深的异步调用也必须看到");
});

test("两个请求的上下文互不干扰", async () => {
  const { withRequestContext } = await import("../lib/tenant-context.mjs");
  const run = (key) =>
    withRequestContext(async () => {
      await new Promise((r) => setTimeout(r, 1));
      enterAs(key);
      await new Promise((r) => setTimeout(r, 2));
      return currentSpeaker();
    });
  const [a, b] = await Promise.all([run("alice"), run("bob")]);
  assert.equal(a, "alice");
  assert.equal(b, "bob");
});

// ---------- RLS 完整度判断 ----------

test("assessRlsStatus：全套就位判 ready，全新未配判 unconfigured", () => {
  assert.equal(
    assessRlsStatus({ forcedTables: RLS_TABLES.length, authFunctions: 2, authReadable: true }).state,
    "ready"
  );
  assert.equal(
    assessRlsStatus({ forcedTables: 0, authFunctions: 0, authReadable: false }).state,
    "unconfigured"
  );
});

test("assessRlsStatus：任何半套状态都必须判 broken", () => {
  // 真实踩过的坑 1：应用自己开了 16 张表的 force RLS，却没权限建 BYPASSRLS 函数。
  const noFns = assessRlsStatus({
    forcedTables: RLS_TABLES.length,
    authFunctions: 0,
    authReadable: false,
  });
  assert.equal(noFns.state, "broken");
  assert.match(noFns.reason, /认证函数/);

  // 真实踩过的坑 2：函数建了，但 charm_auth 缺表的 SELECT 权限（会导致 500）。
  const noSelect = assessRlsStatus({
    forcedTables: RLS_TABLES.length,
    authFunctions: 2,
    authReadable: false,
  });
  assert.equal(noSelect.state, "broken");
  assert.match(noSelect.reason, /SELECT/);

  // 漏了几张表。
  const partial = assessRlsStatus({
    forcedTables: RLS_TABLES.length - 2,
    authFunctions: 2,
    authReadable: true,
  });
  assert.equal(partial.state, "broken");
  assert.match(partial.reason, /强制 RLS 表/);
});
