/**
 * /dav/* — WebDAV Class 1 (+ stateless Class 2 locks) server backed by DRIVE_DB.
 * TypeScript port of d1-driver's functions/dav/[[path]].js.
 *
 *   OPTIONS   capability discovery (DAV: 1, 2)
 *   PROPFIND  Depth 0 / 1 listing (207 Multistatus); Depth: infinity is refused (RFC 4918 allows it)
 *   PROPPATCH accepted, stateless (so Finder / Office treat the share as writable)
 *   GET/HEAD  download (streamed, byte ranges)
 *   PUT       create / overwrite (streamed into 512 KiB chunks; parents auto-created)
 *   MKCOL     create folder
 *   DELETE    recursive delete (refused with 423 when a note still uses a file inside)
 *   MOVE/COPY Overwrite: T/F honoured
 *   LOCK/UNLOCK stateless fake locks
 *
 * Auth: HTTP Basic with the same ADMIN_USERNAME / ADMIN_PASSWORD as the web UI; failed attempts are
 * rate-limited per IP with the login form's limiter. Mount URL: https://<host>/dav/
 */
import * as store from "./store";
import { serveNode, httpDate } from "./http";
import { BASIC_REALM, checkAdminCredentials, clientIp, parseBasicAuth } from "../credentials";

export const DAV_BASE = "/dav";
export const DAV_ALLOW = "OPTIONS, GET, HEAD, PUT, PROPFIND, PROPPATCH, MKCOL, DELETE, MOVE, COPY, LOCK, UNLOCK";

type DavEnv = Env & { DAV_CORS_ORIGINS?: string; DAV_DEBUG?: string; DRIVE_MAX_FILE_MB?: string };

export function decodeDavPath(pathname: string): string {
  let p = pathname.startsWith(DAV_BASE) ? pathname.slice(DAV_BASE.length) : pathname;
  p = p
    .split("/")
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    })
    .join("/");
  return store.normPath(p);
}

function safeEnc(seg: string): string {
  try {
    return encodeURIComponent(seg);
  } catch {
    return encodeURIComponent(String(seg).replace(/[\ud800-\udfff]/g, "\ufffd"));
  }
}

export function hrefFor(node: { path: string; is_folder: number }): string {
  const segs = String(node.path).split("/").filter(Boolean);
  let h = DAV_BASE + (segs.length ? "/" + segs.map(safeEnc).join("/") : "");
  if (node.is_folder && !h.endsWith("/")) h += "/";
  return h;
}

const xmlEsc = (s: unknown) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!);

function isoDate(ms: number): string {
  const d = new Date(Number(ms) || 0);
  return (Number.isNaN(d.getTime()) ? new Date(0) : d).toISOString().replace(/\.\d{3}Z$/, "Z");
}

const LOCK_PROPS =
  "<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope>" +
  "<D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock><D:lockdiscovery/>";

function propfindXml(node: store.NodeRow): string {
  const isFolder = !!node.is_folder;
  const parts: string[] = [`<D:href>${xmlEsc(hrefFor(node))}</D:href>`, "<D:propstat><D:prop>"];
  parts.push(isFolder ? "<D:resourcetype><D:collection/></D:resourcetype>" : "<D:resourcetype/>");
  parts.push(`<D:displayname>${xmlEsc(node.name || "Inkvault")}</D:displayname>`);
  if (!isFolder) {
    parts.push(`<D:getcontentlength>${node.size}</D:getcontentlength>`);
    parts.push(`<D:getcontenttype>${xmlEsc(node.mime || "application/octet-stream")}</D:getcontenttype>`);
    parts.push(`<D:getetag>"${xmlEsc(node.uid)}-${node.size}-${node.updated_at}"</D:getetag>`);
  }
  parts.push(`<D:getlastmodified>${httpDate(node.updated_at)}</D:getlastmodified>`);
  parts.push(`<D:creationdate>${isoDate(node.created_at)}</D:creationdate>`);
  parts.push(LOCK_PROPS);
  parts.push("</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>");
  return `<D:response>${parts.join("")}</D:response>`;
}

const multistatus = (responses: string[]) =>
  '<?xml version="1.0" encoding="utf-8"?>\n' + `<D:multistatus xmlns:D="DAV:">${responses.join("")}</D:multistatus>`;

const xmlResponse = (body: string, status = 207) =>
  new Response(body, { status, headers: { "content-type": "application/xml; charset=utf-8" } });

const text = (status: number, body: string, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", ...headers } });

/** Internal path, "EXTERNAL" (other host / outside /dav) or null (missing / invalid). */
function parseDestination(request: Request): string | "EXTERNAL" | null {
  const dest = request.headers.get("Destination");
  if (!dest) return null;
  let u: URL;
  try {
    u = new URL(dest, request.url);
  } catch {
    return null;
  }
  if (u.host !== new URL(request.url).host) return "EXTERNAL";
  if (u.pathname !== DAV_BASE && !u.pathname.startsWith(DAV_BASE + "/")) return "EXTERNAL";
  return decodeDavPath(u.pathname);
}

async function handleGet(request: Request, db: D1Database, path: string): Promise<Response> {
  if (path === "/") return text(200, "Inkvault WebDAV — this is the root collection.\n");
  const node = await store.getNode(db, path);
  if (!node) return text(404, "404 Not Found");
  if (node.is_folder) return text(405, "405 Cannot GET a collection");
  // WebDAV clients get the real type (no download guard), but a browser opening the URL still gets
  // a sandboxing CSP from serveNode, so uploaded HTML can never script the app origin.
  return serveNode(request, db, node, { guardDangerous: false, cacheControl: "private, no-cache" });
}

async function handlePut(request: Request, env: DavEnv, db: D1Database, path: string): Promise<Response> {
  if (path === "/") return text(400, "400 Invalid target");
  const max = store.maxFileSize(env);
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > max) return text(413, `413 File too large (max ${Math.round(max / 1048576)} MB)`);
  await store.mkdirp(db, store.parentOf(store.assertChildPath(path)));
  const mime = request.headers.get("content-type")?.split(";")[0]?.trim() || store.guessMime(path);
  // Some clients send application/octet-stream for everything: prefer the extension then.
  const effective = mime === "application/octet-stream" ? store.guessMime(path) : mime;
  const { created } = await store.writeFile(db, path, request.body ?? new Uint8Array(0), effective, max);
  return new Response(null, { status: created ? 201 : 204 });
}

async function handleMkcol(request: Request, db: D1Database, path: string): Promise<Response> {
  if (path === "/") return text(405, "405 Method Not Allowed");
  if (request.body && Number(request.headers.get("content-length") || 0) > 0) return text(415, "415 Unsupported Media Type");
  if (await store.getNode(db, path)) return text(405, "405 Method Not Allowed");
  const parent = await store.getNode(db, store.parentOf(path));
  if (!parent || !parent.is_folder) return text(409, "409 Conflict");
  await store.createFolder(db, path);
  return new Response(null, { status: 201 });
}

async function handleDelete(db: D1Database, path: string): Promise<Response> {
  if (path === "/") return text(403, "403 Forbidden");
  await store.deleteNode(db, path);
  return new Response(null, { status: 204 });
}

async function handleMoveCopy(request: Request, db: D1Database, path: string, isMove: boolean): Promise<Response> {
  const dest = parseDestination(request);
  if (dest === "EXTERNAL") return text(502, "502 Destination must be on this server under /dav/");
  if (!dest || dest === "/") return text(400, "400 Bad Destination");
  const overwrite = (request.headers.get("Overwrite") || "T").toUpperCase() !== "F";

  const srcNode = await store.getNode(db, path);
  if (!srcNode || path === "/") return text(404, "404 Not Found");
  if (path === dest) return text(403, "403 Forbidden");
  if ((dest + "/").startsWith(path + "/")) return text(403, "403 Cannot copy/move into itself");

  const destNode = await store.getNode(db, dest);
  if (destNode && !overwrite) return text(412, "412 Precondition Failed");

  await store.mkdirp(db, store.parentOf(store.assertChildPath(dest)));
  // Replacing a folder, or replacing across types, needs the old target gone first
  // (refused with 423 if notes use files in it). File → file is handled atomically below.
  if (destNode && (destNode.is_folder || srcNode.is_folder)) await store.deleteNode(db, dest);

  if (isMove) await store.moveNode(db, path, dest);
  else await store.copyNode(db, path, dest, { overwrite: true });
  return new Response(null, { status: destNode ? 204 : 201 });
}

async function handleLock(request: Request, db: D1Database, path: string): Promise<Response> {
  let created = false;
  let node = await store.getNode(db, path);
  if (!node) {
    await store.mkdirp(db, store.parentOf(store.assertChildPath(path)));
    node = (await store.writeFile(db, path, new Uint8Array(0))).node;
    created = true;
  }
  const ifHdr = request.headers.get("If") || "";
  const token = (ifHdr.match(/<(opaquelocktoken:[^>]+)>/) || [])[1] || "opaquelocktoken:" + crypto.randomUUID();
  const m = /Second-(\d+)/i.exec(request.headers.get("Timeout") || "");
  const timeout = m ? Math.min(Number(m[1]), 86400) : 3600;
  const body =
    '<?xml version="1.0" encoding="utf-8"?>\n<D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock>' +
    "<D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>0</D:depth>" +
    `<D:timeout>Second-${timeout}</D:timeout><D:locktoken><D:href>${xmlEsc(token)}</D:href></D:locktoken>` +
    `<D:lockroot><D:href>${xmlEsc(hrefFor(node))}</D:href></D:lockroot>` +
    "</D:activelock></D:lockdiscovery></D:prop>";
  return new Response(body, {
    status: created ? 201 : 200,
    headers: { "content-type": "application/xml; charset=utf-8", "Lock-Token": `<${token}>` },
  });
}

async function handleProppatch(db: D1Database, path: string): Promise<Response> {
  const node = await store.getNode(db, path);
  if (!node) return text(404, "404 Not Found");
  return xmlResponse(
    multistatus([
      `<D:response><D:href>${xmlEsc(hrefFor(node))}</D:href><D:propstat><D:prop/>` +
        "<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>",
    ]),
  );
}

// ── Optional CORS for browser-based WebDAV apps (off unless DAV_CORS_ORIGINS is set) ──
function corsOrigin(request: Request, env: DavEnv): string | null {
  const cfg = (env.DAV_CORS_ORIGINS || "").trim();
  if (!cfg) return null;
  const origin = request.headers.get("Origin");
  if (!origin) return null;
  if (cfg === "*") return origin;
  return cfg.split(",").map((x) => x.trim()).includes(origin) ? origin : null;
}

function withCors(res: Response, request: Request, env: DavEnv): Response {
  const origin = corsOrigin(request, env);
  if (!origin) return res;
  const r = new Response(res.body, res);
  r.headers.set("Access-Control-Allow-Origin", origin);
  r.headers.set("Access-Control-Allow-Credentials", "true");
  r.headers.set("Access-Control-Allow-Methods", DAV_ALLOW);
  r.headers.set(
    "Access-Control-Allow-Headers",
    request.headers.get("Access-Control-Request-Headers") || "Authorization, Depth, Destination, Overwrite, Content-Type, If, Lock-Token, Timeout, Range",
  );
  r.headers.set("Access-Control-Expose-Headers", "DAV, Allow, Lock-Token, Content-Length, Content-Range, ETag, Last-Modified");
  r.headers.set("Vary", "Origin");
  return r;
}

/** Basic auth against ADMIN_USERNAME / ADMIN_PASSWORD with the shared login rate limiter. */
async function authenticate(request: Request, env: DavEnv): Promise<Response | null> {
  const basic = parseBasicAuth(request.headers.get("Authorization"));
  // No credentials yet: the normal WebDAV challenge round-trip, not a failed attempt.
  if (!basic) return text(401, "401 Unauthorized", { "WWW-Authenticate": BASIC_REALM });
  const check = await checkAdminCredentials(env, env.DB, clientIp(request), basic.username, basic.password);
  if (check.ok) return null;
  if (check.status === 429) return text(429, "429 Too many failed sign-in attempts", { "Retry-After": String(check.retryAfter) });
  if (check.status === 500) return text(500, "500 ADMIN_USERNAME / ADMIN_PASSWORD not set (or ADMIN_USERNAME is a forbidden default such as admin)");
  return text(401, "401 Unauthorized", { "WWW-Authenticate": BASIC_REALM });
}

export async function handleDav(request: Request, env: DavEnv): Promise<Response> {
  if (request.method === "OPTIONS" && request.headers.has("Access-Control-Request-Method") && corsOrigin(request, env)) {
    return withCors(new Response(null, { status: 204 }), request, env); // CORS preflight carries no credentials
  }
  const denied = await authenticate(request, env);
  if (denied) return withCors(denied, request, env);
  const res = await dispatch(request, env);
  return withCors(res, request, env);
}

async function dispatch(request: Request, env: DavEnv): Promise<Response> {
  const method = request.method.toUpperCase();
  const davHeaders = { DAV: "1, 2", "MS-Author-Via": "DAV", Allow: DAV_ALLOW };
  try {
    const db = env.DRIVE_DB;
    if (!db) return text(500, '500 D1 binding "DRIVE_DB" is not configured');
    const url = new URL(request.url);
    const path = decodeDavPath(url.pathname);
    if (path === store.STAGE || path.startsWith(store.STAGE + "/")) return text(404, "404 Not Found");

    switch (method) {
      case "OPTIONS":
        return new Response(null, { status: 200, headers: davHeaders });
      case "PROPFIND": {
        const depth = (request.headers.get("Depth") ?? "1").trim().toLowerCase();
        if (depth === "infinity") {
          return xmlResponse('<?xml version="1.0" encoding="utf-8"?>\n<D:error xmlns:D="DAV:"><D:propfind-finite-depth/></D:error>', 403);
        }
        const node = await store.getNode(db, path);
        if (!node) return text(404, "404 Not Found");
        const responses = [propfindXml(node)];
        if (depth !== "0" && node.is_folder) {
          for (const c of await store.listChildren(db, path)) responses.push(propfindXml(c));
        }
        return xmlResponse(multistatus(responses));
      }
      case "PROPPATCH":
        return await handleProppatch(db, path);
      case "LOCK":
        return await handleLock(request, db, path);
      case "UNLOCK":
        return new Response(null, { status: 204 });
      case "GET":
      case "HEAD":
        return await handleGet(request, db, path);
      case "PUT":
        return await handlePut(request, env, db, path);
      case "MKCOL":
        return await handleMkcol(request, db, path);
      case "DELETE":
        return await handleDelete(db, path);
      case "MOVE":
        return await handleMoveCopy(request, db, path, true);
      case "COPY":
        return await handleMoveCopy(request, db, path, false);
      default:
        return text(405, `405 Method ${method} Not Allowed`, davHeaders);
    }
  } catch (err) {
    if (err instanceof store.StoreError) return text(err.status, `${err.status} ${err.message}`);
    console.error("webdav_error", method, err instanceof Error ? err.stack : String(err));
    const detail = env.DAV_DEBUG ? ` — ${err instanceof Error ? err.message : String(err)}` : "";
    return text(500, "500 Internal Server Error" + detail);
  }
}
