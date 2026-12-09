import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cachedSummary,
  clearMailCache,
  describeMail,
  fetchSummary,
  mailConfig,
  mailPromptSection,
  resolveImapHost,
  wantsMail,
} from "../lib/mail.mjs";

const ENV = {
  MAIL_IMAP_USER: "someone@gmail.com",
  MAIL_IMAP_PASSWORD: "app-specific-password",
};

function fakeClient({ messages = [], unseen = 2, fail = null } = {}) {
  let released = false;
  let loggedOut = false;
  return {
    get released() {
      return released;
    },
    get loggedOut() {
      return loggedOut;
    },
    async connect() {
      if (fail) throw fail;
    },
    mailbox: { exists: messages.length, unseen },
    async getMailboxLock(mailbox, options) {
      assert.equal(mailbox, "INBOX");
      assert.equal(options?.readOnly, true, "the mailbox must be opened read-only");
      return {
        release: () => {
          released = true;
        },
      };
    },
    async *fetch(range, query) {
      assert.ok(query.envelope, "only envelopes are fetched");
      assert.ok(!query.bodyStructure, "never ask for the body");
      for (const message of messages) yield message;
    },
    async logout() {
      loggedOut = true;
    },
  };
}

test("provider presets cover the usual mailboxes", () => {
  assert.equal(resolveImapHost("a@gmail.com"), "imap.gmail.com");
  assert.equal(resolveImapHost("b@outlook.com"), "outlook.office365.com");
  assert.equal(resolveImapHost("c@qq.com"), "imap.qq.com");
  assert.equal(resolveImapHost("d@unknown.example"), "");
  assert.equal(
    resolveImapHost("e@unknown.example", { MAIL_IMAP_HOST: "mail.example.com" }),
    "mail.example.com"
  );
});

test("configuration needs a user, a password and a resolvable host", () => {
  assert.equal(mailConfig(ENV).configured, true);
  assert.equal(mailConfig({}).configured, false);
  assert.equal(mailConfig({ MAIL_IMAP_USER: "a@gmail.com" }).reason, "missing-credentials");
  assert.equal(
    mailConfig({ MAIL_IMAP_USER: "a@nowhere.test", MAIL_IMAP_PASSWORD: "x" }).reason,
    "unknown-provider"
  );
});

test("only mail questions trigger a fetch", () => {
  for (const text of ["有我的邮件吗", "看看收件箱", "any new email?", "谁给我发信了"]) {
    assert.equal(wantsMail(text), true, text);
  }
  for (const text of ["明天天气", "记一下买牛奶", "帮我订个座"]) {
    assert.equal(wantsMail(text), false, text);
  }
});

test("a summary keeps only sender, subject and flags", async () => {
  const client = fakeClient({
    messages: [
      {
        envelope: {
          from: [{ name: "张三", address: "zhang@example.com" }],
          subject: "季度汇报",
          date: "2026-12-09T08:00:00Z",
        },
        flags: new Set(),
      },
      {
        envelope: {
          from: [{ address: "noreply@example.com" }],
          subject: "验证码",
          date: "2026-12-09T09:00:00Z",
        },
        flags: new Set(["\\Seen"]),
      },
    ],
  });

  const result = await fetchSummary({ ...mailConfig(ENV) }, { clientFactory: async () => client });
  assert.equal(result.ok, true);
  assert.equal(result.messages.length, 2);
  // Newest first, by Date header.
  assert.equal(result.messages[0].subject, "验证码");
  assert.equal(result.messages[0].seen, true);
  assert.equal(result.messages[1].from, "张三");
  assert.equal(result.messages[1].seen, false);
  assert.equal(result.unread, 2, "unread comes from the server's UNSEEN count");
  // No body-ish fields may leak through.
  for (const message of result.messages) {
    assert.deepEqual(
      Object.keys(message).sort(),
      ["date", "from", "seen", "subject"],
      "the summary shape must stay minimal"
    );
  }
  assert.equal(client.released, true);
  assert.equal(client.loggedOut, true);
});

test("authentication failures are reported without leaking details", async () => {
  const error = new Error("AUTHENTICATIONFAILED Invalid credentials for someone@gmail.com");
  const client = fakeClient({ fail: error });
  const result = await fetchSummary({ ...mailConfig(ENV) }, { clientFactory: async () => client });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "auth-failed");
  assert.ok(!JSON.stringify(result).includes("someone@gmail.com"));
});

test("a timeout is classified as such", async () => {
  const client = fakeClient({ fail: new Error("Connection timeout") });
  const result = await fetchSummary({ ...mailConfig(ENV) }, { clientFactory: async () => client });
  assert.equal(result.reason, "timeout");
});

test("an unconfigured mailbox reports why instead of throwing", async () => {
  const result = await fetchSummary({ configured: false, reason: "missing-credentials" });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "missing-credentials");
});

test("descriptions read naturally for speech", async () => {
  const client = fakeClient({
    unseen: 1,
    messages: [
      {
        envelope: { from: [{ name: "张三" }], subject: "季度汇报", date: "2026-12-09T08:00:00Z" },
        flags: new Set(),
      },
    ],
  });
  const summary = await fetchSummary(mailConfig(ENV), { clientFactory: async () => client });
  const text = describeMail(summary);
  assert.match(text, /未读 1 封/);
  assert.match(text, /张三（未读）：季度汇报/);
  assert.equal(mailPromptSection({ ok: false }), "");
});

test("the mail module contains no way to send or modify mail", async () => {
  const { readFile } = await import("node:fs/promises");
  const { fileURLToPath } = await import("node:url");
  const path = await import("node:path");

  const dir = path.dirname(fileURLToPath(import.meta.url));
  const files = ["../lib/mail.mjs", "../api/me/mail.js"];
  const forbidden = [
    /\bsendMail\b/,
    /\bnodemailer\b/,
    /\bsmtp\b/i,
    /\.append\(/,
    /\.store\(/, // imapflow's flag/mutation entry point
    /messageFlagsAdd/,
    /messageFlagsRemove/,
    /messageDelete/,
    /messageMove/,
    /\bexpunge\b/i,
  ];

  for (const relative of files) {
    const source = await readFile(path.join(dir, relative), "utf8");
    // Strip comments: the prose above legitimately names what it does not do.
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/.*$/gm, "$1");
    for (const pattern of forbidden) {
      assert.ok(
        !pattern.test(code),
        `${relative} must not reference ${pattern} outside comments`
      );
    }
  }
});

test("the cache avoids a second round trip", async () => {
  clearMailCache();
  let calls = 0;
  const client = fakeClient({
    messages: [
      { envelope: { from: [{ name: "A" }], subject: "s" }, flags: new Set(["\\Seen"]) },
    ],
  });
  const config = mailConfig(ENV);
  const factory = async () => {
    calls += 1;
    return client;
  };

  const first = await cachedSummary(config, { clientFactory: factory, now: 1000 });
  assert.equal(first.ok, true);
  assert.equal(first.cached, undefined);

  const second = await cachedSummary(config, { clientFactory: factory, now: 2000 });
  assert.equal(second.cached, true);
  assert.equal(calls, 1, "a warm cache must not reconnect");

  const third = await cachedSummary(config, { clientFactory: factory, now: 1000 + 6 * 60 * 1000 });
  assert.equal(calls, 2, "an expired cache should refetch");
  assert.equal(third.cached, undefined);

  clearMailCache(config.user);
  await cachedSummary(config, { clientFactory: factory, now: 1000 + 6 * 60 * 1000 });
  assert.equal(calls, 3, "clearing forces a refetch");
});
