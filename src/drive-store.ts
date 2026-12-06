/** Drive view state (signals) and actions. */
import { signal } from "@preact/signals";
import { driveApi, uploadFile, joinPath, parentOf, type DriveItem } from "./drive-api";
import { isMobile, mainView, mobileView, setMobileView } from "./layout";

const VIEW_KEY = "inkvault.driveView";

export const driveCwd = signal<string>("/");
export const driveItems = signal<DriveItem[]>([]);
export const driveLoading = signal(false);
export const driveError = signal<string | null>(null);
export const driveUsage = signal<{ files: number; bytes: number; folders: number } | null>(null);
export const driveViewMode = signal<"grid" | "list">(
  (() => {
    try {
      return localStorage.getItem(VIEW_KEY) === "list" ? "list" : "grid";
    } catch {
      return "grid";
    }
  })(),
);

export interface UploadJob {
  id: number;
  name: string;
  progress: number;
  error: string | null;
  done: boolean;
}
export const driveUploads = signal<UploadJob[]>([]);
let jobSeq = 0;

export function setDriveViewMode(mode: "grid" | "list"): void {
  driveViewMode.value = mode;
  try {
    localStorage.setItem(VIEW_KEY, mode);
  } catch {
    /* ignore */
  }
}

/** Switch the main area to the drive (desktop) / the drive tab (mobile). */
export function showDrive(): void {
  if (isMobile.value) setMobileView("drive");
  else mainView.value = "drive";
  void refreshDrive();
}

/** Back to notes. */
export function showNotes(): void {
  if (isMobile.value) setMobileView("list");
  else mainView.value = "editor";
}

export function openDrivePath(path: string): void {
  driveCwd.value = path;
  showDrive();
}

export async function refreshDrive(path = driveCwd.value): Promise<void> {
  driveLoading.value = true;
  driveError.value = null;
  try {
    const [res, usage] = await Promise.all([driveApi.list(path), driveApi.usage().catch(() => null)]);
    driveCwd.value = res.path;
    driveItems.value = res.items;
    if (usage) driveUsage.value = usage;
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status === 404 && path !== "/") return refreshDrive("/");
    driveError.value = err instanceof Error ? err.message : String(err);
  } finally {
    driveLoading.value = false;
  }
}

const HISTORY_KEY = "inkvaultDrive";

/**
 * Open a drive folder. Each step into a folder adds a browser-history entry, so the browser's
 * Back / Forward buttons, the mouse back button and the phone's back gesture walk the folders.
 */
export function navigate(path: string, opts: { push?: boolean } = {}): void {
  const push = opts.push ?? true;
  if (push && path !== driveCwd.value && typeof history !== "undefined") {
    if (history.state?.[HISTORY_KEY] === undefined) {
      // Remember where we came from, so Back from the first sub-folder lands on it.
      history.replaceState({ ...(history.state ?? {}), [HISTORY_KEY]: driveCwd.value }, "");
    }
    history.pushState({ [HISTORY_KEY]: path }, "");
  }
  driveCwd.value = path;
  void refreshDrive(path);
}

/** Up one level; returns false at the root. */
export function navigateUp(): boolean {
  if (driveCwd.value === "/") return false;
  navigate(parentOf(driveCwd.value));
  return true;
}

export function driveVisible(): boolean {
  return isMobile.value ? mobileView.value === "drive" : mainView.value === "drive";
}

if (typeof window !== "undefined") {
  window.addEventListener("popstate", (e) => {
    const target = (e.state as Record<string, unknown> | null)?.[HISTORY_KEY];
    if (typeof target !== "string" || !driveVisible()) return;
    if (target !== driveCwd.value) navigate(target, { push: false });
  });
}

function patchJob(id: number, patch: Partial<UploadJob>): void {
  driveUploads.value = driveUploads.value.map((j) => (j.id === id ? { ...j, ...patch } : j));
}

/** Upload files into the current folder (or `folder`), with per-file progress. */
export async function uploadToDrive(files: File[], folder = driveCwd.value): Promise<void> {
  for (const file of files) {
    const id = ++jobSeq;
    driveUploads.value = [...driveUploads.value, { id, name: file.name, progress: 0, error: null, done: false }];
    try {
      await uploadFile(file, { path: joinPath(folder, file.name) }, (p) => patchJob(id, { progress: p }));
      patchJob(id, { progress: 1, done: true });
    } catch (err) {
      const data = (err as { data?: { detail?: string; error?: string } }).data;
      patchJob(id, { error: data?.detail ?? data?.error ?? (err instanceof Error ? err.message : String(err)) });
    }
    if (folder === driveCwd.value) void refreshDrive();
  }
  // Finished jobs fade out after a while; failed ones stay until dismissed.
  setTimeout(() => {
    driveUploads.value = driveUploads.value.filter((j) => !j.done);
  }, 4000);
}

export function dismissUpload(id: number): void {
  driveUploads.value = driveUploads.value.filter((j) => j.id !== id);
}
