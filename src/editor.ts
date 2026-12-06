import { EditorView, keymap, lineNumbers, highlightActiveLineGutter, highlightSpecialChars, drawSelection, dropCursor, rectangularSelection, crosshairCursor, highlightActiveLine } from "@codemirror/view";
import { EditorState, type Extension } from "@codemirror/state";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { languages } from "@codemirror/language-data";
import { syntaxHighlighting, HighlightStyle, indentOnInput, bracketMatching, foldGutter, foldKeymap } from "@codemirror/language";
import { autocompletion, completionKeymap, closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { tags as tg } from "@lezer/highlight";

/**
 * Editor chrome follows the app theme through CSS variables, so one extension works for both
 * light and dark (the CodeMirror default theme is light-only: light-grey gutter and a pale
 * active line on a dark page).
 */
const appTheme = EditorView.theme({
  "&": { color: "var(--text)", backgroundColor: "transparent" },
  ".cm-content": { caretColor: "var(--text)" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--text)" },
  ".cm-gutters": {
    backgroundColor: "var(--bg)",
    color: "var(--text-muted)",
    borderRight: "1px solid var(--border)",
  },
  ".cm-activeLineGutter": { backgroundColor: "var(--bg-hover)", color: "var(--text)" },
  ".cm-activeLine": { backgroundColor: "var(--cm-active-line)" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, ::selection":
    { backgroundColor: "var(--cm-selection)" },
  ".cm-selectionMatch": { backgroundColor: "var(--cm-selection-match)" },
  "&.cm-focused .cm-matchingBracket": { backgroundColor: "var(--cm-selection-match)", outline: "none" },
  ".cm-foldPlaceholder": { backgroundColor: "var(--bg-hover)", border: "none", color: "var(--text-muted)" },
  ".cm-tooltip": { backgroundColor: "var(--bg-panel)", color: "var(--text)", border: "1px solid var(--border)" },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "var(--accent-soft)", color: "var(--text)" },
  ".cm-panels": { backgroundColor: "var(--bg-panel)", color: "var(--text)" },
  ".cm-searchMatch": { backgroundColor: "var(--cm-selection-match)" },
});

const appHighlight = HighlightStyle.define([
  { tag: tg.heading, fontWeight: "700", color: "var(--cm-heading)" },
  { tag: tg.strong, fontWeight: "700" },
  { tag: tg.emphasis, fontStyle: "italic" },
  { tag: tg.strikethrough, textDecoration: "line-through" },
  { tag: [tg.link, tg.url], color: "var(--accent)", textDecoration: "underline" },
  { tag: [tg.processingInstruction, tg.meta, tg.punctuation, tg.contentSeparator], color: "var(--text-muted)" },
  { tag: tg.quote, color: "var(--text-muted)", fontStyle: "italic" },
  { tag: tg.monospace, color: "var(--cm-code)" },
  { tag: [tg.keyword, tg.operatorKeyword, tg.controlKeyword], color: "var(--cm-keyword)" },
  { tag: [tg.string, tg.special(tg.string)], color: "var(--cm-string)" },
  { tag: [tg.number, tg.bool, tg.atom], color: "var(--cm-number)" },
  { tag: [tg.comment, tg.lineComment, tg.blockComment], color: "var(--text-muted)", fontStyle: "italic" },
  { tag: [tg.function(tg.variableName), tg.definition(tg.variableName)], color: "var(--cm-fn)" },
  { tag: [tg.typeName, tg.className, tg.tagName], color: "var(--cm-type)" },
  { tag: [tg.attributeName, tg.propertyName], color: "var(--cm-keyword)" },
  { tag: tg.invalid, color: "var(--danger)" },
]);

export interface EditorOptions {
  doc: string;
  onChange?: (value: string) => void;
  readonly?: boolean;
  focus?: boolean;
  /** Center the active line vertically (typewriter mode). */
  typewriter?: boolean;
  /** Files pasted or dropped into the editor (attachments). `pos` = document offset to insert at. */
  onFiles?: (files: File[], pos: number | null) => void;
}

/**
 * Mount a CodeMirror 6 editor into the given parent element.
 * Returns a handle that exposes the current value and a destroy method.
 */
export function mountEditor(parent: HTMLElement, opts: EditorOptions) {
  const extensions: Extension[] = [
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    history(),
    foldGutter(),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    appTheme,
    syntaxHighlighting(appHighlight),
    bracketMatching(),
    closeBrackets(),
    autocompletion(),
    rectangularSelection(),
    crosshairCursor(),
    highlightActiveLine(),
    highlightSelectionMatches({ highlightWordAroundCursor: true }),
    keymap.of([
      ...closeBracketsKeymap,
      ...defaultKeymap,
      ...searchKeymap,
      ...historyKeymap,
      ...foldKeymap,
      ...completionKeymap,
      indentWithTab,
    ]),
    markdown({ base: markdownLanguage, codeLanguages: languages }),
    EditorView.lineWrapping,
    EditorView.domEventHandlers({
      paste(event) {
        const files = [...(event.clipboardData?.files ?? [])];
        if (!files.length || !opts.onFiles || opts.readonly) return false;
        event.preventDefault();
        opts.onFiles(files, null);
        return true;
      },
      drop(event, view) {
        const files = [...(event.dataTransfer?.files ?? [])];
        if (!files.length || !opts.onFiles || opts.readonly) return false;
        event.preventDefault();
        opts.onFiles(files, view.posAtCoords({ x: event.clientX, y: event.clientY }));
        return true;
      },
    }),
    EditorView.updateListener.of((update) => {
      if (update.docChanged && opts.onChange) opts.onChange(update.state.doc.toString());
    }),
  ];

  if (opts.readonly) {
    extensions.push(EditorState.readOnly.of(true));
  }

  if (opts.typewriter) {
    extensions.push(
      EditorView.editorAttributes.of({ class: "cm-typewriter" }),
      EditorView.updateListener.of((u) => {
        const { view } = u;
        const line = view.state.doc.lineAt(view.state.selection.main.head);
        const coords = view.coordsAtPos(line.from);
        if (!coords) return;
        const rect = view.scrollDOM.getBoundingClientRect();
        const target = coords.top - rect.top - rect.height / 2 + view.defaultLineHeight / 2;
        view.scrollDOM.scrollBy({ top: target });
      }),
    );
  }

  const state = EditorState.create({ doc: opts.doc, extensions });
  const view = new EditorView({ state, parent });
  if (opts.focus) view.focus();

  return {
    view,
    getValue: () => view.state.doc.toString(),
    setValue: (value: string) => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: value },
      });
    },
    /** Insert text at `pos` (default: the cursor / selection), on its own line, and move the cursor after it. */
    insertBlock: (text: string, pos: number | null = null) => {
      const state = view.state;
      const sel = state.selection.main;
      const from = pos ?? sel.from;
      const to = pos ?? sel.to;
      const before = from > 0 ? state.doc.sliceString(from - 1, from) : "\n";
      const after = to < state.doc.length ? state.doc.sliceString(to, to + 1) : "\n";
      const insert = (before === "\n" ? "" : "\n") + text + (after === "\n" ? "" : "\n");
      view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length }, scrollIntoView: true });
      view.focus();
    },
    scrollToLine: (line: number) => {
      const doc = view.state.doc;
      if (line < 1 || line > doc.lines) return;
      const pos = doc.line(line).from;
      view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
    },
    destroy: () => view.destroy(),
  };
}

export type EditorHandle = ReturnType<typeof mountEditor>;
