/**
 * Telegram + Slack bots.
 *
 * Public webhooks (verified, no session):
 *   POST /api/hooks/telegram   X-Telegram-Bot-Api-Secret-Token must equal TELEGRAM_WEBHOOK_SECRET
 *   POST /api/hooks/slack      Slack slash command "/inkvault …", signed with SLACK_SIGNING_SECRET
 * Settings (session):
 *   GET    /api/bots/status
 *   POST   /api/bots/link-code               one-time binding code (10 minutes)
 *   POST   /api/bots/telegram/webhook        register the webhook (setWebhook + command menu)
 *   DELETE /api/bots/:platform/binding       unbind a chat
 *   POST   /api/bots/test                    send a test message to every bound chat
 *
 * Each feature is off (404 / "not configured") unless its secrets are set.
 */
import { Hono } from "hono";
import type { AppEnv } from "./auth";
import { requireAuth } from "./auth";
import { now, sha256Hex } from "./util";
import { botText, runBotCommand, parseCommand, type BotDeps, type BotTodo } from "./bot-commands.ts";
import {
  botEnv,
  parseDoneCallback,
  sendSlack,
  sendTelegram,
  telegramApi,
  verifySlackSignature,
  verifyTelegramSecret,
  type BotEnv,
} from "./bot-transport.ts";
import { localParts } from "./todo-parse.ts";
import { deleteSetting, getJsonSetting, getUserPrefs, putSetting } from "./sys-settings";
import { addTodoLine, completeByHash, createNoteWithContent, listTodos, toggleTodo, userTimeZone } from "./todos";
import type { Channels } from "./reminders";

const LINK_TTL_MS = 10 * 60 * 1000;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I

type Platform = "telegram" | "slack";
const BINDING_KEY: Record<Platform, string> = { telegram: "sys:tg_chat", slack: "sys:slack_chat" };

function newLinkCode(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}

/** Consume a binding code: returns the account it was issued for (and deletes it), or null. */
async function redeemLinkCode(db: D1Database, code: string): Promise<string | null> {
  const clean = code.trim().toUpperCase().replace(/[\s-]/g, "");
  if (!/^[A-Z0-9]{8}$/.test(clean)) return null;
  const h = await sha256Hex(clean);
  const { results } = await db
    .prepare(`SELECT account_id, value FROM settings WHERE key = 'sys:bot_link'`)
    .all<{ account_id: string; value: string }>();
  for (const r of results ?? []) {
    try {
      const v = JSON.parse(r.value) as { h: string; exp: number };
      if (v.h === h && v.exp > now()) {
        const del = await db.prepare(`DELETE FROM settings WHERE account_id = ?1 AND key = 'sys:bot_link' AND value = ?2`).bind(r.account_id, r.value).run();
        return del.meta.changes ? r.account_id : null; // single use
      }
    } catch {
      /* ignore malformed */
    }
  }
  return null;
}

async function accountForTelegramChat(db: D1Database, chatId: number | string): Promise<string | null> {
  const { results } = await db.prepare(`SELECT account_id, value FROM settings WHERE key = 'sys:tg_chat'`).all<{ account_id: string; value: string }>();
  for (const r of results ?? []) {
    try {
      if (String((JSON.parse(r.value) as { chat_id: unknown }).chat_id) === String(chatId)) return r.account_id;
    } catch {
      /* ignore */
    }
  }
  return null;
}

async function accountForSlackUser(db: D1Database, teamId: string, userId: string): Promise<string | null> {
  const { results } = await db.prepare(`SELECT account_id, value FROM settings WHERE key = 'sys:slack_chat'`).all<{ account_id: string; value: string }>();
  for (const r of results ?? []) {
    try {
      const v = JSON.parse(r.value) as { team_id: string; user_id: string };
      if (v.team_id === teamId && v.user_id === userId) return r.account_id;
    } catch {
      /* ignore */
    }
  }
  return null;
}

/** Wire the pure command handler to D1 for one account. */
async function depsFor(env: Env, accountId: string, nowMs: number): Promise<BotDeps> {
  const db = env.DB;
  const prefs = await getUserPrefs(db, accountId);
  const tz = await userTimeZone(db, accountId);
  const today = localParts(nowMs, tz).date;
  return {
    now: nowMs,
    tz,
    locale: prefs.locale,
    async listToday() {
      const { todos } = await listTodos(db, accountId, { tz, nowMs });
      return todos
        .filter((t) => t.group === "overdue" || t.group === "today")
        .map<BotTodo>((t) => ({ noteId: t.note_id, noteTitle: t.note_title, line: t.line, raw: t.raw, text: t.text, due: t.due, remind: t.remind, group: t.group }));
    },
    async addTodoLine(line) {
      const res = await addTodoLine(env, accountId, line, null, "bot");
      if (!res.ok) throw new Error(res.error);
      return { noteTitle: res.noteTitle };
    },
    async complete(t) {
      const res = await toggleTodo(env, accountId, { noteId: t.noteId, line: t.line, raw: t.raw, done: true, today }, "bot");
      return res.ok;
    },
    async createNote(title, content) {
      return createNoteWithContent(env, accountId, title, content);
    },
  };
}

const BIND_MSG = {
  "zh-TW": { ok: "🔗 已綁定 Inkvault!之後的提醒會送到這裡。輸入 /help 查看指令。", bad: "綁定碼無效或已過期。請在 Inkvault → 設定 → 機器人 重新產生。", need: "這個聊天室尚未綁定。請在 Inkvault → 設定 → 機器人 產生綁定碼,然後傳送 /start 綁定碼。" },
  en: { ok: "🔗 Linked to Inkvault! Reminders will arrive here. Send /help for commands.", bad: "That code is invalid or expired. Create a new one in Inkvault → Settings → Bots.", need: "This chat is not linked yet. Create a code in Inkvault → Settings → Bots, then send /start <code>." },
} as const;

// ---------------------------------------------------------------------------
// Public webhooks
// ---------------------------------------------------------------------------

export const botHookRoutes = new Hono<AppEnv>();

/** Exported for tests: handle one Telegram update. */
export async function handleTelegramUpdate(env: Env, update: any, nowMs = Date.now()): Promise<void> {
  const cfg = botEnv(env);
  const token = cfg.TELEGRAM_BOT_TOKEN!;
  const db = env.DB;

  if (update?.callback_query) {
    const cq = update.callback_query;
    const chatId = cq.message?.chat?.id;
    const accountId = chatId !== undefined ? await accountForTelegramChat(db, chatId) : null;
    const parsed = typeof cq.data === "string" ? parseDoneCallback(cq.data) : null;
    let answer = "";
    if (accountId && parsed) {
      const prefs = await getUserPrefs(db, accountId);
      const tz = await userTimeZone(db, accountId);
      const res = await completeByHash(env, accountId, { ...parsed, today: localParts(nowMs, tz).date });
      answer = res.ok ? (prefs.locale === "en" ? "Done ✅" : "已完成 ✅") : botText(prefs.locale, "doneChanged");
      if (res.ok && cq.message?.message_id) {
        await telegramApi(token, "editMessageText", {
          chat_id: chatId,
          message_id: cq.message.message_id,
          text: `☑️ ${cq.message.text ?? ""}`.slice(0, 4000),
        });
      }
    }
    await telegramApi(token, "answerCallbackQuery", { callback_query_id: cq.id, text: answer || undefined });
    return;
  }

  const msg = update?.message;
  if (!msg || typeof msg.text !== "string" || msg.chat?.id === undefined) return;
  const chatId = msg.chat.id;
  const { cmd, args } = parseCommand(msg.text, true);
  const lang: "zh-TW" | "en" = typeof msg.from?.language_code === "string" && !msg.from.language_code.startsWith("zh") ? "en" : "zh-TW";

  if ((cmd === "start" || cmd === "bind") && args) {
    const accountId = await redeemLinkCode(db, args);
    if (accountId) {
      const title = msg.chat.title || [msg.chat.first_name, msg.chat.last_name].filter(Boolean).join(" ") || msg.chat.username || "";
      await putSetting(db, accountId, BINDING_KEY.telegram, JSON.stringify({ chat_id: chatId, title, bound_at: nowMs }));
      const L = (await getUserPrefs(db, accountId)).locale;
      await sendTelegram(token, chatId, BIND_MSG[L].ok);
    } else {
      await sendTelegram(token, chatId, BIND_MSG[lang].bad);
    }
    return;
  }

  const accountId = await accountForTelegramChat(db, chatId);
  if (!accountId) {
    await sendTelegram(token, chatId, BIND_MSG[lang].need);
    return;
  }
  if (cmd === "unbind") {
    await deleteSetting(db, accountId, BINDING_KEY.telegram);
    await sendTelegram(token, chatId, lang === "en" ? "Unlinked." : "已解除綁定。");
    return;
  }
  const deps = await depsFor(env, accountId, nowMs);
  const reply = await runBotCommand(msg.text, deps, { plainIsTodo: true });
  await sendTelegram(token, chatId, reply);
}

botHookRoutes.post("/telegram", async (c) => {
  const cfg = botEnv(c.env);
  if (!cfg.TELEGRAM_BOT_TOKEN || !cfg.TELEGRAM_WEBHOOK_SECRET) return c.json({ error: "not_found" }, 404);
  if (!(await verifyTelegramSecret(c.req.header("X-Telegram-Bot-Api-Secret-Token"), cfg.TELEGRAM_WEBHOOK_SECRET))) {
    return c.json({ error: "unauthorized" }, 401);
  }
  const update = await c.req.json().catch(() => null);
  try {
    await handleTelegramUpdate(c.env, update);
  } catch (err) {
    console.error("[bots] telegram update failed", err);
  }
  return c.json({ ok: true }); // always 200, or Telegram keeps retrying the same update
});

/** Exported for tests: handle one verified Slack slash command. Returns the ephemeral reply text. */
export async function handleSlackCommand(env: Env, form: URLSearchParams, nowMs = Date.now()): Promise<string> {
  const db = env.DB;
  const text = (form.get("text") ?? "").trim();
  const teamId = form.get("team_id") ?? "";
  const userId = form.get("user_id") ?? "";
  const channelId = form.get("channel_id") ?? "";
  const { cmd, args } = parseCommand(text);

  if (cmd === "bind" || cmd === "start") {
    const accountId = args ? await redeemLinkCode(db, args) : null;
    if (!accountId) return BIND_MSG["zh-TW"].bad + "\n" + BIND_MSG.en.bad;
    await putSetting(db, accountId, BINDING_KEY.slack, JSON.stringify({ team_id: teamId, user_id: userId, channel_id: channelId, bound_at: nowMs }));
    return BIND_MSG[(await getUserPrefs(db, accountId)).locale].ok.replace("/help", "/inkvault help");
  }
  const accountId = await accountForSlackUser(db, teamId, userId);
  if (!accountId) return BIND_MSG["zh-TW"].need.replace("/start", "/inkvault bind") + "\n" + BIND_MSG.en.need.replace("/start", "/inkvault bind");
  if (cmd === "unbind") {
    await deleteSetting(db, accountId, BINDING_KEY.slack);
    return "OK";
  }
  const deps = await depsFor(env, accountId, nowMs);
  const reply = await runBotCommand(text || "help", deps);
  return reply.replace(/(^|[\s:(:])\/(todo|today|done|note|help)\b/g, "$1/inkvault $2");
}

botHookRoutes.post("/slack", async (c) => {
  const cfg = botEnv(c.env);
  if (!cfg.SLACK_SIGNING_SECRET) return c.json({ error: "not_found" }, 404);
  const raw = await c.req.text();
  const ok = await verifySlackSignature({
    signingSecret: cfg.SLACK_SIGNING_SECRET,
    timestamp: c.req.header("X-Slack-Request-Timestamp"),
    signature: c.req.header("X-Slack-Signature"),
    rawBody: raw,
    nowSec: Math.floor(Date.now() / 1000),
  });
  if (!ok) return c.json({ error: "unauthorized" }, 401);
  let text: string;
  try {
    text = await handleSlackCommand(c.env, new URLSearchParams(raw));
  } catch (err) {
    console.error("[bots] slack command failed", err);
    text = "Inkvault error";
  }
  return c.json({ response_type: "ephemeral", text });
});

// ---------------------------------------------------------------------------
// Settings API (session)
// ---------------------------------------------------------------------------

export const botRoutes = new Hono<AppEnv>();
botRoutes.use("*", requireAuth);

function origin(url: string): string {
  return new URL(url).origin;
}

async function channelsOf(db: D1Database, accountId: string): Promise<Channels> {
  return {
    tg: await getJsonSetting<{ chat_id: string | number }>(db, accountId, BINDING_KEY.telegram),
    slack: await getJsonSetting<{ user_id?: string; channel_id?: string }>(db, accountId, BINDING_KEY.slack),
  };
}

botRoutes.get("/status", async (c) => {
  const cfg: BotEnv = botEnv(c.env);
  const db = c.env.DB;
  const accountId = c.get("account").id;
  const base = origin(c.req.url);
  const tgBinding = await getJsonSetting<{ chat_id: unknown; title?: string; bound_at?: number }>(db, accountId, BINDING_KEY.telegram);
  const slackBinding = await getJsonSetting<{ user_id?: string; bound_at?: number }>(db, accountId, BINDING_KEY.slack);

  let botUsername: string | null = null;
  let webhookUrl: string | null = null;
  let webhookError: string | null = null;
  if (cfg.TELEGRAM_BOT_TOKEN) {
    const [me, info] = await Promise.all([telegramApi(cfg.TELEGRAM_BOT_TOKEN, "getMe", {}), telegramApi(cfg.TELEGRAM_BOT_TOKEN, "getWebhookInfo", {})]);
    botUsername = me.ok ? (me.result?.username ?? null) : null;
    webhookUrl = info.ok ? info.result?.url || null : null;
    webhookError = info.ok ? info.result?.last_error_message ?? null : (me.description ?? null);
  }
  return c.json({
    telegram: {
      configured: !!cfg.TELEGRAM_BOT_TOKEN,
      secret_configured: !!cfg.TELEGRAM_WEBHOOK_SECRET,
      bot_username: botUsername,
      webhook_url: webhookUrl,
      expected_webhook_url: `${base}/api/hooks/telegram`,
      webhook_error: webhookError,
      bound: tgBinding ? { title: tgBinding.title ?? "", bound_at: tgBinding.bound_at ?? null } : null,
    },
    slack: {
      commands_configured: !!cfg.SLACK_SIGNING_SECRET,
      sender: cfg.SLACK_BOT_TOKEN ? "bot" : cfg.SLACK_WEBHOOK_URL ? "webhook" : null,
      request_url: `${base}/api/hooks/slack`,
      bound: slackBinding ? { user_id: slackBinding.user_id ?? "", bound_at: slackBinding.bound_at ?? null } : null,
    },
  });
});

botRoutes.post("/link-code", async (c) => {
  const accountId = c.get("account").id;
  const code = newLinkCode();
  const exp = now() + LINK_TTL_MS;
  await putSetting(c.env.DB, accountId, "sys:bot_link", JSON.stringify({ h: await sha256Hex(code), exp }));
  return c.json({ code, expires_at: exp });
});

botRoutes.post("/telegram/webhook", async (c) => {
  const cfg = botEnv(c.env);
  if (!cfg.TELEGRAM_BOT_TOKEN || !cfg.TELEGRAM_WEBHOOK_SECRET) return c.json({ error: "telegram_not_configured" }, 400);
  const url = `${origin(c.req.url)}/api/hooks/telegram`;
  if (!url.startsWith("https://")) return c.json({ error: "https_required", url }, 400);
  const res = await telegramApi(cfg.TELEGRAM_BOT_TOKEN, "setWebhook", {
    url,
    secret_token: cfg.TELEGRAM_WEBHOOK_SECRET,
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: true,
  });
  if (!res.ok) return c.json({ error: "telegram_error", detail: res.description ?? null }, 502);
  const prefs = await getUserPrefs(c.env.DB, c.get("account").id);
  const zh = prefs.locale !== "en";
  await telegramApi(cfg.TELEGRAM_BOT_TOKEN, "setMyCommands", {
    commands: [
      { command: "todo", description: zh ? "新增待辦(可加時間)" : "Add a to-do (optional time)" },
      { command: "today", description: zh ? "今天與逾期的待辦" : "Due today and overdue" },
      { command: "done", description: zh ? "完成待辦:/done 編號" : "Complete: /done <number>" },
      { command: "note", description: zh ? "快速建立筆記" : "Quick note" },
      { command: "help", description: zh ? "說明" : "Help" },
    ],
  });
  return c.json({ ok: true, url });
});

botRoutes.delete("/:platform/binding", async (c) => {
  const platform = c.req.param("platform") as Platform;
  if (platform !== "telegram" && platform !== "slack") return c.json({ error: "not_found" }, 404);
  await deleteSetting(c.env.DB, c.get("account").id, BINDING_KEY[platform]);
  return c.json({ ok: true });
});

botRoutes.post("/test", async (c) => {
  const cfg = botEnv(c.env);
  const accountId = c.get("account").id;
  const ch = await channelsOf(c.env.DB, accountId);
  const L = (await getUserPrefs(c.env.DB, accountId)).locale;
  const text = L === "en" ? "🔔 Test message from Inkvault. Reminders will arrive like this." : "🔔 這是 Inkvault 的測試訊息,提醒會像這樣送達。";
  const results: Record<string, boolean | null> = { telegram: null, slack: null };
  if (cfg.TELEGRAM_BOT_TOKEN && ch.tg) results.telegram = await sendTelegram(cfg.TELEGRAM_BOT_TOKEN, ch.tg.chat_id, text);
  if (cfg.SLACK_BOT_TOKEN && ch.slack?.user_id) results.slack = await sendSlack(cfg, ch.slack.user_id, text);
  else if (cfg.SLACK_WEBHOOK_URL) results.slack = await sendSlack({ SLACK_WEBHOOK_URL: cfg.SLACK_WEBHOOK_URL }, null, text);
  return c.json({ ok: Object.values(results).some((v) => v === true), results });
});

