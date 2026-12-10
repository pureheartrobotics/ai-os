/**
 * Startup checks.
 *
 * A gateway that starts with a missing token looks alive but silently rejects
 * every device, which is the hardest kind of failure to diagnose on a Pi in a
 * pocket. So check the configuration up front and refuse to start with a clear
 * reason instead of failing later on the first connection.
 */

const REQUIRED = [
  {
    name: "DEEPSEEK_API_KEY",
    why: "语音识别、回答、朗读都要用它",
    test: (v) => v.startsWith("sk-") || v.length >= 20,
    hint: "形如 sk-...，在 platform.deepseek.com 申请",
  },
  {
    name: "CHARM_API_BASE",
    why: "要读记忆、写审批、查额度",
    test: (v) => /^https?:\/\/[^/\s]+/.test(v),
    hint: "例如 https://charm.apps.grok.bot（不要带结尾斜杠和路径）",
  },
  {
    name: "CHARM_INTERNAL_TOKEN",
    why: "调用应用的内部接口时必须带这个口令",
    test: (v) => v.length >= 16,
    hint: "和网页应用里的 CHARM_INTERNAL_TOKEN 填同一个值，至少 16 位",
  },
];

/** @returns {{ ok: boolean, problems: string[], warnings: string[] }} */
export function checkEnv(env = process.env) {
  const problems = [];
  const warnings = [];

  for (const item of REQUIRED) {
    const value = String(env[item.name] || "").trim();
    if (!value) {
      problems.push(`缺少 ${item.name}：${item.why}（${item.hint}）`);
      continue;
    }
    if (!item.test(value)) {
      problems.push(`${item.name} 看起来不对：${item.hint}`);
    }
  }

  const deviceToken = String(env.CHARM_DEVICE_TOKEN || "").trim();
  if (!deviceToken) {
    warnings.push(
      "未设置 CHARM_DEVICE_TOKEN：任何知道地址的设备都能连上来，公网部署务必设置"
    );
  } else if (deviceToken.length < 12) {
    warnings.push("CHARM_DEVICE_TOKEN 太短，建议至少 12 位随机字符");
  }

  const defaultKey = String(env.CHARM_DEFAULT_USER_KEY || "").trim();
  const mapped = Object.keys(env).filter((k) => k.startsWith("CHARM_USER_KEY_"));
  // Paired devices carry their own token, so a bench fallback is optional. It is
  // still checked when present: a malformed key would fail on every turn.
  if (!defaultKey && mapped.length === 0) {
    warnings.push(
      "没有 CHARM_DEFAULT_USER_KEY：设备必须先用配对码换取令牌（推荐），仅调试时可设一个固定工作区"
    );
  }
  if (defaultKey && !/^[a-z0-9_]{3,80}$/.test(defaultKey)) {
    problems.push(
      `CHARM_DEFAULT_USER_KEY 必须是小写字母/数字/下划线（当前：${defaultKey}）`
    );
  }
  for (const key of mapped) {
    const value = String(env[key] || "").trim();
    if (!/^[a-z0-9_]{3,80}$/.test(value)) {
      problems.push(`${key} 的值不合法（当前：${value}）`);
    }
  }

  if (/\/$/.test(String(env.CHARM_API_BASE || ""))) {
    warnings.push("CHARM_API_BASE 结尾多了斜杠，已自动去掉");
  }

  return { ok: problems.length === 0, problems, warnings };
}

/**
 * Announce the configuration, then stop when something is missing.
 * @returns {{ ok: boolean, problems: string[], warnings: string[] }}
 */
export function runPreflight({ log = console.log, env = process.env } = {}) {
  if (env.CHARM_SKIP_PREFLIGHT === "1") {
    log("preflight: skipped by CHARM_SKIP_PREFLIGHT=1");
    return { ok: true, problems: [], warnings: [] };
  }

  const result = checkEnv(env);
  for (const warning of result.warnings) log("preflight warning:", warning);
  for (const problem of result.problems) log("preflight problem:", problem);

  if (result.ok) {
    const mapped = Object.keys(env).filter((k) => k.startsWith("CHARM_USER_KEY_")).length;
    log(
      `preflight ok: model=${env.CHARM_MODEL || "deepseek-flash"} ` +
        `vad=${env.CHARM_VAD !== "0"} aec=${env.CHARM_AEC !== "0"} ` +
        `devices=${mapped || "default-only"}`
    );
  }
  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const result = checkEnv();
  for (const warning of result.warnings) console.warn("warning:", warning);
  for (const problem of result.problems) console.error("problem:", problem);
  if (!result.ok) {
    console.error("\n配置不完整，无法启动。");
    process.exit(1);
  }
  console.log("配置检查通过。");
}
