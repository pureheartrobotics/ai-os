/**
 * Memory selection.
 *
 * A long memory file injected whole makes every turn slow: the model must read
 * it before it can answer, and any edit invalidates the prompt cache.
 *
 * So we split it into two blocks:
 *   core     — profile plus the few facts we always want, byte-identical every
 *              turn, so DeepSeek's prefix cache keeps hitting.
 *   relevant — the handful of entries that actually match what was just said.
 *
 * Both are bounded, so a huge memory file cannot make the first token crawl.
 */
import { neutralizeField } from "./untrusted.mjs";

const BULLET = /^\s*(?:[-*+]|\d+[.)])\s+/;
const HEADING = /^\s*#{1,6}\s+/;
const PIN = /\[\[pin\]\]/i;

/** Split a memory document into headings and bullet entries. */
export function parseMemory(memory) {
  const entries = [];
  let order = 0;
  for (const raw of String(memory || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (HEADING.test(line)) continue;
    // The seeded placeholder is not a fact.
    if (/^[（(]Agent 会把你交代过的长期事项记在这里[。）)]*$/.test(line)) continue;
    entries.push({
      text: line.replace(BULLET, "").replace(PIN, "").trim(),
      pinned: PIN.test(line),
      order: order++,
    });
  }
  return entries.filter((entry) => entry.text);
}

function asciiWords(text) {
  return (text.toLowerCase().match(/[a-z0-9][a-z0-9._-]*/g) || []).filter(
    (word) => word.length > 1
  );
}

function cjkBigrams(text) {
  const out = new Set();
  const han = text.match(/[\u4e00-\u9fff]+/g) || [];
  for (const run of han) {
    if (run.length === 1) out.add(run);
    for (let i = 0; i < run.length - 1; i++) out.add(run.slice(i, i + 2));
  }
  return out;
}

function terms(text) {
  return { words: new Set(asciiWords(text)), grams: cjkBigrams(text) };
}

/**
 * Weight each term by how rare it is across the memory.
 * "琐事" appearing in 120 entries says almost nothing; "80" in one entry says a lot.
 */
function buildWeights(entries) {
  const df = new Map();
  for (const entry of entries) {
    const t = terms(entry.text);
    for (const gram of t.grams) df.set(gram, (df.get(gram) || 0) + 1);
    for (const word of t.words) df.set(`w:${word}`, (df.get(`w:${word}`) || 0) + 1);
  }
  const total = Math.max(1, entries.length);
  const weight = (key) => {
    const seen = df.get(key) || 0;
    if (!seen) return 0;
    return Math.log(total / seen) + 0.2;
  };
  return { weight, total };
}

/**
 * How well an entry matches the query. Lexical with idf weighting: cheap, and
 * good enough for short spoken turns where the words recur.
 */
export function scoreEntry(entry, query, weights = null) {
  const text = typeof query === "string" ? query : query.text || "";
  const q = typeof query === "string" ? terms(query) : query;
  const e = terms(entry.text);
  const w = weights || { weight: () => 1 };

  let score = 0;
  for (const gram of q.grams) if (e.grams.has(gram)) score += 2 * w.weight(gram);
  for (const word of q.words) if (e.words.has(word)) score += 3 * w.weight(`w:${word}`);

  // Numbers and dates ("8点", "3人") matter a lot in reminders.
  const queryNumbers = text.match(/\d+/g) || [];
  const entryNumbers = entry.text.match(/\d+/g) || [];
  for (const n of entryNumbers) {
    if (queryNumbers.includes(n)) score += 6;
  }
  return score;
}

/**
 * Pick the memory blocks for one turn.
 * @returns {{ core: string, relevant: string, stats: object }}
 */
export function selectMemory(
  memory,
  query,
  { coreChars = 420, relevantChars = 520, maxRelevant = 8 } = {}
) {
  const entries = parseMemory(memory);

  // Core must be identical for every query, or the prefix cache never hits.
  // Pinned entries first (stable order), then the earliest ones, both bounded.
  const ordered = [
    ...entries.filter((entry) => entry.pinned),
    ...entries.filter((entry) => !entry.pinned),
  ];
  const coreParts = [];
  let coreUsed = 0;
  for (const entry of ordered) {
    const line = `- ${entry.text}`;
    if (coreUsed + line.length + 1 > coreChars) break;
    coreParts.push(line);
    coreUsed += line.length + 1;
  }

  const q = terms(String(query || ""));
  q.text = String(query || "");
  const weights = buildWeights(entries);
  const chosenCore = new Set(coreParts.map((line) => line.slice(2)));

  const scored = entries
    .filter((entry) => !chosenCore.has(entry.text))
    .map((entry) => {
      const lexical = scoreEntry(entry, q, weights);
      // Recency only orders entries that already matched; on its own it must
      // never qualify anything, or unrelated recent notes fill every slot.
      const recency = entry.order / Math.max(1, entries.length);
      return { entry, lexical, score: lexical + recency * 0.05 };
    })
    .filter((item) => item.lexical > 0 || item.entry.pinned);

  // Keep only entries that are close to the best match, so a common word does
  // not drag in unrelated notes just because it appears everywhere.
  const best = scored.reduce((max, item) => Math.max(max, item.lexical), 0);
  const floor = best * 0.5;

  // When the turn names a number (a date, a time, an index), entries carrying a
  // different number are almost always the wrong one.
  const queryNumbers = (String(query || "").match(/\d+/g) || []).filter(Boolean);
  const numberMatches = (entry) => {
    if (!queryNumbers.length) return true;
    const numbers = entry.text.match(/\d+/g) || [];
    return numbers.some((n) => queryNumbers.includes(n));
  };
  const anyNumberMatch = queryNumbers.length
    ? scored.some((item) => numberMatches(item.entry))
    : false;

  const ranked = scored
    .filter((item) => item.entry.pinned || item.lexical >= floor)
    .filter((item) => !anyNumberMatch || item.entry.pinned || numberMatches(item.entry))
    .sort((a, b) => b.score - a.score)
    .slice(0, maxRelevant);

  const relevantParts = [];
  let relevantUsed = 0;
  for (const { entry } of ranked) {
    const line = `- ${entry.text}`;
    if (relevantUsed + line.length + 1 > relevantChars) break;
    relevantParts.push(line);
    relevantUsed += line.length + 1;
  }

  return {
    core: coreParts.join("\n"),
    relevant: relevantParts.join("\n"),
    stats: {
      entries: entries.length,
      coreEntries: coreParts.length,
      relevantEntries: relevantParts.length,
      coreChars: coreUsed,
      relevantChars: relevantUsed,
      totalChars: memory.length,
    },
  };
}

/** Render the memory section of a system prompt. Core first keeps the cache warm. */
/**
 * Render the memory section of a system prompt.
 *
 * Memory is the user's own writing, but it can be poisoned: a hijacked turn can
 * append a fact, and a fact that spells `[[ACTION:...]]` would then re-arm on
 * every reply. So each line is neutralised here rather than trusted because the
 * user owns it.
 */
export function renderMemoryBlocks({ core, relevant }) {
  const clean = (block) =>
    String(block || "")
      .split("\n")
      .map((line) => line.replace(/^\s*-\s*/, "").trim())
      .filter(Boolean)
      .map((line) => `- ${neutralizeField(line, { maxLength: 200 })}`)
      .join("\n");

  const parts = [];
  const coreText = clean(core);
  if (coreText) parts.push(coreText);
  const relevantText = clean(relevant);
  if (relevantText) parts.push(`（与本轮相关）\n${relevantText}`);
  return parts.join("\n");
}
