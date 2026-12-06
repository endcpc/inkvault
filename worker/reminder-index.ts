/**
 * Keeps the per-note reminder index (settings row "sys:rem:<noteId>") in step with note content.
 * Called from afterContentChange(), so edits from the app, MCP clients and the bots are all covered.
 */
import { parseTodos, rebuildReminderRow, validTimeZone, type ReminderRow } from "./todo-parse.ts";
import { casSetting, getSetting, getUserPrefs, REM_PREFIX } from "./sys-settings";
import { now } from "./util";

function parseRow(raw: string | null): ReminderRow | null {
  if (!raw) return null;
  try {
    const r = JSON.parse(raw) as ReminderRow;
    return Array.isArray(r.items) && Array.isArray(r.sent) ? r : null;
  } catch {
    return null;
  }
}

export async function syncReminderIndex(db: D1Database, accountId: string, noteId: string, content: string, tzOverride?: string): Promise<void> {
  const key = REM_PREFIX + noteId;
  const hasReminder = parseTodos(content).some((t) => !t.done && t.remind);
  for (let attempt = 0; attempt < 3; attempt++) {
    const prevRaw = await getSetting(db, accountId, key);
    if (!hasReminder) {
      if (prevRaw === null || (await casSetting(db, accountId, key, prevRaw, null))) return;
      continue;
    }
    const tz = validTimeZone(tzOverride ?? (await getUserPrefs(db, accountId)).timezone);
    const next = rebuildReminderRow(parseRow(prevRaw), noteId, content, tz, now());
    const nextRaw = next ? JSON.stringify(next) : null;
    if (nextRaw === prevRaw) return;
    if (await casSetting(db, accountId, key, prevRaw, nextRaw)) return;
  }
  console.warn("[reminders] index update lost a race", noteId);
}

/** Re-index every note with to-dos (after the user changes their time zone). */
export async function rebuildAllReminders(db: D1Database, accountId: string, tz: string): Promise<number> {
  const { results } = await db
    .prepare(`SELECT id, content FROM notes WHERE account_id = ?1 AND deleted_at IS NULL AND (content LIKE '%⏰%' OR content LIKE '%@remind(%')`)
    .bind(accountId)
    .all<{ id: string; content: string }>();
  for (const n of results ?? []) await syncReminderIndex(db, accountId, n.id, n.content, tz);
  return results?.length ?? 0;
}

export { parseRow as parseReminderRow };
