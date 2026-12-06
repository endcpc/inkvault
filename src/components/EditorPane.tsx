import { useEffect, useRef, useState } from "preact/hooks";
import { api, ApiError } from "../api";
import type { Note } from "../api";
import { createNote, folders, purgeNote, refreshLists, restoreNote, trashNote, updateNoteMeta } from "../store";
import { relTime, t } from "../i18n";
import { CodeMirrorEditor } from "./CodeMirrorEditor";
import { PreviewPane } from "./PreviewPane";
import { OutlinePanel } from "./OutlinePanel";
import { VersionHistory } from "./VersionHistory";
import { BacklinksPanel } from "./BacklinksPanel";
import { ShareManager } from "./ShareManager";
import { closeNote, cycleLayout, dualPane, setDualPane, setPaneLayout, type PaneState } from "../panes";
import { AutosaveController, type SaveState, type SavedNote } from "../autosave";
import { signal } from "@preact/signals";
import { isMobile, setMobileView } from "../layout";
import { Icon } from "./Icon";
import type { EditorHandle } from "../editor";
import { attachmentMarkdown, uploadFile } from "../drive-api";

interface Props {
  pane: PaneState;
  focusMode: boolean;
  typewriterMode: boolean;
}

const jumpToLine = signal<number | null>(null);

/** Refresh the sidebar list at most once per few seconds while typing. */
let listRefreshTimer: number | undefined;
function refreshListsSoon(): void {
  if (listRefreshTimer !== undefined) return;
  listRefreshTimer = window.setTimeout(() => {
    listRefreshTimer = undefined;
    void refreshLists().catch(() => undefined);
  }, 3000);
}

/** A 409 from PATCH /api/notes/:id carries the server's current note. */
function conflictFrom(err: unknown): SavedNote | null {
  if (!(err instanceof ApiError) || err.status !== 409) return null;
  const n = (err.data as { note?: Note } | null)?.note;
  return n && typeof n.version === "number" ? { version: n.version, title: n.title, content: n.content } : null;
}

/**
 * NOTE: EditorPane is keyed by noteId in <Workspace>, so one instance always
 * edits exactly one note. All save state lives in AutosaveController (not in
 * render closures), and the latest text lives in `textRef`.
 */
export function EditorPane(props: Props) {
  const noteId = props.pane.noteId;
  const mobile = isMobile.value;
  // Phones have no room for editor + preview side by side: "split" falls back to editing there.
  const layout = mobile && props.pane.layout === "split" ? "edit" : props.pane.layout;

  const [note, setNote] = useState<Note | null>(null);
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [loadError, setLoadError] = useState(false);
  const [showOutline, setShowOutline] = useState(!isMobile.value); // on phones the outline is an overlay, closed by default
  const [syncScroll, setSyncScroll] = useState(true);
  const [reloadTick, setReloadTick] = useState(0);

  const ctrlRef = useRef<AutosaveController | null>(null);
  const textRef = useRef({ title: "", content: "" });
  const noteRef = useRef<Note | null>(null);
  const editorScrollRef = useRef<HTMLDivElement | null>(null);
  const previewScrollRef = useRef<HTMLDivElement | null>(null);
  const scrollLockRef = useRef(false);

  const [showVersionHistory, setShowVersionHistory] = useState(false);
  const editorHandleRef = useRef<EditorHandle | null>(null);
  const attachInputRef = useRef<HTMLInputElement | null>(null);
  const [attachStatus, setAttachStatus] = useState<string | null>(null);
  const [showShareManager, setShowShareManager] = useState(false);

  // Keep refs in sync.
  noteRef.current = note;

  function adoptSaved(saved: Note): void {
    setNote(saved);
    updateNoteMeta(saved);
    refreshListsSoon();
  }

  // Load note on selection change or reload tick.
  useEffect(() => {
    // A reload means "take the server's version": drop the controller and any draft.
    ctrlRef.current?.discardMine();
    ctrlRef.current?.dispose();
    ctrlRef.current = null;
    setSaveState("idle");
    setLoadError(false);
    if (!noteId) {
      setNote(null);
      return;
    }
    let cancelled = false;
    api
      .getNote(noteId)
      .then((res) => {
        if (cancelled) return;
        const n = res.note;
        setNote(n);
        setTitle(n.title);
        setContent(n.content);
        textRef.current = { title: n.title, content: n.content };
        ctrlRef.current = new AutosaveController(
          { version: n.version, title: n.title, content: n.content },
          {
            save: async (patch, keepalive) => {
              const r = await api.patchNote(n.id, patch, { keepalive });
              adoptSaved(r.note);
              return r.note;
            },
            asConflict: conflictFrom,
            onState: setSaveState,
          },
        );
      })
      .catch(() => {
        if (!cancelled) {
          setNote(null);
          setLoadError(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [noteId, reloadTick]);

  // Never lose pending edits: flush when the tab is hidden/closed and when this pane unmounts.
  useEffect(() => {
    const flushNow = () => void ctrlRef.current?.flush(true);
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flushNow();
    };
    window.addEventListener("pagehide", flushNow);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", flushNow);
      document.removeEventListener("visibilitychange", onVisibility);
      ctrlRef.current?.dispose(); // flushes pending edits
      ctrlRef.current = null;
    };
  }, []);

  function onTitleInput(value: string): void {
    textRef.current = { ...textRef.current, title: value };
    setTitle(value);
    ctrlRef.current?.update(value, textRef.current.content);
  }

  function onContentChange(value: string): void {
    textRef.current = { ...textRef.current, content: value };
    setContent(value);
    ctrlRef.current?.update(textRef.current.title, value);
  }

  function reloadFromServer(): void {
    setReloadTick((v) => v + 1);
  }

  async function toggleFlag(flag: "favorite" | "pinned") {
    const ctrl = ctrlRef.current;
    const current = noteRef.current;
    if (!ctrl || !current) return;
    const nextValue = current[flag] ? 0 : 1;
    setNote({ ...current, [flag]: nextValue }); // optimistic
    try {
      // Runs with autosave paused, then adopts the bumped server version.
      const saved = await ctrl.exclusive(async () => {
        const res = await api.patchNote(current.id, { [flag]: nextValue, base_version: ctrl.version });
        return res.note;
      });
      setNote((prev) => (prev ? { ...prev, [flag]: saved[flag], version: saved.version, updated_at: saved.updated_at } : prev));
      updateNoteMeta(saved);
      refreshListsSoon();
    } catch (err) {
      setNote(current); // revert
      if (conflictFrom(err) || (err instanceof ApiError && err.status === 409)) setSaveState("conflict");
    }
  }

  async function moveToFolder(folderId: string | null) {
    const ctrl = ctrlRef.current;
    const current = noteRef.current;
    if (!ctrl || !current || (current.folder_id ?? null) === folderId) return;
    setNote({ ...current, folder_id: folderId }); // optimistic
    try {
      const saved = await ctrl.exclusive(async () => {
        const res = await api.patchNote(current.id, { folder_id: folderId, base_version: ctrl.version });
        return res.note;
      });
      setNote((prev) => (prev ? { ...prev, folder_id: saved.folder_id, version: saved.version, updated_at: saved.updated_at } : prev));
      updateNoteMeta(saved);
      refreshListsSoon();
    } catch (err) {
      setNote(current); // revert
      if (conflictFrom(err) || (err instanceof ApiError && err.status === 409)) setSaveState("conflict");
    }
  }

  async function restoreCurrent() {
    if (!note) return;
    try {
      await restoreNote(note.id);
      reloadFromServer(); // re-fetch: the note is live (editable) again
    } catch (err) {
      console.error("restore failed", err);
      alert(`${t("restore")}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function purgeCurrent() {
    if (!note) return;
    const id = note.id;
    try {
      await purgeNote(id);
      closeNote(id);
    } catch (err) {
      console.error("purge failed", err);
      alert(`${t("purge")}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function trashCurrent() {
    await ctrlRef.current?.flush(); // don't leave unsaved edits behind a deleted note
    if (note) await trashNote(note.id);
  }

  // ---- Sync scroll (editor <-> preview) ----
  function onEditorScroll() {
    if (!syncScroll || layout !== "split") return;
    if (scrollLockRef.current) return;
    scrollLockRef.current = true;
    const ed = editorScrollRef.current;
    const pv = previewScrollRef.current;
    if (ed && pv) {
      const max = ed.scrollHeight - ed.clientHeight;
      const ratio = max > 0 ? ed.scrollTop / max : 0;
      const pmax = pv.scrollHeight - pv.clientHeight;
      pv.scrollTop = pmax * ratio;
    }
    requestAnimationFrame(() => {
      scrollLockRef.current = false;
    });
  }

  function onPreviewScroll() {
    if (!syncScroll || layout !== "split") return;
    if (scrollLockRef.current) return;
    scrollLockRef.current = true;
    const ed = editorScrollRef.current;
    const pv = previewScrollRef.current;
    if (ed && pv) {
      const max = pv.scrollHeight - pv.clientHeight;
      const ratio = max > 0 ? pv.scrollTop / max : 0;
      const emax = ed.scrollHeight - ed.clientHeight;
      ed.scrollTop = emax * ratio;
    }
    requestAnimationFrame(() => {
      scrollLockRef.current = false;
    });
  }

  const inTrash = note?.deleted_at !== null;
  const saveLabel =
    saveState === "saving"
      ? t("saving")
      : saveState === "saved"
        ? t("saved")
        : saveState === "error"
          ? t("saveError")
          : saveState === "conflict"
            ? t("conflict")
            : "";

  const showEditor = layout === "edit" || layout === "split";
  const showPreview = layout === "preview" || layout === "split";

  if (!noteId) {
    return (
      <div class="editor-pane">
        <div class="editor-empty">
          <div class="editor-empty-mark">
            <Icon name="notes" size={44} />
          </div>
          <p>{t("noSelection")}</p>
          <button class="btn primary small new-note-btn" onClick={() => void createNote()}>
            <Icon name="plus" size={16} /> {t("newNote")}
          </button>
        </div>
      </div>
    );
  }

  if (loadError) {
    return (
      <div class="editor-pane">
        <div class="editor-empty">
          <p>{t("loadError")}</p>
          <button class="btn small" onClick={() => reloadFromServer()}>
            {t("conflictReload")}
          </button>
        </div>
      </div>
    );
  }

  /**
   * Upload files as note attachments (chunked, any size up to the drive cap) into the drive folder
   * /筆記附件/ (one shared folder) and insert Markdown: images / video / audio embed inline, other files as links.
   * Links use the file's stable id, so renaming or moving it in the Drive never breaks the note.
   */
  async function attachFiles(files: File[], pos: number | null = null): Promise<void> {
    if (!noteId || !files.length) return;
    const parts: string[] = [];
    for (const file of files) {
      try {
        const r = await uploadFile(file, { noteId }, (p) => setAttachStatus(t("attachUploading", { name: file.name, pct: Math.round(p * 100) })));
        parts.push(attachmentMarkdown(r));
      } catch (err) {
        const data = (err as { data?: { detail?: string; error?: string } }).data;
        alert(t("attachFailed", { error: data?.detail ?? data?.error ?? String(err) }));
      }
    }
    setAttachStatus(null);
    if (parts.length) editorHandleRef.current?.insertBlock(parts.join("\n\n"), pos);
  }

  if (!note) {
    return (
      <div class="editor-pane">
        <div class="editor-empty">
          <p>{t("saving")}</p>
        </div>
      </div>
    );
  }

  return (
    <div class="editor-pane">
      <div class="editor-toolbar">
        {mobile && (
          <button class="btn ghost small icon-btn back-btn" title={t("back")} aria-label={t("back")} onClick={() => setMobileView("list")}>
            <Icon name="back" size={22} />
          </button>
        )}
        <span class={`save-state ${saveState}`}>{saveLabel}</span>
        {attachStatus && <span class="attach-progress">{attachStatus}</span>}
        {saveState === "conflict" && (
          <>
            <button class="btn ghost small" onClick={() => reloadFromServer()}>
              {t("conflictReload")}
            </button>
            <button class="btn ghost small" onClick={() => void ctrlRef.current?.keepMine()}>
              {t("conflictKeepMine")}
            </button>
          </>
        )}
        <div class="toolbar-spacer" />
        <div class="toolbar-actions">
        {mobile ? (
          <button
            class={`btn ghost small icon-btn ${layout === "preview" ? "on" : ""}`}
            title={layout === "preview" ? t("layoutEdit") : t("layoutPreview")}
            aria-label={layout === "preview" ? t("layoutEdit") : t("layoutPreview")}
            onClick={() => setPaneLayout(props.pane.id as "left" | "right", layout === "preview" ? "edit" : "preview")}
          >
            <Icon name={layout === "preview" ? "edit" : "eye"} />
          </button>
        ) : (
          <button
            class="btn ghost small icon-btn"
            title={layout === "edit" ? t("layoutEdit") : layout === "split" ? t("layoutSplit") : t("layoutPreview")}
            aria-label={layout === "edit" ? t("layoutEdit") : layout === "split" ? t("layoutSplit") : t("layoutPreview")}
            onClick={() => cycleLayout(props.pane.id as "left" | "right")}
          >
            <Icon name={layout === "edit" ? "edit" : layout === "split" ? "split" : "eye"} />
          </button>
        )}
        {!mobile &&
          (props.pane.id === "left" ? (
            <button
              class={`btn ghost small icon-btn ${dualPane.value ? "on" : ""}`}
              title={dualPane.value ? t("closeSecondPane") : t("openSecondPane")}
              aria-label={dualPane.value ? t("closeSecondPane") : t("openSecondPane")}
              onClick={() => setDualPane(!dualPane.value)}
            >
              <Icon name="columns" />
            </button>
          ) : (
            <button class="btn ghost small icon-btn" title={t("closeSecondPane")} aria-label={t("closeSecondPane")} onClick={() => setDualPane(false)}>
              <Icon name="close" />
            </button>
          ))}
        {showEditor && (
          <button
            class={`btn ghost small icon-btn ${showOutline ? "on" : ""}`}
            title={t("outline")}
            aria-label={t("outline")}
            onClick={() => setShowOutline((v) => !v)}
          >
            <Icon name="outline" />
          </button>
        )}
        {inTrash && (
          <>
            <button class="btn small" onClick={() => void restoreCurrent()}>
              {t("restore")}
            </button>
            <button
              class="btn small danger"
              onClick={() => {
                if (confirm(t("purgeConfirm"))) void purgeCurrent();
              }}
            >
              {t("purge")}
            </button>
          </>
        )}
        {!inTrash && (
          <>
            <select
              class="folder-select"
              title={t("moveToFolder")}
              aria-label={t("moveToFolder")}
              value={note.folder_id ?? ""}
              onChange={(e) => void moveToFolder(e.currentTarget.value || null)}
            >
              <option value="">{t("noFolder")}</option>
              {folders.value.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name}
                </option>
              ))}
            </select>
            <button class="btn ghost small icon-btn" title={t("attachFile")} aria-label={t("attachFile")} onClick={() => attachInputRef.current?.click()}>
              <Icon name="paperclip" />
            </button>
            <input
              ref={attachInputRef}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                const files = [...(e.currentTarget.files ?? [])];
                e.currentTarget.value = "";
                void attachFiles(files);
              }}
            />
            <button class="btn ghost small icon-btn" title={t("share")} aria-label={t("share")} onClick={() => setShowShareManager(true)}>
              <Icon name="link" />
            </button>
            <button
              class="btn ghost small icon-btn"
              title={t("versionHistory")}
              aria-label={t("versionHistory")}
              onClick={() => void (ctrlRef.current?.flush() ?? Promise.resolve()).then(() => setShowVersionHistory(true))}
            >
              <Icon name="history" />
            </button>
            <button
              class={`btn ghost small icon-btn ${note.favorite ? "on" : ""}`}
              title={t("favorite")}
              aria-label={t("favorite")}
              aria-pressed={!!note.favorite}
              onClick={() => void toggleFlag("favorite")}
            >
              <Icon name="star" filled={!!note.favorite} />
            </button>
            <button
              class={`btn ghost small icon-btn ${note.pinned ? "on" : ""}`}
              title={t("pin")}
              aria-label={t("pin")}
              aria-pressed={!!note.pinned}
              onClick={() => void toggleFlag("pinned")}
            >
              <Icon name="pin" filled={!!note.pinned} />
            </button>
            <button
              class="btn ghost small icon-btn danger"
              title={t("deleteNote")}
              aria-label={t("deleteNote")}
              onClick={() => {
                if (confirm(t("deleteConfirm"))) void trashCurrent();
              }}
            >
              <Icon name="trash" />
            </button>
          </>
        )}
        </div>
      </div>

      <input
        class="title-input"
        value={title}
        placeholder={t("titlePlaceholder")}
        disabled={inTrash}
        onInput={(e) => {
          onTitleInput(e.currentTarget.value);
        }}
      />

      <div class="editor-body">
        {showEditor && (
          <div ref={editorScrollRef} class={`editor-col ${showPreview ? "half" : "full"}`} onScroll={onEditorScroll}>
            <CodeMirrorEditor
              value={content}
              onChange={onContentChange}
              readonly={inTrash}
              typewriter={props.typewriterMode}
              jumpToLine={jumpToLine.value}
              onFiles={inTrash ? undefined : (files, pos) => void attachFiles(files, pos)}
              onReady={(h) => (editorHandleRef.current = h)}
            />
          </div>
        )}
        {showPreview && (
          <div ref={previewScrollRef} class={`preview-col ${showEditor ? "half" : "full"}`} onScroll={onPreviewScroll}>
            <PreviewPane source={content} />
          </div>
        )}
        {showOutline && showEditor && (
          <div class="outline-col" onClick={mobile ? () => setShowOutline(false) : undefined}>
            <OutlinePanel
              source={content}
              onJumpToLine={(line) => {
                jumpToLine.value = line;
                setTimeout(() => {
                  jumpToLine.value = null;
                }, 100);
              }}
            />
          </div>
        )}
      </div>

      <div class="editor-status">
        <span>
          {t("versionPrefix")} v{note.version}
        </span>
        <span>
          {t("updatedPrefix")} {relTime(note.updated_at)}
        </span>
        <span>{t("charCount", { n: content.length })}</span>
        <div class="toolbar-spacer" />
        {showPreview && showEditor && (
          <label class="sync-scroll-toggle">
            <input type="checkbox" checked={syncScroll} onChange={(e) => setSyncScroll(e.currentTarget.checked)} />
            sync scroll
          </label>
        )}
      </div>

      <BacklinksPanel noteId={noteId} />
      <VersionHistory
        noteId={noteId}
        open={showVersionHistory}
        onClose={() => setShowVersionHistory(false)}
        onRestored={() => {
          setShowVersionHistory(false);
          reloadFromServer();
        }}
      />
      <ShareManager noteId={noteId} open={showShareManager} onClose={() => setShowShareManager(false)} />
    </div>
  );
}
