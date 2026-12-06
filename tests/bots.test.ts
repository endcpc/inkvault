import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  verifyTelegramSecret,
  verifySlackSignature,
  sendTelegram,
  sendSlack,
  telegramApi,
  botEnv,
  doneCallbackData,
  parseDoneCallback,
  validSlackWebhookUrl,
} from "../worker/bot-transport.ts";
import { parseCommand, runBotCommand, type BotDeps, type BotTodo } from "../worker/bot-commands.ts";

// ---- request verification ----

test("Telegram webhook secret: exact match only", async () => {
  assert.equal(await verifyTelegramSecret("s3cret-token", "s3cret-token"), true);
  assert.equal(await verifyTelegramSecret("s3cret-tokeN", "s3cret-token"), false);
  assert.equal(await verifyTelegramSecret("", "s3cret-token"), false);
  assert.equal(await verifyTelegramSecret(null, "s3cret-token"), false);
  assert.equal(await verifyTelegramSecret("anything", undefined), false, "no secret configured = reject");
});

function slackSign(secret: string, ts: string, body: string): string {
  return "v0=" + createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex");
}

test("Slack signature: valid, tampered, wrong secret, stale timestamp", async () => {
  const secret = "8f742231b10e8888abcd99yyyzzz85a5";
  const body = "token=x&team_id=T1&user_id=U1&command=%2Finkvault&text=today";
  const nowSec = 1_765_000_000;
  const ts = String(nowSec - 10);
  const sig = slackSign(secret, ts, body);
  const base = { signingSecret: secret, timestamp: ts, signature: sig, rawBody: body, nowSec };
  assert.equal(await verifySlackSignature(base), true);
  assert.equal(await verifySlackSignature({ ...base, rawBody: body + "x" }), false, "tampered body");
  assert.equal(await verifySlackSignature({ ...base, signingSecret: "other" }), false, "wrong secret");
  assert.equal(await verifySlackSignature({ ...base, nowSec: nowSec + 600 }), false, "replayed after 5 minutes");
  assert.equal(await verifySlackSignature({ ...base, signature: null }), false);
  assert.equal(await verifySlackSignature({ ...base, signingSecret: undefined }), false);
});

// ---- outgoing calls (mocked fetch) ----

function mockFetch(reply: (url: string, body: any) => unknown, status = 200) {
  const calls: Array<{ url: string; body: any; headers: Record<string, string> }> = [];
  const f = async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, body, headers: (init?.headers ?? {}) as Record<string, string> });
    return new Response(JSON.stringify(reply(url, body)), { status });
  };
  return { f, calls };
}

test("sendTelegram posts sendMessage with an inline Done button", async () => {
  const { f, calls } = mockFetch(() => ({ ok: true, result: { message_id: 1 } }));
  const data = doneCallbackData("0b7c5a4e-1111-4222-8333-944445555666", 12, "deadbeef");
  assert.ok(new TextEncoder().encode(data).length <= 64, "Telegram callback_data limit");
  const ok = await sendTelegram("123:ABC", 42, "⏰ hi", { doneButton: { data, label: "✅" } }, f);
  assert.equal(ok, true);
  assert.equal(calls[0].url, "https://api.telegram.org/bot123:ABC/sendMessage");
  assert.equal(calls[0].body.chat_id, 42);
  assert.equal(calls[0].body.reply_markup.inline_keyboard[0][0].callback_data, data);
  assert.deepEqual(parseDoneCallback(data), { noteId: "0b7c5a4e-1111-4222-8333-944445555666", line: 12, rawHash: "deadbeef" });
  assert.equal(parseDoneCallback("d:../x:1:zz"), null);

  const bad = mockFetch(() => ({ ok: false, description: "Forbidden: bot was blocked by the user" }), 403);
  assert.equal(await sendTelegram("t", 1, "x", {}, bad.f), false);
  const res = await telegramApi("t", "getMe", {}, async () => {
    throw new Error("network down");
  });
  assert.deepEqual([res.ok, res.description], [false, "network down"]);
});

test("sendSlack: bot token → chat.postMessage DM; else incoming webhook; else nothing", async () => {
  const a = mockFetch(() => ({ ok: true }));
  assert.equal(await sendSlack({ SLACK_BOT_TOKEN: "xoxb-1" }, "U123", "hello", a.f), true);
  assert.equal(a.calls[0].url, "https://slack.com/api/chat.postMessage");
  assert.equal(a.calls[0].body.channel, "U123");
  assert.equal(a.calls[0].headers.Authorization, "Bearer xoxb-1");

  const b = mockFetch(() => ({}));
  assert.equal(await sendSlack({ SLACK_WEBHOOK_URL: "https://hooks.slack.com/services/T/B/X" }, null, "hello", b.f), true);
  assert.equal(b.calls[0].url, "https://hooks.slack.com/services/T/B/X");
  assert.deepEqual(b.calls[0].body, { text: "hello" });

  const c = mockFetch(() => ({}));
  assert.equal(await sendSlack({}, "U1", "hello", c.f), false);
  assert.equal(c.calls.length, 0);
});

test("bot env: features off unless set; webhook URL must be Slack's", () => {
  assert.deepEqual(botEnv({}), {
    TELEGRAM_BOT_TOKEN: undefined,
    TELEGRAM_WEBHOOK_SECRET: undefined,
    SLACK_SIGNING_SECRET: undefined,
    SLACK_BOT_TOKEN: undefined,
    SLACK_WEBHOOK_URL: undefined,
  });
  assert.equal(botEnv({ TELEGRAM_BOT_TOKEN: "  " }).TELEGRAM_BOT_TOKEN, undefined);
  assert.equal(botEnv({ SLACK_WEBHOOK_URL: "https://evil.example/x" }).SLACK_WEBHOOK_URL, undefined);
  assert.ok(validSlackWebhookUrl("https://hooks.slack.com/services/A/B/C"));
  assert.ok(!validSlackWebhookUrl("http://hooks.slack.com/services/A/B/C"));
});

// ---- command handling (fake deps) ----

function fakeDeps(locale: "zh-TW" | "en" = "zh-TW") {
  const added: string[] = [];
  const completed: BotTodo[] = [];
  const notes: Array<{ title: string; content: string }> = [];
  const items: BotTodo[] = [
    { noteId: "n1", noteTitle: "工作", line: 3, raw: "- [ ] 寄報價單 📅 2026-12-03", text: "寄報價單", due: "2026-12-03", remind: null, group: "overdue" },
    { noteId: "n2", noteTitle: "家", line: 0, raw: "- [ ] 買牛奶 ⏰ 2026-12-04 18:00", text: "買牛奶", due: null, remind: "2026-12-04 18:00", group: "today" },
    { noteId: "n2", noteTitle: "家", line: 1, raw: "- [ ] 買牛奶糖", text: "買牛奶糖", due: "2026-12-04", remind: null, group: "today" },
  ];
  const deps: BotDeps = {
    now: Date.parse("2026-12-04T01:42:00Z"),
    tz: "Asia/Taipei",
    locale,
    listToday: async () => items,
    addTodoLine: async (line) => {
      added.push(line);
      return { noteTitle: "待辦收件匣" };
    },
    complete: async (t) => {
      completed.push(t);
      return t.noteId !== "gone";
    },
    createNote: async (title, content) => {
      notes.push({ title, content });
      return { id: "new", title };
    },
  };
  return { deps, added, completed, notes, items };
}

test("parseCommand: slash, bot suffix, Slack sub-commands and plain text", () => {
  assert.deepEqual(parseCommand("/todo@InkvaultBot 買牛奶 明天"), { cmd: "todo", args: "買牛奶 明天" });
  assert.deepEqual(parseCommand("today"), { cmd: "today", args: "" });
  assert.deepEqual(parseCommand("today I must call", true), { cmd: "", args: "today I must call" }, "Telegram needs the slash");
  assert.deepEqual(parseCommand("買牛奶"), { cmd: "", args: "買牛奶" });
});

test("/todo parses the time and appends a task line to the inbox", async () => {
  const { deps, added } = fakeDeps();
  const reply = await runBotCommand("/todo 買牛奶 明天 9:00", deps);
  assert.deepEqual(added, ["- [ ] 買牛奶 📅 2026-12-05 ⏰ 09:00"]);
  assert.match(reply, /待辦收件匣/);
  assert.match(await runBotCommand("/todo", deps), /請在 \/todo 後面/);
  // Telegram: plain text = /todo
  await runBotCommand("回覆客戶 +30m", deps, { plainIsTodo: true });
  assert.equal(added[1], "- [ ] 回覆客戶 📅 2026-12-04 ⏰ 10:12");
});

test("/today lists overdue + today, numbered", async () => {
  const { deps } = fakeDeps();
  const reply = await runBotCommand("/today", deps);
  const lines = reply.split("\n");
  assert.equal(lines.length, 4);
  assert.match(lines[1], /^1\. 寄報價單 \(12\/03\) ⚠️逾期 — 工作$/);
  assert.match(lines[2], /^2\. 買牛奶 \(12\/04 18:00\) — 家$/);
  const empty = fakeDeps("en");
  empty.items.length = 0;
  assert.match(await runBotCommand("/list", empty.deps), /Nothing due today/);
});

test("/done by number or by text (exact match wins over partial)", async () => {
  const { deps, completed } = fakeDeps();
  assert.match(await runBotCommand("/done 1", deps), /已完成:寄報價單/);
  assert.equal(completed[0].noteId, "n1");
  assert.match(await runBotCommand("/done 買牛奶", deps), /已完成:買牛奶$/);
  assert.equal(completed[1].line, 0);
  assert.match(await runBotCommand("/done 牛奶", deps), /好幾項/);
  assert.match(await runBotCommand("/done 9", deps), /找不到/);
  assert.match(await runBotCommand("/done", deps), /例如/);
});

test("/note creates a note (first line = title); /help and unknown commands", async () => {
  const { deps, notes } = fakeDeps("en");
  assert.match(await runBotCommand("/note Idea\nline two\nline three", deps), /Created note "Idea"/);
  assert.deepEqual(notes[0], { title: "Idea", content: "line two\nline three\n" });
  assert.match(await runBotCommand("/help", deps, { plainIsTodo: true }), /Plain text messages are added as to-dos/);
  assert.match(await runBotCommand("/frobnicate", deps), /Unknown command/);
});
