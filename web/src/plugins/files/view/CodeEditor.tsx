import { useEffect, useRef } from 'react';
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { bracketMatching, foldGutter, foldKeymap, syntaxHighlighting } from '@codemirror/language';
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search';
import { Compartment, EditorState, Transaction } from '@codemirror/state';
import { drawSelection, EditorView, highlightActiveLineGutter, keymap, lineNumbers, rectangularSelection } from '@codemirror/view';
import { changedLines } from './changedLines.ts';
import { HIGHLIGHT_MAX, hljsClasses, languageFor } from './languages.ts';

const look = EditorView.theme({
  '&': { height: '100%', background: 'transparent' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'inherit', lineHeight: 'inherit' },
  '.cm-gutters': { background: 'transparent', border: 'none', color: 'var(--muted-fg)' },
  '.cm-activeLineGutter': { background: 'transparent', color: 'var(--foreground)' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--foreground)' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground': { background: 'color-mix(in oklch, var(--primary) 35%, transparent)' },
  '.cm-selectionMatch': { background: 'color-mix(in oklch, var(--primary) 18%, transparent)' },
  '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': { background: 'var(--muted)', outline: 'none' },
  '.cm-panels': { background: 'var(--chrome)', color: 'var(--foreground)' },
  '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--border-soft)' },
  '.cm-textfield': { background: 'var(--muted)', border: '1px solid var(--border-soft)', color: 'inherit' },
  '.cm-button': { backgroundImage: 'none', background: 'var(--muted)', border: '1px solid var(--border-soft)', color: 'inherit' },
  '.cm-searchMatch': { background: 'color-mix(in oklch, var(--primary) 25%, transparent)' },
  '.cm-searchMatch-selected': { background: 'color-mix(in oklch, var(--primary) 50%, transparent)' },
  '.cm-foldPlaceholder': { background: 'var(--muted)', border: 'none', color: 'var(--muted-fg)' },
  '.cm-changeGutter .cm-gutterElement': { width: '3px', marginRight: '3px' },
  '.cm-changed-add': { background: 'var(--success)' },
  '.cm-changed-mod': { background: 'var(--nb-accent)' },
  '.cm-changed-del': { background: 'linear-gradient(var(--destructive) 0 3px, transparent 3px)' },
  '.cm-tooltip': { background: 'var(--chrome)', border: '1px solid var(--border-soft)', color: 'var(--foreground)' },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': { background: 'color-mix(in oklch, var(--primary) 35%, transparent)', color: 'inherit' },
  '.cm-completionDetail, .cm-completionInfo': { color: 'var(--muted-fg)' },
});

/** The change that turns `from` into `to`, as small as their common ends allow: what is around it keeps its place. */
function diff(from: string, to: string): { from: number; to: number; insert: string } {
  let a = 0;
  while (a < from.length && a < to.length && from[a] === to[a]) a++;
  let b = 0;
  while (b < from.length - a && b < to.length - a && from[from.length - 1 - b] === to[to.length - 1 - b]) b++;
  return { from: a, to: from.length - b, insert: to.slice(a, to.length - b) };
}

/**
 * A text file in CodeMirror (issue 778): read and edited in one view. `doc` from the host replaces the text when it
 * differs from the editor's (a load, an agent's write), without an `onChange` back; typing goes out through `onChange`.
 * `onView` hands the live view to the host (the comments' text model).
 */
export function CodeEditor({ path, doc, head, readOnly, wrap, onChange, onSave, onView, onUpdate }: {
  path: string; doc: string; readOnly: boolean; wrap: boolean;
  /** the file as of the last commit: the lines changed against it are marked; none: no marks */
  head?: string;
  onChange(text: string): void; onSave(): void; onView?(view: EditorView | null): void;
  /** the text or what is in view moved (what is drawn over it follows) */
  onUpdate?(): void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const comp = useRef({ lang: new Compartment(), head: new Compartment(), wrap: new Compartment(), ro: new Compartment() });
  const cb = useRef({ onChange, onSave, onUpdate });
  cb.current = { onChange, onSave, onUpdate };
  const fromHost = useRef(false);

  useEffect(() => {
    const c = comp.current;
    const save = () => (cb.current.onSave(), true);
    const v = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc,
        extensions: [
          look, lineNumbers(), c.head.of(head === undefined ? [] : changedLines(head)), highlightActiveLineGutter(), foldGutter(), drawSelection(), bracketMatching(),
          EditorState.allowMultipleSelections.of(true), rectangularSelection(), highlightSelectionMatches(), history(), search({ top: true }),
          // the language's own completions (keywords, snippets, the names in scope); nothing for plain text or prose
          autocompletion(), closeBrackets(),
          syntaxHighlighting(hljsClasses),
          keymap.of([{ key: 'Alt-s', run: save, preventDefault: true }, { key: 'Mod-s', run: save, preventDefault: true }, ...closeBracketsKeymap, ...completionKeymap, ...searchKeymap, ...foldKeymap, ...historyKeymap, indentWithTab, ...defaultKeymap]),
          c.lang.of([]), c.wrap.of(wrap ? EditorView.lineWrapping : []),
          c.ro.of([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
          EditorView.updateListener.of((u) => {
            if (u.docChanged && !fromHost.current) cb.current.onChange(u.state.doc.toString());
            if (u.docChanged || u.viewportChanged || u.geometryChanged) cb.current.onUpdate?.();
          }),
        ],
      }),
    });
    view.current = v;
    onView?.(v);
    return () => { onView?.(null); v.destroy(); view.current = null; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- one view per mount; props flow in below

  useEffect(() => {
    const v = view.current;
    if (!v || v.state.doc.toString() === doc) return;
    fromHost.current = true;
    // not in the undo history: Cmd/Ctrl+Z must not take back an agent's write (or a load) as if it were typed
    try { v.dispatch({ changes: diff(v.state.doc.toString(), doc), annotations: Transaction.addToHistory.of(false) }); } finally { fromHost.current = false; }
  }, [doc]);

  useEffect(() => {
    const v = view.current;
    if (!v) return;
    let live = true;
    const ready = doc.length > HIGHLIGHT_MAX ? Promise.resolve(null) : languageFor(path);
    void ready.then((l) => { if (live) v.dispatch({ effects: comp.current.lang.reconfigure(l ?? []) }); }, () => {});
    return () => { live = false; };
  }, [path, doc.length > HIGHLIGHT_MAX]); // eslint-disable-line react-hooks/exhaustive-deps -- the language follows the name and the size class

  useEffect(() => { view.current?.dispatch({ effects: comp.current.head.reconfigure(head === undefined ? [] : changedLines(head)) }); }, [head]);
  useEffect(() => { view.current?.dispatch({ effects: comp.current.wrap.reconfigure(wrap ? EditorView.lineWrapping : []) }); }, [wrap]);
  useEffect(() => {
    view.current?.dispatch({ effects: comp.current.ro.reconfigure([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]) });
  }, [readOnly]);

  return <div ref={host} className="hljs min-h-0 flex-1 overflow-hidden font-mono text-xs leading-relaxed" />;
}
