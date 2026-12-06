import { t } from "../i18n";
import { mobileView, setMobileView, type MobileView } from "../layout";
import { leftPane } from "../panes";
import { Icon, type IconName } from "./Icon";
import { todoCounts } from "../todo-store";
import { showDrive } from "../drive-store";

const TABS: { view: MobileView; icon: IconName; label: "tabMenu" | "tabNotes" | "tabTodos" | "tabEditor" | "tabDrive" }[] = [
  { view: "nav", icon: "folder", label: "tabMenu" },
  { view: "list", icon: "notes", label: "tabNotes" },
  { view: "todo", icon: "check", label: "tabTodos" },
  { view: "editor", icon: "edit", label: "tabEditor" },
  { view: "drive", icon: "cloud", label: "tabDrive" },
];

/** Bottom tab bar on phones: switch freely between menu (folders/tags), notes list, to-dos and editor. */
export function MobileTabBar() {
  const current = mobileView.value;
  const hasNote = !!leftPane.value.noteId;
  return (
    <nav class="mobile-tabbar" aria-label="Inkvault">
      {TABS.map((tab) => (
        <button
          key={tab.view}
          class={current === tab.view ? "tab active" : "tab"}
          aria-current={current === tab.view ? "page" : undefined}
          onClick={() => (tab.view === "drive" ? showDrive() : setMobileView(tab.view))}
        >
          <Icon name={tab.icon} size={22} />
          <span class="tab-label">{t(tab.label)}</span>
          {tab.view === "editor" && hasNote && current !== "editor" && <span class="tab-dot" aria-hidden="true" />}
          {tab.view === "todo" && todoCounts.value.overdue + todoCounts.value.today > 0 && (
            <span class={`tab-badge ${todoCounts.value.overdue ? "danger" : ""}`}>{todoCounts.value.overdue + todoCounts.value.today}</span>
          )}
        </button>
      ))}
    </nav>
  );
}
