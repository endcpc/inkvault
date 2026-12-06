import { isDangerousType, readStream, type NodeRow } from "./store";

export function httpDate(ms: number): string {
  const d = new Date(Number(ms) || 0);
  return (Number.isNaN(d.getTime()) ? new Date(0) : d).toUTCString();
}

export function etagOf(node: NodeRow): string {
  return `"${node.uid}-${node.size}-${node.updated_at}"`;
}

/** RFC 5987 filename for Content-Disposition. */
export function dispositionName(name: string): string {
  return encodeURIComponent(name).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

/** Parse a single "bytes=a-b" range. Returns null for absent/unsupported, "invalid" for unsatisfiable. */
export function parseRange(header: string | null, size: number): { start: number; end: number } | null | "invalid" {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null; // multi-range etc.: ignore, send the whole file
  let start: number;
  let end: number;
  if (m[1] === "" && m[2] === "") return null;
  if (m[1] === "") {
    const suffix = Number(m[2]);
    if (suffix === 0) return "invalid";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || end < start) return "invalid";
  return { start, end };
}

/**
 * workerd drops a manual Content-Length on streamed bodies (falls back to chunked). Piping through a
 * FixedLengthStream keeps the length, so clients see the size and progress. (Absent under Node tests.)
 */
function withLength(stream: ReadableStream<Uint8Array>, length: number): ReadableStream<Uint8Array> {
  const FLS = (globalThis as { FixedLengthStream?: new (n: number) => TransformStream<Uint8Array, Uint8Array> }).FixedLengthStream;
  if (!FLS) return stream;
  const fixed = new FLS(length);
  void stream.pipeTo(fixed.writable).catch(() => undefined);
  return fixed.readable;
}

export interface ServeOptions {
  /** Force a download ("attachment") instead of inline display. */
  download?: boolean;
  /** Cache-Control value. */
  cacheControl?: string;
  /** Neutralise HTML/SVG/JS so it can never run in the app origin (default true). */
  guardDangerous?: boolean;
}

/**
 * Stream a drive file with Range / HEAD / conditional GET support. Memory stays flat: chunks are read
 * from D1 lazily while the client consumes the body.
 */
export function serveNode(request: Request, db: D1Database, node: NodeRow, opts: ServeOptions = {}): Response {
  const guard = opts.guardDangerous !== false;
  const dangerous = guard && isDangerousType(node.mime, node.name);
  const etag = etagOf(node);
  const headers = new Headers({
    "Content-Type": dangerous ? "application/octet-stream" : node.mime || "application/octet-stream",
    "Content-Disposition": `${opts.download || dangerous ? "attachment" : "inline"}; filename*=UTF-8''${dispositionName(node.name)}`,
    "Accept-Ranges": "bytes",
    "Last-Modified": httpDate(node.updated_at),
    ETag: etag,
    "X-Content-Type-Options": "nosniff",
    // Even if a browser decides to render something, it gets no script and no same-origin access.
    "Content-Security-Policy": "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'",
    "Cache-Control": opts.cacheControl ?? "private, no-cache",
  });

  const inm = request.headers.get("If-None-Match");
  if (inm && inm.split(",").map((s) => s.trim()).includes(etag)) {
    return new Response(null, { status: 304, headers });
  }

  const head = request.method === "HEAD";
  const range = parseRange(request.headers.get("Range"), node.size);
  const ifRange = request.headers.get("If-Range");
  const useRange = range && range !== "invalid" && (!ifRange || ifRange === etag);
  if (range === "invalid") {
    headers.set("Content-Range", `bytes */${node.size}`);
    return new Response(null, { status: 416, headers });
  }
  if (useRange && range) {
    headers.set("Content-Range", `bytes ${range.start}-${range.end}/${node.size}`);
    headers.set("Content-Length", String(range.end - range.start + 1));
    return new Response(head ? null : withLength(readStream(db, node, range.start, range.end), range.end - range.start + 1), { status: 206, headers });
  }
  headers.set("Content-Length", String(node.size));
  return new Response(head ? null : withLength(readStream(db, node), node.size), { status: 200, headers });
}
