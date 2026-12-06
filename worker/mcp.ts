import { Hono } from "hono";
import type { AppEnv } from "./auth";
import { authenticateApiRequest } from "./api-keys";
import { newId, now } from "./util";
import { keywordSearch } from "./fts";
import { afterContentChange, notifySyncHub } from "./notes";
import { CHUNK_SIZE, handleRpc, type RpcRequest, type ToolOutcome } from "./mcp-protocol";
import { addTodoLine, listTodos, mutateNote, todoLineFromInput, userTimeZone } from "./todos";
import { localParts, parseTodos, replaceLine, setTaskDone } from "./todo-parse.ts";

/**
 * External (AI / tool) access to the notes, behind ENABLE_MCP_OAUTH=true and a Bearer API key
 * (`ink_…`) or OAuth access token.
 *
 * - `POST /mcp` — a real Model Context Protocol server (JSON-RPC 2.0 over the Streamable HTTP
 *   transport, stateless, JSON responses): initialize, ping, tools/list, tools/call.
 * - `GET/POST/PATCH/DELETE /mcp/notes…`, `GET /mcp/search` — the older plain REST endpoints.
 *
 * Both go through the same note operations below, so writes made by an AI client get version
 * snapshots, tags, wiki links, embeddings and live-sync notifications exactly like edits made
 * in the app.
 */
export const mcpRoutes = new Hono<AppEnv>();

const TITLE_MAX = 500;
const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

interface ApiCtx {
  env: Env;
  accountId: string;
  permissions: string[];
}

/** An error a client caused (bad id, missing permission, version conflict…). */
class OpError extends Error {
  constructor(
    public code: "forbidden" | "not_found" | "invalid_body" | "folder_not_found" | "version_conflict",
    public status: 400 | 403 | 404 | 409,
    message?: string,
    public extra?: Record<string, unknown>,
  ) {
    super(message ?? code);
  }
}

function need(ctx: ApiCtx, perm: "read" | "write" | "delete"): void {
  if (!ctx.permissions.includes(perm)) throw new OpError("forbidden", 403, `This API key lacks the "${perm}" permission`);
}

async function folderExists(db: D1Database, accountId: string, folderId: string): Promise<boolean> {
  const row = await db.prepare(`SELECT id FROM folders WHERE id = ?1 AND account_id = ?2`).bind(folderId, accountId).first();
  return row !== null && row !== undefined;
}

// ---------------------------------------------------------------------------
// Note operations (shared by the MCP tools and the REST routes)
// ---------------------------------------------------------------------------

async function opListNotes(ctx: ApiCtx, page: number, limit: number) {
  need(ctx, "read");
  page = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
  limit = Math.min(Math.max(Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 50, 1), 200);
  const { results } = await ctx.env.DB.prepare(
    `SELECT id, title, folder_id, version, favorite, pinned, archived, deleted_at, created_at, updated_at
       FROM notes
      WHERE account_id = ?1 AND deleted_at IS NULL
      ORDER BY updated_at DESC
      LIMIT ?2 OFFSET ?3`,
  )
    .bind(ctx.accountId, limit, (page - 1) * limit)
    .all();
  return { notes: results ?? [], page, limit };
}

async function opReadNote(ctx: ApiCtx, id: string, chunk: number) {
  need(ctx, "read");
  const note = await ctx.env.DB.prepare(
    `SELECT id, title, content, folder_id, version, favorite, pinned, archived, created_at, updated_at
       FROM notes
      WHERE id = ?1 AND account_id = ?2 AND deleted_at IS NULL`,
  )
    .bind(id, ctx.accountId)
    .first<{ content: string } & Record<string, unknown>>();
  if (!note) throw new OpError("not_found", 404, `Note ${id} not found`);
  chunk = Number.isFinite(chunk) && chunk > 0 ? Math.floor(chunk) : 0;
  const content = note.content ?? "";
  const totalChunks = Math.max(1, Math.ceil(content.length / CHUNK_SIZE));
  ctx.env.DB.prepare(`INSERT INTO mcp_requests (id, account_id, method, path, status, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`)
    .bind(newId(), ctx.accountId, "GET", `/mcp/notes/${id}`, 200, now())
    .run()
    .catch(() => {});
  return {
    note: { ...note, content: content.slice(chunk * CHUNK_SIZE, (chunk + 1) * CHUNK_SIZE) },
    chunk,
    total_chunks: totalChunks,
    chunk_size: CHUNK_SIZE,
  };
}

async function opCreateNote(ctx: ApiCtx, body: { title?: unknown; content?: unknown; folder_id?: unknown }) {
  need(ctx, "write");
  const title = typeof body.title === "string" ? body.title.slice(0, TITLE_MAX) : "";
  const content = typeof body.content === "string" ? body.content : "";
  const folderId = typeof body.folder_id === "string" && body.folder_id ? body.folder_id : null;
  if (folderId && !(await folderExists(ctx.env.DB, ctx.accountId, folderId))) {
    throw new OpError("folder_not_found", 400, `Folder ${folderId} not found`);
  }
  const ts = now();
  const id = newId();
  await ctx.env.DB.prepare(
    `INSERT INTO notes (id, account_id, folder_id, title, content, version, favorite, pinned, archived, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, 1, 0, 0, 0, ?6, ?6)`,
  )
    .bind(id, ctx.accountId, folderId, title, content, ts)
    .run();
  await afterContentChange(ctx.env, ctx.accountId, id, content);
  await notifySyncHub(ctx.env, ctx.accountId, id, "create");
  const note = await ctx.env.DB.prepare(`SELECT * FROM notes WHERE id = ?1`).bind(id).first();
  return { note };
}

interface NoteRow {
  id: string;
  title: string;
  content: string;
  folder_id: string | null;
  version: number;
}

async function opUpdateNote(
  ctx: ApiCtx,
  id: string,
  body: { title?: unknown; content?: unknown; folder_id?: unknown; base_version?: unknown; append?: unknown },
) {
  need(ctx, "write");
  const db = ctx.env.DB;
  const current = await db
    .prepare(`SELECT id, title, content, folder_id, version FROM notes WHERE id = ?1 AND account_id = ?2 AND deleted_at IS NULL`)
    .bind(id, ctx.accountId)
    .first<NoteRow>();
  if (!current) throw new OpError("not_found", 404, `Note ${id} not found`);
  if (typeof body.base_version === "number" && body.base_version !== current.version) {
    throw new OpError("version_conflict", 409, `Note changed since version ${body.base_version} (now ${current.version}); re-read it first`, {
      current_version: current.version,
    });
  }

  const title = typeof body.title === "string" ? body.title.slice(0, TITLE_MAX) : current.title;
  let content = typeof body.content === "string" ? body.content : current.content;
  if (typeof body.append === "string" && body.append) {
    content = content && !content.endsWith("\n") ? `${content}\n${body.append}` : `${content}${body.append}`;
  }
  const folderId =
    body.folder_id === null || body.folder_id === ""
      ? null
      : typeof body.folder_id === "string"
        ? body.folder_id
        : current.folder_id;
  if (folderId && folderId !== current.folder_id && !(await folderExists(db, ctx.accountId, folderId))) {
    throw new OpError("folder_not_found", 400, `Folder ${folderId} not found`);
  }

  const ts = now();
  const stmts: D1PreparedStatement[] = [];
  if (title !== current.title || content !== current.content) {
    // Same snapshot the app makes, so an AI edit can be undone from Version history.
    stmts.push(
      db
        .prepare(
          `INSERT INTO note_versions (id, note_id, account_id, version, title, content, source, created_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'api', ?7)`,
        )
        .bind(newId(), id, ctx.accountId, current.version, current.title, current.content, ts),
    );
  }
  stmts.push(
    db
      .prepare(
        `UPDATE notes SET title = ?3, content = ?4, folder_id = ?5, version = version + 1, updated_at = ?6
          WHERE id = ?1 AND account_id = ?2 AND version = ?7 AND deleted_at IS NULL`,
      )
      .bind(id, ctx.accountId, title, content, folderId, ts, current.version),
  );
  const results = await db.batch(stmts);
  const upd = results[results.length - 1];
  if (!upd || !upd.meta.changes) {
    // Someone saved in between: the batch's snapshot row is harmless, but report the conflict.
    throw new OpError("version_conflict", 409, "Note was modified concurrently; re-read it and retry");
  }
  if (content !== current.content) await afterContentChange(ctx.env, ctx.accountId, id, content);
  await notifySyncHub(ctx.env, ctx.accountId, id, "update");
  const note = await db.prepare(`SELECT * FROM notes WHERE id = ?1`).bind(id).first();
  return { note };
}

async function opDeleteNote(ctx: ApiCtx, id: string) {
  need(ctx, "delete");
  const ts = now();
  const res = await ctx.env.DB.prepare(
    `UPDATE notes SET deleted_at = ?3, purge_at = ?4, updated_at = ?3
      WHERE id = ?1 AND account_id = ?2 AND deleted_at IS NULL`,
  )
    .bind(id, ctx.accountId, ts, ts + TRASH_RETENTION_MS)
    .run();
  if (!res.meta.changes) throw new OpError("not_found", 404, `Note ${id} not found`);
  await notifySyncHub(ctx.env, ctx.accountId, id, "delete");
  return { ok: true };
}

async function opSearch(ctx: ApiCtx, q: string, limit = 50) {
  need(ctx, "read");
  q = q.trim();
  if (!q) return { results: [] };
  const hits = await keywordSearch(ctx.env.DB, ctx.accountId, q, Math.min(Math.max(limit, 1), 50));
  return {
    results: hits.map((h) => ({
      id: h.id,
      title: h.title,
      folder_id: h.folder_id,
      version: h.version,
      updated_at: h.updated_at,
      snippet: h.snippet,
    })),
  };
}

async function opListFolders(ctx: ApiCtx) {
  need(ctx, "read");
  const { results } = await ctx.env.DB.prepare(
    `SELECT id, parent_id, name, sort_order FROM folders WHERE account_id = ?1 ORDER BY sort_order, name`,
  )
    .bind(ctx.accountId)
    .all();
  return { folders: results ?? [] };
}

// ---------------------------------------------------------------------------
// To-dos
// ---------------------------------------------------------------------------

async function opListTodos(ctx: ApiCtx, filter: string, folderId: string) {
  need(ctx, "read");
  const f = filter || "open";
  const res = await listTodos(ctx.env.DB, ctx.accountId, { folderId: folderId || null, includeDone: f === "done" || f === "all" });
  const todos = res.todos.filter((t) => (f === "all" ? true : f === "open" ? !t.done : t.group === f));
  return {
    today: res.today,
    timezone: res.timezone,
    todos: todos.slice(0, 300).map((t) => ({
      note_id: t.note_id,
      note_title: t.note_title,
      line: t.line,
      text: t.text,
      done: t.done,
      due: t.due,
      remind: t.remind,
      group: t.group,
    })),
  };
}

async function opAddTodo(ctx: ApiCtx, args: Record<string, unknown>) {
  need(ctx, "write");
  const text = typeof args.text === "string" ? args.text.slice(0, 2000) : "";
  const tz = await userTimeZone(ctx.env.DB, ctx.accountId);
  const line = text.trim() ? todoLineFromInput(text, { due: args.due, remind: args.remind }, now(), tz) : null;
  if (!line) throw new OpError("invalid_body", 400, "text is required");
  const noteId = typeof args.note_id === "string" && args.note_id ? args.note_id : null;
  const res = await addTodoLine(ctx.env, ctx.accountId, line, noteId, "api");
  if (!res.ok) throw res.error === "not_found" ? new OpError("not_found", 404, `Note ${noteId} not found`) : new OpError("version_conflict", 409, "Note is busy; retry");
  return { ok: true, note_id: res.note.id, note_title: res.note.title, line };
}

async function opCompleteTodo(ctx: ApiCtx, args: Record<string, unknown>) {
  need(ctx, "write");
  const noteId = typeof args.note_id === "string" ? args.note_id : "";
  const line = typeof args.line === "number" ? args.line : Number(args.line);
  const text = typeof args.text === "string" ? args.text.trim() : "";
  const done = args.done !== false;
  const tz = await userTimeZone(ctx.env.DB, ctx.accountId);
  const today = localParts(now(), tz).date;
  const res = await mutateNote(
    ctx.env,
    ctx.accountId,
    noteId,
    (content) => {
      const todos = parseTodos(content);
      let t = todos.find((x) => x.line === line && (!text || x.text === text));
      if (!t && text) {
        const hits = todos.filter((x) => x.text === text);
        if (hits.length === 1) t = hits[0];
      }
      if (!t) return { error: "todo_moved" as const };
      const next = setTaskDone(t.raw, done, today);
      return { content: replaceLine(content, t.line, next), result: next };
    },
    "api",
  );
  if (!res.ok) {
    if (res.error === "not_found") throw new OpError("not_found", 404, `Note ${noteId} not found`);
    if (res.error === "todo_moved") throw new OpError("not_found", 404, "No matching to-do at that line; call list_todos again");
    throw new OpError("version_conflict", 409, "Note is busy; retry");
  }
  return { ok: true, note_id: noteId, line: res.result };
}

// ---------------------------------------------------------------------------
// MCP tools
// ---------------------------------------------------------------------------

type Args = Record<string, unknown>;
const argStr = (a: Args, k: string) => (typeof a[k] === "string" ? (a[k] as string) : "");
const argNum = (a: Args, k: string, d: number) =>
  typeof a[k] === "number" ? (a[k] as number) : typeof a[k] === "string" && a[k] !== "" ? Number(a[k]) : d;

async function callTool(ctx: ApiCtx, name: string, args: Args): Promise<unknown> {
  switch (name) {
    case "search_notes":
      return opSearch(ctx, argStr(args, "query"), argNum(args, "limit", 20));
    case "list_notes":
      return opListNotes(ctx, argNum(args, "page", 1), argNum(args, "limit", 50));
    case "read_note":
      return opReadNote(ctx, argStr(args, "id"), argNum(args, "chunk", 0));
    case "list_folders":
      return opListFolders(ctx);
    case "create_note":
      return opCreateNote(ctx, args);
    case "update_note":
      return opUpdateNote(ctx, argStr(args, "id"), { ...args, append: undefined });
    case "append_to_note":
      return opUpdateNote(ctx, argStr(args, "id"), { append: argStr(args, "text"), base_version: args.base_version });
    case "delete_note":
      return opDeleteNote(ctx, argStr(args, "id"));
    case "list_todos":
      return opListTodos(ctx, argStr(args, "filter"), argStr(args, "folder_id"));
    case "add_todo":
      return opAddTodo(ctx, args);
    case "complete_todo":
      return opCompleteTodo(ctx, args);
    default:
      return undefined;
  }
}

/** Run a tool for the protocol layer: client mistakes become tool errors the model can read. */
function toolRunner(ctx: ApiCtx) {
  return async (name: string, args: Args): Promise<ToolOutcome> => {
    try {
      return { ok: true, data: await callTool(ctx, name, args) };
    } catch (err) {
      if (err instanceof OpError) return { ok: false, code: err.code, message: err.message };
      throw err;
    }
  };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

/** Authenticate via API key or OAuth token. */
mcpRoutes.use("*", async (c, next) => {
  const auth = await authenticateApiRequest(c.env.DB, c.req.header("Authorization") ?? null);
  if (!auth) {
    c.header("WWW-Authenticate", 'Bearer realm="inkvault", error="invalid_token"');
    return c.json({ error: "unauthorized", hint: "Send 'Authorization: Bearer ink_…' (create a key in Inkvault → API Keys)" }, 401);
  }
  c.set("apiAccountId" as never, auth.accountId as never);
  c.set("apiPermissions" as never, auth.permissions as never);
  await next();
});

function ctxOf(c: { env: Env; get: (k: never) => unknown }): ApiCtx {
  return { env: c.env, accountId: c.get("apiAccountId" as never) as string, permissions: c.get("apiPermissions" as never) as string[] };
}

function opErrorResponse(c: any, err: unknown) {
  if (err instanceof OpError) return c.json({ error: err.code, message: err.message, ...(err.extra ?? {}) }, err.status);
  throw err;
}

// MCP endpoint (Streamable HTTP). Stateless: no server-initiated stream, so GET is not offered.
mcpRoutes.post("/", async (c) => {
  const body = await c.req.json().catch(() => undefined);
  if (body === undefined) return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  const run = toolRunner(ctxOf(c));
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => handleRpc(m as RpcRequest, run)))).filter(Boolean);
    return out.length ? c.json(out) : c.body(null, 202);
  }
  const res = await handleRpc(body as RpcRequest, run);
  return res ? c.json(res) : c.body(null, 202);
});
mcpRoutes.get("/", (c) =>
  c.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Use POST for MCP (Streamable HTTP, stateless server)" } }, 405),
);
mcpRoutes.delete("/", (c) => c.body(null, 405));

// ---- REST (kept for existing scripts) ----

mcpRoutes.get("/notes", async (c) => {
  try {
    return c.json(await opListNotes(ctxOf(c), parseInt(c.req.query("page") || "1", 10), parseInt(c.req.query("limit") || "50", 10)));
  } catch (err) {
    return opErrorResponse(c, err);
  }
});

mcpRoutes.get("/notes/:id", async (c) => {
  try {
    return c.json(await opReadNote(ctxOf(c), c.req.param("id"), parseInt(c.req.query("chunk") || "0", 10)));
  } catch (err) {
    return opErrorResponse(c, err);
  }
});

mcpRoutes.post("/notes", async (c) => {
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") return c.json({ error: "invalid_body" }, 400);
  try {
    return c.json(await opCreateNote(ctxOf(c), body), 201);
  } catch (err) {
    return opErrorResponse(c, err);
  }
});

mcpRoutes.patch("/notes/:id", async (c) => {
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") return c.json({ error: "invalid_body" }, 400);
  try {
    return c.json(await opUpdateNote(ctxOf(c), c.req.param("id"), { ...body, append: undefined }));
  } catch (err) {
    return opErrorResponse(c, err);
  }
});

mcpRoutes.delete("/notes/:id", async (c) => {
  try {
    return c.json(await opDeleteNote(ctxOf(c), c.req.param("id")));
  } catch (err) {
    return opErrorResponse(c, err);
  }
});

mcpRoutes.get("/search", async (c) => {
  try {
    return c.json(await opSearch(ctxOf(c), c.req.query("q") ?? ""));
  } catch (err) {
    if (err instanceof OpError) return opErrorResponse(c, err);
    return c.json({ error: "search_failed" }, 500);
  }
});
