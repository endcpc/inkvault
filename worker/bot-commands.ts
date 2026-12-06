/**
 * Chat-bot commands shared by Telegram and Slack. Pure: every side effect goes through
 * `BotDeps`, so the command logic is unit-tested with fakes (see tests/bots.test.ts).
 *
 *   /todo <text> [date/time]   add a to-do to the inbox note (plain text in Telegram does the same)
 *   /today  (/list)            open to-dos that are overdue or due today, numbered
 *   /done <n | text>           complete item n of /today, or the open to-do matching the text
 *   /note <text>               quick-capture a new note (first line = title)
 *   /help
 * Binding (/start <code>, /bind <code>) is handled by the transport before this runs.
 */
import { buildTodoLine, parseQuickTodo, type TodoGroup } from "./todo-parse.ts";

export type BotLocale = "zh-TW" | "en";

export interface BotTodo {
  noteId: string;
  noteTitle: string;
  line: number;
  raw: string;
  text: string;
  due: string | null;
  remind: string | null;
  group: TodoGroup;
}

export interface BotDeps {
  now: number;
  tz: string;
  locale: BotLocale;
  /** Open to-dos that are overdue or due today, already sorted (overdue first). */
  listToday(): Promise<BotTodo[]>;
  /** Append a Markdown task line to the inbox note; returns the inbox note's title. */
  addTodoLine(line: string): Promise<{ noteTitle: string }>;
  /** Tick a to-do in its note; false when it changed or vanished in the meantime. */
  complete(todo: BotTodo): Promise<boolean>;
  createNote(title: string, content: string): Promise<{ id: string; title: string }>;
}

const MSG = {
  "zh-TW": {
    help:
      "Inkvault 機器人指令:\n" +
      "/todo 買牛奶 明天 9:00 — 新增待辦(可加 今天/明天/後天、12/5、2026-12-05、下午3點、9:30、+30m)\n" +
      "/today — 今天與逾期的待辦\n" +
      "/done 2 — 完成 /today 清單的第 2 項(也可打文字)\n" +
      "/note 內容 — 快速建立一篇筆記(第一行是標題)\n" +
      "{plain}",
    plainTg: "直接傳文字也會新增成待辦。",
    added: "✅ 已新增到「{note}」:\n{line}",
    addEmpty: "請在 /todo 後面寫上待辦內容,例如:/todo 買牛奶 明天 9:00",
    noneToday: "🎉 今天沒有待辦,也沒有逾期項目。",
    todayHead: "📋 今天與逾期的待辦:",
    overdue: "逾期",
    doneOk: "☑️ 已完成:{text}",
    doneMissing: "找不到這項待辦,請先用 /today 查看最新清單。",
    doneChanged: "這項待辦剛被修改過,請用 /today 重新查看。",
    doneEmpty: "請指定要完成的項目,例如:/done 1",
    doneAmbiguous: "有好幾項符合「{q}」,請改用編號(/today 查看)。",
    noteOk: "📝 已建立筆記「{title}」",
    noteEmpty: "請在 /note 後面寫上內容。",
    unknown: "看不懂這個指令。輸入 /help 查看用法。",
    untitled: "無標題",
  },
  en: {
    help:
      "Inkvault bot commands:\n" +
      "/todo buy milk tomorrow 9am — add a to-do (today/tomorrow, 12/5, 2026-12-05, 3pm, 9:30, +30m)\n" +
      "/today — to-dos due today and overdue\n" +
      "/done 2 — complete item 2 of /today (or type part of its text)\n" +
      "/note text — quick-capture a note (first line = title)\n" +
      "{plain}",
    plainTg: "Plain text messages are added as to-dos too.",
    added: "✅ Added to \"{note}\":\n{line}",
    addEmpty: "Write the to-do after /todo, e.g. /todo buy milk tomorrow 9am",
    noneToday: "🎉 Nothing due today and nothing overdue.",
    todayHead: "📋 Due today and overdue:",
    overdue: "overdue",
    doneOk: "☑️ Done: {text}",
    doneMissing: "Could not find that to-do. Run /today for the current list.",
    doneChanged: "That to-do was just edited. Run /today again.",
    doneEmpty: "Say which item to complete, e.g. /done 1",
    doneAmbiguous: "Several to-dos match \"{q}\". Use the number from /today.",
    noteOk: "📝 Created note \"{title}\"",
    noteEmpty: "Write the note text after /note.",
    unknown: "Unknown command. Send /help for usage.",
    untitled: "Untitled",
  },
} as const;

type MsgKey = keyof (typeof MSG)["en"];

export function botText(locale: BotLocale, key: MsgKey, vars: Record<string, string> = {}): string {
  let s: string = MSG[locale]?.[key] ?? MSG.en[key];
  for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(v);
  return s;
}

/** "/todo@MyBot buy milk" → { cmd: "todo", args: "buy milk" }. Text without a slash → cmd "". */
export function parseCommand(text: string, requireSlash = false): { cmd: string; args: string } {
  const t = text.trim();
  const m = /^\/?([A-Za-z_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(t);
  if (!m || (!t.startsWith("/") && (requireSlash || !KNOWN.has(m[1].toLowerCase())))) return { cmd: "", args: t };
  return { cmd: m[1].toLowerCase(), args: (m[2] ?? "").trim() };
}

const KNOWN = new Set(["todo", "add", "today", "list", "done", "note", "help", "start", "bind", "unbind"]);

/** One line of a to-do list message. */
export function formatTodoLine(t: BotTodo, index: number, locale: BotLocale): string {
  const when = t.remind ? t.remind.slice(5).replace("-", "/") : t.due ? t.due.slice(5).replace("-", "/") : "";
  const tag = t.group === "overdue" ? ` ⚠️${botText(locale, "overdue")}` : "";
  return `${index + 1}. ${t.text}${when ? ` (${when})` : ""}${tag} — ${t.noteTitle || botText(locale, "untitled")}`;
}

/** Run one command; returns the reply text. `plainIsTodo`: Telegram treats plain text as /todo. */
export async function runBotCommand(input: string, deps: BotDeps, opts: { plainIsTodo?: boolean } = {}): Promise<string> {
  const L = deps.locale;
  let { cmd, args } = parseCommand(input, !!opts.plainIsTodo);
  if (cmd === "" && opts.plainIsTodo && args) cmd = "todo";

  switch (cmd) {
    case "todo":
    case "add": {
      if (!args) return botText(L, "addEmpty");
      const q = parseQuickTodo(args, deps.now, deps.tz);
      const line = buildTodoLine(q.text, { due: q.due, remind: q.remind });
      const res = await deps.addTodoLine(line);
      return botText(L, "added", { note: res.noteTitle, line });
    }
    case "today":
    case "list": {
      const items = await deps.listToday();
      if (items.length === 0) return botText(L, "noneToday");
      return [botText(L, "todayHead"), ...items.map((t, i) => formatTodoLine(t, i, L))].join("\n");
    }
    case "done": {
      if (!args) return botText(L, "doneEmpty");
      const items = await deps.listToday();
      let target: BotTodo | undefined;
      if (/^\d{1,3}$/.test(args)) {
        target = items[Number(args) - 1];
      } else {
        const q = args.toLowerCase();
        const hits = items.filter((t) => t.text.toLowerCase().includes(q));
        if (hits.length > 1) {
          const exact = hits.filter((t) => t.text.toLowerCase() === q);
          if (exact.length !== 1) return botText(L, "doneAmbiguous", { q: args });
          target = exact[0];
        } else target = hits[0];
      }
      if (!target) return botText(L, "doneMissing");
      return (await deps.complete(target)) ? botText(L, "doneOk", { text: target.text }) : botText(L, "doneChanged");
    }
    case "note": {
      if (!args) return botText(L, "noteEmpty");
      const [first, ...rest] = args.split("\n");
      const title = first.trim().slice(0, 120);
      const body = rest.join("\n").trim();
      const note = await deps.createNote(title, body ? `${body}\n` : "");
      return botText(L, "noteOk", { title: note.title || botText(L, "untitled") });
    }
    case "help":
    case "start":
      return botText(L, "help", { plain: opts.plainIsTodo ? botText(L, "plainTg") : "" }).trimEnd();
    default:
      return botText(L, "unknown");
  }
}
