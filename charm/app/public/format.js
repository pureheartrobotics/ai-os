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
