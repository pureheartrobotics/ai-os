/**
 * 早晨播报的「一天只发一次」。
 *
 * 这条保证不能靠推理，必须对着真数据库验：调度器每 30 秒跑一次，一天里会有几十次
 * 调用同时问「该播报了吗」。靠「先查有没有发过、再插入」是典型的竞态——两次调用可能
 * 都查到「没发过」，然后都发。所以这里断言的是那个原子插入本身。
 *
 * 用 PGlite（真 Postgres 语义），不是桩。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const dir = await mkdtemp(path.join(tmpdir(), "charm-briefing-db-"));
process.env.CHARM_PGLITE_DIR = dir;

const { sql, registerTenant } = await import("../lib/db.mjs");
const { claimBriefing, releaseBriefing, maybeSendBriefing, runBriefings } = await import(
  "../lib/briefing.mjs"
);
const { claimBriefingEmail, releaseBriefingEmail } = await import("../lib/briefing.mjs");

const KEY = "prod_briefing_a";
const OTHER = "prod_briefing_b";

async function clean() {
  await sql("delete from charm_briefings where user_key in ($1, $2)", [KEY, OTHER]);
  await sql("delete from charm_reminder_outbox where user_key in ($1, $2)", [KEY, OTHER]);
  await sql("delete from charm_reminders where user_key in ($1, $2)", [KEY, OTHER]);
  await sql("delete from charm_calendar_events where user_key in ($1, $2)", [KEY, OTHER]);
  await sql("delete from charm_profile where user_key in ($1, $2)", [KEY, OTHER]);
}

after(async () => {
  await clean();
  await rm(dir, { recursive: true, force: true });
});

/** 2026-12-11 07:30 北京时间。 */
const AT_0730_CST = new Date("2026-12-10T23:30:00.000Z");

test("同一天第二次认领必然失败", async () => {
  await clean();
  assert.equal(await claimBriefing(KEY, "2026-12-11"), true, "第一次该拿到名额");
  assert.equal(await claimBriefing(KEY, "2026-12-11"), false, "第二次必须失败，否则会播两遍");

  // 换个人不受影响：名额是按人的，不是全局的。
  assert.equal(await claimBriefing(OTHER, "2026-12-11"), true);
  await clean();
});

test("并发认领只有一个成功", async () => {
  // 这正是调度器每 30 秒一次的实际情况：多个 tick 同时到这里。
  await clean();
  const results = await Promise.all(
    Array.from({ length: 8 }, () => claimBriefing(KEY, "2026-12-11"))
  );
  assert.equal(results.filter(Boolean).length, 1, "八个并发里只能有一个拿到名额");
  await clean();
});

test("退回名额后可以重试", async () => {
  // 拼不出内容时不该占位，否则今天永远不会再试。
  await clean();
  assert.equal(await claimBriefing(KEY, "2026-12-11"), true);
  await releaseBriefing(KEY, "2026-12-11");
  assert.equal(await claimBriefing(KEY, "2026-12-11"), true, "退回后应当能重新拿到");
  await clean();
});

test("第二天照常播报", async () => {
  await clean();
  assert.equal(await claimBriefing(KEY, "2026-12-11"), true);
  assert.equal(await claimBriefing(KEY, "2026-12-12"), true, "新的一天应当重新播报");
  await clean();
});

test("到点才发，而且排进发件箱的是 kind=briefing", async () => {
  await clean();
  const sent = [];
  const r = await maybeSendBriefing({
    userKey: KEY,
    now: AT_0730_CST,
    offsetMinutes: 480,
    at: "07:30",
      // 这些用例测的是发送机制（去重、邮件、退回名额），不是「今天有没有事」的开关。
      // 显式关掉，让它们不依赖当天有没有日程。开关本身另有专门的用例。
      onlyWithEvents: false,
      weekends: true,
    enqueue: async (userKey, text) => {
      sent.push({ userKey, text });
      // 用真实的入队路径，才能断言 kind 写对了。
      const { enqueueBriefing } = await import("../lib/reminder-scan.mjs");
      await enqueueBriefing(userKey, text);
    },
  });
  assert.equal(r.sent, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /早上好/);

  const rows = await sql(
    `select kind, text from charm_reminder_outbox where user_key = $1 order by created_at desc limit 1`,
    [KEY]
  );
  assert.equal(rows[0].kind, "briefing", "播报必须标成 briefing，否则会被念成「提醒你：」");
  await clean();
});

test("同一轮里重复调用只发一次", async () => {
  await clean();
  let count = 0;
  const enqueue = async () => {
    count += 1;
  };
  const base = { userKey: KEY, now: AT_0730_CST, offsetMinutes: 480, at: "07:30",
      // 这些用例测的是发送机制（去重、邮件、退回名额），不是「今天有没有事」的开关。
      // 显式关掉，让它们不依赖当天有没有日程。开关本身另有专门的用例。
      onlyWithEvents: false,
      weekends: true, enqueue };
  await maybeSendBriefing(base);
  const second = await maybeSendBriefing(base);
  await maybeSendBriefing(base);
  assert.equal(count, 1, "一天只应排一条");
  assert.equal(second.reason, "already-sent");
  await clean();
});

test("还没到点就不查素材也不排队", async () => {
  await clean();
  const early = new Date("2026-12-10T22:00:00.000Z"); // 06:00 CST
  let called = false;
  const r = await maybeSendBriefing({
    userKey: KEY,
    now: early,
    offsetMinutes: 480,
    at: "07:30",
      // 这些用例测的是发送机制（去重、邮件、退回名额），不是「今天有没有事」的开关。
      // 显式关掉，让它们不依赖当天有没有日程。开关本身另有专门的用例。
      onlyWithEvents: false,
      weekends: true,
    enqueue: async () => {
      called = true;
    },
  });
  assert.equal(r.sent, false);
  assert.equal(r.reason, "too-early");
  assert.equal(called, false);
  const rows = await sql(`select 1 from charm_briefings where user_key = $1`, [KEY]);
  assert.equal(rows.length, 0, "没到点不该占名额，否则当天就再也不会发");
  await clean();
});

test("关掉播报时完全不动", async () => {
  await clean();
  let called = false;
  const r = await maybeSendBriefing({
    userKey: KEY,
    now: AT_0730_CST,
    offsetMinutes: 480,
    at: "07:30",
      // 这些用例测的是发送机制（去重、邮件、退回名额），不是「今天有没有事」的开关。
      // 显式关掉，让它们不依赖当天有没有日程。开关本身另有专门的用例。
      onlyWithEvents: false,
      weekends: true,
    enabled: false,
    enqueue: async () => {
      called = true;
    },
  });
  assert.equal(r.sent, false);
  assert.equal(r.reason, "disabled");
  assert.equal(called, false);
  await clean();
});

test("入队失败会退回名额，下一轮还能重试", async () => {
  await clean();
  const r = await maybeSendBriefing({
    userKey: KEY,
    now: AT_0730_CST,
    offsetMinutes: 480,
    at: "07:30",
      // 这些用例测的是发送机制（去重、邮件、退回名额），不是「今天有没有事」的开关。
      // 显式关掉，让它们不依赖当天有没有日程。开关本身另有专门的用例。
      onlyWithEvents: false,
      weekends: true,
    enqueue: async () => {
      throw new Error("db down");
    },
  });
  assert.equal(r.sent, false);
  assert.match(r.reason, /enqueue-failed/);
  const rows = await sql(`select 1 from charm_briefings where user_key = $1`, [KEY]);
  assert.equal(rows.length, 0, "失败不该占掉今天的名额");

  const retry = await maybeSendBriefing({
    userKey: KEY,
    now: AT_0730_CST,
    offsetMinutes: 480,
    at: "07:30",
      // 这些用例测的是发送机制（去重、邮件、退回名额），不是「今天有没有事」的开关。
      // 显式关掉，让它们不依赖当天有没有日程。开关本身另有专门的用例。
      onlyWithEvents: false,
      weekends: true,
    enqueue: async () => {},
  });
  assert.equal(retry.sent, true, "退回后应当能重试成功");
  await clean();
});

test("播报同时寄邮件：只进发件箱的话，早上没人开网页就永远收不到", async () => {
  // 发件箱是拉取通道：没人打开页面，四小时后过期，谁都没说话。邮件是唯一能在
  // 离线状态下送到人的通道，所以这封信不是「附加功能」，是「主动」的前提。
  await clean();
  const mailed = [];
  const r = await maybeSendBriefing({
    userKey: KEY,
    now: AT_0730_CST,
    offsetMinutes: 480,
    at: "07:30",
      // 这些用例测的是发送机制（去重、邮件、退回名额），不是「今天有没有事」的开关。
      // 显式关掉，让它们不依赖当天有没有日程。开关本身另有专门的用例。
      onlyWithEvents: false,
      weekends: true,
    enqueue: async () => {},
    sendEmail: async (userKey, text) => {
      mailed.push({ userKey, text });
      return true;
    },
  });
  assert.equal(r.sent, true);
  assert.equal(r.mailed, true);
  assert.equal(mailed.length, 1);
  assert.match(mailed[0].text, /早上好/);
  await clean();
});

test("邮件发不出去不算失败，也不撤销已经排好的播报", async () => {
  // 邮件有临时故障（SMTP 抖动）时，发件箱里那条还在，网页一打开就能看到。
  // 为一个附加通道的失败把主通道也撤掉，是本末倒置。
  await clean();
  const r = await maybeSendBriefing({
    userKey: KEY,
    now: AT_0730_CST,
    offsetMinutes: 480,
    at: "07:30",
      // 这些用例测的是发送机制（去重、邮件、退回名额），不是「今天有没有事」的开关。
      // 显式关掉，让它们不依赖当天有没有日程。开关本身另有专门的用例。
      onlyWithEvents: false,
      weekends: true,
    enqueue: async () => {},
    sendEmail: async () => {
      throw new Error("smtp down");
    },
  });
  assert.equal(r.sent, true, "播报本身已经成功");
  assert.equal(r.mailed, false, "但要如实说明邮件没发出去");

  const rows = await sql(`select 1 from charm_briefings where user_key = $1`, [KEY]);
  assert.equal(rows.length, 1, "名额不该被退回，否则会重复播报");
  await clean();
});

test("可以单独关掉邮件，只留发件箱", async () => {
  await clean();
  let mailCalled = false;
  const r = await maybeSendBriefing({
    userKey: KEY,
    now: AT_0730_CST,
    offsetMinutes: 480,
    at: "07:30",
      // 这些用例测的是发送机制（去重、邮件、退回名额），不是「今天有没有事」的开关。
      // 显式关掉，让它们不依赖当天有没有日程。开关本身另有专门的用例。
      onlyWithEvents: false,
      weekends: true,
    email: false,
    enqueue: async () => {},
    sendEmail: async () => {
      mailCalled = true;
      return true;
    },
  });
  assert.equal(r.sent, true);
  assert.equal(mailCalled, false);
  assert.equal(r.mailed, false);
  await clean();
});

test("同一天第二次不会重复寄邮件", async () => {
  // 重复的早间邮件比没有更烦人。
  await clean();
  let count = 0;
  const opts = {
    userKey: KEY,
    now: AT_0730_CST,
    offsetMinutes: 480,
    at: "07:30",
      // 这些用例测的是发送机制（去重、邮件、退回名额），不是「今天有没有事」的开关。
      // 显式关掉，让它们不依赖当天有没有日程。开关本身另有专门的用例。
      onlyWithEvents: false,
      weekends: true,
    enqueue: async () => {},
    sendEmail: async () => {
      count += 1;
      return true;
    },
  };
  await maybeSendBriefing(opts);
  await maybeSendBriefing(opts);
  await maybeSendBriefing(opts);
  assert.equal(count, 1);
  await clean();
});

test("同一地址当天只寄一封，即使有多个 workspace", async () => {
  // 真机上第一次播报寄了两封到同一个邮箱：库里有两个 workspace（一个是早期测试留下
  // 的），而邮件是发给配置里那个地址的。收件人是人，不是 workspace。
  //
  // 这里调的是生产代码里的 claimBriefingEmail，不是在测试里重写一遍同样的 SQL——
  // 后者只能证明测试自己写得对。
  await clean();
  await sql(`delete from charm_briefing_emails where address like 'someone%'`);

  const results = [];
  for (const key of [KEY, OTHER]) {
    results.push(await claimBriefingEmail("someone@example.com", "2026-12-11"));
  }
  assert.deepEqual(results, [true, false], "第一个 workspace 拿到，第二个拿不到");
  await sql(`delete from charm_briefing_emails where address like 'someone%'`);
  await clean();
});

test("大小写不同的同一地址也只算一次", async () => {
  await clean();
  await sql(`delete from charm_briefing_emails where address like 'someone%'`);
  assert.equal(await claimBriefingEmail("Someone@Example.com", "2026-12-11"), true);
  assert.equal(await claimBriefingEmail("someone@example.com", "2026-12-11"), false);
  await sql(`delete from charm_briefing_emails where address like 'someone%'`);
  await clean();
});

test("邮件占位可以退掉，寄失败后还能重试", async () => {
  // 一次 SMTP 抖动不该让今天彻底没有邮件。
  await clean();
  await sql(`delete from charm_briefing_emails where address like 'someone%'`);
  assert.equal(await claimBriefingEmail("someone@example.com", "2026-12-11"), true);
  await releaseBriefingEmail("someone@example.com", "2026-12-11");
  assert.equal(await claimBriefingEmail("someone@example.com", "2026-12-11"), true);
  await sql(`delete from charm_briefing_emails where address like 'someone%'`);
  await clean();
});

test("第二天照常寄", async () => {
  await clean();
  await sql(`delete from charm_briefing_emails where address like 'someone%'`);
  assert.equal(await claimBriefingEmail("someone@example.com", "2026-12-11"), true);
  assert.equal(await claimBriefingEmail("someone@example.com", "2026-12-12"), true);
  await sql(`delete from charm_briefing_emails where address like 'someone%'`);
  await clean();
});

test("sendBriefingEmail 自己就去重，不靠调用方记得", async () => {
  // 这条必须走 sendBriefingEmail 本身。只测 claimBriefingEmail 抓不到「有人把去重
  // 那一行删掉」——而那正是会真的寄出两封的改法。
  await clean();
  await sql(`delete from charm_briefing_emails where address like 'brief%'`);

  const delivered = [];
  const deliver = async ({ to }) => {
    delivered.push(to);
    return { ok: true };
  };

  // 不依赖环境里的真实邮箱配置：这个测试环境必须有 ownerEmail 才会往下走。
  const saved = {
    CHARM_MAIL_OWNER_EMAIL: process.env.CHARM_MAIL_OWNER_EMAIL,
    MAIL_IMAP_USER: process.env.MAIL_IMAP_USER,
    MAIL_ALLOW_SEND: process.env.MAIL_ALLOW_SEND,
    MAIL_IMAP_PASSWORD: process.env.MAIL_IMAP_PASSWORD,
    MAIL_IMAP_HOST: process.env.MAIL_IMAP_HOST,
    MAIL_SMTP_HOST: process.env.MAIL_SMTP_HOST,
  };
  process.env.CHARM_MAIL_OWNER_EMAIL = "brief@example.com";
  process.env.MAIL_IMAP_USER = "brief@example.com";
  process.env.MAIL_IMAP_PASSWORD = "test-only-not-a-real-password";
  // 显式指定主机：@example.com 不在内置服务商表里，只给地址会被判成 unknown-provider。
  // 这里要验的是去重，不是服务商识别。
  process.env.MAIL_IMAP_HOST = "imap.qq.com";
  process.env.MAIL_SMTP_HOST = "smtp.qq.com";
  process.env.MAIL_ALLOW_SEND = "1";
  try {
    const { sendBriefingEmail } = await import("../lib/briefing.mjs");
    const first = await sendBriefingEmail(KEY, "早上好。", { now: AT_0730_CST, deliver });
    const second = await sendBriefingEmail(OTHER, "早上好。", { now: AT_0730_CST, deliver });
    assert.equal(first, true, "第一封应当寄出");
    assert.equal(second, false, "换个 workspace 也不该再寄一次");
    assert.equal(delivered.length, 1, "同一个地址当天只能有一封");
  } finally {
    for (const [name, prev] of Object.entries(saved)) {
      if (prev === undefined) delete process.env[name];
      else process.env[name] = prev;
    }
    await sql(`delete from charm_briefing_emails where address like 'brief%'`);
    await clean();
  }
});

test("只给登记过的人播报", async () => {
  // 名单来自目录表（charm_tenants），不是从 charm_profile 里推导。
  //
  // 这条契约变了，而且变得更准确：原来「写过东西」才播报，但一个刚登录、还没写任何
  // 内容的人也应该收到明天的安排。真正该排除的是「从没登记过的人」——设备、审批、
  // 审计里都会留下 user_key，把那些算进来会让陌生 workspace 收到「早上好」。
  await clean();
  await registerTenant(KEY);
  const result = await runBriefings({
    now: AT_0730_CST,
    offsetMinutes: 480,
    at: "07:30",
      // 这些用例测的是发送机制（去重、邮件、退回名额），不是「今天有没有事」的开关。
      // 显式关掉，让它们不依赖当天有没有日程。开关本身另有专门的用例。
      onlyWithEvents: false,
      weekends: true,
    enqueue: async () => {},
  });
  assert.equal(result.due, true);
  const keys = result.sent.map((s) => s.userKey);
  assert.ok(keys.includes(KEY), "用过的人应当收到");
  assert.ok(!keys.includes(OTHER), "没出现过的人不该收到");
  await clean();
});

test("真实日程会进入播报正文", async () => {
  await clean();
  await sql(
    `insert into charm_calendar_events (id, user_key, summary, location, starts_at, all_day)
     values ('evt_brief_1', $1, '产品评审', '3 号会议室', '2026-12-11T10:00:00+08:00', false)`,
    [KEY]
  );
  const sent = [];
  const r = await maybeSendBriefing({
    userKey: KEY,
    now: AT_0730_CST,
    offsetMinutes: 480,
    at: "07:30",
      // 这些用例测的是发送机制（去重、邮件、退回名额），不是「今天有没有事」的开关。
      // 显式关掉，让它们不依赖当天有没有日程。开关本身另有专门的用例。
      onlyWithEvents: false,
      weekends: true,
    enqueue: async (_k, text) => {
      sent.push(text);
    },
  });
  assert.equal(r.sent, true);
  assert.match(sent[0], /产品评审/);
  assert.match(sent[0], /10点/);
  await clean();
});

test("今天的待办提醒会进入播报正文", async () => {
  // 播报要说的是「今天还有哪些事」，提醒表是这句话的主要来源。
  await clean();
  await sql(
    `insert into charm_reminders (id, user_key, text, when_text, due_at)
     values ('rem_brief0001', $1, '交房租', '今天 20:00', '2026-12-11T20:00:00+08:00')`,
    [KEY]
  );
  const sent = [];
  const r = await maybeSendBriefing({
    userKey: KEY,
    now: AT_0730_CST,
    offsetMinutes: 480,
    at: "07:30",
      // 这些用例测的是发送机制（去重、邮件、退回名额），不是「今天有没有事」的开关。
      // 显式关掉，让它们不依赖当天有没有日程。开关本身另有专门的用例。
      onlyWithEvents: false,
      weekends: true,
    enqueue: async (_k, text) => {
      sent.push(text);
    },
  });
  assert.equal(r.sent, true);
  assert.match(sent[0], /待办提醒/);
  assert.match(sent[0], /交房租/);
  await clean();
});

test("明天的提醒不会被当成今天的待办", async () => {
  // 「今天有什么安排」只该说今天。把明天的也算进来会让播报变成日程表的复读。
  await clean();
  await sql(
    `insert into charm_reminders (id, user_key, text, when_text, due_at)
     values ('rem_brief0002', $1, '明天的事', '明天 20:00', '2026-12-12T20:00:00+08:00')`,
    [KEY]
  );
  const sent = [];
  await maybeSendBriefing({
    userKey: KEY,
    now: AT_0730_CST,
    offsetMinutes: 480,
    at: "07:30",
      // 这些用例测的是发送机制（去重、邮件、退回名额），不是「今天有没有事」的开关。
      // 显式关掉，让它们不依赖当天有没有日程。开关本身另有专门的用例。
      onlyWithEvents: false,
      weekends: true,
    enqueue: async (_k, text) => {
      sent.push(text);
    },
  });
  assert.ok(!sent[0].includes("明天的事"), "明天的提醒不该出现在今天的播报里");
  await clean();
});

test("只有未读邮件时不算有安排，不播报", async () => {
  // 这条开关要消掉的就是这种输出：「早上好。今天没有日程安排。邮箱有3封未读。」
  // 未读邮件没有时间点，不该单独撑起一条早安。
  await clean();
  const enqueue = async () => {
    throw new Error("不该排进发件箱");
  };
  const r = await maybeSendBriefing({
    userKey: KEY,
    now: AT_0730_CST,
    offsetMinutes: 480,
    at: "07:30",
    onlyWithEvents: true,
    enqueue,
    sendEmail: async () => {
      throw new Error("不该寄邮件");
    },
  });
  assert.equal(r.sent, false);
  assert.equal(r.reason, "nothing-today");
  await clean();
});

test("今天有日程就播报", async () => {
  await clean();
  await sql(
    `insert into charm_calendar_events (id, user_key, summary, starts_at, all_day)
     values ('evt_gate_1', $1, '产品评审', '2026-12-11T10:00:00+08:00', false)`,
    [KEY]
  );
  const sent = [];
  const r = await maybeSendBriefing({
    userKey: KEY,
    now: AT_0730_CST,
    offsetMinutes: 480,
    at: "07:30",
    onlyWithEvents: true,
    enqueue: async (_k, text) => sent.push(text),
    sendEmail: async () => true,
  });
  assert.equal(r.sent, true);
  assert.match(sent[0], /产品评审/);
  await clean();
});

test("今天有提醒也播报", async () => {
  // 提醒也是具体的事，不该因为「没有日程」就静默。
  await clean();
  await sql(
    `insert into charm_reminders (id, user_key, text, when_text, due_at)
     values ('rem_gate0001', $1, '交房租', '今天 20:00', '2026-12-11T20:00:00+08:00')`,
    [KEY]
  );
  const sent = [];
  const r = await maybeSendBriefing({
    userKey: KEY,
    now: AT_0730_CST,
    offsetMinutes: 480,
    at: "07:30",
    onlyWithEvents: true,
    enqueue: async (_k, text) => sent.push(text),
    sendEmail: async () => true,
  });
  assert.equal(r.sent, true);
  assert.match(sent[0], /交房租/);
  await clean();
});

test("空日子不播报，但当天不再反复判断", async () => {
  // 名额刻意留着：结论不会因为再问一次而改变，而每 30 秒查一遍用户表是白费。
  await clean();
  let checked = 0;
  const opts = {
    userKey: KEY,
    now: AT_0730_CST,
    offsetMinutes: 480,
    at: "07:30",
    onlyWithEvents: true,
    enqueue: async () => {
      checked += 1;
    },
    sendEmail: async () => true,
  };
  const first = await maybeSendBriefing(opts);
  const second = await maybeSendBriefing(opts);
  assert.equal(first.reason, "nothing-today");
  assert.equal(second.reason, "already-sent", "第二次应当直接撞上已占名额");
  assert.equal(checked, 0, "两次都不该发任何东西");
  await clean();
});

test("关掉这个开关时，空日子照常播报", async () => {
  // 想恢复「每天都说话」的人设 CHARM_BRIEFING_ONLY_WITH_EVENTS=0。
  await clean();
  const sent = [];
  const r = await maybeSendBriefing({
    userKey: KEY,
    now: AT_0730_CST,
    offsetMinutes: 480,
    at: "07:30",
    onlyWithEvents: false,
    enqueue: async (_k, text) => sent.push(text),
    sendEmail: async () => true,
  });
  assert.equal(r.sent, true);
  // 断言「说的是今天没安排」，不钉死某一套措辞——措辞按日期变化，钉死具体文案会
  // 让这条测试换一天就红，而它要验的是开关行为。
  assert.match(sent[0], /(今天没有日程安排|今天日程是空的)/);
  await clean();
});
