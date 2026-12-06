import { useEffect, useRef } from "preact/hooks";
import { mountEditor, type EditorHandle } from "../editor";

interface Props {
  value: string;
  onChange?: (value: string) => void;
  readonly?: boolean;
  focus?: boolean;
  typewriter?: boolean;
  /** External scroll target — jump the editor to this line (1-based). */
  jumpToLine?: number | null;
  /** Files pasted / dropped into the editor. */
  onFiles?: (files: File[], pos: number | null) => void;
  /** Receives the editor handle once mounted (null on unmount). */
  onReady?: (handle: EditorHandle | null) => void;
}

/**
 * Preact wrapper around the CodeMirror 6 editor. The editor is mounted once
 * and reused for the lifetime of the component; value changes coming from
 * outside (e.g. loading a different note) are applied via a transaction so
 * history is preserved.
 *
 * IMPORTANT: the editor's change listener is created once at mount. It must
 * NOT close over `props` (that would freeze the first render's callbacks, so
 * later edits would call a stale `onChange`). It always reads the latest
 * callback through `onChangeRef`. Programmatic `setValue()` calls (from the
 * `value` prop) are not reported back as user edits.
 */
export function CodeMirrorEditor(props: Props) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const handleRef = useRef<EditorHandle | null>(null);
  const lastExternalValueRef = useRef<string>("");
  /**
   * Values this editor itself reported through onChange that the parent may still echo back.
   * The parent re-renders (and this component's effect runs) asynchronously, so with fast typing
   * the `value` prop can lag a few keystrokes behind the editor. Treating such a stale echo as an
   * external change used to replace the whole document with an older text, which reverted
   * characters and jumped the cursor (typed text came out scrambled).
   */
  const emittedRef = useRef<Set<string>>(new Set());
  const applyingExternalRef = useRef(false);
  const onChangeRef = useRef(props.onChange);
  onChangeRef.current = props.onChange;
  const onFilesRef = useRef(props.onFiles);
  onFilesRef.current = props.onFiles;

  useEffect(() => {
    if (!hostRef.current) return;
    const handle = mountEditor(hostRef.current, {
      doc: props.value,
      onChange: (v) => {
        if (applyingExternalRef.current) return; // programmatic setValue, not a user edit
        lastExternalValueRef.current = v;
        const emitted = emittedRef.current;
        emitted.add(v);
        if (emitted.size > 200) emitted.delete(emitted.values().next().value as string);
        onChangeRef.current?.(v);
      },
      readonly: props.readonly,
      focus: props.focus,
      typewriter: props.typewriter,
      onFiles: (files, pos) => onFilesRef.current?.(files, pos),
    });
    handleRef.current = handle;
    props.onReady?.(handle);
    lastExternalValueRef.current = props.value;
    return () => {
      props.onReady?.(null);
      handle.destroy();
      handleRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const handle = handleRef.current;
    if (!handle) return;
    const current = handle.getValue();
    if (props.value === current) {
      emittedRef.current.clear(); // parent caught up with the editor
      lastExternalValueRef.current = props.value;
      return;
    }
    if (emittedRef.current.has(props.value)) return; // stale echo of our own edit, not an external change
    if (props.value !== lastExternalValueRef.current) {
      emittedRef.current.clear();
      applyingExternalRef.current = true;
      try {
        handle.setValue(props.value);
      } finally {
        applyingExternalRef.current = false;
      }
      lastExternalValueRef.current = props.value;
    }
  }, [props.value]);

  useEffect(() => {
    const handle = handleRef.current;
    if (!handle || props.jumpToLine == null) return;
    handle.scrollToLine(props.jumpToLine);
  }, [props.jumpToLine]);

  return <div ref={hostRef} class="cm-host" />;
}
