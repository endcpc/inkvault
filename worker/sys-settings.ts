/**
 * Internal per-account state kept in the existing `settings` table (no schema change).
 * Keys starting with "sys:" are server-only: never returned by GET /api/settings and never
 * writable through PUT /api/settings.
 *
 *   sys:rem:<noteId>   reminder index for one note (see todo-parse.ts ReminderRow)
 *   sys:tg_chat        bound Telegram chat     {chat_id, title, bound_at}
 *   sys:slack_chat     bound Slack user        {team_id, user_id, channel_id, bound_at}
 *   sys:bot_link       pending one-time binding code {h: sha256(code), exp}
 *   sys:digest_last    local date of the last daily digest
 */
import { now } from "./util";

export const SYS_PREFIX = "sys:";
export const REM_PREFIX = "sys:rem:";

export async function getSetting(db: D1Database, accountId: string, key: string): Promise<string | null> {
  const row = await db.prepare(`SELECT value FROM settings WHERE account_id = ?1 AND key = ?2`).bind(accountId, key).first<{ value: string }>();
  return row?.value ?? null;
}

export async function getJsonSetting<T>(db: D1Database, accountId: string, key: string): Promise<T | null> {
  const raw = await getSetting(db, accountId, key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function putSettingStmt(db: D1Database, accountId: string, key: string, value: string): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO settings (account_id, key, value, updated_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(account_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .bind(accountId, key, value, now());
}

export async function putSetting(db: D1Database, accountId: string, key: string, value: string): Promise<void> {
  await putSettingStmt(db, accountId, key, value).run();
}

export async function deleteSetting(db: D1Database, accountId: string, key: string): Promise<void> {
  await db.prepare(`DELETE FROM settings WHERE account_id = ?1 AND key = ?2`).bind(accountId, key).run();
}

/**
 * Compare-and-swap a settings row: write `next` (or delete when null) only if the row still holds
 * `prev` (null = row must not exist). Returns false when someone else changed it first.
 */
export async function casSetting(db: D1Database, accountId: string, key: string, prev: string | null, next: string | null): Promise<boolean> {
  const ts = now();
  let res: D1Result;
  if (prev === null && next === null) return true;
  if (prev === null) {
    res = await db
      .prepare(`INSERT INTO settings (account_id, key, value, updated_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(account_id, key) DO NOTHING`)
      .bind(accountId, key, next, ts)
      .run();
  } else if (next === null) {
    res = await db.prepare(`DELETE FROM settings WHERE account_id = ?1 AND key = ?2 AND value = ?3`).bind(accountId, key, prev).run();
  } else {
    res = await db
      .prepare(`UPDATE settings SET value = ?4, updated_at = ?5 WHERE account_id = ?1 AND key = ?2 AND value = ?3`)
      .bind(accountId, key, prev, next, ts)
      .run();
  }
  return (res.meta?.changes ?? 0) > 0;
}

/** User-facing settings the to-do features read. */
export async function getUserPrefs(db: D1Database, accountId: string): Promise<{ timezone: string | null; locale: "zh-TW" | "en" }> {
  const { results } = await db
    .prepare(`SELECT key, value FROM settings WHERE account_id = ?1 AND key IN ('timezone', 'locale')`)
    .bind(accountId)
    .all<{ key: string; value: string }>();
  const map = Object.fromEntries((results ?? []).map((r) => [r.key, r.value]));
  return { timezone: map.timezone ?? null, locale: map.locale === "en" ? "en" : "zh-TW" };
}
