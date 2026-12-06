/**
 * Telegram / Slack wire helpers: request verification and outgoing API calls.
 * No bindings; `fetch` is injectable so tests run against a mock.
 */

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Secrets / config the bots read from the Worker env (all optional: features stay off without them). */
export interface BotEnv {
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  SLACK_SIGNING_SECRET?: string;
  SLACK_BOT_TOKEN?: string;
  SLACK_WEBHOOK_URL?: string;
}

export function botEnv(env: unknown): BotEnv {
  const e = (env ?? {}) as Record<string, unknown>;
  const s = (k: string) => (typeof e[k] === "string" && (e[k] as string).trim() ? (e[k] as string).trim() : undefined);
  return {
    TELEGRAM_BOT_TOKEN: s("TELEGRAM_BOT_TOKEN"),
    TELEGRAM_WEBHOOK_SECRET: s("TELEGRAM_WEBHOOK_SECRET"),
    SLACK_SIGNING_SECRET: s("SLACK_SIGNING_SECRET"),
    SLACK_BOT_TOKEN: s("SLACK_BOT_TOKEN"),
    SLACK_WEBHOOK_URL: validSlackWebhookUrl(s("SLACK_WEBHOOK_URL")) ? s("SLACK_WEBHOOK_URL") : undefined,
  };
}

const enc = new TextEncoder();

function hex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time string comparison (hash both sides so length / prefix do not leak). */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(a)), crypto.subtle.digest("SHA-256", enc.encode(b))]);
  const x = new Uint8Array(ha);
  const y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/** Telegram sends the `secret_token` given to setWebhook in this header on every update. */
export async function verifyTelegramSecret(header: string | null | undefined, expected: string | undefined): Promise<boolean> {
  if (!expected || !header) return false;
  return safeEqual(header, expected);
}

export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
}

/**
 * Slack request signing: X-Slack-Signature = "v0=" + HMAC-SHA256(signing secret, "v0:{ts}:{raw body}"),
 * with X-Slack-Request-Timestamp no more than 5 minutes from now (replay protection).
 */
export async function verifySlackSignature(opts: {
  signingSecret: string | undefined;
  timestamp: string | null | undefined;
  signature: string | null | undefined;
  rawBody: string;
  nowSec: number;
}): Promise<boolean> {
  const { signingSecret, timestamp, signature, rawBody, nowSec } = opts;
  if (!signingSecret || !timestamp || !signature) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > 300) return false;
  const expected = `v0=${await hmacSha256Hex(signingSecret, `v0:${timestamp}:${rawBody}`)}`;
  return safeEqual(signature, expected);
}

// ---------------------------------------------------------------------------
// Outgoing calls
// ---------------------------------------------------------------------------

export async function telegramApi(
  token: string,
  method: string,
  payload: Record<string, unknown>,
  f: FetchLike = fetch,
): Promise<{ ok: boolean; result?: any; description?: string }> {
  try {
    const res = await f(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = (await res.json().catch(() => null)) as { ok?: boolean; result?: unknown; description?: string } | null;
    return { ok: !!data?.ok, result: data?.result, description: data?.description ?? (res.ok ? undefined : `HTTP ${res.status}`) };
  } catch (err) {
    return { ok: false, description: err instanceof Error ? err.message : String(err) };
  }
}

/** Telegram callback_data for the "Done" button (max 64 bytes): d:<noteId>:<line>:<hash of the raw line>. */
export function doneCallbackData(noteId: string, line: number, rawHash: string): string {
  return `d:${noteId}:${line}:${rawHash}`;
}

export function parseDoneCallback(data: string): { noteId: string; line: number; rawHash: string } | null {
  const m = /^d:([0-9a-zA-Z-]{1,40}):(\d{1,6}):([0-9a-f]{8})$/.exec(data);
  return m ? { noteId: m[1], line: Number(m[2]), rawHash: m[3] } : null;
}

export async function sendTelegram(
  token: string,
  chatId: string | number,
  text: string,
  opts: { doneButton?: { data: string; label: string } } = {},
  f: FetchLike = fetch,
): Promise<boolean> {
  const payload: Record<string, unknown> = { chat_id: chatId, text: text.slice(0, 4000), disable_web_page_preview: true };
  if (opts.doneButton) payload.reply_markup = { inline_keyboard: [[{ text: opts.doneButton.label, callback_data: opts.doneButton.data }]] };
  return (await telegramApi(token, "sendMessage", payload, f)).ok;
}

/** Post to Slack: chat.postMessage with a bot token (to a user id = DM), else the incoming webhook. */
export async function sendSlack(env: BotEnv, target: string | null, text: string, f: FetchLike = fetch): Promise<boolean> {
  try {
    if (env.SLACK_BOT_TOKEN && target) {
      const res = await f("https://slack.com/api/chat.postMessage", {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8", Authorization: `Bearer ${env.SLACK_BOT_TOKEN}` },
        body: JSON.stringify({ channel: target, text, unfurl_links: false }),
      });
      const data = (await res.json().catch(() => null)) as { ok?: boolean } | null;
      return !!data?.ok;
    }
    if (env.SLACK_WEBHOOK_URL) {
      const res = await f(env.SLACK_WEBHOOK_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      return res.ok;
    }
  } catch (err) {
    console.error("[bots] slack send failed", err);
  }
  return false;
}

/** Slack only accepts webhook URLs on hooks.slack.com (avoid turning the Worker into an open proxy). */
export function validSlackWebhookUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.hostname === "hooks.slack.com";
  } catch {
    return false;
  }
}
