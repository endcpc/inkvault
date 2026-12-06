/**
 * Drive data layer (D1 binding DRIVE_DB). TypeScript port of d1-driver's functions/lib/store.js
 * (github.com/heartnathan/d1-driver), extended for Inkvault:
 *  - every node has a stable random `uid` that survives rename / move / overwrite
 *    (notes reference files by uid, never by path);
 *  - uploads (chunked API, WebDAV PUT, internal writes) are staged in hidden rows and swapped in
 *    atomically, so half-finished uploads never show up and an overwrite keeps the old uid;
 *  - chunks are fixed-size and contiguous (seq 0..n-1), so reads can be streamed and served as
 *    HTTP byte ranges without assembling the whole file in memory;
 *  - deleting / overwriting a file that a note references is refused unless forced.
 *
 * Workers Free plan budget: 10 ms CPU and 50 D1 queries per request. A D1 batch counts as one query,
 * so writes go in batches of 8 chunks (4 MiB) and reads fetch 4 chunks (2 MiB) per query.
 */

export const CHUNK_SIZE = 512 * 1024; // one D1 row, far below the ~2 MB per-value limit
const INSERT_BATCH = 8; // chunks per db.batch() (8 x 512 KiB = 4 MiB)
const PARAM_BATCH = 80; // bound params per statement (D1 limit: 100)
const READ_PAGE = 4; // chunk rows per SELECT when reading (2 MiB)

/** One HTTP upload piece = up to 8 chunks; chunk seq = pieceSeq * CHUNKS_PER_PIECE + i. */
export const CHUNKS_PER_PIECE = 8;
export const PIECE_MAX = CHUNKS_PER_PIECE * CHUNK_SIZE; // 4 MiB — below the 100 MB request cap

/** Default max file size (override with the DRIVE_MAX_FILE_MB var). */
export const DEFAULT_MAX_FILE_SIZE = 50 * 1024 * 1024;

/** Staged rows live under this never-listed parent until they are committed. */
export const STAGE = "/.__stage__";
const STAGE_TTL_MS = 6 * 60 * 60 * 1000;

export interface NodeRow {
  id: number;
  uid: string;
  path: string;
  parent_path: string;
  name: string;
  is_folder: number;
  size: number;
  mime: string;
  created_at: number;
  updated_at: number;
  stage_target?: string | null;
}

export interface ListedNode extends NodeRow {
  refs: number;
}

export class StoreError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(message: string, status = 400, code = "drive_error") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const now = (): number => Date.now();

export function newUid(): string {
  const b = new Uint8Array(12);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}
export const UID_RE = /^[a-f0-9]{24}$/;

export function maxFileSize(env?: { DRIVE_MAX_FILE_MB?: string }): number {
  const mb = Number(env?.DRIVE_MAX_FILE_MB);
  return Number.isFinite(mb) && mb > 0 ? Math.floor(mb * 1024 * 1024) : DEFAULT_MAX_FILE_SIZE;
}

// ── Path helpers ────────────────────────────────────────────────────────────
export function normPath(p: unknown): string {
  if (p === null || p === undefined) return "/";
  let s = String(p).replace(/\\/g, "/").replace(/\/+/g, "/");
  if (!s.startsWith("/")) s = "/" + s;
  while (s.length > 1 && s.endsWith("/")) s = s.slice(0, -1);
  return s || "/";
}

export function parentOf(p: string): string {
  p = normPath(p);
  if (p === "/") return "/";
  const i = p.lastIndexOf("/");
  return i === 0 ? "/" : p.slice(0, i);
}

export function baseName(p: string): string {
  p = normPath(p);
  if (p === "/") return "";
  return p.slice(p.lastIndexOf("/") + 1);
}

export function joinPath(parent: string, name: string): string {
  parent = normPath(parent);
  return parent === "/" ? "/" + name : parent + "/" + name;
}

const NAME_RE = /[\/\x00-\x1f]/;
export function assertName(name: unknown): string {
  const s = String(name ?? "").trim();
  if (!s || s === "." || s === ".." || NAME_RE.test(s) || s.length > 255) {
    throw new StoreError("Invalid name", 400, "invalid_name");
  }
  return s;
}

/** A path a user may create / modify: not the root and not inside the hidden staging area. */
export function assertChildPath(path: unknown): string {
  const p = normPath(path);
  if (p === "/") throw new StoreError("Reserved path", 400, "reserved_path");
  if (p.length > 1024) throw new StoreError("Path too long", 400, "path_too_long");
  if (p === STAGE || p.startsWith(STAGE + "/")) throw new StoreError("Reserved path", 400, "reserved_path");
  assertName(baseName(p));
  return p;
}

/** File-name cleanup for names we generate (attachments, backups). */
export function safeFileName(name: string, fallback = "file"): string {
  const s = String(name ?? "")
    .replace(/[\/\\\x00-\x1f]+/g, "_")
    .trim()
    .slice(0, 180);
  return s && s !== "." && s !== ".." ? s : fallback;
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => "\\" + c);
}

const ROOT: NodeRow = {
  id: 0, uid: "root", path: "/", parent_path: "", name: "", is_folder: 1,
  size: 0, mime: "", created_at: 0, updated_at: 0,
};

// ── Reads ───────────────────────────────────────────────────────────────────
export async function getNode(db: D1Database, path: string): Promise<NodeRow | null> {
  path = normPath(path);
  if (path === "/") return { ...ROOT };
  return db.prepare("SELECT * FROM nodes WHERE path = ?1 AND stage_target IS NULL").bind(path).first<NodeRow>();
}

export async function getNodeByUid(db: D1Database, uid: string): Promise<NodeRow | null> {
  if (!UID_RE.test(uid)) return null;
  return db.prepare("SELECT * FROM nodes WHERE uid = ?1 AND stage_target IS NULL").bind(uid).first<NodeRow>();
}

export async function listChildren(db: D1Database, path: string): Promise<ListedNode[]> {
  path = normPath(path);
  const r = await db
    .prepare(
      `SELECT n.id, n.uid, n.path, n.parent_path, n.name, n.is_folder, n.size, n.mime, n.created_at, n.updated_at,
              (SELECT COUNT(*) FROM note_refs r WHERE r.uid = n.uid) AS refs
         FROM nodes n
        WHERE n.parent_path = ?1 AND n.stage_target IS NULL
        ORDER BY n.is_folder DESC, n.name COLLATE NOCASE`,
    )
    .bind(path)
    .all<ListedNode>();
  return r.results ?? [];
}

export async function listAllFolders(db: D1Database): Promise<string[]> {
  const r = await db
    .prepare("SELECT path FROM nodes WHERE is_folder = 1 AND stage_target IS NULL ORDER BY path")
    .all<{ path: string }>();
  return ["/", ...(r.results ?? []).map((x) => x.path)];
}

export async function getUsage(db: D1Database): Promise<{ files: number; bytes: number; folders: number }> {
  const [f, d] = await db.batch<{ files?: number; bytes?: number; folders?: number }>([
    db.prepare("SELECT COUNT(*) AS files, COALESCE(SUM(size),0) AS bytes FROM nodes WHERE is_folder = 0 AND stage_target IS NULL"),
    db.prepare("SELECT COUNT(*) AS folders FROM nodes WHERE is_folder = 1 AND stage_target IS NULL"),
  ]);
  const fr = f.results?.[0] ?? {};
  const dr = d.results?.[0] ?? {};
  return { files: Number(fr.files ?? 0), bytes: Number(fr.bytes ?? 0), folders: Number(dr.folders ?? 0) };
}

async function selectSubtree(db: D1Database, path: string): Promise<NodeRow[]> {
  path = normPath(path);
  const like = escapeLike(path) + "/%";
  const r = await db
    .prepare("SELECT * FROM nodes WHERE (path = ?1 OR path LIKE ?2 ESCAPE '\\') AND stage_target IS NULL ORDER BY path")
    .bind(path, like)
    .all<NodeRow>();
  return r.results ?? [];
}

/** How many note references point at files in this subtree (file or folder). */
export async function countRefsInSubtree(db: D1Database, path: string): Promise<number> {
  path = normPath(path);
  const like = escapeLike(path) + "/%";
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM note_refs WHERE uid IN
         (SELECT uid FROM nodes WHERE (path = ?1 OR path LIKE ?2 ESCAPE '\\') AND is_folder = 0)`,
    )
    .bind(path, like)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

async function assertNotReferenced(db: D1Database, path: string, force: boolean): Promise<void> {
  if (force) return;
  const n = await countRefsInSubtree(db, path);
  if (n > 0) {
    throw new StoreError(
      `Referenced by notes (${n}); delete with force to confirm, or rename/move instead (links keep working)`,
      423,
      "referenced_by_notes",
    );
  }
}

// ── Folder operations ───────────────────────────────────────────────────────
async function mustBeFolder(db: D1Database, path: string): Promise<NodeRow> {
  const n = await getNode(db, path);
  if (!n) throw new StoreError(`Folder not found: ${path}`, 409, "parent_missing");
  if (!n.is_folder) throw new StoreError(`Not a folder: ${path}`, 409, "not_a_folder");
  return n;
}

export async function createFolder(db: D1Database, path: string): Promise<NodeRow> {
  path = assertChildPath(path);
  const existing = await getNode(db, path);
  if (existing) throw new StoreError("Already exists", 409, "exists");
  await mustBeFolder(db, parentOf(path));
  const t = now();
  const row = await db
    .prepare(
      `INSERT INTO nodes (uid, path, parent_path, name, is_folder, size, mime, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, 1, 0, '', ?5, ?5) RETURNING *`,
    )
    .bind(newUid(), path, parentOf(path), baseName(path), t)
    .first<NodeRow>();
  return row!;
}

/** Create every missing folder along a path (mkdir -p). */
export async function mkdirp(db: D1Database, path: string): Promise<void> {
  path = normPath(path);
  if (path === "/") return;
  let cur = "";
  for (const seg of path.split("/").filter(Boolean)) {
    cur += "/" + seg;
    const n = await getNode(db, cur);
    if (!n) {
      try {
        await createFolder(db, cur);
      } catch (e) {
        // Lost a race with a concurrent mkdir: fine as long as it is a folder now.
        const again = await getNode(db, cur);
        if (!again || !again.is_folder) throw e;
      }
    } else if (!n.is_folder) throw new StoreError(`A file exists at ${cur}`, 409, "file_in_the_way");
  }
}

/** A free name in `folder` based on `name` ("a.png" → "a (2).png"). */
export async function uniqueChildPath(db: D1Database, folder: string, name: string): Promise<string> {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let i = 1; i < 200; i++) {
    const candidate = joinPath(folder, i === 1 ? name : `${stem} (${i})${ext}`);
    if (!(await getNode(db, candidate))) return candidate;
  }
  return joinPath(folder, `${stem}-${newUid().slice(0, 6)}${ext}`);
}

// ── Staged writes ───────────────────────────────────────────────────────────
async function cleanupStale(db: D1Database): Promise<void> {
  const cutoff = now() - STAGE_TTL_MS;
  await db.batch([
    db.prepare("DELETE FROM chunks WHERE node_id IN (SELECT id FROM nodes WHERE stage_target IS NOT NULL AND updated_at < ?1)").bind(cutoff),
    db.prepare("DELETE FROM nodes WHERE stage_target IS NOT NULL AND updated_at < ?1").bind(cutoff),
  ]);
}

/** Begin a staged file. `target` must be a valid child path whose parent folder exists. */
async function stageFile(db: D1Database, target: string, mime: string, sizeHint: number): Promise<number> {
  const t = now();
  const row = await db
    .prepare(
      `INSERT INTO nodes (uid, path, parent_path, name, is_folder, size, mime, created_at, updated_at, stage_target)
       VALUES (?1, ?2, ?3, ?4, 0, ?5, ?6, ?7, ?7, ?8) RETURNING id`,
    )
    .bind(newUid(), `${STAGE}/${t}-${newUid().slice(0, 10)}`, STAGE, baseName(target), sizeHint, mime || guessMime(target), t, target)
    .first<{ id: number }>();
  return row!.id;
}

async function dropStaged(db: D1Database, id: number): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM chunks WHERE node_id = ?1").bind(id),
    db.prepare("DELETE FROM nodes WHERE id = ?1 AND stage_target IS NOT NULL").bind(id),
  ]);
}

async function getStaged(db: D1Database, id: number): Promise<NodeRow> {
  const n = await db.prepare("SELECT * FROM nodes WHERE id = ?1 AND stage_target IS NOT NULL").bind(id).first<NodeRow>();
  if (!n) throw new StoreError("Upload not found (expired or already finished)", 404, "upload_not_found");
  return n;
}

/**
 * Swap a fully written staged node into place. Overwriting an existing file keeps that file's
 * uid and created_at (its chunks are replaced inside one transaction), so note links survive.
 */
async function commitStaged(db: D1Database, staged: NodeRow, size: number, opts: { allowReplaceReferenced?: boolean } = {}): Promise<NodeRow> {
  const target = assertChildPath(staged.stage_target);
  await mustBeFolder(db, parentOf(target));
  const prev = await getNode(db, target);
  const t = now();
  if (prev) {
    if (prev.is_folder) throw new StoreError("A folder exists at that path", 409, "folder_in_the_way");
    void opts; // overwriting keeps the uid, so references stay valid: always allowed
    await db.batch([
      db.prepare("DELETE FROM chunks WHERE node_id = ?1").bind(prev.id),
      db.prepare("UPDATE chunks SET node_id = ?1 WHERE node_id = ?2").bind(prev.id, staged.id),
      db.prepare("UPDATE nodes SET size = ?1, mime = ?2, updated_at = ?3 WHERE id = ?4").bind(size, staged.mime, t, prev.id),
      db.prepare("DELETE FROM nodes WHERE id = ?1").bind(staged.id),
    ]);
    return { ...prev, size, mime: staged.mime, updated_at: t };
  }
  try {
    await db
      .prepare("UPDATE nodes SET path = ?1, parent_path = ?2, name = ?3, size = ?4, updated_at = ?5, stage_target = NULL WHERE id = ?6")
      .bind(target, parentOf(target), baseName(target), size, t, staged.id)
      .run();
  } catch (e) {
    if (String(e).includes("UNIQUE")) throw new StoreError("Target was created concurrently", 409, "exists");
    throw e;
  }
  return { ...staged, path: target, parent_path: parentOf(target), name: baseName(target), size, updated_at: t, stage_target: null };
}

/** Begin a chunked upload. Returns the (hidden) upload id. */
export async function initUpload(db: D1Database, path: string, mime: string | undefined, size: number, maxSize = DEFAULT_MAX_FILE_SIZE): Promise<number> {
  path = assertChildPath(path);
  if (!Number.isFinite(size) || size < 0) throw new StoreError("Bad size", 400, "bad_size");
  if (size > maxSize) throw new StoreError(`File too large (max ${Math.round(maxSize / 1048576)} MB)`, 413, "file_too_large");
  await mustBeFolder(db, parentOf(path));
  const prev = await getNode(db, path);
  if (prev && prev.is_folder) throw new StoreError("A folder exists at that path", 409, "folder_in_the_way");
  await cleanupStale(db);
  return stageFile(db, path, mime || guessMime(path), size);
}

/** Store one upload piece (<= 4 MiB), split into 512 KiB rows. */
export async function putPiece(db: D1Database, id: number, pieceSeq: number, bytes: Uint8Array): Promise<void> {
  if (bytes.byteLength > PIECE_MAX) throw new StoreError(`Piece too large (max ${PIECE_MAX} bytes)`, 413, "piece_too_large");
  if (!Number.isInteger(pieceSeq) || pieceSeq < 0 || pieceSeq > 100000) throw new StoreError("Bad seq", 400, "bad_seq");
  await getStaged(db, id);
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i * CHUNK_SIZE < bytes.byteLength; i++) {
    stmts.push(
      db.prepare("INSERT OR REPLACE INTO chunks (node_id, seq, data) VALUES (?1, ?2, ?3)")
        .bind(id, pieceSeq * CHUNKS_PER_PIECE + i, bytes.slice(i * CHUNK_SIZE, Math.min((i + 1) * CHUNK_SIZE, bytes.byteLength))),
    );
  }
  stmts.push(db.prepare("UPDATE nodes SET updated_at = ?1 WHERE id = ?2").bind(now(), id));
  await db.batch(stmts);
}

/**
 * Verify the chunk layout of a staged node and renumber seqs to 0..n-1 (clients may send pieces
 * smaller than 4 MiB, which leaves gaps in the seq space). Every chunk but the last must be full.
 */
async function normalizeChunks(db: D1Database, id: number, expectedSize: number): Promise<void> {
  const { results } = await db
    .prepare("SELECT seq, LENGTH(data) AS len FROM chunks WHERE node_id = ?1 ORDER BY seq")
    .bind(id)
    .all<{ seq: number; len: number }>();
  const rows = results ?? [];
  const total = rows.reduce((a, r) => a + Number(r.len), 0);
  if (total !== expectedSize) {
    throw new StoreError(`Size mismatch: sent ${total} bytes, expected ${expectedSize}`, 400, "size_mismatch");
  }
  for (let i = 0; i < rows.length - 1; i++) {
    if (Number(rows[i].len) !== CHUNK_SIZE) {
      throw new StoreError("Every piece except the last must be a multiple of 512 KiB", 400, "bad_piece_size");
    }
  }
  const moves: D1PreparedStatement[] = [];
  rows.forEach((r, i) => {
    if (Number(r.seq) !== i) {
      moves.push(db.prepare("UPDATE chunks SET seq = ?1 WHERE node_id = ?2 AND seq = ?3").bind(i, id, r.seq));
    }
  });
  // Ascending order and new seq <= old seq, so a move never collides with a row not yet moved.
  for (let i = 0; i < moves.length; i += 90) await db.batch(moves.slice(i, i + 90));
}

/** Finish a chunked upload: verify, then commit atomically. */
export async function finishUpload(db: D1Database, id: number, expectedSize: number): Promise<NodeRow> {
  const staged = await getStaged(db, id);
  await normalizeChunks(db, id, expectedSize);
  return commitStaged(db, staged, expectedSize);
}

export async function abortUpload(db: D1Database, id: number): Promise<void> {
  await getStaged(db, id);
  await dropStaged(db, id);
}

type Body = Uint8Array | ArrayBuffer | ReadableStream<Uint8Array>;

/**
 * Write a whole file (WebDAV PUT, backups, internal). A ReadableStream is consumed chunk by chunk
 * (never fully buffered). Staged + verified + swapped in, so a failure never leaves a broken file.
 */
export async function writeFile(db: D1Database, path: string, body: Body, mime?: string, maxSize = DEFAULT_MAX_FILE_SIZE): Promise<{ node: NodeRow; created: boolean }> {
  path = assertChildPath(path);
  await mustBeFolder(db, parentOf(path));
  const prev = await getNode(db, path);
  if (prev && prev.is_folder) throw new StoreError("A folder exists at that path", 409, "folder_in_the_way");
  await cleanupStale(db);
  const id = await stageFile(db, path, mime || guessMime(path), 0);
  let total = 0;
  try {
    let seq = 0;
    let batch: D1PreparedStatement[] = [];
    const flushBatch = async () => {
      if (batch.length) await db.batch(batch);
      batch = [];
    };
    const pushChunk = async (c: Uint8Array) => {
      batch.push(db.prepare("INSERT INTO chunks (node_id, seq, data) VALUES (?1, ?2, ?3)").bind(id, seq++, c));
      if (batch.length >= INSERT_BATCH) await flushBatch();
    };
    if (body instanceof ReadableStream) {
      const reader = body.getReader();
      let buf = new Uint8Array(CHUNK_SIZE);
      let fill = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        let off = 0;
        total += value.byteLength;
        if (total > maxSize) throw new StoreError(`File too large (max ${Math.round(maxSize / 1048576)} MB)`, 413, "file_too_large");
        while (off < value.byteLength) {
          const n = Math.min(CHUNK_SIZE - fill, value.byteLength - off);
          buf.set(value.subarray(off, off + n), fill);
          fill += n;
          off += n;
          if (fill === CHUNK_SIZE) {
            await pushChunk(buf);
            buf = new Uint8Array(CHUNK_SIZE);
            fill = 0;
          }
        }
      }
      if (fill > 0) await pushChunk(buf.slice(0, fill));
    } else {
      const bytes = body instanceof Uint8Array ? body : new Uint8Array(body);
      total = bytes.byteLength;
      if (total > maxSize) throw new StoreError(`File too large (max ${Math.round(maxSize / 1048576)} MB)`, 413, "file_too_large");
      for (let o = 0; o < total; o += CHUNK_SIZE) await pushChunk(bytes.slice(o, Math.min(o + CHUNK_SIZE, total)));
    }
    await flushBatch();
    const agg = await db.prepare("SELECT COALESCE(SUM(LENGTH(data)),0) AS bytes FROM chunks WHERE node_id = ?1").bind(id).first<{ bytes: number }>();
    if (Number(agg?.bytes ?? -1) !== total) throw new StoreError("Write verification failed", 500, "verify_failed");
    const staged = await getStaged(db, id);
    const node = await commitStaged(db, staged, total);
    return { node, created: !prev };
  } catch (e) {
    try {
      await dropStaged(db, id);
    } catch {
      /* best effort */
    }
    throw e;
  }
}

// ── Reads (streaming, ranged) ───────────────────────────────────────────────
export function toBytes(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) return new Uint8Array(data as number[]);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return new Uint8Array(0);
}

/** Stream bytes [start, end] (inclusive) of a file node. Chunk rows are fetched lazily. */
export function readStream(db: D1Database, node: NodeRow, start = 0, end = node.size - 1): ReadableStream<Uint8Array> {
  if (node.size === 0 || end < start) return new ReadableStream({ start: (c) => c.close() });
  const firstSeq = Math.floor(start / CHUNK_SIZE);
  const lastSeq = Math.floor(end / CHUNK_SIZE);
  let next = firstSeq;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (next > lastSeq) {
        controller.close();
        return;
      }
      const to = Math.min(lastSeq, next + READ_PAGE - 1);
      const { results } = await db
        .prepare("SELECT seq, data FROM chunks WHERE node_id = ?1 AND seq >= ?2 AND seq <= ?3 ORDER BY seq")
        .bind(node.id, next, to)
        .all<{ seq: number; data: unknown }>();
      const rows = results ?? [];
      if (!rows.length) {
        controller.error(new Error("chunk data missing"));
        return;
      }
      for (const row of rows) {
        const seq = Number(row.seq);
        let part = toBytes(row.data);
        const chunkStart = seq * CHUNK_SIZE;
        const from = Math.max(0, start - chunkStart);
        const until = Math.min(part.byteLength, end - chunkStart + 1);
        if (from > 0 || until < part.byteLength) part = part.slice(from, until);
        if (part.byteLength) controller.enqueue(part);
      }
      next = to + 1;
    },
  });
}

/** Whole file in memory (small files only: backups, text previews, tests). */
export async function readFile(db: D1Database, path: string): Promise<{ node: NodeRow; bytes: Uint8Array }> {
  const node = await getNode(db, path);
  if (!node) throw new StoreError("Not found", 404, "not_found");
  if (node.is_folder) throw new StoreError("Is a folder", 400, "is_folder");
  const bytes = new Uint8Array(await new Response(readStream(db, node)).arrayBuffer());
  return { node, bytes };
}

// ── Delete / Move / Copy (recursive) ────────────────────────────────────────
function idChunks(ids: number[]): number[][] {
  const out: number[][] = [];
  for (let i = 0; i < ids.length; i += PARAM_BATCH) out.push(ids.slice(i, i + PARAM_BATCH));
  return out;
}

export async function deleteNode(db: D1Database, path: string, opts: { force?: boolean } = {}): Promise<number> {
  path = assertChildPath(path);
  const subtree = await selectSubtree(db, path);
  if (!subtree.length) throw new StoreError("Not found", 404, "not_found");
  await assertNotReferenced(db, path, !!opts.force);
  const stmts: D1PreparedStatement[] = [];
  for (const slice of idChunks(subtree.map((r) => r.id))) {
    const marks = slice.map((_, i) => `?${i + 1}`).join(",");
    stmts.push(db.prepare(`DELETE FROM chunks WHERE node_id IN (${marks})`).bind(...slice));
    stmts.push(db.prepare(`DELETE FROM note_refs WHERE uid IN (SELECT uid FROM nodes WHERE id IN (${marks}))`).bind(...slice));
    stmts.push(db.prepare(`DELETE FROM nodes WHERE id IN (${marks})`).bind(...slice));
  }
  for (let i = 0; i < stmts.length; i += 90) await db.batch(stmts.slice(i, i + 90));
  return subtree.length;
}

export async function moveNode(db: D1Database, from: string, to: string, opts: { force?: boolean } = {}): Promise<void> {
  from = assertChildPath(from);
  to = assertChildPath(to);
  if (from === to) return;
  if ((to + "/").startsWith(from + "/")) throw new StoreError("Cannot move into itself", 400, "into_itself");
  const src = await getNode(db, from);
  if (!src) throw new StoreError("Source not found", 404, "not_found");
  await mustBeFolder(db, parentOf(to));

  const dest = await getNode(db, to);
  if (dest && !!dest.is_folder !== !!src.is_folder) throw new StoreError("Target exists with a different type", 409, "type_conflict");
  if (dest && dest.is_folder) throw new StoreError("Target folder already exists", 409, "exists");
  if (dest) await assertNotReferenced(db, to, !!opts.force);

  const subtree = await selectSubtree(db, from);
  const stmts: D1PreparedStatement[] = [];
  if (dest) {
    stmts.push(db.prepare("DELETE FROM chunks WHERE node_id = ?1").bind(dest.id));
    stmts.push(db.prepare("DELETE FROM note_refs WHERE uid = ?1").bind(dest.uid));
    stmts.push(db.prepare("DELETE FROM nodes WHERE id = ?1").bind(dest.id));
  }
  const t = now();
  for (const row of subtree) {
    const newPath = to + row.path.slice(from.length);
    stmts.push(
      db.prepare("UPDATE nodes SET path = ?1, parent_path = ?2, name = ?3, updated_at = ?4 WHERE id = ?5")
        .bind(newPath, parentOf(newPath), baseName(newPath), row.path === from ? t : row.updated_at, row.id),
    );
  }
  for (let i = 0; i < stmts.length; i += 90) await db.batch(stmts.slice(i, i + 90));
}

/** Copy a file or a folder tree; copies get new uids. `overwrite` replaces an existing FILE. */
export async function copyNode(db: D1Database, from: string, to: string, opts: { overwrite?: boolean; force?: boolean } = {}): Promise<number> {
  from = assertChildPath(from);
  to = assertChildPath(to);
  if (from === to) return 0;
  if ((to + "/").startsWith(from + "/")) throw new StoreError("Cannot copy into itself", 400, "into_itself");
  const src = await getNode(db, from);
  if (!src) throw new StoreError("Source not found", 404, "not_found");
  await mustBeFolder(db, parentOf(to));
  const dest = await getNode(db, to);
  if (dest && !!dest.is_folder !== !!src.is_folder) throw new StoreError("Target exists with a different type", 409, "type_conflict");
  if (dest && (!opts.overwrite || dest.is_folder)) throw new StoreError("Target already exists", 409, "exists");

  const t = now();
  // File over file: copy the chunks onto the destination node (keeps its uid, so notes linking
  // to the destination keep working and see the new content).
  if (dest) {
    await db.batch([
      db.prepare("DELETE FROM chunks WHERE node_id = ?1").bind(dest.id),
      db.prepare("INSERT INTO chunks (node_id, seq, data) SELECT ?1, seq, data FROM chunks WHERE node_id = ?2").bind(dest.id, src.id),
      db.prepare("UPDATE nodes SET size = ?1, mime = ?2, updated_at = ?3 WHERE id = ?4").bind(src.size, src.mime, t, dest.id),
    ]);
    return 1;
  }

  const subtree = await selectSubtree(db, from);
  const stmts: D1PreparedStatement[] = [];
  for (const row of subtree) {
    const newPath = to + row.path.slice(from.length);
    stmts.push(
      db.prepare(
        `INSERT INTO nodes (uid, path, parent_path, name, is_folder, size, mime, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)`,
      ).bind(newUid(), newPath, parentOf(newPath), baseName(newPath), row.is_folder, row.size, row.mime, t),
    );
    if (!row.is_folder) {
      stmts.push(
        db.prepare("INSERT INTO chunks (node_id, seq, data) SELECT (SELECT id FROM nodes WHERE path = ?1), seq, data FROM chunks WHERE node_id = ?2")
          .bind(newPath, row.id),
      );
    }
  }
  // ~20 files per round trip keeps us far below the 50-queries-per-request limit.
  for (let i = 0; i < stmts.length; i += 40) await db.batch(stmts.slice(i, i + 40));
  return subtree.length;
}

// ── Mime sniffing (best effort by extension) ────────────────────────────────
const MIME_MAP: Record<string, string> = {
  txt: "text/plain", md: "text/markdown", csv: "text/csv", log: "text/plain",
  html: "text/html", htm: "text/html", css: "text/css",
  js: "text/javascript", mjs: "text/javascript", ts: "text/typescript",
  json: "application/json", xml: "application/xml", yaml: "application/yaml", yml: "application/yaml",
  pdf: "application/pdf", zip: "application/zip", gz: "application/gzip", tar: "application/x-tar",
  "7z": "application/x-7z-compressed", rar: "application/vnd.rar",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  webp: "image/webp", svg: "image/svg+xml", ico: "image/x-icon", bmp: "image/bmp", avif: "image/avif", heic: "image/heic",
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", oga: "audio/ogg", flac: "audio/flac", m4a: "audio/mp4", aac: "audio/aac", opus: "audio/opus",
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime", mkv: "video/x-matroska", ogv: "video/ogg",
  doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
export function guessMime(nameOrPath: string): string {
  const ext = String(nameOrPath).split(".").pop()!.toLowerCase();
  return MIME_MAP[ext] || "application/octet-stream";
}

/** Types that could run script in our origin if rendered inline. */
export function isDangerousType(mime: string, name: string): boolean {
  return /html|svg|xml|javascript|ecmascript/i.test(mime) || /\.(x?html?|svg|xml|js|mjs)$/i.test(name);
}
