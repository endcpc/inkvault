import { useEffect, useState } from "preact/hooks";
import { api, ApiError } from "../api";
import type { Todo, TodoGroup } from "../api";
import { folders, online } from "../store";
import { locale, t, type StringKey } from "../i18n";
import { openNoteInActive } from "../panes";
import { isMobile } from "../layout";
import { countTodos } from "../todo-store";
import { Icon } from "./Icon";

const GROUPS: { id: TodoGroup; label: StringKey }[] = [
  { id: "overdue", label: "todoOverdue" },
  { id: "today", label: "todoToday" },
  { id: "upcoming", label: "todoUpcoming" },
  { id: "nodate", label: "todoNoDate" },
  { id: "done", label: "todoDone" },
];

/** "2026-12-05" → "12/5 (Sat)" in the UI language. */
function shortDate(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  try {
    const wd = new Intl.DateTimeFormat(locale.value, { weekday: "short", timeZone: "UTC" }).format(new Date(Date.UTC(y, m - 1, d)));
    return `${m}/${d} (${wd})`;
  } catch {
    return `${m}/${d}`;
  }
}

function dueLabel(todo: Todo, today: string): string | null {
  if (!todo.due) return null;
  const date = todo.due.slice(0, 10);
  const time = todo.due.length > 10 ? ` ${todo.due.slice(11)}` : "";
  return date === today ? `${t("todoToday")}${time}` : `${shortDate(date)}${time}`;
}

function remindLabel(todo: Todo, today: string): string | null {
  if (!todo.remind) return null;
  const date = todo.remind.slice(0, 10);
  const time = todo.remind.slice(11);
  return todo.due?.slice(0, 10) === date || date === today ? time : `${shortDate(date)} ${time}`;
}

/** All to-dos across notes, grouped by due date. Ticking writes the checkbox back into the note. */
export function TodoView() {
  const [todos, setTodos] = useState<Todo[]>([]);
  const [today, setToday] = useState("");
  const [loading, setLoading] = useState(true);
  const [folderId, setFolderId] = useState<string>("");
  const [showDone, setShowDone] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [notice, setNotice] = useState<string | null>(null);

  async function load(): Promise<void> {
    if (!navigator.onLine) {
      setLoading(false);
      return;
    }
    try {
      const res = await api.listTodos({ folderId: folderId || null, done: showDone });
      setTodos(res.todos);
      setToday(res.today);
      if (!folderId) countTodos(res.todos);
    } catch (err) {
      console.error("todos load failed", err);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    setLoading(true);
    void load();
  }, [folderId, showDone]);

  useEffect(() => {
    // Pick up edits made in notes / by the bots when coming back to the tab.
    const onVis = () => document.visibilityState === "visible" && void load();
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [folderId, showDone]);

  async function toggle(todo: Todo): Promise<void> {
    const next = !todo.done;
    setBusy((s) => new Set(s).add(todo.id));
    setTodos((list) => list.map((x) => (x.id === todo.id ? { ...x, done: next } : x))); // optimistic
    try {
      const res = await api.toggleTodo(todo, next);
      setTodos((list) => list.map((x) => (x.id === todo.id ? { ...x, done: next, raw: res.raw } : x)));
      setNotice(null);
      // Let the tick be seen, then regroup.
      setTimeout(() => void load(), 700);
    } catch (err) {
      setTodos((list) => list.map((x) => (x.id === todo.id ? { ...x, done: todo.done } : x)));
      if (err instanceof ApiError && err.status === 409) {
        setNotice(t("todoMoved"));
        void load();
      } else {
        setNotice(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setBusy((s) => {
        const n = new Set(s);
        n.delete(todo.id);
        return n;
      });
    }
  }

  async function add(e: Event): Promise<void> {
    e.preventDefault();
    const text = draft.trim();
    if (!text) return;
    try {
      const res = await api.addTodo(text);
      setDraft("");
      setNotice(t("todoAdded", { note: res.note.title }));
      await load();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    }
  }

  const visible = todos.filter((x) => showDone || x.group !== "done");
  const openCount = todos.filter((x) => !x.done).length;

  return (
    <div class={`todo-view ${isMobile.value ? "mobile" : ""}`}>
      <div class="todo-head">
        <h2 class="todo-title">
          <Icon name="check" size={20} /> {t("todos")} <span class="notelist-count">{openCount}</span>
        </h2>
        <div class="todo-tools">
          <select class="folder-select" value={folderId} aria-label={t("folders")} onChange={(e) => setFolderId(e.currentTarget.value)}>
            <option value="">{t("todoAllFolders")}</option>
            {folders.value.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
          <label class="todo-switch">
            <input type="checkbox" checked={showDone} onChange={(e) => setShowDone(e.currentTarget.checked)} /> {t("todoShowDone")}
          </label>
          <button class="btn ghost small icon-btn" title={t("todoRefresh")} aria-label={t("todoRefresh")} onClick={() => void load()}>
            <Icon name="refresh" />
          </button>
        </div>
      </div>

      <form class="todo-add" onSubmit={add}>
        <input
          value={draft}
          placeholder={t("todoAddPlaceholder")}
          aria-label={t("todoAddPlaceholder")}
          onInput={(e) => setDraft(e.currentTarget.value)}
          disabled={!online.value}
        />
        <button class="btn primary small" type="submit" disabled={!draft.trim() || !online.value}>
          <Icon name="plus" size={16} /> {t("todoAdd")}
        </button>
      </form>

      {!online.value && <div class="todo-notice warn">{t("todoOffline")}</div>}
      {notice && <div class="todo-notice">{notice}</div>}

      <div class="todo-scroll">
        {!loading && visible.length === 0 && (
          <div class="todo-empty">
            <Icon name="check" size={36} />
            <p>{t("todoEmpty")}</p>
            <p class="todo-hint">{t("todoSyntaxHint")}</p>
          </div>
        )}
        {GROUPS.map((g) => {
          const items = visible.filter((x) => x.group === g.id);
          if (items.length === 0) return null;
          return (
            <section class={`todo-group ${g.id}`} key={g.id}>
              <h3 class="todo-group-title">
                {t(g.label)} <span class="todo-group-count">{items.length}</span>
              </h3>
              <ul class="todo-list">
                {items.map((todo) => {
                  const due = dueLabel(todo, today);
                  const rem = remindLabel(todo, today);
                  return (
                    <li key={todo.id} class={`todo-item ${todo.done ? "done" : ""}`} style={todo.indent ? { paddingLeft: `${10 + Math.min(todo.indent, 12) * 6}px` } : undefined}>
                      <input
                        type="checkbox"
                        class="todo-check"
                        checked={todo.done}
                        disabled={busy.has(todo.id) || !online.value}
                        aria-label={todo.text}
                        onChange={() => void toggle(todo)}
                      />
                      <div class="todo-body">
                        <span class="todo-text">{todo.text}</span>
                        <span class="todo-meta">
                          {due && <span class={`todo-chip ${g.id === "overdue" ? "danger" : ""}`}>📅 {due}</span>}
                          {rem && <span class="todo-chip">⏰ {rem}</span>}
                          <button class="todo-note-link" title={t("todoOpenNote")} onClick={() => openNoteInActive(todo.note_id)}>
                            <Icon name="notes" size={13} /> {todo.note_title || t("untitled")}
                          </button>
                        </span>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
        {visible.length > 0 && <p class="todo-hint footer">{t("todoSyntaxHint")}</p>}
      </div>
    </div>
  );
}
