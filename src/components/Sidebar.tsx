import { useState } from "preact/hooks";
import {
  account,
  activeFolderId,
  activeTag,
  UNFILED,
  changeLocale,
  changeTheme,
  createFolder,
  createNote,
  folders,
  folderCounts,
  logout,
  removeFolder,
  renameFolder,
  selectFolder,
  selectTag,
  tags,
  selectTrash,
  trashMode,
} from "../store";
import { locale, t } from "../i18n";
import { theme } from "../theme";
import { focusMode, typewriterMode } from "./Workspace";
import { api } from "../api";
import { GraphView } from "./GraphView";
import { ExportManager } from "./ExportManager";
import { BackupManager } from "./BackupManager";
import { SettingsPanel } from "./SettingsPanel";
import { VersionNotices } from "./VersionNotices";
import { Icon } from "./Icon";
import { isMobile, mainView, mobileView, setMobileView } from "../layout";
import { showTodos, todoCounts } from "../todo-store";
import { showDrive, showNotes } from "../drive-store";

/** On mobile, picking a scope in the menu jumps to the (filtered) notes list. */
function showListOnMobile(): void {
  if (isMobile.value) setMobileView("list");
}

interface SidebarProps {
  onShowApiKeys?: () => void;
}

export function Sidebar(props: SidebarProps) {
  const [addingFolder, setAddingFolder] = useState(false);
  const [folderName, setFolderName] = useState("");
  const [showGraph, setShowGraph] = useState(false);
  const [showExport, setShowExport] = useState(false);
  const [showBackup, setShowBackup] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showNotices, setShowNotices] = useState(false);

  async function submitFolder(e: Event) {
    e.preventDefault();
    const name = folderName.trim();
    if (!name) return;
    await createFolder(name);
    setFolderName("");
    setAddingFolder(false);
  }

  function nextTheme(): "light" | "dark" | "system" {
    return theme.value === "dark" ? "light" : theme.value === "light" ? "system" : "dark";
  }

  async function onDropFolder(folderId: string | null, noteId: string) {
    try {
      await api.patchNote(noteId, { folder_id: folderId });
      const res = await api.getNote(noteId);
      const { updateNoteMeta } = await import("../store");
      updateNoteMeta(res.note);
      void (await import("../store")).refreshLists();
    } catch (err) {
      console.error("drop failed", err);
    }
  }

  const driveOn = isMobile.value ? mobileView.value === "drive" : mainView.value === "drive";
  return (
    <aside class="sidebar">
      <div class="sidebar-head">
        <span class="brand" title="Inkvault 墨庫">Inkvault <span class="brand-zh">墨庫</span></span>
        <div class="mode-switch" role="tablist" aria-label="Inkvault">
          <button
            role="tab"
            aria-selected={!driveOn}
            class={!driveOn ? "mode-btn active" : "mode-btn"}
            onClick={() => showNotes()}
          >
            <Icon name="notes" size={15} /> {t("modeNotes")}
          </button>
          <button
            role="tab"
            aria-selected={driveOn}
            class={driveOn ? "mode-btn active" : "mode-btn"}
            onClick={() => showDrive()}
          >
            <Icon name="cloud" size={15} /> {t("modeDrive")}
          </button>
        </div>
        <button class="btn primary small new-note-btn" onClick={() => void createNote()} disabled={trashMode.value}>
          <Icon name="plus" size={16} /> {t("newNote")}
        </button>
      </div>

      <div class="sidebar-scroll">
      <nav class="folder-list todo-entry">
        <button
          class={!isMobile.value && mainView.value === "todos" ? "scope active" : "scope"}
          onClick={() => showTodos()}
        >
          <Icon name="check" size={16} /> <span class="folder-name">{t("todos")}</span>
          {todoCounts.value.overdue + todoCounts.value.today > 0 && (
            <span class={`scope-badge ${todoCounts.value.overdue ? "danger" : ""}`}>{todoCounts.value.overdue + todoCounts.value.today}</span>
          )}
        </button>
      </nav>
      <div class="section-label">
        <span>{t("folders")}</span>
        <button class="btn ghost tiny icon-btn" title={t("newFolder")} aria-label={t("newFolder")} onClick={() => setAddingFolder((v) => !v)}>
          <Icon name="plus" size={16} />
        </button>
      </div>

      {addingFolder && (
        <form class="folder-form" onSubmit={submitFolder}>
          <input
            value={folderName}
            placeholder={t("folderNamePrompt")}
            autoFocus
            onInput={(e) => setFolderName(e.currentTarget.value)}
            onBlur={() => {
              if (!folderName.trim()) setAddingFolder(false);
            }}
          />
        </form>
      )}

      <nav class="folder-list">
        <button
          class={!trashMode.value && activeFolderId.value === null && activeTag.value === null ? "scope active" : "scope"}
          onClick={() => {
            void selectFolder(null);
            showListOnMobile();
          }}
          onDragOver={(e) => {
            e.preventDefault();
          }}
          onDrop={(e) => {
            e.preventDefault();
            const noteId = e.dataTransfer?.getData("text/plain");
            if (noteId) void onDropFolder(null, noteId);
          }}
        >
          <Icon name="inbox" size={16} /> <span class="folder-name">{t("allNotes")}</span>
          <NoteCount n={folderCounts.value?.all} />
        </button>

        <button
          class={!trashMode.value && activeFolderId.value === UNFILED ? "scope active" : "scope"}
          onClick={() => {
            void selectFolder(UNFILED);
            showListOnMobile();
          }}
          onDragOver={(e) => {
            e.preventDefault();
          }}
          onDrop={(e) => {
            e.preventDefault();
            const noteId = e.dataTransfer?.getData("text/plain");
            if (noteId) void onDropFolder(null, noteId);
          }}
        >
          <Icon name="file" size={16} /> <span class="folder-name">{t("noFolder")}</span>
          <NoteCount n={folderCounts.value?.unfiled} />
        </button>

        {folders.value.map((f) => (
          <div
            class="folder-row"
            key={f.id}
            onDragOver={(e) => {
              e.preventDefault();
            }}
            onDrop={(e) => {
              e.preventDefault();
              const noteId = e.dataTransfer?.getData("text/plain");
              if (noteId) void onDropFolder(f.id, noteId);
            }}
          >
            <button
              class={!trashMode.value && activeFolderId.value === f.id ? "scope active" : "scope"}
              onClick={() => {
                void selectFolder(f.id);
                showListOnMobile();
              }}
            >
              <Icon name="folder" size={16} /> <span class="folder-name">{f.name}</span>
              <NoteCount n={f.note_count} />
            </button>
            <button
              class="scope-del"
              title={t("renameFolder")}
              aria-label={t("renameFolder")}
              onClick={() => {
                const next = prompt(t("folderRenamePrompt"), f.name);
                if (next && next.trim() && next.trim() !== f.name) void renameFolder(f.id, next);
              }}
            >
              <Icon name="rename" size={15} />
            </button>
            <button
              class="scope-del"
              title={t("deleteNote")}
              aria-label={t("deleteNote")}
              onClick={() => {
                if (confirm(t("folderDeleteConfirm", { name: f.name }))) void removeFolder(f.id);
              }}
            >
              <Icon name="trash" size={15} />
            </button>
          </div>
        ))}

        <button
          class={trashMode.value ? "scope active" : "scope"}
          onClick={() => {
            void selectTrash();
            showListOnMobile();
          }}
        >
          <Icon name="trash" size={16} /> <span class="folder-name">{t("trash")}</span>
        </button>
      </nav>

      <div class="section-label">
        <span>{t("tags")}</span>
      </div>
      <div class="tag-list">
        {tags.value.length === 0 && <div class="empty tiny">{t("noTags")}</div>}
        {tags.value.map((tg) => (
          <button
            key={tg.name}
            class={!trashMode.value && activeTag.value === tg.name ? "tag-chip active" : "tag-chip"}
            onClick={() => {
              void selectTag(tg.name);
              showListOnMobile();
            }}
          >
            #{tg.name} <span class="tag-count">{tg.count}</span>
          </button>
        ))}
      </div>
      </div>

      <footer class="sidebar-foot">
        <div class="foot-user">
          <span class="avatar" aria-hidden="true">
            {(account.value?.username ?? "?").slice(0, 1).toUpperCase()}
          </span>
          <span class="who" title={account.value?.username}>
            {account.value?.username}
          </span>
          <button class="btn ghost small icon-btn" title={t("signOut")} aria-label={t("signOut")} onClick={() => void logout()}>
            <Icon name="logout" />
          </button>
        </div>
        <div class="foot-btns">
          <button
            class="btn ghost icon-btn"
            title={t("language")}
            aria-label={t("language")}
            onClick={() => void changeLocale(locale.value === "zh-TW" ? "en" : "zh-TW")}
          >
            <span class="lang-glyph">{locale.value === "zh-TW" ? "EN" : "中"}</span>
          </button>
          <button
            class="btn ghost icon-btn"
            title={`${t("theme")}: ${t(theme.value)}`}
            aria-label={t("theme")}
            onClick={() => void changeTheme(nextTheme())}
          >
            <Icon name={theme.value === "dark" ? "moon" : theme.value === "light" ? "sun" : "monitor"} />
          </button>
          <button
            class={`btn ghost icon-btn ${focusMode.value ? "on" : ""}`}
            title={t("focusMode")}
            aria-label={t("focusMode")}
            aria-pressed={focusMode.value}
            onClick={() => (focusMode.value = !focusMode.value)}
          >
            <Icon name="target" />
          </button>
          <button
            class={`btn ghost icon-btn ${typewriterMode.value ? "on" : ""}`}
            title={t("typewriterMode")}
            aria-label={t("typewriterMode")}
            aria-pressed={typewriterMode.value}
            onClick={() => (typewriterMode.value = !typewriterMode.value)}
          >
            <Icon name="keyboard" />
          </button>
          <button
            class={`btn ghost icon-btn ${showGraph ? "on" : ""}`}
            title={t("graphView")}
            aria-label={t("graphView")}
            onClick={() => setShowGraph((v) => !v)}
          >
            <Icon name="graph" />
          </button>
          <button class="btn ghost icon-btn" title="API Keys" aria-label="API Keys" onClick={() => props.onShowApiKeys?.()}>
            <Icon name="key" />
          </button>
          <button class="btn ghost icon-btn" title={t("exportTitle")} aria-label={t("exportTitle")} onClick={() => setShowExport(true)}>
            <Icon name="upload" />
          </button>
          <button class="btn ghost icon-btn" title={t("backupsTitle")} aria-label={t("backupsTitle")} onClick={() => setShowBackup(true)}>
            <Icon name="database" />
          </button>
          <button class="btn ghost icon-btn" title={t("settings")} aria-label={t("settings")} onClick={() => setShowSettings(true)}>
            <Icon name="settings" />
          </button>
          <button class="btn ghost icon-btn" title={t("whatsNew")} aria-label={t("whatsNew")} onClick={() => setShowNotices(true)}>
            <Icon name="megaphone" />
          </button>
        </div>
      </footer>
      {showGraph && (
        <div class="graph-overlay" onClick={() => setShowGraph(false)}>
          <div class="graph-modal" onClick={(e) => e.stopPropagation()}>
            <div class="graph-header">
              <h2>Knowledge Graph</h2>
              <button class="btn ghost small" onClick={() => setShowGraph(false)}>
                ✕
              </button>
            </div>
            <GraphView />
          </div>
        </div>
      )}
      <ExportManager open={showExport} onClose={() => setShowExport(false)} />
      <BackupManager open={showBackup} onClose={() => setShowBackup(false)} />
      <SettingsPanel open={showSettings} onClose={() => setShowSettings(false)} />
      <VersionNotices
        currentVersion="0.9.0"
        open={showNotices}
        onClose={() => setShowNotices(false)}
      />
    </aside>
  );
}

/** Number of notes in a sidebar scope; hidden when unknown (offline / folder made offline). */
function NoteCount(props: { n: number | undefined }) {
  if (props.n === undefined) return null;
  return (
    <span class="scope-count" aria-label={t("noteCountLabel", { n: props.n })}>
      {props.n}
    </span>
  );
}
