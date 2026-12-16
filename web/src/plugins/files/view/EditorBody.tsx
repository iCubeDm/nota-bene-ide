import { useEffect, useRef, useState, type Ref } from 'react';
import { EditorView } from '@codemirror/view';
import { connection, registerTextModel, routes, useAppSelector, useService, useT, withKeys, modKey, type TextModel } from '@/sdk';
import { selectRefreshSeq } from '../treeSlice.ts';
import { useWrapLines } from '../wrap.ts';
import { CodeEditor } from './CodeEditor.tsx';
import { hasDraft, readDraft, saveDraft, subscribeDraft, writeDraft } from './drafts.ts';

const CHOICE = 'rounded px-2 py-0.5 text-foreground hover:bg-muted disabled:opacity-50';
const PRIMARY = 'rounded bg-primary px-2 py-0.5 text-primary-foreground disabled:opacity-50';

/** The comments' view of the editor: its whole document, and DOM ranges only for what is in view (issue 778). */
export function modelOf(v: EditorView, listeners: Set<() => void>): TextModel {
  // a document is immutable: a new one is a new version (scrolling makes none)
  let version = 0, doc = v.state.doc;
  return {
    raw: () => v.state.doc.toString(),
    version: () => (v.state.doc === doc ? version : ((doc = v.state.doc), ++version)),
    // the part of from..to that is rendered (the view and a margin around it)
    rangeOf: (from, to) => {
      const s = Math.max(from, v.viewport.from), e = Math.min(to, v.viewport.to);
      if (s > e || (s === e && from !== to)) return null;
      const a = v.domAtPos(s), b = v.domAtPos(e);
      const r = document.createRange();
      r.setStart(a.node, a.offset);
      r.setEnd(b.node, b.offset);
      return r;
    },
    selection: () => { const m = v.state.selection.main; return m.empty ? null : { from: m.from, to: m.to }; },
    reveal: (from) => v.dispatch({ effects: EditorView.scrollIntoView(from, { y: 'center' }) }),
    subscribe: (fn) => (listeners.add(fn), () => void listeners.delete(fn)),
  };
}

/**
 * A text file in the editor (issue 778): read, edited and commented in one view. `disk`: the file as the tab loaded it
 * (again after a turn). Editable (this checkout's file): its text and version come from the edit route, typing keeps a
 * draft, a change on disk under unsaved text offers overwrite or the disk's version at once. Otherwise read-only.
 */
export function EditorBody({ path, fileRef, tabId, active, editable, disk, paneRef, onSaved }: {
  path: string; fileRef: string | undefined; tabId: string; active: boolean; editable: boolean; disk: string;
  paneRef: Ref<HTMLDivElement>; onSaved(): void;
}) {
  const t = useT();
  const wrap = useWrapLines();
  const { HighlightLayer } = useService('comments');
  const [doc, setDoc] = useState(() => (editable ? readDraft(path)?.text : undefined) ?? disk.replace(/\r\n/g, '\n'));
  /** the file on disk as the editor holds it; null until the edit route answered */
  const orig = useRef<string | null>(null);
  /** the same, for what is drawn from it: the changed lines of a file git does not keep */
  const [onDisk, setOnDisk] = useState<string>();
  const setOrig = (t: string) => { orig.current = t; setOnDisk(t); };
  const base = useRef<string | null>(editable ? readDraft(path)?.base ?? null : null);
  const [draft, setDraft] = useState(() => editable && hasDraft(path));
  const [conflict, setConflict] = useState(false);
  const [asking, setAsking] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** the file as of the last commit (its changed lines are marked); undefined: none (they are marked against the disk), or not yet known */
  const [head, setHead] = useState<string>();
  const turn = useAppSelector(selectRefreshSeq);
  const pane = useRef<HTMLDivElement | null>(null);
  const listeners = useRef(new Set<() => void>());
  const unregister = useRef<() => void>(() => {});

  // the version on disk (what a save is checked against); under a draft started from another version, the choice
  const fetchDisk = async (take: boolean) => {
    try {
      const r = await connection.fetch(routes.edit(path));
      if (!r.ok) return;
      const j = await r.json() as { text: string; base: string; head?: string };
      const shown = j.text.replace(/\r\n/g, '\n');
      setHead(j.head?.replace(/\r\n/g, '\n'));
      setOrig(shown);
      const d = readDraft(path);
      if (take || !d) {
        base.current = j.base;
        setDoc(shown);
        setConflict(false);
      } else if (d.base !== j.base) setConflict(true);
    } catch (e) {
      setProblem(String(e));
    }
  };
  // the tab (re)loaded the file: shown at once unless there is unsaved text; its version follows
  useEffect(() => {
    const shown = disk.replace(/\r\n/g, '\n');
    if (!editable || !readDraft(path)) {
      setOrig(shown);
      setDoc(shown);
    }
    if (editable) void fetchDisk(false);
  }, [disk, editable, turn]); // eslint-disable-line react-hooks/exhaustive-deps -- read again when the tab reloaded the file, and after a turn (a commit leaves the file as it was)
  useEffect(() => subscribeDraft(path, () => {
    if (!editable) return;
    const has = hasDraft(path);
    setDraft(has);
    if (!has && orig.current !== null) void fetchDisk(false); // saved from elsewhere (the comments' send)
  }), [path, editable]); // eslint-disable-line react-hooks/exhaustive-deps -- fetchDisk reads refs

  const onChange = (next: string) => {
    setDoc(next);
    setProblem(null);
    writeDraft(path, next === orig.current ? null : { text: next, base: base.current });
  };
  const save = async (overwrite: boolean) => {
    if (!editable || busy || !hasDraft(path)) return;
    setBusy(true);
    setProblem(null);
    const sent = readDraft(path)?.text ?? doc;
    const r = await saveDraft(path, overwrite);
    setBusy(false);
    if (r === 'conflict') return setConflict(true);
    if (typeof r === 'string') return setProblem(r);
    setConflict(false);
    base.current = r.base;
    setOrig(sent);
    onSaved();
  };
  const takeDisk = () => {
    writeDraft(path, null);
    setAsking(false);
    void fetchDisk(true);
  };

  const onView = (v: EditorView | null) => {
    unregister.current();
    unregister.current = v && pane.current ? registerTextModel(pane.current, modelOf(v, listeners.current)) : () => {};
  };
  const setPane = (el: HTMLDivElement | null) => {
    pane.current = el;
    if (typeof paneRef === 'function') paneRef(el);
    else if (paneRef) (paneRef as { current: HTMLDivElement | null }).current = el;
  };

  return (
    <>
      {editable && (draft || conflict || problem) && (
        <div data-anchor-skip hidden={!active} className="flex flex-none flex-wrap items-center gap-2 border-b border-border-soft bg-chrome px-3 py-1 text-xs">
          {draft && <span title={t('editUnsaved')} className="text-nb-accent">●</span>}
          {draft && <button type="button" title={withKeys(t('editSave'), `${modKey()}S`)} disabled={busy} onClick={() => void save(false)} className={PRIMARY}>{t('editSave')}</button>}
          {draft && !asking && <button type="button" onClick={() => setAsking(true)} className={CHOICE}>{t('editDiscard')}</button>}
          {asking && (
            <span className="flex items-center gap-1 text-muted-foreground">
              {t('editDiscardAsk')}
              <button type="button" onClick={takeDisk} className={CHOICE}>{t('editDiscard')}</button>
              <button type="button" onClick={() => setAsking(false)} className={CHOICE}>{t('editKeep')}</button>
            </span>
          )}
          {conflict && (
            <span role="alert" className="flex items-center gap-1 text-warn">
              {t('editChanged')}
              <button type="button" onClick={() => void save(true)} className={CHOICE}>{t('editOverwrite')}</button>
              <button type="button" onClick={takeDisk} className={CHOICE}>{t('editTakeDisk')}</button>
            </span>
          )}
          {problem && <span role="alert" className="text-destructive">{problem}</span>}
        </div>
      )}
      <div ref={setPane} data-pane={tabId} data-file-path={path} data-file-ref={fileRef} hidden={!active} className="grid-pane relative flex min-h-0 flex-1 flex-col">
        <CodeEditor path={path} doc={doc} head={editable ? head ?? onDisk : undefined} readOnly={!editable} wrap={wrap} onChange={onChange} onSave={() => void save(false)} onView={onView}
          onUpdate={() => { for (const f of listeners.current) f(); }} />
        <HighlightLayer pane={tabId} />
      </div>
    </>
  );
}
