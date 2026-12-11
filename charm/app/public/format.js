/**
 * 前端里可以脱离浏览器测试的那部分。
 *
 * 为什么单独成文件：这些逻辑出过错，而错在浏览器里只能靠人眼看出来。
 * 「每句话停顿很长」最初猜是网络，实际是分句加串行请求；「链接点不了」是因为
 * 回复被当成纯文本写进 textContent。放进模块才能在 CI 里断言。
 */

/**
 * 按句号类标点切句，供逐句合成语音。
 *
 * 上限定 8：一句话被切成几十段会让每段都要一次请求，延迟叠加。
 */
export function splitSentences(text, { max = 8, minChars = 2 } = {}) {
  const parts = [];
  let buffer = "";
  for (const ch of String(text || "")) {
    buffer += ch;
    if ("。！？!?；;\n".includes(ch) && buffer.trim().length >= minChars) {
      parts.push(buffer.trim());
      buffer = "";
    }
  }
  if (buffer.trim()) parts.push(buffer.trim());
  return parts.filter(Boolean).slice(0, max);
}

/**
 * 从回复里挑出可以朗读的部分。
 *
 * 网址绝不能念出来：「h t t p s colon slash slash」比静音更糟，而链接就在屏幕上。
 * 空括号（去掉网址后留下的）也一并清掉。
 */
export function speakableText(text) {
  return String(text || "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[（(]\s*[)）]/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/**
 * 把回复切成「文本 / 链接」片段。
 *
 * 返回结构而不是 DOM：这样能在 Node 里断言切分是否正确，浏览器端只负责把
 * 片段挂到节点上。用 DOM 节点渲染（而不是 innerHTML）是因为 URL 来自模型刚读过
 * 的第三方页面，属于不可信输入。
 */
export function replySegments(text) {
  const pattern = /https?:\/\/[^\s<>"'，。、；：！？）】」』]+/g;
  const src = String(text || "");
  const out = [];
  let last = 0;
  for (const match of src.matchAll(pattern)) {
    if (match.index > last) out.push({ type: "text", value: src.slice(last, match.index) });
    // 句末标点不属于链接，否则点开会是 404。
    const href = match[0].replace(/[.,;:!?]+$/, "");
    out.push({ type: "link", value: href });
    last = match.index + match[0].length;
  }
  if (last < src.length) out.push({ type: "text", value: src.slice(last) });
  return out;
}

/**
 * 紧凑时间：同一天只显示时刻，更早的加月日。
 *
 * `now` 可注入，否则测试取决于运行时间。
 */
export function shortTime(value, { now = new Date() } = {}) {
  const when = new Date(value);
  if (Number.isNaN(when.getTime())) return "";
  const hm = `${String(when.getHours()).padStart(2, "0")}:${String(when.getMinutes()).padStart(2, "0")}`;
  const sameDay =
    when.getFullYear() === now.getFullYear() &&
    when.getMonth() === now.getMonth() &&
    when.getDate() === now.getDate();
  if (sameDay) return hm;
  const md = `${String(when.getMonth() + 1).padStart(2, "0")}-${String(when.getDate()).padStart(2, "0")}`;
  return `${md} ${hm}`;
}

/**
 * 页面挂在哪个路径前缀下。
 *
 * 多人共用一台机器时，每个人有自己的入口：`/u/alice/`、`/u/bob/`，默认租户在根上。
 * 抽成纯函数是为了能断言边界——`/`、`/u/alice/`、`/u/alice`、带文件名的情况都要对，
 * 而这类错误在浏览器里只表现为「请求打到别人那里」，很难看出来。
 *
 * **`/u/alice` 与 `/u/alice/` 必须给出同样的结果。** 用户手打地址时通常不带结尾斜杠，
 * 两者返回不同的前缀会让 `apiBase()` 在其中一个下算错，请求就会打到别人的实例上。
 * 所以只有最后一段**看起来像文件名**（带点）时才截掉它。
 *
 * @returns {string} "" 或 "/u/alice"（不带结尾斜杠）
 */
export function pathPrefix(pathname) {
  const p = String(pathname || "/");
  // 去掉结尾斜杠后，只剩最后一段。
  const trimmed = p.replace(/\/+$/, "");
  if (!trimmed) return ""; // 原本就是 "/" 或空
  const lastSlash = trimmed.lastIndexOf("/");
  const last = trimmed.slice(lastSlash + 1);
  // 最后一段带点才当成文件名（index.html、app.js）；否则它是目录名，属于前缀本身。
  if (last.includes(".")) return trimmed.slice(0, lastSlash);
  return trimmed;
}

/**
 * 令牌的 localStorage 键。
 *
 * **必须带前缀。** 浏览器的 localStorage 按 origin（协议+主机+端口）隔离，**不看路径**——
 * 实测过：在 `/u/alice/` 写入的，在 `/u/bob/` 读得到。同一个键名就意味着后登录的人
 * 会覆盖前一个人，而用户看到的是「我的数据变成别人的了」。
 *
 * 根路径保持原来的键名（`charm.ownerToken`），这样现有用户升级后不用重新登录。
 */
export function tokenStorageKey(pathname) {
  const prefix = pathPrefix(pathname);
  return prefix ? `charm.ownerToken:${prefix}` : "charm.ownerToken";
}
