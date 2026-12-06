import { activeFolderId, activeTag, createNote, folders, notes, trashMode, UNFILED } from "../store";
import { relTime, t } from "../i18n";
import { leftPane, openNoteInActive, rightPane, dualPane } from "../panes";
import { commandPaletteOpen, isMobile, noteListCollapsed, setNoteListCollapsed } from "../layout";
import { Icon } from "./Icon";

/** Middle column: the notes of the selected folder / tag / trash. Collapsible to a thin rail. */
export function NoteList() {
  const mobile = isMobile.value;
  if (noteListCollapsed.value && !mobile) {
    return (
      <aside class="notelist collapsed">
        <button
          class="btn ghost small icon-btn"
          title={t("showNoteList")}
          aria-label={t("showNoteList")}
          onClick={() => setNoteListCollapsed(false)}
        >
          <Icon name="forward" />
        </button>
      </aside>
    );
  }

  const openIds = new Set<string | null>([leftPane.value.noteId, dualPane.value ? rightPane.value.noteId : null]);
  const scope = trashMode.value
    ? t("trash")
    : activeTag.value
      ? `#${activeTag.value}`
      : activeFolderId.value === UNFILED
        ? t("noFolder")
        : activeFolderId.value
        ? (folders.value.find((f) => f.id === activeFolderId.value)?.name ?? t("notesLabel"))
        : t("allNotes");

  return (
    <aside class="notelist">
      <div class="notelist-head">
        <span class="notelist-title" title={scope}>
          {scope} <span class="notelist-count">{notes.value.length}</span>
        </span>
        <div class="notelist-actions">
          <button
            class="btn ghost small icon-btn"
            title={`${t("search")} (Ctrl/⌘ K)`}
            aria-label={t("search")}
            onClick={() => (commandPaletteOpen.value = true)}
          >
            <Icon name="search" />
          </button>
          {mobile && (
            <button
              class="btn ghost small icon-btn"
              title={t("newNote")}
              aria-label={t("newNote")}
              disabled={trashMode.value}
              onClick={() => void createNote()}
            >
              <Icon name="plus" />
            </button>
          )}
          {!mobile && (
            <button
              class="btn ghost small icon-btn"
              title={t("hideNoteList")}
              aria-label={t("hideNoteList")}
              onClick={() => setNoteListCollapsed(true)}
            >
              <Icon name="back" />
            </button>
          )}
        </div>
      </div>

      <div class="note-list">
        {notes.value.length === 0 && <div class="empty">{trashMode.value ? t("noNotesTrash") : t("noNotes")}</div>}
        {notes.value.map((n) => (
          <button
            key={n.id}
            class={openIds.has(n.id) ? "note-item active" : "note-item"}
            draggable={!trashMode.value && !mobile}
            onDragStart={(e) => {
              e.dataTransfer?.setData("text/plain", n.id);
            }}
            onClick={() => openNoteInActive(n.id)}
          >
            <span class="note-title">
              {n.pinned ? <Icon name="pin" size={13} class="note-flag" /> : null}
              {n.archived ? "🗄 " : ""}
              {n.title || t("untitled")}
            </span>
            <span class="note-time">{relTime(trashMode.value && n.deleted_at ? n.deleted_at : n.updated_at)}</span>
          </button>
        ))}
      </div>
    </aside>
  );
}
