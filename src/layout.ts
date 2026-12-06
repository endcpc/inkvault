import { signal } from "@preact/signals";

const KEY = "inkvault.noteListCollapsed";

function load(): boolean {
  try {
    return localStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
}

/** The notes-list column can be folded to a thin rail; the choice is remembered per browser. */
export const noteListCollapsed = signal<boolean>(load());

export function setNoteListCollapsed(collapsed: boolean): void {
  noteListCollapsed.value = collapsed;
  try {
    localStorage.setItem(KEY, collapsed ? "1" : "0");
  } catch {
    /* storage unavailable: the choice just won't persist */
  }
}

// ---------------------------------------------------------------------------
// Mobile: one column at a time (menu | notes list | editor) with a bottom tab bar.
// ---------------------------------------------------------------------------

/** Phones in portrait, and phones in landscape (short + touch). */
const MOBILE_QUERY = "(max-width: 820px), (pointer: coarse) and (max-height: 500px)";

function mql(): MediaQueryList | null {
  return typeof window !== "undefined" && window.matchMedia ? window.matchMedia(MOBILE_QUERY) : null;
}

export const isMobile = signal<boolean>(mql()?.matches ?? false);
mql()?.addEventListener("change", (e) => {
  isMobile.value = e.matches;
});

export type MobileView = "nav" | "list" | "editor" | "todo" | "drive";

/** Desktop main area: the editor panes, the To-do view or the Drive (mobile uses mobileView "todo" / "drive"). */
export const mainView = signal<"editor" | "todos" | "drive">("editor");

/** Which column is visible on mobile. Defaults to the notes list after sign-in. */
export const mobileView = signal<MobileView>("list");

const HISTORY_KEY = "inkvaultView";

/**
 * Switch the visible column on mobile. Going to the editor pushes a history entry so the
 * phone's back gesture / button returns to the list instead of leaving the app.
 */
export function setMobileView(next: MobileView): void {
  if (mobileView.value === next) return;
  if (typeof history !== "undefined" && isMobile.value) {
    if (next === "editor") history.pushState({ [HISTORY_KEY]: "editor" }, "");
    else if (mobileView.value === "editor" && history.state?.[HISTORY_KEY] === "editor") {
      mobileView.value = next;
      history.back(); // pop our editor entry; the popstate handler below sees we already left
      return;
    }
  }
  mobileView.value = next;
}

if (typeof window !== "undefined") {
  window.addEventListener("popstate", () => {
    if (mobileView.value === "editor") mobileView.value = "list";
  });
}

/** Command palette (search) visibility — opened by Ctrl/Cmd+K or the search buttons. */
export const commandPaletteOpen = signal(false);
