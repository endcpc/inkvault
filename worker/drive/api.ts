/**
 * /api/drive/* — JSON API for the Drive view (port of d1-driver's functions/api/[[path]].js plus
 * Inkvault additions: stable file URLs, note attachments, reference info).
 *
 *   GET  /list?path=/                → folder listing (each item carries uid + refs count)
 *   GET  /dirs                       → all folders (move/copy dialog)
 *   GET  /usage                      → storage stats
 *   GET  /download?path=             → file bytes (attachment)
 *   GET  /file/:uid[/:name]          → file bytes by stable id (inline; Range; used by notes)
 *   GET  /node/:uid                  → metadata + the notes that reference it
 *   POST /mkdir      {path}
 *   POST /upload-init   {path,size,mime}            → {id}
 *   POST /attach-init   {note_id,name,size,mime}    → {id,path}   (into /筆記附件/<note>/)
 *   POST /upload-piece?id=&seq=  (binary body ≤ 4 MiB)
 *   POST /upload-finish {id,size}                   → {uid,url,path,name,mime,size}
 *   POST /upload-abort  {id}
 *   POST /delete     {path, force?}  (423 referenced_by_notes unless force)
 *   POST /move       {from,to, force?}
 *   POST /copy       {from,to}
 *
 * Auth: web session cookie, or HTTP Basic with ADMIN_USERNAME / ADMIN_PASSWORD.
 */
import { Hono } from "hono";
import type { AppEnv } from "../auth";
import { requireAuthOrBasic } from "../auth";
import * as store from "./store";
import { serveNode } from "./http";
import { DRIVE_FILE_PREFIX, notesReferencing } from "./refs";

export const ATTACH_DIR = "/筆記附件";

type DriveEnv = Env & { DRIVE_MAX_FILE_MB?: string };

export const driveRoutes = new Hono<AppEnv>();
driveRoutes.use("*", requireAuthOrBasic);

driveRoutes.onError((err, c) => {
  if (err instanceof store.StoreError) return c.json({ error: err.code, detail: err.message }, err.status as 400);
  console.error("drive_api_error", err instanceof Error ? err.stack : String(err));
  return c.json({ error: "internal_error" }, 500);
});

function db(c: { env: Env }): D1Database {
  const d = c.env.DRIVE_DB;
  if (!d) throw new store.StoreError('D1 binding "DRIVE_DB" is not configured', 500, "drive_not_configured");
  return d;
}

async function readJson(c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown>> {
  try {
    const v = await c.req.json();
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function fileUrl(node: { uid: string; name: string }): string {
  return DRIVE_FILE_PREFIX + node.uid + "/" + encodeURIComponent(node.name).replace(/[()']/g, (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase());
}

export function itemDto(row: store.NodeRow & { refs?: number }) {
  return {
    uid: row.uid,
    name: row.name,
    path: row.path,
    type: row.is_folder ? "folder" : "file",
    size: row.size,
    mime: row.mime,
    refs: Number(row.refs ?? 0),
    url: row.is_folder ? null : fileUrl(row),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** Folder name for a note's attachments: readable title + short id (id keeps it unique & stable). */
export function attachFolderName(noteId: string, title: string | null | undefined): string {
  const t = store.safeFileName((title ?? "").replace(/\s+/g, " ").trim().slice(0, 40), "未命名筆記");
  return `${t} · ${noteId.replace(/-/g, "").slice(0, 8)}`;
}

// ── Reads ───────────────────────────────────────────────────────────────────
driveRoutes.get("/list", async (c) => {
  const path = store.normPath(c.req.query("path") || "/");
  const node = await store.getNode(db(c), path);
  if (!node) return c.json({ error: "not_found", detail: "Folder not found" }, 404);
  if (!node.is_folder) return c.json({ error: "not_a_folder" }, 400);
  const children = await store.listChildren(db(c), path);
  return c.json({ path, items: children.map(itemDto) });
});

driveRoutes.get("/dirs", async (c) => c.json({ folders: await store.listAllFolders(db(c)) }));

driveRoutes.get("/usage", async (c) => c.json(await store.getUsage(db(c))));

driveRoutes.on(["GET", "HEAD"], "/download", async (c) => {
  const path = store.assertChildPath(c.req.query("path") || "");
  const node = await store.getNode(db(c), path);
  if (!node) return c.json({ error: "not_found" }, 404);
  if (node.is_folder) return c.json({ error: "is_folder" }, 400);
  return serveNode(c.req.raw, db(c), node, { download: c.req.query("inline") !== "1" });
});

const serveByUid = async (c: { req: { param: (k: string) => string; raw: Request; query: (k: string) => string | undefined }; env: Env; json: (o: unknown, s?: number) => Response }) => {
  const node = await store.getNodeByUid(db(c), c.req.param("uid"));
  if (!node || node.is_folder) return c.json({ error: "not_found" }, 404);
  return serveNode(c.req.raw, db(c), node, { download: c.req.query("download") === "1" });
};
driveRoutes.on(["GET", "HEAD"], "/file/:uid", (c) => serveByUid(c as never));
driveRoutes.on(["GET", "HEAD"], "/file/:uid/:name", (c) => serveByUid(c as never));

driveRoutes.get("/node/:uid", async (c) => {
  const node = await store.getNodeByUid(db(c), c.req.param("uid"));
  if (!node) return c.json({ error: "not_found" }, 404);
  const noteIds = await notesReferencing(db(c), node.uid);
  let notes: Array<{ id: string; title: string; deleted: boolean }> = [];
  if (noteIds.length) {
    const marks = noteIds.map((_, i) => `?${i + 2}`).join(",");
    const { results } = await c.env.DB.prepare(
      `SELECT id, title, deleted_at FROM notes WHERE account_id = ?1 AND id IN (${marks})`,
    )
      .bind(c.get("account").id, ...noteIds)
      .all<{ id: string; title: string; deleted_at: number | null }>();
    notes = (results ?? []).map((r) => ({ id: r.id, title: r.title, deleted: r.deleted_at !== null }));
  }
  return c.json({ item: itemDto({ ...node, refs: noteIds.length }), notes });
});

// ── Writes ──────────────────────────────────────────────────────────────────
driveRoutes.post("/mkdir", async (c) => {
  const body = await readJson(c);
  const node = await store.createFolder(db(c), store.assertChildPath(body.path));
  return c.json({ ok: true, path: node.path, item: itemDto(node) });
});

driveRoutes.post("/upload-init", async (c) => {
  const body = await readJson(c);
  const path = store.assertChildPath(body.path);
  const size = Number(body.size) || 0;
  const id = await store.initUpload(db(c), path, typeof body.mime === "string" ? body.mime : undefined, size, store.maxFileSize(c.env as DriveEnv));
  return c.json({ ok: true, id, path });
});

/** Note attachment: the server picks /筆記附件/<note title · id>/<free name>. */
driveRoutes.post("/attach-init", async (c) => {
  const body = await readJson(c);
  const noteId = typeof body.note_id === "string" ? body.note_id : "";
  if (!noteId) return c.json({ error: "note_id_required" }, 400);
  const note = await c.env.DB.prepare(`SELECT id, title FROM notes WHERE id = ?1 AND account_id = ?2`)
    .bind(noteId, c.get("account").id)
    .first<{ id: string; title: string }>();
  if (!note) return c.json({ error: "note_not_found" }, 404);
  const name = store.safeFileName(typeof body.name === "string" ? body.name : "", "file");
  const size = Number(body.size) || 0;
  const d = db(c);
  // Reuse the note's folder if it already exists under an older title (matched by the id suffix).
  const suffix = ` · ${noteId.replace(/-/g, "").slice(0, 8)}`;
  await store.mkdirp(d, ATTACH_DIR);
  const existing = (await store.listChildren(d, ATTACH_DIR)).find((n) => n.is_folder && n.name.endsWith(suffix));
  const folder = existing ? existing.path : store.joinPath(ATTACH_DIR, attachFolderName(noteId, note.title));
  await store.mkdirp(d, folder);
  const path = await store.uniqueChildPath(d, folder, name);
  const id = await store.initUpload(d, path, typeof body.mime === "string" ? body.mime : undefined, size, store.maxFileSize(c.env as DriveEnv));
  return c.json({ ok: true, id, path });
});

driveRoutes.post("/upload-piece", async (c) => {
  const id = Number(c.req.query("id"));
  const seq = Number(c.req.query("seq"));
  if (!Number.isInteger(id) || !Number.isInteger(seq)) return c.json({ error: "bad_id_or_seq" }, 400);
  const declared = Number(c.req.header("content-length") || 0);
  if (declared > store.PIECE_MAX) return c.json({ error: "piece_too_large", max_bytes: store.PIECE_MAX }, 413);
  const buf = new Uint8Array(await c.req.arrayBuffer());
  if (!buf.byteLength) return c.json({ error: "empty_piece" }, 400);
  await store.putPiece(db(c), id, seq, buf);
  return c.json({ ok: true, received: buf.byteLength });
});

driveRoutes.post("/upload-finish", async (c) => {
  const body = await readJson(c);
  const id = Number(body.id);
  const size = Number(body.size);
  if (!Number.isInteger(id) || !Number.isFinite(size)) return c.json({ error: "bad_id" }, 400);
  if (size > store.maxFileSize(c.env as DriveEnv)) return c.json({ error: "file_too_large" }, 413);
  const node = await store.finishUpload(db(c), id, size);
  return c.json({ ok: true, size: node.size, uid: node.uid, url: fileUrl(node), path: node.path, name: node.name, mime: node.mime, item: itemDto(node) });
});

driveRoutes.post("/upload-abort", async (c) => {
  const body = await readJson(c);
  const id = Number(body.id);
  if (!Number.isInteger(id)) return c.json({ error: "bad_id" }, 400);
  await store.abortUpload(db(c), id);
  return c.json({ ok: true });
});

driveRoutes.post("/delete", async (c) => {
  const body = await readJson(c);
  const n = await store.deleteNode(db(c), store.assertChildPath(body.path), { force: body.force === true });
  return c.json({ ok: true, deleted: n });
});

driveRoutes.post("/move", async (c) => {
  const body = await readJson(c);
  await store.moveNode(db(c), String(body.from ?? ""), String(body.to ?? ""), { force: body.force === true });
  return c.json({ ok: true });
});

driveRoutes.post("/copy", async (c) => {
  const body = await readJson(c);
  const n = await store.copyNode(db(c), String(body.from ?? ""), String(body.to ?? ""));
  return c.json({ ok: true, copied: n });
});
