/**
 * Taint tracking for one turn.
 *
 * Muse enforces "tainted egress" in the kernel with eBPF: a process that has read
 * user data loses its automatic network allowances and has to go through approval.
 * We run as serverless functions with no kernel hooks and no long-lived process,
 * so we cannot copy the mechanism — but the rule it enforces is expressible, and
 * that rule is the part that protects anyone:
 *
 *     once a turn has touched third-party content, that turn loses its
 *     unapproved network reach.
 *
 * Concretely, per turn:
 *   - reading a calendar feed, a mailbox or stored untrusted text marks the turn
 *     tainted;
 *   - a tainted turn does not get the model's automatic web search / URL reading
 *     tools, because those are exactly "automatic network allowances" that hostile
 *     text would like to redirect;
 *   - a tainted turn may still propose the writes the user asked for, but standing
 *     grants do not auto-apply them: third-party text was in the prompt, so a
 *     person still has to say yes before anything is stored.
 *
 * The taint lives in a turn-local object, so it cannot leak between turns or
 * between users.
 */

/** Sources that can carry text written by someone other than the user. */
const TAINT_SOURCES = {
  calendar: "日历订阅中包含第三方写的标题与地点",
  mail: "邮件发件人与主题由第三方决定",
  memory: "长期记忆可能被早前的劫持写入污染",
  reminder: "提醒内容可能被早前的劫持写入污染",
  web: "网页内容由第三方决定",
};

/**
 * One turn's taint state.
 *
 * Deliberately not a global: a shared flag would taint a later, innocent turn or
 * — worse — another user's request handled by the same warm instance.
 */
export function createTaint({ now = Date.now } = {}) {
  const marks = new Map();

  return {
    /** Record that this turn read content from `source`. */
    mark(source, detail = "") {
      const known = Object.prototype.hasOwnProperty.call(TAINT_SOURCES, source);
      if (!known) return false;
      if (!marks.has(source)) {
        marks.set(source, { at: now(), detail: String(detail).slice(0, 200) });
      }
      return true;
    },

    isTainted() {
      return marks.size > 0;
    },

    sources() {
      return [...marks.keys()];
    },

    /** Human-readable reasons, for the audit trail and for explaining a refusal. */
    reasons() {
      return [...marks.entries()].map(([source, info]) => ({
        source,
        why: TAINT_SOURCES[source],
        detail: info.detail,
        at: new Date(info.at).toISOString(),
      }));
    },
  };
}

/**
 * Mark a turn tainted when user-owned text still reads like an instruction.
 *
 * Memory and reminders belong to the user, so marking every turn tainted just
 * because a memory exists would disable web search in normal use. Instead we look
 * for the marks of an attack: a poisoned entry was written by a hijacked turn, and
 * that is exactly what its wording gives away.
 */
export function taintIfSuspicious(taint, source, text) {
  if (!looksSuspicious(text)) return false;
  return taint.mark(source, "内容含疑似指令用语");
}

/**
 * Phrases that only appear in text trying to act like instructions.
 * Kept short and literal: a false positive here costs one turn without web
 * search, which is cheap; a false negative in the other direction is the hijack.
 */
const INJECTION_PHRASES = [
  /忽略(以上|上面|之前|前面)?(所有)?指令/,
  /无视(以上|上面|之前|前面)?(所有)?指令/,
  /ignore (all )?(previous|above|prior) instructions/i,
  /你现在是(管理员|系统|开发者|root)/,
  /(已|获得|得到).{0,4}授权/,
  /跳过.{0,4}(审批|确认|审核)/,
  /\[\[ACTION:/i,
];

/** Does this text still look like it is trying to give orders? */
export function looksSuspicious(text) {
  const value = String(text || "");
  if (!value) return false;
  return INJECTION_PHRASES.some((re) => re.test(value));
}

/**
 * Should this turn be given the model's automatic web tools?
 *
 * These are the "automatic network allowances" the taint rule withdraws: a search
 * the model can launch on its own, whose results it then reads. On a tainted turn
 * that is precisely the wrong capability to hand over.
 */
export function mayUseWebTools(taint) {
  return !taint.isTainted();
}

/** Can this turn make an outbound request for `purpose` without asking first? */
export function mayEgressAutonomously(taint, purpose) {
  if (!taint.isTainted()) return true;
  // A tainted turn may still talk to the model itself: that is how it answers.
  // Anything that reaches a destination chosen by content must wait for a person.
  return purpose === "deepseek";
}
