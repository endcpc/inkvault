/**
 * To-dos are plain Markdown task-list items inside notes (no extra tables):
 *
 *   - [ ] Pay the power bill 📅 2026-12-05           due date (optionally with a time)
 *   - [ ] Stand-up ⏰ 2026-12-05 09:00                reminder (⏰ 09:00 = on the due date)
 *   - [ ] Call mum @due(2026-12-05) @remind(18:30)   ASCII spelling of the same
 *   - [x] Done thing ✅ 2026-12-04                    completed (✅ = completion date)
 *
 * The emoji spelling follows the Obsidian Tasks plugin so notes stay portable.
 * Everything here is pure (no bindings, no imports) and unit-tested.
 */

export interface TodoItem {
  /** 0-based line index inside the note. */
  line: number;
  /** The full original line (used to detect concurrent edits when ticking). */
  raw: string;
  done: boolean;
  /** Task text without the date / reminder markers. */
  text: string;
  indent: number;
  /** "YYYY-MM-DD" or "YYYY-MM-DD HH:mm" (wall-clock time in the user's time zone). */
  due: string | null;
  /** "YYYY-MM-DD HH:mm" resolved reminder time, or null. */
  remind: string | null;
  doneDate: string | null;
}

const TASK_RE = /^(\s*)([-*+]|\d{1,9}[.)])\s+\[([ xX])\](?:\s+(.*))?$/;
const FENCE_RE = /^\s{0,3}(```|~~~)/;
const DATE = "(\\d{4}-\\d{1,2}-\\d{1,2})";
const TIME = "(\\d{1,2}:\\d{2})";
const DUE_EMOJI_RE = new RegExp(`📅\\s*${DATE}(?:[ T]${TIME})?`, "u");
const DUE_ASCII_RE = new RegExp(`@due\\(\\s*${DATE}(?:[ T]${TIME})?\\s*\\)`, "i");
const REMIND_EMOJI_RE = new RegExp(`⏰\\uFE0F?\\s*(?:${DATE}[ T])?${TIME}`, "u");
const REMIND_ASCII_RE = new RegExp(`@remind\\(\\s*(?:${DATE}[ T])?${TIME}\\s*\\)`, "i");
const DONE_RE = /✅\s*(\d{4}-\d{1,2}-\d{1,2})/u;

const pad = (n: number) => String(n).padStart(2, "0");

/** "2026-1-5" → "2026-01-05"; null when not a real calendar date. */
export function normDate(s: string): string | null {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${pad(mo)}-${pad(d)}`;
}

/** "9:05" → "09:05"; null when out of range. */
export function normTime(s: string): string | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (!m) return null;
  const [h, mi] = [Number(m[1]), Number(m[2])];
  if (h > 23 || mi > 59) return null;
  return `${pad(h)}:${pad(mi)}`;
}

function parseMeta(body: string): { text: string; due: string | null; remind: string | null; doneDate: string | null } {
  let text = body;
  let due: string | null = null;
  let remindDate: string | null = null;
  let remindTime: string | null = null;
  let doneDate: string | null = null;

  for (const re of [DUE_EMOJI_RE, DUE_ASCII_RE]) {
    const m = re.exec(text);
    if (m) {
      const d = normDate(m[1]);
      const t = m[2] ? normTime(m[2]) : null;
      if (d && !due) due = t ? `${d} ${t}` : d;
      text = text.replace(m[0], " ");
    }
  }
  for (const re of [REMIND_EMOJI_RE, REMIND_ASCII_RE]) {
    const m = re.exec(text);
    if (m) {
      const t = normTime(m[2]);
      if (t && !remindTime) {
        remindTime = t;
        remindDate = m[1] ? normDate(m[1]) : null;
      }
      text = text.replace(m[0], " ");
    }
  }
  const dm = DONE_RE.exec(text);
  if (dm) {
    doneDate = normDate(dm[1]);
    text = text.replace(dm[0], " ");
  }
  const dueDate = due ? due.slice(0, 10) : null;
  const rDate = remindDate ?? dueDate;
  const remind = remindTime && rDate ? `${rDate} ${remindTime}` : null;
  return { text: text.replace(/\s+/g, " ").trim(), due, remind, doneDate };
}

/** Every task-list item in a Markdown document (code blocks are skipped). */
export function parseTodos(content: string): TodoItem[] {
  const out: TodoItem[] = [];
  const lines = content.split("\n");
  let inFence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].replace(/\r$/, "");
    const fence = FENCE_RE.exec(raw);
    if (fence) {
      if (!inFence) inFence = fence[1];
      else if (fence[1] === inFence) inFence = null;
      continue;
    }
    if (inFence) continue;
    const m = TASK_RE.exec(raw);
    if (!m) continue;
    const meta = parseMeta(m[4] ?? "");
    if (!meta.text) continue;
    out.push({
      line: i,
      raw: lines[i],
      done: m[3] !== " ",
      text: meta.text,
      indent: m[1].replace(/\t/g, "    ").length,
      due: meta.due,
      remind: meta.remind,
      doneDate: meta.doneDate,
    });
  }
  return out;
}

/** Quick pre-filter so callers can skip notes without any task item. */
export function mayContainTodos(content: string): boolean {
  return /\[[ xX]\]/.test(content);
}

// ---------------------------------------------------------------------------
// Time zones (wall clock in the user's zone ↔ UTC epoch ms), DST-safe via Intl.
// ---------------------------------------------------------------------------

export function validTimeZone(tz: string | null | undefined): string {
  if (!tz) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    return "UTC";
  }
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "short",
    });
    fmtCache.set(tz, f);
  }
  return f;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** Wall-clock parts of `epochMs` in `tz`. weekday: 0 = Sunday. */
export function localParts(epochMs: number, tz: string): { date: string; time: string; weekday: number; y: number; m: number; d: number; h: number; mi: number } {
  const parts: Record<string, string> = {};
  for (const p of fmt(validTimeZone(tz)).formatToParts(new Date(epochMs))) parts[p.type] = p.value;
  const y = Number(parts.year);
  const m = Number(parts.month);
  const d = Number(parts.day);
  const h = Number(parts.hour) % 24;
  const mi = Number(parts.minute);
  return { date: `${y}-${pad(m)}-${pad(d)}`, time: `${pad(h)}:${pad(mi)}`, weekday: WEEKDAYS.indexOf(parts.weekday), y, m, d, h, mi };
}

function offsetAt(epochMs: number, tz: string): number {
  const p = localParts(epochMs, tz);
  const sec = Math.floor(epochMs / 1000) % 60;
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, (sec + 60) % 60);
  return asUtc - (epochMs - (epochMs % 1000));
}

/** "2026-12-05" + "09:00" in `tz` → epoch ms. (A wall time skipped by DST resolves forward.) */
export function zonedToUtc(date: string, time: string, tz: string): number {
  const [y, mo, d] = date.split("-").map(Number);
  const [h, mi] = time.split(":").map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const zone = validTimeZone(tz);
  const off1 = offsetAt(guess, zone);
  const first = guess - off1;
  const off2 = offsetAt(first, zone);
  if (off2 === off1) return first;
  // Offset changes near this time: prefer the candidate that really shows the requested wall time;
  // if neither does (a time skipped by DST), `first` lands just after the gap.
  const second = guess - off2;
  const p = localParts(second, zone);
  return p.date === date.replace(/-(\d)(?!\d)/g, "-0$1") && p.time === `${pad(h)}:${pad(mi)}` ? second : first;
}

/** Add `days` to a "YYYY-MM-DD" calendar date. */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

// ---------------------------------------------------------------------------
// Grouping for the To-do view / bots
// ---------------------------------------------------------------------------

export type TodoGroup = "overdue" | "today" | "upcoming" | "nodate" | "done";

/** The date a task belongs to: its due date, else its reminder date. */
export function effectiveDate(t: Pick<TodoItem, "due" | "remind">): string | null {
  return t.due ? t.due.slice(0, 10) : t.remind ? t.remind.slice(0, 10) : null;
}

export function groupOf(t: Pick<TodoItem, "done" | "due" | "remind">, today: string): TodoGroup {
  if (t.done) return "done";
  const d = effectiveDate(t);
  if (!d) return "nodate";
  if (d < today) return "overdue";
  if (d === today) return "today";
  return "upcoming";
}

/** Sort key: date, then time (due time or reminder time), untimed last within a day. */
export function sortKey(t: Pick<TodoItem, "due" | "remind">): string {
  const d = effectiveDate(t) ?? "9999-99-99";
  const time = t.due && t.due.length > 10 ? t.due.slice(11) : t.remind ? t.remind.slice(11) : "99:99";
  return `${d} ${time}`;
}

// ---------------------------------------------------------------------------
// Editing lines
// ---------------------------------------------------------------------------

/**
 * Find the line to tick: `line` if it still holds `raw`, else the only line equal to `raw`.
 * Returns -1 when the task was edited or is ambiguous (the caller reports a conflict).
 */
export function locateTask(content: string, line: number, raw: string): number {
  const lines = content.split("\n");
  if (line >= 0 && line < lines.length && lines[line] === raw && TASK_RE.test(raw.replace(/\r$/, ""))) return line;
  const hits: number[] = [];
  lines.forEach((l, i) => {
    if (l === raw) hits.push(i);
  });
  return hits.length === 1 && TASK_RE.test(raw.replace(/\r$/, "")) ? hits[0] : -1;
}

/** Tick / untick one task line; ticking stamps "✅ <today>", unticking removes the stamp. */
export function setTaskDone(raw: string, done: boolean, today: string): string {
  const cr = raw.endsWith("\r") ? "\r" : "";
  const line = cr ? raw.slice(0, -1) : raw;
  const m = TASK_RE.exec(line);
  if (!m) return raw;
  const prefix = `${m[1]}${m[2]} [${done ? "x" : " "}]`;
  let body = (m[4] ?? "").replace(/\s*✅\s*\d{4}-\d{1,2}-\d{1,2}/u, "").trimEnd();
  if (done) body = `${body} ✅ ${today}`;
  return `${prefix} ${body.trimStart()}${cr}`;
}

/** Replace line `index` of `content` with `next`. */
export function replaceLine(content: string, index: number, next: string): string {
  const lines = content.split("\n");
  lines[index] = next;
  return lines.join("\n");
}

/** Markdown line for a new task. A reminder on the due date is written as "⏰ HH:mm". */
export function buildTodoLine(text: string, opts: { due?: string | null; remind?: string | null } = {}): string {
  const clean = text.replace(/[\r\n]+/g, " ").trim();
  let line = `- [ ] ${clean}`;
  const due = opts.due ?? null;
  const remind = opts.remind ?? null;
  if (due) line += ` 📅 ${due}`;
  if (remind) line += due && remind.slice(0, 10) === due.slice(0, 10) ? ` ⏰ ${remind.slice(11)}` : ` ⏰ ${remind}`;
  return line;
}

/** Append a line at the end of a note (adds the separating newline when needed). */
export function appendLine(content: string, line: string): string {
  if (!content) return line + "\n";
  return content.endsWith("\n") ? `${content}${line}\n` : `${content}\n${line}\n`;
}

// ---------------------------------------------------------------------------
// Reminder index (one settings row per note: key "sys:rem:<noteId>")
// ---------------------------------------------------------------------------

export interface ReminderEntry {
  /** Identity: hash(note id, task text, reminder time). Editing the time = a new reminder. */
  h: string;
  at: number;
  text: string;
  line: number;
  /** When this reminder first appeared in the index. */
  seen: number;
}

export interface ReminderRow {
  items: ReminderEntry[];
  sent: string[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** A reminder whose time had already passed when it was written is not sent (beyond this grace). */
export const LATE_GRACE_MS = 2 * 60 * 1000;

/** FNV-1a 32-bit, hex. Identity only, not security. */
export function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** Recompute a note's reminder row after its content changed. Returns null when it has none. */
export function rebuildReminderRow(prev: ReminderRow | null, noteId: string, content: string, tz: string, now: number): ReminderRow | null {
  const items: ReminderEntry[] = [];
  for (const t of parseTodos(content)) {
    if (t.done || !t.remind) continue;
    const at = zonedToUtc(t.remind.slice(0, 10), t.remind.slice(11), tz);
    if (now - at > DAY_MS) continue; // long past: never relevant again
    const h = fnv1a(`${noteId}|${t.text}|${at}`);
    if (items.some((i) => i.h === h)) continue;
    const old = prev?.items.find((i) => i.h === h);
    items.push({ h, at, text: t.text, line: t.line, seen: old ? old.seen : now });
  }
  const sent = (prev?.sent ?? []).filter((h) => items.some((i) => i.h === h));
  if (items.length === 0) return null;
  return { items, sent };
}

/** Reminders that should go out now. */
export function dueReminders(row: ReminderRow, now: number): ReminderEntry[] {
  return row.items.filter((i) => i.at <= now && !row.sent.includes(i.h) && i.at >= i.seen - LATE_GRACE_MS && now - i.at < DAY_MS);
}

/** True when the row only holds reminders that are sent or can never fire again (safe to delete). */
export function reminderRowSpent(row: ReminderRow, now: number): boolean {
  return row.items.every((i) => row.sent.includes(i.h) || now - i.at >= DAY_MS || i.at < i.seen - LATE_GRACE_MS);
}

// ---------------------------------------------------------------------------
// Quick-add parsing for bots and the To-do view ("買牛奶 明天 9:00", "call mum tomorrow 6pm")
// ---------------------------------------------------------------------------

export interface QuickTodo {
  text: string;
  due: string | null;
  remind: string | null;
}

const ZH_WEEKDAYS: Record<string, number> = { 日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 };
const EN_WEEKDAYS: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

/** Parse a free-text task with an optional date / time in the user's zone. */
export function parseQuickTodo(input: string, now: number, tz: string): QuickTodo {
  const today = localParts(now, tz).date;
  const nowParts = localParts(now, tz);
  let text = ` ${input.replace(/\s+/g, " ").trim()} `;
  // Mutable state in an object: assignments happen inside callbacks, which TS flow analysis cannot see.
  const st: { date: string | null; time: string | null } = { date: null, time: null };

  const take = (re: RegExp, fn: (m: RegExpExecArray) => boolean): void => {
    const m = re.exec(text);
    if (m && fn(m)) text = text.replace(m[0], " ");
  };

  // Relative offsets: +30m, +2h, +1d, 30分鐘後, 2小時後, 3天後, in 20 min
  take(/(?:^|\s)\+(\d{1,4})\s*(m|min|h|d)(?=\s)/i, (m) => {
    const n = Number(m[1]);
    const unit = m[2].toLowerCase();
    const ms = unit.startsWith("m") ? n * 60_000 : unit === "h" ? n * 3_600_000 : n * 86_400_000;
    const p = localParts(now + ms, tz);
    st.date = p.date;
    if (unit !== "d") st.time = p.time;
    return true;
  });
  if (!st.date) {
    take(/(\d{1,4})\s*(分鐘|分钟|小時|小时|天)後/u, (m) => {
      const n = Number(m[1]);
      const ms = m[2].startsWith("分") ? n * 60_000 : m[2] === "天" ? n * 86_400_000 : n * 3_600_000;
      const p = localParts(now + ms, tz);
      st.date = p.date;
      if (m[2] !== "天") st.time = p.time;
      return true;
    });
  }
  if (!st.date) {
    take(/(?:^|\s)in\s+(\d{1,4})\s*(minutes?|mins?|hours?|hrs?|days?)(?=\s)/i, (m) => {
      const n = Number(m[1]);
      const u = m[2].toLowerCase();
      const ms = u.startsWith("m") ? n * 60_000 : u.startsWith("h") ? n * 3_600_000 : n * 86_400_000;
      const p = localParts(now + ms, tz);
      st.date = p.date;
      if (!u.startsWith("d")) st.time = p.time;
      return true;
    });
  }

  // Absolute dates
  if (!st.date) {
    take(/(?:^|\s)(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?=\s|[T ]\d)/, (m) => {
      const d = normDate(`${m[1]}-${m[2]}-${m[3]}`);
      if (d) {
        st.date = d;
        }
      return !!d;
    });
  }
  if (!st.date) {
    take(/(?:^|\s)(\d{1,2})[/月](\d{1,2})日?(?=\s|\d)/u, (m) => {
      let d = normDate(`${nowParts.y}-${m[1]}-${m[2]}`);
      if (d && d < today) d = normDate(`${nowParts.y + 1}-${m[1]}-${m[2]}`);
      if (d) {
        st.date = d;
        }
      return !!d;
    });
  }
  if (!st.date) {
    take(/(今天|今日|today|明天|明日|tomorrow|後天|后天)/iu, (m) => {
      const w = m[1].toLowerCase();
      st.date = addDays(today, w === "今天" || w === "今日" || w === "today" ? 0 : w === "後天" || w === "后天" ? 2 : 1);
      return true;
    });
  }
  if (!st.date) {
    take(/(下)?(?:週|周|星期|禮拜)([一二三四五六日天])(?=\s|\d|上午|下午|晚上|早上|中午)/u, (m) => {
      const target = ZH_WEEKDAYS[m[2]];
      let diff = (target - nowParts.weekday + 7) % 7;
      if (m[1]) {
        // "下週X": the X of next (Monday-based) week.
        const sinceMonday = (nowParts.weekday + 6) % 7;
        diff = 7 - sinceMonday + ((target + 6) % 7);
      }
      st.date = addDays(today, diff);
      return true;
    });
  }
  if (!st.date) {
    take(/(?:^|\s)(next\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tues?|wed|thu(?:rs?)?|fri|sat)(?=\s)/i, (m) => {
      const target = EN_WEEKDAYS[m[2].toLowerCase().slice(0, 3)];
      let diff = (target - nowParts.weekday + 7) % 7;
      if (m[1] && diff === 0) diff = 7;
      st.date = addDays(today, diff);
      return true;
    });
  }

  // Times
  if (!st.time) {
    take(/(上午|早上|中午|下午|晚上)?\s*(\d{1,2})[:：](\d{2})(?:\s*(am|pm))?/iu, (m) => {
      let h = Number(m[2]);
      const mi = Number(m[3]);
      const mer = (m[1] ?? "") + (m[4] ?? "").toLowerCase();
      if (/下午|晚上|pm/.test(mer) && h < 12) h += 12;
      if (/中午/.test(mer) && h < 11) h += 12;
      if (/am|上午|早上/.test(mer) && h === 12) h = 0;
      const t = normTime(`${h}:${pad(mi)}`);
      if (t) st.time = t;
      return !!t;
    });
  }
  if (!st.time) {
    take(/(上午|早上|中午|下午|晚上)?\s*(\d{1,2})\s*(?:點|点|时|時)(半|(\d{1,2})分?)?/u, (m) => {
      let h = Number(m[2]);
      const mi = m[3] === "半" ? 30 : m[4] ? Number(m[4]) : 0;
      const mer = m[1] ?? "";
      if (/下午|晚上/.test(mer) && h < 12) h += 12;
      if (/中午/.test(mer) && h < 11) h += 12;
      const t = normTime(`${h}:${pad(mi)}`);
      if (t) st.time = t;
      return !!t;
    });
  }
  if (!st.time) {
    take(/(?:^|\s)(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?=\s)/i, (m) => {
      let h = Number(m[1]);
      const mi = m[2] ? Number(m[2]) : 0;
      const pm = m[3].toLowerCase() === "pm";
      if (pm && h < 12) h += 12;
      if (!pm && h === 12) h = 0;
      const t = normTime(`${h}:${pad(mi)}`);
      if (t) st.time = t;
      return !!t;
    });
  }

  if (st.time && !st.date) {
    // A bare time means the next occurrence of it.
    st.date = st.time > nowParts.time ? today : addDays(today, 1);
  }
  const cleanText = text.replace(/\s+/g, " ").replace(/\s+(at|on)$/i, "").trim();
  return { text: cleanText || input.trim(), due: st.date, remind: st.date && st.time ? `${st.date} ${st.time}` : null };
}
