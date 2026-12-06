import { useEffect, useRef, useState } from "preact/hooks";
import { relTime, t } from "../i18n";
import { Icon, type IconName } from "./Icon";
import {
  dismissUpload,
  driveCwd,
  driveError,
  driveItems,
  driveLoading,
  driveUploads,
  driveUsage,
  driveViewMode,
  navigate,
  navigateUp,
  refreshDrive,
  setDriveViewMode,
  showNotes,
  uploadToDrive,
} from "../drive-store";
import { attachmentMarkdown, driveApi, formatBytes, isTextLike, joinPath, kindOf, parentOf, type DriveItem, type FileShare } from "../drive-api";
import { openNoteInActive } from "../panes";
import { isMobile, setMobileView } from "../layout";

function itemIcon(item: DriveItem): IconName {
  if (item.type === "folder") return "folder";
  const k = kindOf(item.mime, item.name);
  return k === "image" ? "image" : k === "video" ? "film" : k === "audio" ? "music" : "file";
}

function errText(err: unknown): string {
  const data = (err as { data?: { detail?: string; error?: string } }).data;
  return data?.detail ?? data?.error ?? (err instanceof Error ? err.message : String(err));
}

/** Folder chooser for move / copy. */
function FolderPicker(props: { title: string; exclude?: string; onPick: (folder: string) => void; onClose: () => void }) {
  const [folders, setFolders] = useState<string[]>([]);
  const [value, setValue] = useState("/");
  useEffect(() => {
    void driveApi.dirs().then((r) => setFolders(r.folders.filter((f) => !props.exclude || (f !== props.exclude && !f.startsWith(props.exclude + "/")))));
  }, []);
  return (
    <div class="modal-overlay" onClick={props.onClose}>
      <div class="modal-content drive-picker" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <h2>{props.title}</h2>
          <button class="btn ghost small" onClick={props.onClose}>✕</button>
        </div>
        <select class="folder-select drive-picker-select" size={Math.min(12, Math.max(4, folders.length))} value={value} onChange={(e) => setValue(e.currentTarget.value)}>
          {folders.map((f) => (
            <option key={f} value={f}>
              {f === "/" ? `/ (${t("driveRoot")})` : f}
            </option>
          ))}
        </select>
        <div class="form-actions">
          <button class="btn" onClick={props.onClose}>{t("cancel")}</button>
          <button class="btn primary" onClick={() => props.onPick(value)}>{t("driveConfirm")}</button>
        </div>
      </div>
    </div>
  );
}

/** Public link for one file: password and expiry both optional; copy; stop sharing. */
function SharePanel(props: { path: string; name: string; mime?: string | null }) {
  const [share, setShare] = useState<FileShare | null | undefined>(undefined);
  const [pass, setPass] = useState("");
  const [days, setDays] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<"" | "url" | "md">("");

  useEffect(() => {
    void driveApi.getShare(props.path).then((r) => setShare(r.share)).catch(() => setShare(null));
  }, [props.path]);

  const fullUrl = share ? `${location.origin}${share.url}` : "";

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    try {
      await fn();
    } catch (err) {
      alert(errText(err));
    } finally {
      setBusy(false);
    }
  }

  const create = () =>
    run(async () => {
      const r = await driveApi.share(props.path, { passphrase: pass.trim() || undefined, expires_in_days: days ? Number(days) : null });
      setShare(r.share);
      setPass("");
    });

  const stop = () => {
    if (!confirm(t("driveShareStopConfirm"))) return;
    void run(async () => {
      await driveApi.unshare(props.path);
      setShare(null);
    });
  };

  // Direct link: embeds as-is in Markdown (images / video / audio show inline, other files as a link).
  const markdown = share ? attachmentMarkdown({ url: fullUrl, name: props.name, mime: props.mime ?? "" }) : "";

  async function copy(what: "url" | "md") {
    const text = what === "md" ? markdown : fullUrl;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(what);
      setTimeout(() => setCopied(""), 1500);
    } catch {
      prompt(t("driveShareCopyPrompt"), text);
    }
  }

  if (share === undefined) return null;
  return (
    <div class="drive-share">
      <h3><Icon name="link" size={15} /> {t("driveShareTitle")}</h3>
      {share ? (
        <>
          <div class="drive-share-row">
            <input class="drive-share-url" readOnly value={fullUrl} onFocus={(e) => e.currentTarget.select()} />
            <button class="btn small primary" onClick={() => void copy("url")}>{copied === "url" ? t("driveShareCopied") : t("driveShareCopy")}</button>
          </div>
          <div class="hint">
            {share.has_passphrase ? t("driveShareProtected") : t("driveShareOpen")}
            {" · "}
            {share.expires_at ? t("driveShareExpires", { date: new Date(share.expires_at).toLocaleDateString() }) : t("driveShareNoExpiry")}
            {" · "}
            {t("driveShareDownloads", { n: share.download_count })}
          </div>
          <div class="drive-share-row">
            {!share.has_passphrase && (
              <button class="btn small" onClick={() => void copy("md")}>
                {copied === "md" ? t("driveShareCopied") : t("driveShareCopyMd")}
              </button>
            )}
            <button class="btn small danger" disabled={busy} onClick={stop}>{t("driveShareStop")}</button>
          </div>
        </>
      ) : (
        <>
          <div class="drive-share-row">
            <input
              type="password"
              class="drive-share-pass"
              placeholder={t("driveSharePassPlaceholder")}
              value={pass}
              autoComplete="new-password"
              onInput={(e) => setPass(e.currentTarget.value)}
            />
            <select value={days} onChange={(e) => setDays(e.currentTarget.value)}>
              <option value="">{t("driveShareNever")}</option>
              <option value="1">{t("driveShareDays", { n: 1 })}</option>
              <option value="7">{t("driveShareDays", { n: 7 })}</option>
              <option value="30">{t("driveShareDays", { n: 30 })}</option>
            </select>
            <button class="btn small primary" disabled={busy} onClick={() => void create()}>{t("driveShareCreate")}</button>
          </div>
        </>
      )}
    </div>
  );
}

/** Preview + actions + "used in notes" for one item. */
function ItemSheet(props: { item: DriveItem; onClose: () => void; onChanged: () => void }) {
  const { item } = props;
  const [notes, setNotes] = useState<Array<{ id: string; title: string; deleted: boolean }> | null>(null);
  const [textBody, setTextBody] = useState<string | null>(null);
  const [picker, setPicker] = useState<"move" | "copy" | null>(null);
  const kind = item.type === "file" ? kindOf(item.mime, item.name) : "other";
  const textual = item.type === "file" && kind === "other" && isTextLike(item.mime, item.name);

  useEffect(() => {
    if (item.type === "file") void driveApi.node(item.uid).then((r) => setNotes(r.notes)).catch(() => setNotes([]));
    if (textual && item.url) {
      void fetch(item.url, { headers: { Range: "bytes=0-1048575" }, credentials: "same-origin" })
        .then((r) => r.text())
        .then((s) => setTextBody(s))
        .catch(() => setTextBody(""));
    }
  }, [item.uid]);

  async function act(fn: () => Promise<unknown>) {
    try {
      await fn();
      props.onChanged();
      props.onClose();
    } catch (err) {
      alert(errText(err));
    }
  }

  function rename() {
    const next = prompt(t("driveRenamePrompt"), item.name)?.trim();
    if (!next || next === item.name) return;
    void act(() => driveApi.move(item.path, joinPath(parentOf(item.path), next)));
  }

  function remove() {
    const referenced = item.refs > 0;
    const msg = referenced ? t("driveDeleteReferenced", { name: item.name, n: item.refs }) : t("driveDeleteConfirm", { name: item.name });
    if (!confirm(msg)) return;
    void act(async () => {
      try {
        await driveApi.remove(item.path, referenced);
      } catch (err) {
        // A folder whose files are used by notes: the server refuses (423) and we ask once more.
        if ((err as { status?: number }).status === 423 && confirm(t("driveDeleteReferenced", { name: item.name, n: "≥1" }))) {
          await driveApi.remove(item.path, true);
        } else throw err;
      }
    });
  }

  function openNote(id: string) {
    props.onClose();
    showNotes();
    openNoteInActive(id);
    if (isMobile.value) setMobileView("editor");
  }

  return (
    <div class="modal-overlay" onClick={props.onClose}>
      <div class="modal-content drive-sheet" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <h2 class="drive-sheet-title" title={item.path}>
            <Icon name={itemIcon(item)} /> {item.name}
          </h2>
          <button class="btn ghost small" onClick={props.onClose} aria-label={t("cancel")}>✕</button>
        </div>
        {item.type === "file" && item.url && (
          <div class="drive-preview">
            {kind === "image" && <img src={item.url} alt={item.name} />}
            {kind === "video" && <video src={item.url} controls preload="metadata" />}
            {kind === "audio" && <audio src={item.url} controls preload="metadata" />}
            {textual && <pre class="drive-text">{textBody ?? "…"}</pre>}
            {textual && item.size > 1048576 && <div class="hint">{t("driveTextTooBig")}</div>}
            {kind === "other" && !textual && <div class="empty">{t("drivePreviewUnavailable")}</div>}
          </div>
        )}
        <div class="drive-meta">
          {item.type === "file" && <span>{formatBytes(item.size)}</span>}
          <span>{t("driveModified")}: {relTime(item.updated_at)}</span>
          <span class="drive-path">{item.path}</span>
        </div>
        <div class="drive-actions">
          {item.type === "folder" ? (
            <button class="btn small" onClick={() => { props.onClose(); navigate(item.path); }}>
              <Icon name="folder" size={15} /> {t("driveOpen")}
            </button>
          ) : (
            <a class="btn small" href={driveApi.downloadUrl(item.path)} download={item.name}>
              <Icon name="download" size={15} /> {t("driveDownload")}
            </a>
          )}
          <button class="btn small" onClick={rename}><Icon name="rename" size={15} /> {t("driveRename")}</button>
          <button class="btn small" onClick={() => setPicker("move")}><Icon name="move" size={15} /> {t("driveMove")}</button>
          <button class="btn small" onClick={() => setPicker("copy")}><Icon name="copy" size={15} /> {t("driveCopy")}</button>
          <button class="btn small danger" onClick={remove}><Icon name="trash" size={15} /> {t("driveDelete")}</button>
        </div>
        {item.type === "file" && <SharePanel path={item.path} name={item.name} mime={item.mime} />}
        {item.type === "file" && (
          <div class="drive-refs">
            <h3>{t("driveRefsTitle")}</h3>
            {notes === null && <div class="hint">…</div>}
            {notes && notes.length === 0 && <div class="hint">{t("driveNoRefs")}</div>}
            {notes && notes.map((n) => (
              <button key={n.id} class="scope" onClick={() => openNote(n.id)}>
                <Icon name="notes" size={15} /> <span class="folder-name">{n.title || t("untitled")}</span>
                {n.deleted && <span class="drive-badge">{t("driveTrashedNote")}</span>}
              </button>
            ))}
          </div>
        )}
        {picker && (
          <FolderPicker
            title={picker === "move" ? t("driveMoveTo") : t("driveCopyTo")}
            exclude={item.type === "folder" ? item.path : undefined}
            onClose={() => setPicker(null)}
            onPick={(folder) => {
              setPicker(null);
              const to = joinPath(folder, item.name);
              void act(() => (picker === "move" ? driveApi.move(item.path, to) : driveApi.copy(item.path, to)));
            }}
          />
        )}
      </div>
    </div>
  );
}

export function DriveView() {
  const [dragging, setDragging] = useState(false);
  const [sheet, setSheet] = useState<DriveItem | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const dragDepth = useRef(0);

  useEffect(() => {
    void refreshDrive();
  }, []);

  // Backspace / Alt+↑ = up one level (not while typing or with a dialog open).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
      if (document.querySelector(".modal-overlay")) return;
      if (e.key === "Backspace" || (e.altKey && e.key === "ArrowUp")) {
        if (navigateUp()) e.preventDefault();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const cwd = driveCwd.value;
  const items = driveItems.value;
  const mode = driveViewMode.value;
  const segs = cwd.split("/").filter(Boolean);
  const davUrl = `${location.origin}/dav/`;

  async function newFolder() {
    const name = prompt(t("driveNewFolderPrompt"))?.trim();
    if (!name) return;
    try {
      await driveApi.mkdir(joinPath(cwd, name));
      await refreshDrive();
    } catch (err) {
      alert(errText(err));
    }
  }

  function open(item: DriveItem) {
    if (item.type === "folder") navigate(item.path);
    else setSheet(item);
  }

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    const files = [...(e.dataTransfer?.files ?? [])];
    if (files.length) void uploadToDrive(files);
  };

  return (
    <div
      class={`drive-view ${dragging ? "dragging" : ""}`}
      onDragEnter={(e) => {
        if (!e.dataTransfer?.types.includes("Files")) return;
        e.preventDefault();
        dragDepth.current++;
        setDragging(true);
      }}
      onDragOver={(e) => {
        if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
      }}
      onDragLeave={() => {
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (!dragDepth.current) setDragging(false);
      }}
      onDrop={onDrop}
    >
      <div class="editor-toolbar drive-toolbar">
        {isMobile.value ? (
          // On a phone this one button is "back": up a folder first, then out to the menu at the root.
          <button
            class="btn ghost small icon-btn back-btn"
            title={cwd === "/" ? t("back") : t("driveUp")}
            aria-label={cwd === "/" ? t("back") : t("driveUp")}
            onClick={() => {
              if (!navigateUp()) setMobileView("nav");
            }}
          >
            <Icon name="back" size={22} />
          </button>
        ) : (
          <button
            class="btn ghost small icon-btn drive-up-btn"
            title={`${t("driveUp")} (Backspace)`}
            aria-label={t("driveUp")}
            disabled={cwd === "/"}
            onClick={() => navigateUp()}
          >
            <Icon name="back" size={18} />
          </button>
        )}
        <nav class="drive-crumbs" aria-label={t("driveTitle")}>
          <button class="crumb" onClick={() => navigate("/")}>
            <Icon name="cloud" size={16} /> {t("driveRoot")}
          </button>
          {segs.map((s, i) => (
            <span key={i} class="crumb-wrap">
              <span class="crumb-sep">/</span>
              <button class="crumb" onClick={() => navigate("/" + segs.slice(0, i + 1).join("/"))}>{s}</button>
            </span>
          ))}
        </nav>
        <div class="toolbar-spacer" />
        <div class="toolbar-actions">
          <button class="btn primary small" onClick={() => fileInput.current?.click()}>
            <Icon name="upload" size={15} /> {t("driveUpload")}
          </button>
          <button class="btn ghost small icon-btn" title={t("driveNewFolder")} aria-label={t("driveNewFolder")} onClick={() => void newFolder()}>
            <Icon name="folderPlus" />
          </button>
          <button class="btn ghost small icon-btn" title={t("driveRefresh")} aria-label={t("driveRefresh")} onClick={() => void refreshDrive()}>
            <Icon name="refresh" />
          </button>
          <button
            class="btn ghost small icon-btn"
            title={mode === "grid" ? t("driveList") : t("driveGrid")}
            aria-label={mode === "grid" ? t("driveList") : t("driveGrid")}
            onClick={() => setDriveViewMode(mode === "grid" ? "list" : "grid")}
          >
            <Icon name={mode === "grid" ? "list" : "grid"} />
          </button>
        </div>
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            const files = [...(e.currentTarget.files ?? [])];
            e.currentTarget.value = "";
            if (files.length) void uploadToDrive(files);
          }}
        />
      </div>

      {driveUploads.value.length > 0 && (
        <div class="drive-uploads">
          {driveUploads.value.map((j) => (
            <div key={j.id} class={`drive-upload ${j.error ? "failed" : j.done ? "done" : ""}`}>
              <span class="drive-upload-name">{j.name}</span>
              {j.error ? (
                <span class="drive-upload-err">{t("driveUploadFailed")}: {j.error}</span>
              ) : (
                <progress max={1} value={j.progress} />
              )}
              <span class="drive-upload-pct">{Math.round(j.progress * 100)}%</span>
              {(j.error || j.done) && (
                <button class="btn ghost tiny icon-btn" aria-label="✕" onClick={() => dismissUpload(j.id)}>
                  <Icon name="close" size={14} />
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      <div class="drive-body">
        {driveError.value && <div class="drive-error">{driveError.value}</div>}
        {!driveLoading.value && !driveError.value && items.length === 0 && <div class="drive-empty">{t("driveEmpty")}</div>}
        {mode === "grid" ? (
          <div class="drive-grid">
            {items.map((item) => (
              <div key={item.uid} class="drive-card" onClick={() => open(item)} title={item.name}>
                <div class="drive-thumb">
                  {item.type === "file" && kindOf(item.mime, item.name) === "image" && item.url ? (
                    <img src={item.url} alt="" loading="lazy" />
                  ) : (
                    <Icon name={itemIcon(item)} size={40} />
                  )}
                  {item.refs > 0 && (
                    <span class="drive-ref-badge" title={t("driveRefs", { n: item.refs })}>
                      <Icon name="notes" size={12} /> {item.refs}
                    </span>
                  )}
                </div>
                <div class="drive-card-name">{item.name}</div>
                <div class="drive-card-meta">{item.type === "file" ? formatBytes(item.size) : relTime(item.updated_at)}</div>
                <button
                  class="btn ghost tiny icon-btn drive-more"
                  aria-label={t("driveActions")}
                  title={t("driveActions")}
                  onClick={(e) => {
                    e.stopPropagation();
                    setSheet(item);
                  }}
                >
                  ⋯
                </button>
              </div>
            ))}
          </div>
        ) : (
          <table class="drive-table">
            <thead>
              <tr>
                <th>{t("driveName")}</th>
                <th class="num">{t("driveSize")}</th>
                <th class="hide-sm">{t("driveModified")}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={item.uid} onClick={() => open(item)}>
                  <td class="drive-name-cell">
                    <Icon name={itemIcon(item)} size={16} /> <span>{item.name}</span>
                    {item.refs > 0 && <span class="drive-badge" title={t("driveRefs", { n: item.refs })}>📝 {item.refs}</span>}
                  </td>
                  <td class="num">{item.type === "file" ? formatBytes(item.size) : "—"}</td>
                  <td class="hide-sm">{relTime(item.updated_at)}</td>
                  <td class="num">
                    <button
                      class="btn ghost tiny icon-btn"
                      aria-label={t("driveActions")}
                      onClick={(e) => {
                        e.stopPropagation();
                        setSheet(item);
                      }}
                    >
                      ⋯
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div class="editor-status drive-status">
        {driveUsage.value && <span>{t("driveUsage", { files: driveUsage.value.files, size: formatBytes(driveUsage.value.bytes) })}</span>}
        <div class="toolbar-spacer" />
        <span class="drive-dav" title={davUrl}>{t("driveWebdavHint", { url: davUrl })}</span>
      </div>

      {dragging && <div class="drive-drop">{t("driveDropHere", { folder: cwd })}</div>}
      {sheet && <ItemSheet item={sheet} onClose={() => setSheet(null)} onChanged={() => void refreshDrive()} />}
    </div>
  );
}
