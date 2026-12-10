/**
 * The retry policy around the model call.
 *
 * This is worth its own test because the rule is invisible when things work: a
 * retry that should not happen only shows up as a timeout in production, at the
 * worst possible moment.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { chatWithOptionalRetry } from "../lib/agent.mjs";

function timeoutError() {
  const err = new Error("aborted");
  err.name = "AbortError";
  return err;
}

test("a successful call is made once, with tools as requested", async () => {
  const seen = [];
  const result = await chatWithOptionalRetry([{ role: "user", content: "hi" }], {
    useTools: true,
    request: async (opts) => {
      seen.push(opts);
      return "answer";
    },
  });

  assert.equal(result, "answer");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].tools, true);
});

test("a tool-path failure is retried once without tools", async () => {
  const seen = [];
  const result = await chatWithOptionalRetry([], {
    useTools: true,
    request: async (opts) => {
      seen.push(opts);
      if (opts.tools) throw new Error("search failed");
      return "plain answer";
    },
  });

  assert.equal(result, "plain answer");
  assert.deepEqual(
    seen.map((o) => o.tools),
    [true, false],
    "the retry must drop tools"
  );
});

test("a timeout is never retried, because the second attempt is what blows the ceiling", async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      chatWithOptionalRetry([], {
        useTools: true,
        request: async () => {
          calls += 1;
          throw timeoutError();
        },
      }),
    /aborted/
  );
  assert.equal(calls, 1, "retrying after a timeout only doubles the wall clock");
});

test("without tools there is nothing to drop, so no retry", async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      chatWithOptionalRetry([], {
        useTools: false,
        request: async () => {
          calls += 1;
          throw new Error("upstream 500");
        },
      }),
    /upstream 500/
  );
  assert.equal(calls, 1, "a retry without tools is the same call again");
});

test("a failing retry surfaces the second error, not the first", async () => {
  const seen = [];
  await assert.rejects(
    () =>
      chatWithOptionalRetry([], {
        useTools: true,
        request: async (opts) => {
          seen.push(opts.tools);
          throw new Error(opts.tools ? "first" : "second");
        },
      }),
    /second/
  );
  assert.deepEqual(seen, [true, false]);
});
