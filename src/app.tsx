import { useEffect, useState } from "preact/hooks";
import { account, boot, booting } from "./store";
import { locale } from "./i18n";
import { applyTheme } from "./theme";
import { LoginPage } from "./components/LoginPage";
import { Sidebar } from "./components/Sidebar";
import { NoteList } from "./components/NoteList";
import { commandPaletteOpen, isMobile, mainView, mobileView, noteListCollapsed } from "./layout";
import { TodoView } from "./components/TodoView";
import { MobileTabBar } from "./components/MobileTabBar";
import { Workspace, focusMode } from "./components/Workspace";
import { CommandPalette } from "./components/CommandPalette";
import { ApiKeyManager } from "./components/ApiKeyManager";
import { DriveView } from "./components/DriveView";

export function App() {
  const [showApiKeys, setShowApiKeys] = useState(false);

  useEffect(() => {
    applyTheme();
    void boot();

    // Register service worker for PWA.
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" }).catch((err) => {
        console.warn("[PWA] Service worker registration failed:", err);
      });
    }

    function onKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        commandPaletteOpen.value = !commandPaletteOpen.value;
      } else if (e.key === "Escape" && focusMode.value) {
        focusMode.value = false; // always a way back to the sidebar
      }
    }

    // Mobile: hide the bottom tab bar while the on-screen keyboard is up (it would sit on top of
    // the keyboard and eat editor space). Detected via the visual viewport shrinking, with an
    // input-focus fallback for browsers without visualViewport.
    const root = document.documentElement;
    const vv = window.visualViewport;
    function updateKeyboard() {
      const shrunk = vv ? window.innerHeight - vv.height > 150 : false;
      const el = document.activeElement as HTMLElement | null;
      const typing = !!el && (el.isContentEditable || el.tagName === "INPUT" || el.tagName === "TEXTAREA");
      root.classList.toggle("kbd-open", isMobile.value && (shrunk || (!vv && typing)));
    }
    vv?.addEventListener("resize", updateKeyboard);
    window.addEventListener("focusin", updateKeyboard);
    window.addEventListener("focusout", () => setTimeout(updateKeyboard, 50));

    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      vv?.removeEventListener("resize", updateKeyboard);
      window.removeEventListener("focusin", updateKeyboard);
    };
  }, []);

  // Keep <html lang> in sync with the active locale.
  const currentLocale = locale.value;
  useEffect(() => {
    document.documentElement.lang = currentLocale === "zh-TW" ? "zh-TW" : "en";
  }, [currentLocale]);

  if (booting.value) {
    return (
      <div class="splash">
        <div class="splash-logo">墨</div>
        <div class="splash-name">Inkvault 墨庫</div>
      </div>
    );
  }

  if (!account.value) return <LoginPage />;

  const mobile = isMobile.value;
  const driveActive = !focusMode.value && (mobile ? mobileView.value === "drive" : mainView.value === "drive");
  const layoutClass = [
    "layout",
    focusMode.value ? "focus-active" : noteListCollapsed.value && !mobile ? "list-collapsed" : "",
    mobile ? `mobile view-${mobileView.value}` : "",
    driveActive && !mobile ? "drive-active" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div class={layoutClass}>
      {!focusMode.value && <Sidebar onShowApiKeys={() => setShowApiKeys(true)} />}
      {!focusMode.value && !(driveActive && !mobile) && <NoteList />}
      {focusMode.value && (
        <button class="focus-exit" title="Exit focus mode (Esc)" aria-label="Exit focus mode" onClick={() => (focusMode.value = false)}>
          ☰
        </button>
      )}
      <main class="main">
        {driveActive ? (
          <DriveView />
        ) : !focusMode.value && (mobile ? mobileView.value === "todo" : mainView.value === "todos") ? (
          <TodoView />
        ) : (
          <Workspace />
        )}
      </main>
      {mobile && !focusMode.value && <MobileTabBar />}
      <CommandPalette open={commandPaletteOpen.value} onClose={() => (commandPaletteOpen.value = false)} />
      {showApiKeys && (
        <div class="modal-overlay" onClick={() => setShowApiKeys(false)}>
          <div class="modal-content" onClick={(e) => e.stopPropagation()}>
            <div class="modal-header">
              <h2>API Keys</h2>
              <button class="btn ghost small" onClick={() => setShowApiKeys(false)}>
                ✕
              </button>
            </div>
            <ApiKeyManager />
          </div>
        </div>
      )}
    </div>
  );
}
