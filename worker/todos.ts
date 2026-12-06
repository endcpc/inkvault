/**
 * To-do service: reads tasks out of notes and writes ticks / new tasks back into them through the
 * same pipeline as app edits (version snapshot, optimistic version check, tags / links / reminder
 * index / embedding, live-sync notification).
 */
import { Hono } from "hono";
import type { AppEnv } from "./auth";
import { requireAuth } from "./auth";
import { newId, now } from "./util";
import { afterContentChange, notifySyncHub } from "./notes";
import {
  appendLine,
  buildTodoLine,
  fnv1a,
  groupOf,
  localParts,
  locateTask,
  mayContainTodos,
  normDate,
  normTime,
  parseQuickTodo,
  parseTodos,
  replaceLine,
  setTaskDone,
  sortKey,
  validTimeZone,
  zonedToUtc,
  type TodoGroup,
} from "./todo-parse.ts";
import { getSetting, getUserPrefs, putSetting } from "./sys-settings";

const TITLE_MAX = 500;

export interface TodoOut {
  id: string;
  note_id: string;
  note_title: string;
  folder_id: string | null;
  note_version: number;
  line: number;
  raw: string;
  raw_hash: string;
  text: string;
  done: boolean;
  due: string | null;
  remind: string | null;
  /** Reminder instant (epoch ms), for browser notifications. */
  remind_at: number | null;
  done_date: string | null;
  indent: number;
  group: TodoGroup;
}

export async function userTimeZone(db: D1Database, accountId: string): Promise<string> {
  return validTimeZone((await getUserPrefs(db, accountId)).timezone);
}

/** All tasks of the account (open ones always; done ones when includeDone), grouped and sorted. */
export async function listTodos(
  db: D1Database,
  accountId: string,
  opts: { folderId?: string | null; includeDone?: boolean; tz?: string; nowMs?: number } = {},
): Promise<{ todos: TodoOut[]; today: string; timezone: string }> {
  const tz = opts.tz ?? (await userTimeZone(db, accountId));
  const today = localParts(opts.nowMs ?? now(), tz).date;
  const params: unknown[] = [accountId];
  let folderSql = "";
  if (opts.folderId) {
    params.push(opts.folderId);
    folderSql = " AND folder_id = ?2";
  }
  const { results } = await db
    .prepare(
      `SELECT id, title, folder_id, version, content FROM notes
        WHERE account_id = ?1 AND deleted_at IS NULL AND archived = 0${folderSql}
          AND (content LIKE '%[ ]%' OR content LIKE '%[x]%' OR content LIKE '%[X]%')
        ORDER BY updated_at DESC
        LIMIT 1000`,
    )
    .bind(...params)
    .all<{ id: string; title: string; folder_id: string | null; version: number; content: string }>();

  const todos: TodoOut[] = [];
  for (const n of results ?? []) {
    if (!mayContainTodos(n.content)) continue;
    for (const t of parseTodos(n.content)) {
      if (t.done && !opts.includeDone) continue;
      todos.push({
        id: `${n.id}:${t.line}`,
        note_id: n.id,
        note_title: n.title,
        folder_id: n.folder_id,
        note_version: n.version,
        line: t.line,
        raw: t.raw,
        raw_hash: fnv1a(t.raw),
        text: t.text,
        done: t.done,
        due: t.due,
        remind: t.remind,
        remind_at: t.remind ? zonedToUtc(t.remind.slice(0, 10), t.remind.slice(11), tz) : null,
        done_date: t.doneDate,
        indent: t.indent,
        group: groupOf(t, today),
      });
    }
  }
  const order: Record<TodoGroup, number> = { overdue: 0, today: 1, upcoming: 2, nodate: 3, done: 4 };
  todos.sort((a, b) => {
    if (a.group !== b.group) return order[a.group] - order[b.group];
    if (a.group === "done") return (b.done_date ?? "").localeCompare(a.done_date ?? "");
    if (a.group === "nodate") return 0; // keep note order (recently edited notes first, then line order)
    return sortKey(a).localeCompare(sortKey(b));
  });
  return { todos, today, timezone: tz };
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

type MutateResult =
  | { ok: true; note: { id: string; title: string; version: number }; result: string }
  | { ok: false; error: "not_found" | "todo_moved" | "conflict" };

/**
 * Apply `fn` to a note's content and save it with an optimistic version check, retrying on a
 * concurrent save (fn re-runs on the fresh content, so line lookups stay correct).
 * fn returns the new content plus a result string, or an error code.
 */
export async function mutateNote(
  env: Env,
  accountId: string,
  noteId: string,
  fn: (content: string) => { content: string; result: string } | { error: "todo_moved" },
  source = "todo",
): Promise<MutateResult> {
  const db = env.DB;
  for (let attempt = 0; attempt < 3; attempt++) {
    const cur = await db
      .prepare(`SELECT id, title, content, version FROM notes WHERE id = ?1 AND account_id = ?2 AND deleted_at IS NULL`)
      .bind(noteId, accountId)
      .first<{ id: string; title: string; content: string; version: number }>();
    if (!cur) return { ok: false, error: "not_found" };
    const out = fn(cur.content);
    if ("error" in out) return { ok: false, error: out.error };
    if (out.content === cur.content) return { ok: true, note: { id: cur.id, title: cur.title, version: cur.version }, result: out.result };
    const ts = now();
    const results = await db.batch([
      db
        .prepare(
          `INSERT INTO note_versions (id, note_id, account_id, version, title, content, source, created_at)
           SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8 WHERE EXISTS (SELECT 1 FROM notes WHERE id = ?2 AND version = ?4)`,
        )
        .bind(newId(), noteId, accountId, cur.version, cur.title, cur.content, source, ts),
      db
        .prepare(`UPDATE notes SET content = ?3, version = version + 1, updated_at = ?4 WHERE id = ?1 AND account_id = ?2 AND version = ?5 AND deleted_at IS NULL`)
        .bind(noteId, accountId, out.content, ts, cur.version),
    ]);
    if (results[1]?.meta.changes) {
      await afterContentChange(env, accountId, noteId, out.content);
      await notifySyncHub(env, accountId, noteId, "update");
      return { ok: true, note: { id: cur.id, title: cur.title, version: cur.version + 1 }, result: out.result };
    }
  }
  return { ok: false, error: "conflict" };
}

/** Tick / untick the task identified by (line, raw line text). */
export function toggleTodo(env: Env, accountId: string, input: { noteId: string; line: number; raw: string; done: boolean; today: string }, source = "todo") {
  return mutateNote(
    env,
    accountId,
    input.noteId,
    (content) => {
      const idx = locateTask(content, input.line, input.raw);
      if (idx < 0) return { error: "todo_moved" as const };
      const lines = content.split("\n");
      const next = setTaskDone(lines[idx], input.done, input.today);
      return { content: replaceLine(content, idx, next), result: next };
    },
    source,
  );
}

/** Tick the task whose raw line hashes to `rawHash` (Telegram "Done" button: callback data is tiny). */
export function completeByHash(env: Env, accountId: string, input: { noteId: string; line: number; rawHash: string; today: string }) {
  return mutateNote(
    env,
    accountId,
    input.noteId,
    (content) => {
      const lines = content.split("\n");
      let idx = input.line < lines.length && fnv1a(lines[input.line]) === input.rawHash ? input.line : -1;
      if (idx < 0) {
        const hits = lines.map((l, i) => (fnv1a(l) === input.rawHash ? i : -1)).filter((i) => i >= 0);
        idx = hits.length === 1 ? hits[0] : -1;
      }
      if (idx < 0) return { error: "todo_moved" as const };
      const next = setTaskDone(lines[idx], true, input.today);
      return { content: replaceLine(content, idx, next), result: next };
    },
    "bot",
  );
}

/** Create a note through the normal pipeline. */
export async function createNoteWithContent(env: Env, accountId: string, title: string, content: string, folderId: string | null = null) {
  const id = newId();
  const ts = now();
  const cleanTitle = title.slice(0, TITLE_MAX);
  await env.DB.prepare(
    `INSERT INTO notes (id, account_id, folder_id, title, content, version, favorite, pinned, archived, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, 1, 0, 0, 0, ?6, ?6)`,
  )
    .bind(id, accountId, folderId, cleanTitle, content, ts)
    .run();
  await afterContentChange(env, accountId, id, content);
  await notifySyncHub(env, accountId, id, "create");
  return { id, title: cleanTitle, version: 1 };
}

const INBOX_TITLE = { "zh-TW": "待辦收件匣", en: "To-do inbox" } as const;

/** The note new to-dos go to: the configured one, else a note named "待辦收件匣" (created on demand). */
export async function inboxNote(env: Env, accountId: string): Promise<{ id: string; title: string }> {
  const db = env.DB;
  const configured = await getSetting(db, accountId, "todo_inbox_note_id");
  if (configured) {
    const n = await db
      .prepare(`SELECT id, title FROM notes WHERE id = ?1 AND account_id = ?2 AND deleted_at IS NULL`)
      .bind(configured, accountId)
      .first<{ id: string; title: string }>();
    if (n) return n;
  }
  const { locale } = await getUserPrefs(db, accountId);
  const existing = await db
    .prepare(`SELECT id, title FROM notes WHERE account_id = ?1 AND deleted_at IS NULL AND title IN (?2, ?3) ORDER BY created_at LIMIT 1`)
    .bind(accountId, INBOX_TITLE["zh-TW"], INBOX_TITLE.en)
    .first<{ id: string; title: string }>();
  const note = existing ?? (await createNoteWithContent(env, accountId, INBOX_TITLE[locale], ""));
  await putSetting(db, accountId, "todo_inbox_note_id", note.id);
  return { id: note.id, title: note.title };
}

/** Append a task line to a note (the inbox unless noteId is given). */
export async function addTodoLine(env: Env, accountId: string, line: string, noteId?: string | null, source = "todo") {
  const target = noteId ? { id: noteId, title: "" } : await inboxNote(env, accountId);
  const res = await mutateNote(env, accountId, target.id, (content) => ({ content: appendLine(content, line), result: line }), source);
  if (!res.ok) return res;
  return { ...res, line, noteTitle: res.note.title };
}

/** Validate "YYYY-MM-DD" / "YYYY-MM-DD HH:mm" from an API client. */
export function cleanDateTime(input: unknown, needTime: boolean): string | null {
  if (typeof input !== "string" || !input.trim()) return null;
  const m = /^(\d{4}-\d{1,2}-\d{1,2})(?:[ T](\d{1,2}:\d{2}))?$/.exec(input.trim());
  if (!m) return null;
  const d = normDate(m[1]);
  const t = m[2] ? normTime(m[2]) : null;
  if (!d || (needTime && !t)) return null;
  return t ? `${d} ${t}` : d;
}

/** Build a task line from free text (+ optional explicit due / remind). */
export function todoLineFromInput(text: string, opts: { due?: unknown; remind?: unknown }, nowMs: number, tz: string): string | null {
  const due = cleanDateTime(opts.due, false);
  const remind = cleanDateTime(opts.remind, true);
  if (due || remind) {
    const clean = text.replace(/\s+/g, " ").trim();
    return clean ? buildTodoLine(clean, { due: due ?? (remind ? remind.slice(0, 10) : null), remind }) : null;
  }
  const q = parseQuickTodo(text, nowMs, tz);
  return q.text ? buildTodoLine(q.text, { due: q.due, remind: q.remind }) : null;
}

// ---------------------------------------------------------------------------
// HTTP: /api/todos (session)
// ---------------------------------------------------------------------------

export const todoRoutes = new Hono<AppEnv>();
todoRoutes.use("*", requireAuth);

// GET /api/todos?folder_id=<id>&done=1
todoRoutes.get("/", async (c) => {
  const accountId = c.get("account").id;
  const res = await listTodos(c.env.DB, accountId, { folderId: c.req.query("folder_id") || null, includeDone: c.req.query("done") === "1" });
  return c.json(res);
});

// POST /api/todos {text, due?, remind?, note_id?}
todoRoutes.post("/", async (c) => {
  const accountId = c.get("account").id;
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const text = typeof body?.text === "string" ? body.text.slice(0, 2000) : "";
  if (!text.trim()) return c.json({ error: "invalid_body" }, 400);
  const tz = await userTimeZone(c.env.DB, accountId);
  const line = todoLineFromInput(text, { due: body?.due, remind: body?.remind }, now(), tz);
  if (!line) return c.json({ error: "invalid_body" }, 400);
  const noteId = typeof body?.note_id === "string" && body.note_id ? body.note_id : null;
  const res = await addTodoLine(c.env, accountId, line, noteId);
  if (!res.ok) return c.json({ error: res.error }, res.error === "not_found" ? 404 : 409);
  return c.json({ ok: true, line, note: res.note }, 201);
});

// POST /api/todos/toggle {note_id, line, raw, done}
todoRoutes.post("/toggle", async (c) => {
  const accountId = c.get("account").id;
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body.note_id !== "string" || typeof body.line !== "number" || typeof body.raw !== "string" || typeof body.done !== "boolean") {
    return c.json({ error: "invalid_body" }, 400);
  }
  const tz = await userTimeZone(c.env.DB, accountId);
  const res = await toggleTodo(c.env, accountId, {
    noteId: body.note_id,
    line: body.line,
    raw: body.raw,
    done: body.done,
    today: localParts(now(), tz).date,
  });
  if (!res.ok) return c.json({ error: res.error }, res.error === "not_found" ? 404 : 409);
  return c.json({ ok: true, note: res.note, raw: res.result });
});
