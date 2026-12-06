/**
 * Public share links for drive files.
 *
 *   Owner (session or Basic auth, mounted under /api/drive):
 *     GET  /share?path=                                → {share|null}
 *     POST /share   {path, passphrase?, expires_in_days?} → {share}   (both optional; replaces an existing link)
 *     POST /unshare {path}                             → {ok}
 *     GET  /shares                                     → every live link with its file
 *
 *   Public (no auth, /d/*):
 *     GET  /d/:slug               browsers: a small page (preview + download); other clients: the file
 *     POST /d/:slug               password form → sets a cookie for this link, redirects back
 *     GET  /d/:slug/raw[/:name]   the bytes (inline; ?dl=1 forces a download; Range supported)
 *
 * Only the one shared file is reachable through a link, never its folder or other files.
 * Password and expiry are optional. Password attempts share the per-IP lockout used by sign-in.
 */
import { Hono, type Context } from "hono";
import type { AppEnv } from "../auth";
import { clientIp } from "../credentials";
import { clearLoginFailures, loginRetryAfter, recordLoginFailure } from "../ratelimit";
import { escapeHtml, readCookie, renderSharePage } from "../shares";
import { newId, now, randomTokenHex, sha256Hex } from "../util";
import { serveNode } from "./http";
import * as store from "./store";

const SLUG_BYTES = 12; // 96 bits
const SLUG_RE = /^[0-9a-f]{24}$/;

export interface FileShareRow {
  id: string;
  uid: string;
  slug: string;
  passphrase_hash: string | null;
  expires_at: number | null;
  download_count: number;
  created_at: number;
}

const hashPass = (slug: string, pass: string) => sha256Hex(`file-share:${slug}:${pass}`);
const proofOf = (slug: string, hash: string) => sha256Hex(`file-share-proof:${slug}:${hash}`);
const cookieName = (slug: string) => `iv_fshare_${slug}`;

export function fileShareUrl(slug: string): string {
  return `/d/${slug}`;
}

function dto(row: FileShareRow) {
  return {
    id: row.id,
    slug: row.slug,
    url: fileShareUrl(row.slug),
    has_passphrase: !!row.passphrase_hash,
    expires_at: row.expires_at,
    download_count: row.download_count,
    created_at: row.created_at,
  };
}

function driveDb(c: { env: Env }): D1Database {
  if (!c.env.DRIVE_DB) throw new store.StoreError("Drive database (DRIVE_DB) is not configured", 503);
  return c.env.DRIVE_DB;
}

async function fileAt(db: D1Database, rawPath: unknown): Promise<store.NodeRow> {
  const node = await store.getNode(db, store.assertChildPath(rawPath));
  if (!node) throw new store.StoreError("File not found", 404);
  if (node.is_folder) throw new store.StoreError("Only files can be shared", 400);
  return node;
}

// ── Owner routes (mounted into driveRoutes, which already requires auth) ─────────────────────
export function mountShareRoutes(r: Hono<AppEnv>): void {
  r.get("/share", async (c) => {
    const d = driveDb(c);
    const node = await fileAt(d, c.req.query("path"));
    const row = await d.prepare(`SELECT * FROM file_shares WHERE uid = ?1`).bind(node.uid).first<FileShareRow>();
    return c.json({ share: row ? dto(row) : null });
  });

  r.post("/share", async (c) => {
    const d = driveDb(c);
    const body = ((await c.req.json().catch(() => null)) ?? {}) as { path?: unknown; passphrase?: unknown; expires_in_days?: unknown };
    const node = await fileAt(d, body.path);
    const pass = typeof body.passphrase === "string" && body.passphrase.trim() ? body.passphrase.trim() : null;
    if (pass && pass.length > 256) return c.json({ error: "passphrase_too_long" }, 400);
    const days = body.expires_in_days;
    if (days !== undefined && days !== null && (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 3650)) {
      return c.json({ error: "invalid_expires_in_days" }, 400);
    }
    const ts = now();
    const slug = randomTokenHex(SLUG_BYTES);
    const hash = pass ? await hashPass(slug, pass) : null;
    const expiresAt = typeof days === "number" ? ts + days * 86_400_000 : null;
    await d
      .prepare(
        `INSERT INTO file_shares (id, uid, slug, passphrase_hash, expires_at, download_count, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6)
         ON CONFLICT(uid) DO UPDATE SET slug = excluded.slug, passphrase_hash = excluded.passphrase_hash,
           expires_at = excluded.expires_at, download_count = 0, created_at = excluded.created_at`,
      )
      .bind(newId(), node.uid, slug, hash, expiresAt, ts)
      .run();
    const row = await d.prepare(`SELECT * FROM file_shares WHERE uid = ?1`).bind(node.uid).first<FileShareRow>();
    return c.json({ share: dto(row!) }, 201);
  });

  r.post("/unshare", async (c) => {
    const d = driveDb(c);
    const body = ((await c.req.json().catch(() => null)) ?? {}) as { path?: unknown };
    const node = await fileAt(d, body.path);
    const res = await d.prepare(`DELETE FROM file_shares WHERE uid = ?1`).bind(node.uid).run();
    if (!res.meta.changes) return c.json({ error: "not_found" }, 404);
    return c.json({ ok: true });
  });

  r.get("/shares", async (c) => {
    const d = driveDb(c);
    const { results } = await d
      .prepare(
        `SELECT s.*, n.path, n.name, n.size FROM file_shares s
           JOIN nodes n ON n.uid = s.uid AND n.stage_target IS NULL
          ORDER BY s.created_at DESC LIMIT 500`,
      )
      .all<FileShareRow & { path: string; name: string; size: number }>();
    return c.json({ shares: (results ?? []).map((r) => ({ ...dto(r), path: r.path, name: r.name, size: r.size })) });
  });
}

// ── Public routes (/d/*) ─────────────────────────────────────────────────────────────────────
export const publicFileShareRoutes = new Hono<AppEnv>();

type Resolved =
  | { ok: true; share: FileShareRow; node: store.NodeRow; db: D1Database }
  | { ok: false; status: 404 | 410; msg: string };

async function resolve(env: Env, slug: string): Promise<Resolved> {
  if (!SLUG_RE.test(slug) || !env.DRIVE_DB) return { ok: false, status: 404, msg: "找不到這個分享連結。" };
  const db = env.DRIVE_DB;
  const share = await db.prepare(`SELECT * FROM file_shares WHERE slug = ?1`).bind(slug).first<FileShareRow>();
  if (!share) return { ok: false, status: 404, msg: "找不到這個分享連結。" };
  if (share.expires_at && share.expires_at < now()) return { ok: false, status: 410, msg: "這個分享連結已過期。" };
  const node = await store.getNodeByUid(db, share.uid);
  if (!node || node.is_folder) return { ok: false, status: 404, msg: "檔案已不存在。" };
  return { ok: true, share, node, db };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Ctx = Context<AppEnv, any>;

async function unlocked(c: Ctx, share: FileShareRow): Promise<boolean> {
  if (!share.passphrase_hash) return true;
  const proof = readCookie(c.req.header("Cookie"), cookieName(share.slug));
  return !!proof && proof === (await proofOf(share.slug, share.passphrase_hash));
}

function passForm(slug: string, error = ""): string {
  return `<form class="passform" method="POST" action="/d/${slug}">
    <h1>🔒 受保護的檔案</h1>
    <p class="meta">請輸入分享密碼。</p>
    ${error ? `<div class="err">${escapeHtml(error)}</div>` : ""}
    <input type="password" name="passphrase" placeholder="密碼" autofocus required>
    <button type="submit">開啟</button>
  </form>`;
}

function wantsHtml(c: Ctx): boolean {
  return (c.req.header("Accept") ?? "").includes("text/html");
}

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  const u = ["KB", "MB", "GB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${u[i]}`;
}

function landing(share: FileShareRow, node: store.NodeRow): string {
  const name = node.name;
  const raw = `/d/${share.slug}/raw/${encodeURIComponent(name)}`;
  const mime = node.mime || "";
  let preview = "";
  if (/^image\//.test(mime) && !mime.includes("svg")) preview = `<img src="${raw}" alt="${escapeHtml(name)}">`;
  else if (/^video\//.test(mime)) preview = `<video src="${raw}" controls preload="metadata"></video>`;
  else if (/^audio\//.test(mime)) preview = `<audio src="${raw}" controls preload="metadata"></audio>`;
  return `<header><h1>${escapeHtml(name)}</h1><div class="meta">${fmtSize(node.size)} · 透過 Inkvault 墨庫分享${
    share.expires_at ? ` · ${new Date(share.expires_at).toISOString().slice(0, 10)} 到期` : ""
  }</div></header>
  <div class="content">${preview}
    <p><a href="${raw}?dl=1" style="display:inline-block;padding:10px 22px;border-radius:8px;background:#4f6df5;color:#fff;text-decoration:none">下載</a></p>
  </div>`;
}

function notFound(c: Ctx, r: { status: 404 | 410; msg: string }) {
  if (wantsHtml(c)) return c.html(renderSharePage("Inkvault", `<header><h1>${escapeHtml(r.msg)}</h1></header>`), r.status);
  return c.json({ error: r.status === 410 ? "expired" : "not_found" }, r.status);
}

publicFileShareRoutes.get("/:slug", async (c) => {
  const r = await resolve(c.env, c.req.param("slug"));
  if (!r.ok) return notFound(c, r);
  if (!(await unlocked(c, r.share))) {
    if (wantsHtml(c)) return c.html(renderSharePage("受保護的檔案", passForm(r.share.slug)), 401);
    return c.json({ error: "passphrase_required" }, 401);
  }
  if (wantsHtml(c)) return c.html(renderSharePage(r.node.name, landing(r.share, r.node)));
  return serveShared(c, r.share, r.node, r.db);
});

publicFileShareRoutes.post("/:slug", async (c) => {
  const r = await resolve(c.env, c.req.param("slug"));
  if (!r.ok) return notFound(c, r);
  if (!r.share.passphrase_hash) return c.redirect(`/d/${r.share.slug}`, 303);
  const ip = `fshare:${clientIp(c.req.raw)}`;
  const ts = now();
  const wait = await loginRetryAfter(c.env.DB, ip, ts);
  if (wait > 0) {
    c.header("Retry-After", String(wait));
    return c.html(renderSharePage("受保護的檔案", passForm(r.share.slug, `嘗試次數過多，請 ${Math.ceil(wait / 60)} 分鐘後再試。`)), 429);
  }
  const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
  const pass = typeof form.passphrase === "string" ? form.passphrase.trim() : "";
  if (!pass || (await hashPass(r.share.slug, pass)) !== r.share.passphrase_hash) {
    await recordLoginFailure(c.env.DB, ip, ts);
    return c.html(renderSharePage("受保護的檔案", passForm(r.share.slug, "密碼錯誤，請再試一次。")), 401);
  }
  await clearLoginFailures(c.env.DB, ip);
  const secure = new URL(c.req.url).protocol === "https:" ? "; Secure" : "";
  c.header(
    "Set-Cookie",
    `${cookieName(r.share.slug)}=${await proofOf(r.share.slug, r.share.passphrase_hash)}; Path=/d/${r.share.slug}; HttpOnly; SameSite=Lax; Max-Age=86400${secure}`,
  );
  return c.redirect(`/d/${r.share.slug}`, 303);
});

async function rawRoute(c: Ctx) {
  const r = await resolve(c.env, c.req.param("slug") ?? "");
  if (!r.ok) return notFound(c, r);
  if (!(await unlocked(c, r.share))) return c.json({ error: "passphrase_required" }, 401);
  return serveShared(c, r.share, r.node, r.db);
}
publicFileShareRoutes.on(["GET", "HEAD"], "/:slug/raw", rawRoute);
publicFileShareRoutes.on(["GET", "HEAD"], "/:slug/raw/:name", rawRoute);

function serveShared(c: Ctx, share: FileShareRow, node: store.NodeRow, db: D1Database): Response {
  const range = c.req.header("Range");
  if (c.req.method === "GET" && (!range || /^bytes=0-/.test(range))) {
    // Count whole downloads / first range requests only (players fetch many ranges).
    const bump = db.prepare(`UPDATE file_shares SET download_count = download_count + 1 WHERE id = ?1`).bind(share.id).run().then(() => undefined, () => undefined);
    try {
      c.executionCtx.waitUntil(bump);
    } catch {
      /* no execution context (tests): the promise still runs */
    }
  }
  return serveNode(c.req.raw, db, node, { download: c.req.query("dl") === "1", cacheControl: "private, max-age=300" });
}
