#!/usr/bin/env node
/**
 * 从租户配置生成 nginx 的入口路由。
 *
 * 为什么用路径前缀而不是子域名：域名还在备案，阿里云对未备案域名直接返回 403
 * （页面标题 `Non-compliance ICP Filing`），而备案是按域名拦的、不拦 IP。所以现在
 * 只能用 IP 访问，而 IP 做不了子域名。路径前缀是唯一不需要额外控制台操作的方案
 * ——新端口要改安全组，那只能在网页控制台点。
 *
 * 两个必须知道的细节：
 *
 *   1. **`proxy_pass` 结尾的斜杠**决定是否剥掉前缀。`proxy_pass http://127.0.0.1:18800/;`
 *      会剥掉 location 匹配的部分，于是实例收到的是 `/`、`/v1/me`，和单租户时一样——
 *      应用完全不知道自己被挂在什么路径下。少了那个斜杠，实例会收到 `/u/alice/`，
 *      而它没有这个路由，全站 404。
 *   2. **`localStorage` 不看路径。** 浏览器按 origin 隔离存储，`/u/alice/` 和
 *      `/u/bob/` 共用一格。所以前端把前缀编进了令牌的存储键（见 app.js 的
 *      OWNER_TOKEN_KEY），否则后登录的人会覆盖前一个人。
 *
 * 默认租户额外占用根路径 `/`，这样现有用户的地址不用变。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import path from "node:path";

const TENANT_DIR = "/etc/charm/tenants";
const OUT_DIR = "/etc/nginx/tenants";

function readEnv(file) {
  const out = {};
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i <= 0) continue;
    out[t.slice(0, i).trim()] = t.slice(i + 1).trim();
  }
  return out;
}

/**
 * 一个租户的 location 块。
 *
 * `atRoot` 是默认租户：它同时挂在 `/` 上，让已有地址继续可用。
 */
function locations(id, { appPort, gwPort, atRoot }) {
  const blocks = [];

  const wsProxy = (loc, target) => `
    location ^~ ${loc} {
        proxy_pass ${target};
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_buffering off;
        # 语音是长连接：默认 60 秒会在一句话中途断开，表现为「说一半就没反应」。
        proxy_read_timeout 3600s;
    }`;

  const httpProxy = (loc, target, { exact = true } = {}) => `
    location ${exact && loc !== "/" ? "^~ " : ""}${loc} {
        # 结尾的斜杠会剥掉 ${loc}，实例收到的仍是 \`/\`——它不知道自己被挂了前缀。
        proxy_pass ${target};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;
        proxy_read_timeout 180s;
    }`;

  // 语音网关监听的是 `/xiaozhi/v1/`（见 voice-gateway/src/server.mjs）。
  //
  // 所以租户入口 `/xiaozhi/<id>/v1/` 必须把 `/xiaozhi/<id>/` 改写成 `/xiaozhi/`，
  // 而不是剥成 `/v1/`——剥掉 `/xiaozhi/` 会让网关直接拒连。
  blocks.push(wsProxy(`/xiaozhi/${id}/`, `http://127.0.0.1:${gwPort}/xiaozhi/`));
  // 不带结尾斜杠的形式也要接住：用户手打地址、或代码里少了斜杠时都会走到这里。
  // 直接 301 到带斜杠的版本，之后相对路径才能正确解析成 `/u/<id>/xxx`。
  blocks.push(`
    location = /u/${id} { return 301 /u/${id}/; }`);
  blocks.push(httpProxy(`/u/${id}/`, `http://127.0.0.1:${appPort}/`));

  if (atRoot) {
    // 默认租户**直接占用根路径**，不做重定向。
    //
    // 这样现在这个人的书签、PWA 安装、设备配置、以及根路径下所有资源（`/app.js`
    // 等）全都不用改。前端的 `pathPrefix()` 在根上是空串，令牌键仍是原来的
    // `charm.ownerToken`，与带前缀的那些天然不冲突。
    //
    // 用重定向会让 `/app.js` 这类根路径资源失去匹配，整页白屏——所以这里不用重定向，
    // 直接把根路径给默认租户。
    //
    // 默认语音只接 `/xiaozhi/v1/`（不写 `/xiaozhi/`）：
    //   1. `proxy_pass` 不带结尾斜杠，原样把 `/xiaozhi/v1/` 交给网关；
    //   2. 不抢走 `/xiaozhi/<不存在的租户>/`，让主配置里的正则 404 兜底真正生效。
    blocks.push(wsProxy("/xiaozhi/v1/", `http://127.0.0.1:${gwPort}`));
    // 根路径**刻意不用 `^~`**：`^~` 前缀一旦匹配就不再检查正则，于是 `/u/`
    // 的 404 兜底永远没机会执行——不存在的租户会落到默认租户的页面上。
    blocks.push(httpProxy("/", `http://127.0.0.1:${appPort}/`, { exact: false }));
  }
  return blocks.join("\n");
}

function generate() {
  const ids = existsSync(TENANT_DIR)
    ? readdirSync(TENANT_DIR)
        .filter((f) => f.endsWith(".env"))
        .map((f) => f.replace(/\.env$/, ""))
        .sort()
    : [];

  mkdirSync(OUT_DIR, { recursive: true });

  // 清掉已不存在的租户的旧配置：删了人还留着路由，会 502 到一个不存在的端口。
  for (const f of readdirSync(OUT_DIR)) {
    if (!f.endsWith(".conf")) continue;
    const id = f.replace(/\.conf$/, "");
    if (!ids.includes(id)) {
      unlinkSync(path.join(OUT_DIR, f));
      console.log(`移除 ${id} 的路由（租户已不存在）`);
    }
  }

  // 默认租户优先：它是唯一占用根路径的。
  const ordered = ids.includes("default")
    ? ["default", ...ids.filter((i) => i !== "default")]
    : ids;

  let count = 0;
  for (const id of ordered) {
    const env = readEnv(path.join(TENANT_DIR, `${id}.env`));
    const appPort = Number(env.PORT);
    const gwPort = Number(env.CHARM_GATEWAY_PORT);
    if (!appPort || !gwPort) {
      console.warn(`跳过 ${id}：env 里没有 PORT 或 CHARM_GATEWAY_PORT`);
      continue;
    }
    const body = `# 自动生成：${id} 的入口。改租户请改 /etc/charm/tenants/${id}.env 后重跑。
${locations(id, { appPort, gwPort, atRoot: id === "default" })}
`;
    writeFileSync(path.join(OUT_DIR, `${id}.conf`), body);
    count += 1;
    console.log(`${id}: /u/${id}/ → :${appPort}，/xiaozhi/${id}/ → :${gwPort}${id === "default" ? "（另外占用根路径）" : ""}`);
  }
  if (!count) console.log("没有找到任何租户。");
}

generate();
