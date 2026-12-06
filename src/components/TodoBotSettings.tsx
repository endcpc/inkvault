import { useEffect, useState } from "preact/hooks";
import { api, ApiError } from "../api";
import type { BotStatus } from "../api";
import { persistSettings, settings } from "../store";
import { t } from "../i18n";
import { notificationsSupported, pollTodos } from "../todo-store";
import { Icon } from "./Icon";

function deviceTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function zoneList(): string[] {
  try {
    const fn = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf;
    if (fn) return fn("timeZone");
  } catch {
    /* old browser */
  }
  return [deviceTimeZone(), "UTC", "Asia/Taipei", "Asia/Tokyo", "Asia/Hong_Kong", "Europe/London", "America/New_York", "America/Los_Angeles"];
}

const DIGEST_TIMES = ["", "06:00", "07:00", "07:30", "08:00", "08:30", "09:00", "10:00", "12:00", "18:00", "21:00"];

function errText(err: unknown): string {
  if (err instanceof ApiError) {
    const d = err.data as { error?: string; detail?: string } | null;
    return [d?.error, d?.detail].filter(Boolean).join(": ") || err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

/** Settings sections: to-do reminders (time zone, digest, browser notifications) and chat bots. */
export function TodoBotSettings() {
  const tzSetting = settings.value.timezone ?? "";
  const device = deviceTimeZone();
  const [status, setStatus] = useState<BotStatus | null>(null);
  const [code, setCode] = useState<{ code: string; expires_at: number } | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function loadStatus() {
    try {
      setStatus(await api.botStatus());
    } catch (err) {
      setMsg(errText(err));
    }
  }

  useEffect(() => {
    void loadStatus();
  }, []);

  async function save(patch: Record<string, string>) {
    try {
      await persistSettings(patch);
      setMsg(t("saved2"));
      void pollTodos();
    } catch (err) {
      setMsg(errText(err));
    }
  }

  async function toggleBrowserNotify(on: boolean) {
    if (on && notificationsSupported() && Notification.permission === "default") {
      await Notification.requestPermission().catch(() => "denied");
    }
    await save({ todo_browser_notify: on ? "1" : "0" });
  }

  async function run(fn: () => Promise<unknown>, ok?: string) {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
      if (ok) setMsg(ok);
      await loadStatus();
    } catch (err) {
      setMsg(errText(err));
    } finally {
      setBusy(false);
    }
  }

  const tg = status?.telegram;
  const sl = status?.slack;
  const notifyOn = settings.value.todo_browser_notify === "1";
  const blocked = notificationsSupported() && Notification.permission === "denied";

  return (
    <>
      <div class="setting-group">
        <label class="setting-label">{t("todoSettings")}</label>
        <div class="setting-row">
          <span class="setting-row-label">{t("timezone")}</span>
          <select class="setting-select" value={tzSetting || device} onChange={(e) => void save({ timezone: e.currentTarget.value })}>
            {(zoneList().includes(tzSetting || device) ? zoneList() : [tzSetting || device, ...zoneList()]).map((z) => (
              <option key={z} value={z}>
                {z}
              </option>
            ))}
          </select>
        </div>
        {tzSetting && tzSetting !== device && (
          <button class="btn ghost small" onClick={() => void save({ timezone: device })}>
            {t("timezoneUseDevice", { tz: device })}
          </button>
        )}
        <div class="setting-row">
          <span class="setting-row-label">{t("digestTime")}</span>
          <select class="setting-select" value={settings.value.todo_digest_time ?? ""} onChange={(e) => void save({ todo_digest_time: e.currentTarget.value })}>
            {DIGEST_TIMES.map((v) => (
              <option key={v} value={v}>
                {v || t("digestOff")}
              </option>
            ))}
          </select>
        </div>
        {notificationsSupported() && (
          <label class="setting-check">
            <input type="checkbox" checked={notifyOn} onChange={(e) => void toggleBrowserNotify(e.currentTarget.checked)} /> {t("browserNotify")}
          </label>
        )}
        {notifyOn && blocked && <p class="setting-note warn">{t("browserNotifyDenied")}</p>}
      </div>

      <div class="setting-group bots-settings">
        <label class="setting-label">{t("botsTitle")}</label>
        <p class="setting-note">{t("botsIntro")}</p>

        <div class="bot-card">
          <div class="bot-card-head">
            <Icon name="chat" size={18} /> <strong>Telegram</strong>
            {tg?.bot_username && <span class="bot-handle">@{tg.bot_username}</span>}
            <span class={`bot-state ${tg?.bound ? "ok" : ""}`}>
              {!tg ? "…" : !tg.configured || !tg.secret_configured ? t("botNotConfigured") : tg.bound ? t("botBoundTo", { name: tg.bound.title || "chat" }) : t("botNotBound")}
            </span>
          </div>
          {tg?.configured && tg.secret_configured && (
            <>
              <div class="bot-line">
                <span class={`bot-pill ${tg.webhook_url === tg.expected_webhook_url ? "ok" : "warn"}`}>
                  {tg.webhook_url === tg.expected_webhook_url ? t("botWebhookOk") : t("botWebhookMissing")}
                </span>
                {tg.webhook_error && <span class="bot-error">{tg.webhook_error}</span>}
              </div>
              <div class="bot-actions">
                <button class="btn small" disabled={busy} onClick={() => void run(() => api.registerTelegramWebhook(), t("botWebhookOk"))}>
                  {t("botRegisterWebhook")}
                </button>
                {tg.bound && (
                  <button class="btn ghost small danger" disabled={busy} onClick={() => void run(() => api.unbindBot("telegram"))}>
                    {t("botUnbind")}
                  </button>
                )}
              </div>
            </>
          )}
        </div>

        <div class="bot-card">
          <div class="bot-card-head">
            <Icon name="chat" size={18} /> <strong>Slack</strong>
            <span class={`bot-state ${sl?.bound ? "ok" : ""}`}>
              {!sl ? "…" : !sl.commands_configured && !sl.sender ? t("botNotConfigured") : sl.bound ? t("botBoundTo", { name: sl.bound.user_id }) : t("botNotBound")}
            </span>
          </div>
          {sl && (sl.commands_configured || sl.sender) && (
            <>
              <div class="bot-line">
                {sl.sender && <span class="bot-pill ok">{sl.sender === "bot" ? t("botSlackSenderBot") : t("botSlackSenderWebhook")}</span>}
                {!sl.commands_configured && <span class="bot-pill warn">{t("botSlackCommandsOff")}</span>}
              </div>
              {sl.commands_configured && (
                <div class="bot-line">
                  <span class="setting-row-label">{t("botSlackRequestUrl")}</span>
                  <code class="bot-url">{sl.request_url}</code>
                </div>
              )}
              {sl.bound && (
                <div class="bot-actions">
                  <button class="btn ghost small danger" disabled={busy} onClick={() => void run(() => api.unbindBot("slack"))}>
                    {t("botUnbind")}
                  </button>
                </div>
              )}
            </>
          )}
        </div>

        <div class="bot-actions">
          <button class="btn primary small" disabled={busy} onClick={() => void run(async () => setCode(await api.botLinkCode()))}>
            <Icon name="link" size={15} /> {t("botLinkCode")}
          </button>
          <button
            class="btn small"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const r = await api.testBots();
                setMsg(r.ok ? t("botTestOk") : t("botTestFail"));
              })
            }
          >
            <Icon name="bell" size={15} /> {t("botTest")}
          </button>
        </div>
        {code && (
          <div class="bot-code">
            <div class="bot-code-value">{code.code}</div>
            {tg?.bot_username ? (
              <a class="bot-link" href={`https://t.me/${tg.bot_username}?start=${code.code}`} target="_blank" rel="noreferrer">
                {t("botLinkHintTelegram", { code: code.code })}
              </a>
            ) : (
              <div>{t("botLinkHintTelegram", { code: code.code })}</div>
            )}
            <div>{t("botLinkHintSlack", { code: code.code })}</div>
            <div class="setting-note">{t("botCodeExpires")}</div>
          </div>
        )}
        {msg && <p class="setting-note">{msg}</p>}
      </div>
    </>
  );
}
