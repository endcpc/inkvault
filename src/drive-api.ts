/** Client for /api/drive/* plus the chunked uploader shared by the Drive view and the note editor. */
import { apiRequest, ApiError } from "./api";

export interface DriveItem {
  uid: string;
  name: string;
  path: string;
  type: "folder" | "file";
  size: number;
  mime: string;
  refs: number;
  url: string | null;
  created_at: number;
  updated_at: number;
}

export interface UploadResult {
  uid: string;
  url: string;
  path: string;
  name: string;
  mime: string;
  size: number;
}

/** Must match worker/drive/store.ts PIECE_MAX (8 x 512 KiB). */
export const PIECE_SIZE = 4 * 1024 * 1024;

const post = <T>(path: string, json: unknown) => apiRequest<T>(path, { method: "POST", json });

export const driveApi = {
  list: (path: string) => apiRequest<{ path: string; items: DriveItem[] }>(`/api/drive/list?path=${encodeURIComponent(path)}`),
  dirs: () => apiRequest<{ folders: string[] }>("/api/drive/dirs"),
  usage: () => apiRequest<{ files: number; bytes: number; folders: number }>("/api/drive/usage"),
  node: (uid: string) =>
    apiRequest<{ item: DriveItem; notes: Array<{ id: string; title: string; deleted: boolean }> }>(`/api/drive/node/${encodeURIComponent(uid)}`),
  mkdir: (path: string) => post<{ ok: boolean }>("/api/drive/mkdir", { path }),
  remove: (path: string, force = false) => post<{ ok: boolean }>("/api/drive/delete", { path, force }),
  move: (from: string, to: string) => post<{ ok: boolean }>("/api/drive/move", { from, to }),
  copy: (from: string, to: string) => post<{ ok: boolean }>("/api/drive/copy", { from, to }),
  downloadUrl: (path: string) => `/api/drive/download?path=${encodeURIComponent(path)}`,
  getShare: (path: string) => apiRequest<{ share: FileShare | null }>(`/api/drive/share?path=${encodeURIComponent(path)}`),
  share: (path: string, opts: { passphrase?: string; expires_in_days?: number | null }) =>
    post<{ share: FileShare }>("/api/drive/share", { path, ...opts }),
  unshare: (path: string) => post<{ ok: boolean }>("/api/drive/unshare", { path }),
};

/** A public link to one drive file (/d/<slug>). */
export interface FileShare {
  id: string;
  slug: string;
  url: string;
  has_passphrase: boolean;
  expires_at: number | null;
  download_count: number;
  created_at: number;
}

export function joinPath(parent: string, name: string): string {
  return parent === "/" ? `/${name}` : `${parent}/${name}`;
}

export function parentOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i <= 0 ? "/" : path.slice(0, i);
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB"];
  let v = n / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[u]}`;
}

export type UploadTarget = { path: string } | { noteId: string };

/**
 * Chunked upload (Workers Free plan friendly): init → 4 MiB pieces (2 in flight) → finish.
 * Pieces are retried twice. `onProgress` receives 0..1.
 */
export async function uploadFile(file: File, target: UploadTarget, onProgress?: (fraction: number) => void, signal?: AbortSignal): Promise<UploadResult> {
  const mime = file.type || "";
  const init =
    "noteId" in target
      ? await post<{ id: number; path: string }>("/api/drive/attach-init", { note_id: target.noteId, name: file.name || "file", size: file.size, mime })
      : await post<{ id: number; path: string }>("/api/drive/upload-init", { path: target.path, size: file.size, mime });
  const pieces = Math.max(1, Math.ceil(file.size / PIECE_SIZE));
  let sent = 0;
  onProgress?.(0);

  async function sendPiece(seq: number): Promise<void> {
    const blob = file.slice(seq * PIECE_SIZE, Math.min(file.size, (seq + 1) * PIECE_SIZE));
    if (blob.size === 0) return; // empty file: nothing to send
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) throw new DOMException("aborted", "AbortError");
      const res = await fetch(`/api/drive/upload-piece?id=${init.id}&seq=${seq}`, {
        method: "POST",
        body: blob,
        credentials: "same-origin",
        headers: { "Content-Type": "application/octet-stream" },
        signal,
      }).catch((e) => (attempt < 2 ? null : Promise.reject(e)));
      if (res && res.ok) break;
      if (res && res.status < 500 && res.status !== 429) {
        throw new ApiError(res.status, await res.json().catch(() => ({ error: `HTTP ${res.status}` })));
      }
      if (attempt >= 2) throw new ApiError(res?.status ?? 0, { error: "upload_failed" });
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }
    sent += blob.size;
    onProgress?.(file.size ? sent / file.size : 1);
  }

  try {
    let next = 0;
    const worker = async () => {
      while (next < pieces) await sendPiece(next++);
    };
    await Promise.all([worker(), worker()]);
    const done = await post<UploadResult & { ok: boolean }>("/api/drive/upload-finish", { id: init.id, size: file.size });
    onProgress?.(1);
    return done;
  } catch (err) {
    void post("/api/drive/upload-abort", { id: init.id }).catch(() => undefined);
    throw err;
  }
}

export type MediaKind = "image" | "video" | "audio" | "other";

export function kindOf(mime: string, name: string): MediaKind {
  // SVG is served as a download (it could carry script), so it is linked, not embedded.
  if ((mime.startsWith("image/") && !mime.includes("svg")) || /\.(png|jpe?g|gif|webp|avif|bmp|ico)$/i.test(name)) return "image";
  if (mime.startsWith("video/") || /\.(mp4|m4v|webm|mov|ogv)$/i.test(name)) return "video";
  if (mime.startsWith("audio/") || /\.(mp3|m4a|aac|wav|ogg|oga|opus|flac)$/i.test(name)) return "audio";
  return "other";
}

export function isTextLike(mime: string, name: string): boolean {
  return mime.startsWith("text/") || /json|xml|yaml|javascript|typescript/.test(mime) || /\.(md|txt|log|csv|json|ya?ml|toml|ini|ts|js|py|sh|css|html?)$/i.test(name);
}

/** Markdown for an uploaded attachment: media inline (image syntax), anything else as a link. */
export function attachmentMarkdown(r: Pick<UploadResult, "url" | "name" | "mime">): string {
  const label = r.name.replace(/[[\]\\]/g, "");
  return kindOf(r.mime, r.name) === "other" ? `[📎 ${label}](${r.url})` : `![${label}](${r.url})`;
}
