/**
 * 配置：一处声明，一处校验，一处报告。
 *
 * 为什么要有这个文件：配置原来散在三处——systemd 单元的 `Environment=`、`/etc/charm/charm.env`、
 * 以及代码里的默认值。同一个设置可以在三个地方定义，没有哪一处能回答「现在实际在跑什么」。
 * 真实踩到的后果：`CHARM_API_BASE` 只写在单元里，而数据库连接写在 env 文件里；改端口要同时
 * 改两处，漏一处就是「网页能开、语音不通」。还有 `/etc/charm/db-password` 这个文件，
 * bootstrap 写到 600 权限，但**运行时没有任何代码读它**——同一个密码在 DATABASE_URL 里存了第二份。
 *
 * 这里的规则只有三条：
 *
 *   1. **一个键只属于一层。** `tenant` 层是某个人的（数据库、令牌、密钥、邮箱、时区），
 *      `shared` 层是这台机器的（路由器地址）。没有「两边都可以写」的键。
 *   2. **秘密与身份必须显式提供**，不允许靠代码默认值。默认值只准用于调参（超时、间隔）。
 *      否则写错一个键名不会报错，只会静默失效——比如密钥读不到就悄悄退到样例模式。
 *   3. **能回答「现在在跑什么」。** `describeConfig()` 返回打码后的生效值，可以贴进日志或
 *      聊天而不会泄露秘密。
 */

/**
 * 每个键的声明。
 *
 * `level`：
 *   - `required` 缺了就起不来（秘密、身份、连接）；
 *   - `optional` 缺了就用默认值，但默认值必须在 `default` 里写明，不能藏在代码深处；
 *   - `tuning`   纯调参，缺了走默认值是正常情况。
 *
 * `secret: true` 的键在 `describeConfig()` 里只显示长度和首尾，永不显示全文。
 */
export const KEYS = {
  // ---------- 个人层：某个人的东西 ----------
  DATABASE_URL: {
    layer: "tenant",
    level: "required",
    secret: true,
    why: "这个人自己的数据库。和别人的库物理分开，是隔离的第一层。",
  },
  CHARM_OWNER_TOKEN: {
    layer: "tenant",
    level: "required",
    secret: true,
    why: "这台机器主人的身份。别人的令牌换不出他的身份。",
  },
  DEEPSEEK_API_KEY: {
    layer: "tenant",
    level: "required",
    secret: true,
    why: "对话、语音识别、朗读都要用它。缺了会退到样例模式——这正是不能静默的原因。",
  },
  CHARM_INTERNAL_TOKEN: {
    layer: "tenant",
    level: "required",
    secret: true,
    why: "这个租户的 app 与 gateway 之间调用用。每租户独立，别人的网关调不到你的 app。",
  },
  CHARM_TZ_OFFSET_MINUTES: {
    layer: "tenant",
    level: "optional",
    default: "480",
    why: "用户时区。决定「明天」「早上七点半」是几点。",
  },
  MAIL_IMAP_USER: {
    layer: "tenant",
    level: "optional",
    default: "",
    why: "这个人要读的邮箱。不是部署级：换一个人就是另一个邮箱。",
  },
  MAIL_IMAP_PASSWORD: { layer: "tenant", level: "optional", default: "", secret: true, why: "邮箱口令。" },
  MAIL_IMAP_HOST: { layer: "tenant", level: "optional", default: "", why: "可留空，按邮箱域名自动推断。" },
  MAIL_SMTP_HOST: { layer: "tenant", level: "optional", default: "", why: "同上。" },
  MAIL_SMTP_PORT: { layer: "tenant", level: "optional", default: "", why: "留空按服务商推断。" },
  CHARM_MAIL_OWNER_EMAIL: {
    layer: "tenant",
    level: "optional",
    default: "",
    why: "这个邮箱归谁。留空时邮件功能对所有人关闭——这是安全默认，而不是共享收件箱。",
  },
  MAIL_ALLOW_MODEL: { layer: "tenant", level: "tuning", default: "0", why: "是否把发件人/主题交给模型。" },
  MAIL_ALLOW_SEND: { layer: "tenant", level: "tuning", default: "0", why: "是否允许发信。" },

  // ---------- 机器层：这台服务器的东西 ----------
  CHARM_TENANT_ID: {
    layer: "tenant",
    level: "optional",
    default: "",
    why: "这个实例属于哪个租户。单实例部署时留空表示「不路由」。",
  },
  CHARM_ROUTER_URL: {
    layer: "tenant",
    level: "optional",
    default: "",
    why: "路由器地址，用于登记配对码与设备令牌。留空则不登记。",
  },
  CHARM_ROUTER_TOKEN: {
    layer: "tenant",
    level: "optional",
    default: "",
    secret: true,
    why: "这个租户向路由器登记时用的凭证。路由器据此判断「你是谁」，不读请求体里的租户 id。",
  },
  CHARM_GATEWAY_PORT: {
    layer: "tenant",
    level: "optional",
    default: "8790",
    why: "这个租户的网关端口。网关靠它找自己的 app，不跨租户。",
  },
  CHARM_API_BASE: {
    layer: "tenant",
    level: "optional",
    default: "",
    why: "网关找 app 的地址。必须和本实例自己的 PORT 一致——放这里而不是 systemd 单元里，"
      + "否则改端口要改两个文件，漏一处就是「网页能开、语音不通」。",
  },

  // ---------- 运行时 ----------
  PORT: { layer: "runtime", level: "optional", default: "8787", why: "监听端口。" },
  HOST: { layer: "runtime", level: "optional", default: "127.0.0.1", why: "只监听本机。" },
  NODE_ENV: { layer: "runtime", level: "optional", default: "development", why: "production 会启用严格校验。" },

  // ---------- 调参（允许有默认值） ----------
  CHARM_MODEL: { layer: "tuning", level: "tuning", default: "deepseek-flash", why: "模型名。" },
  DEEPSEEK_BASE_URL: { layer: "tuning", level: "tuning", default: "https://api.deepseek.com", why: "上游地址。" },
  CHARM_VOICE_ID: { layer: "tuning", level: "tuning", default: "stella", why: "音色。" },
  CHARM_SCAN_INTERVAL_MS: { layer: "tuning", level: "tuning", default: "30000", why: "提醒扫描间隔。" },
  CHARM_REMINDER_POLL_MS: { layer: "tuning", level: "tuning", default: "30000", why: "网关轮询提醒间隔。" },
  CHARM_SCHEDULER: { layer: "tuning", level: "tuning", default: "1", why: "0 关闭本实例的调度器。" },
  CHARM_ACCESS_LOG: { layer: "tuning", level: "tuning", default: "1", why: "0 关闭访问日志。" },
  CHARM_SHUTDOWN_GRACE_MS: { layer: "tuning", level: "tuning", default: "10000", why: "退出宽限期。" },
  CHARM_METRICS_INTERVAL_MS: { layer: "tuning", level: "tuning", default: "60000", why: "指标日志间隔。" },
  CHARM_AUDIT_RETENTION_DAYS: { layer: "tuning", level: "tuning", default: "90", why: "审计保留天数。" },
  CHARM_CHAT_TIMEOUT_MS: { layer: "tuning", level: "tuning", default: "60000", why: "对话超时。" },
  CHARM_ASR_TIMEOUT_MS: { layer: "tuning", level: "tuning", default: "25000", why: "识别超时。" },
  CHARM_TTS_TIMEOUT_MS: { layer: "tuning", level: "tuning", default: "15000", why: "朗读超时。" },
  CHARM_MAX_DAILY_TURNS: { layer: "tuning", level: "tuning", default: "500", why: "每日回合上限。" },
  CHARM_MAX_DAILY_WRITES: { layer: "tuning", level: "tuning", default: "200", why: "每日写入上限。" },
  CHARM_VAD: { layer: "tuning", level: "tuning", default: "1", why: "0 关闭语音活动检测。" },
  CHARM_AEC: { layer: "tuning", level: "tuning", default: "1", why: "0 关闭回声消除。" },
  CHARM_VOICE_LOG: { layer: "tuning", level: "tuning", default: "1", why: "0 关闭语音日志。" },
  CHARM_BRIEFING: { layer: "tuning", level: "tuning", default: "1", why: "0 关闭早晨播报。" },
  CHARM_BRIEFING_TIME: { layer: "tuning", level: "tuning", default: "07:30", why: "播报时间。" },
  CHARM_BRIEFING_EMAIL: { layer: "tuning", level: "tuning", default: "1", why: "0 只写发件箱不寄信。" },
  CHARM_BRIEFING_WEEKENDS: { layer: "tuning", level: "tuning", default: "0", why: "1 周末也播报。" },
  CHARM_BRIEFING_ONLY_WITH_EVENTS: { layer: "tuning", level: "tuning", default: "1", why: "0 空日子也播报。" },
  CHARM_WATCHDOG_STATE: { layer: "tuning", level: "tuning", default: "/var/backups/charm/watchdog.json", why: "守望状态文件。" },

  // ---------- 仅测试/本地 ----------
  CHARM_PGLITE_DIR: { layer: "runtime", level: "tuning", default: "", why: "本地开发用 PGlite 的目录。" },
  CHARM_DEFAULT_USER_KEY: { layer: "runtime", level: "tuning", default: "", why: "台架设备兜底工作区，仅调试。" },
  CHARM_DEVICE_TOKEN: { layer: "runtime", level: "tuning", default: "", secret: true, why: "台架共享令牌，仅调试。" },
  CHARM_ALLOW_SIMULATED_IDENTITY: { layer: "runtime", level: "tuning", default: "0", why: "允许模拟身份，仅调试。" },
};

/** 生产环境下必须存在、否则起不来的键。 */
export const REQUIRED = Object.entries(KEYS)
  .filter(([, spec]) => spec.level === "required")
  .map(([name]) => name);

/** 取值：显式提供优先，否则用声明里的默认值。 */
export function configValue(name, env = process.env) {
  const spec = KEYS[name];
  if (!spec) throw new Error(`config: 未声明的键 ${name}（要读它就先在 KEYS 里声明）`);
  const raw = env[name];
  if (raw !== undefined && String(raw).length > 0) return String(raw);
  return spec.default ?? "";
}

/**
 * 校验。返回问题清单，不抛错——调用方决定是退出还是只记一条日志。
 *
 * 生产环境里 `required` 的键缺失算问题；非生产只算警告，因为本地跑测试时没有真密钥。
 * 但**即使在开发环境也会报出来**，不会静默退到样例模式。
 */
export function validateConfig(env = process.env) {
  const production = String(env.NODE_ENV || "").toLowerCase() === "production";
  const problems = [];
  const warnings = [];

  // 存储可以由二者之一满足：生产用 DATABASE_URL，本地/测试用 CHARM_PGLITE_DIR。
  //
  // 一开始把 DATABASE_URL 当无条件必填，结果所有用 PGlite 的测试都在启动阶段被拒——
  // 那个失败看起来像「服务坏了」，实际是校验规则写得太死。要求的本质是「有地方存数据」，
  // 而不是「必须是 Postgres」。
  const hasStorage =
    String(env.DATABASE_URL || "").trim().length > 0 ||
    String(env.CHARM_PGLITE_DIR || "").trim().length > 0;

  for (const [name, spec] of Object.entries(KEYS)) {
    if (spec.level !== "required") continue;
    if (name === "DATABASE_URL" && hasStorage) continue;
    const value = String(env[name] ?? "");
    if (value.length > 0) continue;
    const line = `${name} 未设置：${spec.why}`;
    if (production) problems.push(line);
    else warnings.push(`${line}（非生产环境，仅提醒）`);
  }

  // 已知的坑：密钥读不到就会静默退到样例模式。宁可在这里明确说出来。
  if (String(env.NODE_ENV || "") === "production" && !String(env.DEEPSEEK_API_KEY || "").trim()) {
    const line = "没有 DEEPSEEK_API_KEY：所有对话会退到「样例模式」，用户看到的是一段假回答。";
    if (!problems.includes(line)) problems.push(line);
  }

  // 网关找 app 的地址必须指向自己。写错了就是「网页能开、语音不通」，且没有任何报错。
  const apiBase = String(env.CHARM_API_BASE || "").trim();
  const port = String(env.PORT || "").trim();
  if (apiBase && port) {
    const m = /:(\d+)$/.exec(apiBase);
    if (m && m[1] !== port) {
      problems.push(
        `CHARM_API_BASE（${apiBase}）的端口和本实例 PORT（${port}）不一致：网关会去连别人的 app。`
      );
    }
  }

  return { ok: problems.length === 0, problems, warnings, production };
}

/** 打码：只留长度与首尾两字符，够判断「换没换」而不泄露内容。 */
export function maskSecret(value) {
  const s = String(value ?? "");
  if (!s) return "(空)";
  if (s.length <= 6) return `******（${s.length} 位）`;
  return `${s.slice(0, 2)}…${s.slice(-2)}（${s.length} 位）`;
}

/**
 * 生效配置的可读视图，秘密打码。
 *
 * 这个函数存在的唯一目的：让「现在实际在跑什么」能被回答。贴进日志、贴进聊天都不泄露秘密。
 */
export function describeConfig(env = process.env) {
  const out = {};
  for (const [name, spec] of Object.entries(KEYS)) {
    const raw = env[name];
    const set = raw !== undefined && String(raw).length > 0;
    // 只列「设了的」和「必填但没设的」。调参项和可选空值不列——那不是配置状态，
    // 只是把一份 37 行的键名表倒出来，反而淹没了真正要看的几行。
    if (!set && spec.level !== "required") continue;
    const value = configValue(name, env);
    out[name] = {
      layer: spec.layer,
      source: set ? "env" : "MISSING",
      value: spec.secret ? maskSecret(value) : value || "(空)",
    };
  }
  return out;
}

/** 一行摘要，适合启动时打一条日志。 */
export function configSummary(env = process.env) {
  // 和 validateConfig 用同一套判断：存储由 DATABASE_URL 或 CHARM_PGLITE_DIR 之一满足。
  // 摘要说「db=未配置」而校验通过，会让人以为摘要是对的——正是要消掉的那种误导。
  const hasStorage =
    String(env.DATABASE_URL || "").trim().length > 0 ||
    String(env.CHARM_PGLITE_DIR || "").trim().length > 0;
  const storageKind = String(env.DATABASE_URL || "").trim()
    ? "pg"
    : String(env.CHARM_PGLITE_DIR || "").trim()
      ? "pglite"
      : "none";

  const missing = REQUIRED.filter((k) => {
    if (k === "DATABASE_URL" && hasStorage) return false;
    return !String(env[k] || "").trim();
  });

  const parts = [
    `tenant=${String(env.CHARM_TENANT_ID || "") || "(未设置)"}`,
    `port=${String(env.PORT || KEYS.PORT.default)}`,
    `db=${storageKind}`,
    `deepseek=${String(env.DEEPSEEK_API_KEY || "") ? "已配置" : "未配置"}`,
  ];
  if (missing.length) parts.push(`缺=${missing.join(",")}`);
  return parts.join(" ");
}
