import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AudioPacer,
  approvalPrompt,
  completionReply,
  confirmationLine,
  followUpPrompt,
  isEcho,
  matchApprovalIntent,
  matchCompletionIntent,
  normalizeSpeech,
  rememberedLine,
  rememberSpoken,
  scopeForIntent,
  spokenAction,
} from "../src/speech.mjs";

test("pacer holds the speaking window for the audio length plus tail", async () => {
  const sent = [];
  const sleeps = [];
  const pacer = new AudioPacer({
    frameMs: 60,
    tailMs: 280,
    send: (f) => sent.push(f),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  const now = 1_000_000;
  await pacer.play(["a", "b", "c"], { now });

  assert.deepEqual(sent, ["a", "b", "c"]);
  assert.deepEqual(sleeps, [60, 60]);
  // 3 frames of 60 ms + 280 ms tail = 460 ms window
  assert.ok(pacer.isSpeaking(now + 459));
  assert.equal(pacer.isSpeaking(now + 460), false);

  pacer.stop();
  assert.equal(pacer.isSpeaking(now), false);
});

test("onFrame 在每帧真正发出时回调，顺序与帧一致", () => {
  // 回声参考必须按播放节奏逐帧喂。这个回调是那个修复的基础：
  // 一次性把整句塞进去，AEC 会拿「还没播到的未来音频」当参考，
  // 把用户真实说的话当成回声消掉（真机实测「确认」被削成「去。」）。
  const sent = [];
  const framed = [];
  const pacer = new AudioPacer({
    frameMs: 60,
    send: (f) => sent.push(f),
    sleep: async () => {},
  });
  return pacer
    .play(["a", "b", "c", "d"], { onFrame: (i) => framed.push(i) })
    .then(() => {
      assert.deepEqual(framed, [0, 1, 2, 3], "每一帧都要回调，且按顺序");
      assert.equal(framed.length, sent.length, "回调次数必须等于实际发出的帧数");
    });
});

test("normalizeSpeech drops punctuation and case", () => {
  assert.equal(normalizeSpeech("好的，我记下了！"), "好的我记下了");
  assert.equal(normalizeSpeech("OK  OK"), "okok");
});

test("isEcho recognises our own sentence coming back", () => {
  const spoken = [{ text: "这条要你确认一下：提醒：周五订四人桌。" }];
  const list = spoken.map((s) => s.text);
  assert.equal(isEcho("这条要你确认一下提醒周五订四人桌", list), true);
});

test("isEcho ignores short user replies that could legitimately be ours", () => {
  const list = ["好的，已经记下了。"];
  assert.equal(isEcho("好的", list), false);
  assert.equal(isEcho("确认", list), false);
});

test("isEcho keeps genuinely different user speech", () => {
  const list = ["这条要你确认一下：提醒：周五订四人桌。"];
  assert.equal(isEcho("帮我看看明天天气怎么样", list), false);
});

test("isEcho drops a short sentence of ours that comes back verbatim", () => {
  const list = ["好，记下了。"];
  assert.equal(isEcho("好记下了", list), true);
});

test("approval answers distinguish one-off from remembered decisions", () => {
  // Plain agreement covers this action only.
  assert.equal(matchApprovalIntent("好"), "allow");
  assert.equal(matchApprovalIntent("确认"), "allow");
  assert.equal(scopeForIntent("allow"), "once");
  assert.equal(rememberedLine("allow"), "", "a one-off decision must not claim to be remembered");

  // "以后都不用问" is a request for a standing permission, not a plain yes.
  assert.equal(matchApprovalIntent("以后都不用问了"), "allow-always");
  assert.equal(scopeForIntent("allow-always"), "always");
  assert.match(rememberedLine("allow-always"), /以后/);

  // Scoped to this conversation only.
  assert.equal(matchApprovalIntent("这次对话都不用问"), "allow-session");
  assert.equal(scopeForIntent("allow-session"), "session");
  assert.match(rememberedLine("allow-session"), /这次对话/);

  // Refusal never remembers anything.
  assert.equal(matchApprovalIntent("不用了"), "deny");
  assert.equal(scopeForIntent("deny"), "once");
  assert.equal(rememberedLine("deny"), "");
});

test("unrelated speech is not mistaken for an approval", () => {
  for (const text of ["明天天气怎么样", "帮我订个座位", "", "好什么好"]) {
    assert.equal(matchApprovalIntent(text), null, text);
  }
});

test("completion answers are recognised narrowly", () => {
  for (const text of ["做完了", "好了。", "搞定了", "done", "已经做完了"]) {
    assert.equal(matchCompletionIntent(text), "done", text);
  }
  for (const text of ["还没", "还没做完", "没做完", "先不用"]) {
    assert.equal(matchCompletionIntent(text), "not-done", text);
  }
  // "不用了 / 算了" ask us to stop, which is a different act from "not done yet".
  for (const text of ["不用了", "算了", "别再提醒了", "取消"]) {
    assert.equal(matchCompletionIntent(text), "cancel", text);
  }
  // Anything else must not be mistaken for an answer to the reminder.
  for (const text of ["帮我订个座位", "明天天气怎么样", "", "好"]) {
    assert.equal(matchCompletionIntent(text), null, text);
  }
});

test("the follow-up invites an answer instead of demanding one", () => {
  const line = followUpPrompt("取快递");
  assert.match(line, /做完跟我说一声/);
  assert.match(line, /取快递/);
  // A long reminder is shortened so the sentence stays speakable.
  const long = followUpPrompt("把季度汇报的最后一版发给张总和王总还有李总");
  assert.ok(long.length < 40, `too long: ${long}`);
  assert.equal(followUpPrompt(""), "");
});

test("completion replies differ for one-off and repeating reminders", () => {
  assert.equal(completionReply("done"), "好，这次记下了。");
  assert.match(completionReply("done", { repeatLabel: "每天" }), /下次还会提醒你/);
  assert.equal(completionReply("not-done"), "好，那我先留着。");
  assert.match(completionReply("cancel", { repeatLabel: "每天" }), /以后不再提醒/);
  assert.equal(completionReply(null), "");
});

test("confirmation lines distinguish the three outcomes", () => {
  // Denied.
  assert.equal(confirmationLine({ allowed: false, applied: null }), "好，这次就不记了。");
  // Reminder with no time.
  assert.match(
    confirmationLine({ allowed: true, applied: { ok: true, reminder: { dueAt: null } } }),
    /不会主动响/
  );
  // Repeating reminder says it will keep coming back.
  assert.match(
    confirmationLine({
      allowed: true,
      applied: { ok: true, reminder: { dueAt: "2026-12-10T00:00:00Z", repeatLabel: "每天" } },
    }),
    /每天都会提醒你/
  );
  // Ordinary write.
  assert.equal(
    confirmationLine({ allowed: true, applied: { ok: true, saved: "喜欢美式" } }),
    "好的，已经记下了。"
  );
  // Duplicate detection is reported honestly rather than as a fresh write.
  assert.match(
    confirmationLine({ allowed: true, applied: { ok: true, skipped: "already remembered" } }),
    /已经记过/
  );
});

test("rememberSpoken keeps a bounded recent window", () => {
  const list = [];
  for (let i = 0; i < 12; i++) rememberSpoken(list, `句子${i}`, { keep: 5, now: 1000 + i });
  assert.equal(list.length, 5);
  assert.equal(list.at(-1).text, "句子11");
});

test("rememberSpoken expires stale sentences", () => {
  const list = [];
  rememberSpoken(list, "很久以前", { now: 0 });
  rememberSpoken(list, "刚刚", { now: 200_000, ttlMs: 90_000 });
  assert.deepEqual(
    list.map((i) => i.text),
    ["刚刚"]
  );
});

test("待确认的动作说成人话，不是审批列表的格式", () => {
  // summary 是给审批列表看的：`提醒：开会 (明天早上八点)`。念出来像机器——
  // 真机实测用户听到的是「这条要你确认一下：提醒：开会 左括号明天早上八点右括号」。
  const action = {
    name: "reminders_add",
    payload: { text: "开会", when: "明天早上八点" },
    summary: "提醒：开会 (明天早上八点)",
  };
  const spoken = spokenAction(action);
  assert.equal(spoken, "提醒你「开会」，明天早上八点");
  assert.ok(!spoken.includes("："), `不该念出冒号：${spoken}`);
  assert.ok(!spoken.includes("("), `不该念出括号：${spoken}`);
});

test("各类动作都有自然的口语说法", () => {
  assert.equal(
    spokenAction({ name: "notes_write", payload: { title: "买菜" }, summary: "写笔记：买菜" }),
    "记一条笔记：买菜"
  );
  assert.equal(
    spokenAction({ name: "memory_append", payload: { line: "喜欢绿色" }, summary: "" }),
    "记住：喜欢绿色"
  );
  assert.equal(
    spokenAction({
      name: "calendar_add",
      payload: { summary: "产品评审", when: "下午三点" },
      summary: "",
    }),
    "加到日程：产品评审，下午三点"
  );
  assert.equal(
    spokenAction({ name: "reminder_schedule", payload: { match: "买菜", when: "周六上午" }, summary: "" }),
    "把「买菜」定在周六上午"
  );
});

test("确认句只由系统说一次，并且给出明确的两个选项", () => {
  // 原来提示词让模型问「要现在记下来吗」，网关又补一句「说确认我就记下」——
  // 同一件事问了两遍。现在确认只由 approvalPrompt 说。
  const line = approvalPrompt([
    { name: "reminders_add", payload: { text: "开会", when: "明天早上八点" }, summary: "" },
  ]);
  assert.match(line, /提醒你「开会」/);
  assert.match(line, /说「确认」我就记下/);
  assert.match(line, /说「取消」就算了/);
  // 一句话里不该出现两次提问。
  assert.equal((line.match(/说「确认」/g) || []).length, 1);
});

test("多件事一次确认，说明一共几件", () => {
  const line = approvalPrompt([
    { name: "reminders_add", payload: { text: "开会", when: "明天早上八点" }, summary: "" },
    { name: "notes_write", payload: { title: "买菜" }, summary: "" },
  ]);
  assert.match(line, /一共 2 件/);
  assert.match(line, /说「确认」/);
});

test("没有动作时不说话", () => {
  // 空数组时返回空串，调用方就不会白发一段语音。
  assert.equal(approvalPrompt([]), "");
  assert.equal(approvalPrompt(null), "");
  assert.equal(spokenAction(null), "");
});
