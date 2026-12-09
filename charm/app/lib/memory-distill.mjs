/**
 * Memory distillation.
 *
 * Spoken turns arrive as rambling sentences ("那个我明天，明天下午三点吧，去国贸见张总").
 * Storing them verbatim turns memory into a transcript: it grows without bound,
 * duplicates the same fact every time it is repeated, and makes later retrieval
 * worse because every entry looks similar.
 *
 * So before writing we:
 *   1. strip the spoken filler and keep the fact,
 *   2. collapse a restatement of something we already know into one entry,
 *   3. keep the file bounded, evicting the oldest unpinned entries.
 *
 * With a model available we also rewrite the fact into one short line; without
 * one (or on any failure) the deterministic path below still produces a usable
 * entry, so a write never fails because of this step.
 */

const BULLET = /^\s*(?:[-*+]|\d+[.)])\s+/;
const PIN = /\[\[pin\]\]/gi;

/** Openers people say out loud that carry no information once written down. */
const FILLERS = [
  /^(?:那个|就是|然后|嗯+|呃+|这个|那)[，,]?\s*/,
  /^(?:帮我|给我|麻烦你?|请你?)?\s*(?:记一下|记下|记住|记录一下|存一下|写下来)[，,:：]?\s*/,
  /^(?:对了|另外|还有)[，,:：]?\s*/,
  /^(?:我想说|我说一下|跟你讲)[，,:：]?\s*/,
];

const TAIL = /[，,、；;：:\s]+$/;

export function normalizeFact(line) {
  let text = String(line || "")
    .replace(BULLET, "")
    .replace(PIN, "")
    .replace(/\s+/g, " ")
    .trim();

  // Strip fillers repeatedly: "嗯，那个，帮我记一下……"
  let changed = true;
  let guard = 0;
  while (changed && guard++ < 8) {
    changed = false;
    for (const re of FILLERS) {
      const next = text.replace(re, "");
      if (next !== text) {
        text = next;
        changed = true;
      }
    }
  }

  text = text.replace(TAIL, "").trim();
  // Drop a dangling sentence-final particle that only makes sense when spoken.
  text = text.replace(/[啊呢吧嘛呀]$/, "").trim();
  return text;
}

/** Key used to decide whether two entries are the same fact. */
export function factKey(line) {
  return normalizeFact(line)
    .toLowerCase()
    .replace(/[\s，。、！？!?；;：:,.…~～"'“”‘’()（）\-—_]/g, "");
}

function bigrams(value) {
  const out = new Set();
  const text = String(value || "");
  for (let i = 0; i < text.length - 1; i++) out.add(text.slice(i, i + 2));
  return out;
}

/** Bigram overlap. Uses the smaller set as denominator, so containment reads high. */
function overlap(a, b) {
  const setA = bigrams(a);
  const setB = bigrams(b);
  if (!setA.size || !setB.size) return 0;
  let shared = 0;
  for (const gram of setA) if (setB.has(gram)) shared += 1;
  return shared / Math.min(setA.size, setB.size);
}

/** True when one fact plainly restates the other with extra detail. */
function contains(a, b) {
  if (!a || !b || a === b) return false;
  return a.includes(b) || b.includes(a);
}

/** Split a memory document into entry lines, keeping pinned state. */
export function readEntries(memory) {
  const out = [];
  for (const raw of String(memory || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    // The seeded placeholder is not a fact.
    if (/^[（(]Agent 会把你交代过的长期事项记在这里[。）)]*$/.test(line)) continue;
    out.push({
      text: line.replace(BULLET, "").replace(PIN, "").trim(),
      pinned: /\[\[pin\]\]/i.test(line),
    });
  }
  return out;
}

/**
 * Decide what to do with a new fact.
 * @returns {{ kind: "duplicate"|"update"|"append", index?: number, text: string }}
 */
export function planWrite(entries, incoming, { similar = 0.72 } = {}) {
  const text = normalizeFact(incoming);
  if (!text) return { kind: "duplicate", text };

  const key = factKey(text);
  let bestIndex = -1;
  let bestScore = 0;
  let bestContained = false;

  entries.forEach((entry, index) => {
    const existingKey = factKey(entry.text);
    if (existingKey === key) {
      bestIndex = index;
      bestScore = 1;
      bestContained = false;
      return;
    }
    const score = overlap(key, existingKey);
    if (score > bestScore) {
      bestScore = score;
      bestIndex = index;
      bestContained = contains(key, existingKey);
    }
  });

  if (bestScore >= 1 && !bestContained) {
    return { kind: "duplicate", index: bestIndex, text };
  }
  if (bestContained || bestScore >= similar) {
    return { kind: "update", index: bestIndex, text };
  }
  return { kind: "append", text };
}

/**
 * Apply a fact to a memory document.
 * @returns {{ memory: string, kind: string, text: string }}
 */
export function mergeFact(memory, incoming, { maxEntries = 200, similar = 0.72 } = {}) {
  const entries = readEntries(memory);
  const plan = planWrite(entries, incoming, { similar });

  if (plan.kind === "duplicate") {
    return { memory, kind: "duplicate", text: plan.text };
  }

  if (plan.kind === "update" && plan.index >= 0) {
    const previous = entries[plan.index];
    entries[plan.index] = { text: plan.text, pinned: previous.pinned };
    return { memory: renderEntries(entries), kind: "update", text: plan.text };
  }

  entries.push({ text: plan.text, pinned: false });

  // Bounded: drop the oldest unpinned entries once the file is full.
  while (entries.length > maxEntries) {
    const victim = entries.findIndex((entry) => !entry.pinned);
    if (victim === -1) break;
    entries.splice(victim, 1);
  }

  return { memory: renderEntries(entries), kind: "append", text: plan.text };
}

export function renderEntries(entries) {
  const lines = entries.map((entry) =>
    entry.pinned ? `- ${entry.text} [[pin]]` : `- ${entry.text}`
  );
  return `# Memory\n\n${lines.join("\n")}\n`;
}

/**
 * Optional model rewrite: one short factual line, or "" when it cannot help.
 * Callers must fall back to the deterministic text on "" or on a throw.
 */
export function buildDistillMessages(rawLine, existing) {
  const recent = existing.slice(-15).map((e) => `- ${e.text}`).join("\n");
  return [
    {
      role: "system",
      content: `你把用户的一句口语整理成一条长期记忆。

要求：
- 只输出一条事实，不超过 24 个字，不加编号、项目符号或引号
- 保留时间、地点、人名、数字等关键信息
- 去掉「那个」「就是」「帮我记一下」这类口头语
- 如果这句话与已有记忆重复，只输出「DUPLICATE」
- 如果这句话没有值得长期记住的信息，只输出「NONE」`,
    },
    {
      role: "user",
      content: `已有记忆：\n${recent || "（空）"}\n\n这句话：${rawLine}`,
    },
  ];
}

/** Interpret the model's reply. */
export function interpretDistilled(reply) {
  const raw = String(reply || "").trim().replace(/^["“']|["”']$/g, "");
  if (!raw) return { kind: "none" };
  if (/^(DUPLICATE|重复)$/i.test(raw)) return { kind: "duplicate" };
  if (/^(NONE|无|没有)$/i.test(raw)) return { kind: "none" };

  // Models sometimes wrap the answer in chatter; take the most fact-like line.
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^[-*+]\s*/, "").replace(/^["“「']|["”」']$/g, "").trim())
    .filter((line) => line && !/^(好的|好|嗯|ok|OK|可以)[。！!，,]*$/.test(line));

  const candidate = lines.sort((a, b) => b.length - a.length)[0] || "";
  const cleaned = normalizeFact(candidate);
  if (!cleaned) return { kind: "none" };
  if (/^(DUPLICATE|重复)$/i.test(cleaned)) return { kind: "duplicate" };
  if (/^(NONE|无|没有)$/i.test(cleaned)) return { kind: "none" };
  return { kind: "fact", text: cleaned.slice(0, 120) };
}
