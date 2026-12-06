import { signal } from "@preact/signals";
import { api } from "./api";
import type { Todo } from "./api";
import { isMobile, mainView, setMobileView } from "./layout";

/** Overdue + due-today counts for the sidebar / tab badge. */
export const todoCounts = signal<{ overdue: number; today: number }>({ overdue: 0, today: 0 });

export function showTodos(): void {
  if (isMobile.value) setMobileView("todo");
  else mainView.value = "todos";
}

export function countTodos(todos: Todo[]): void {
  let overdue = 0;
  let today = 0;
  for (const t of todos) {
    if (t.group === "overdue") overdue++;
    else if (t.group === "today") today++;
  }
  todoCounts.value = { overdue, today };
}

// ---------------------------------------------------------------------------
// Browser notifications while the app is open (setting "todo_browser_notify" = "1").
// Chat reminders (Telegram / Slack) are sent by the server cron and do not need this.
// ---------------------------------------------------------------------------

const POLL_MS = 5 * 60 * 1000;
let pollTimer: number | undefined;
const scheduled = new Map<string, number>();
const shown = new Set<string>();
let notifyEnabled = () => false;

export function notificationsSupported(): boolean {
  return typeof window !== "undefined" && "Notification" in window;
}

async function showNotification(todo: Todo): Promise<void> {
  const title = `⏰ ${todo.text}`;
  const opts: NotificationOptions = { body: todo.note_title || "Inkvault", tag: `inkvault-${todo.id}-${todo.remind_at}`, icon: "/favicon.svg" };
  try {
    const reg = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration() : undefined;
    if (reg) return void (await reg.showNotification(title, opts));
  } catch {
    /* fall back below */
  }
  try {
    new Notification(title, opts);
  } catch {
    /* e.g. Android Chrome requires the service worker path */
  }
}

function schedule(todos: Todo[]): void {
  for (const id of scheduled.values()) clearTimeout(id);
  scheduled.clear();
  if (!notifyEnabled() || !notificationsSupported() || Notification.permission !== "granted") return;
  const now = Date.now();
  for (const t of todos) {
    if (t.done || !t.remind_at) continue;
    const key = `${t.id}|${t.remind_at}`;
    if (shown.has(key)) continue;
    const wait = t.remind_at - now;
    if (wait < -60_000 || wait > POLL_MS + 60_000) continue; // only what falls before the next poll
    scheduled.set(
      key,
      window.setTimeout(() => {
        shown.add(key);
        void showNotification(t);
      }, Math.max(0, wait)),
    );
  }
}

/** Refresh the badge counts and (re)schedule notifications. Safe to call often. */
export async function pollTodos(): Promise<void> {
  if (typeof navigator !== "undefined" && !navigator.onLine) return;
  try {
    const res = await api.listTodos();
    countTodos(res.todos);
    schedule(res.todos);
  } catch {
    /* offline or signed out: keep the last counts */
  }
}

export function startTodoWatcher(isEnabled: () => boolean): void {
  notifyEnabled = isEnabled;
  stopTodoWatcher();
  void pollTodos();
  pollTimer = window.setInterval(() => {
    if (document.visibilityState !== "hidden") void pollTodos();
  }, POLL_MS);
}

export function stopTodoWatcher(): void {
  if (pollTimer !== undefined) clearInterval(pollTimer);
  pollTimer = undefined;
  for (const id of scheduled.values()) clearTimeout(id);
  scheduled.clear();
}
