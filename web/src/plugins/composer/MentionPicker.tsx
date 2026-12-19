import { FileIcon, PickerList } from '@/sdk/ui';
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useStore } from 'react-redux';
import { useT, connection, routes, AT_RE, useComposerField, type Field, type RootState } from '@/sdk';
import { selectShellMode } from './shellMode.ts';

// the `:` shortcode trigger (ShortcodePicker); when it is closer to the caret than the `@`, it owns the keys
const SHORTCODE = /(^|\s):[a-z0-9_+-]{2,}:?$/i;
const DEBOUNCE_MS = 80;

interface Open { items: string[]; sel: number; start: number; q: string }

/** Bolds the matched characters: the same subsequence walk as the server. */
export function highlight(text: string, q: string): ReactNode[] {
  let i = 0;
  return [...text].map((ch, k) => (i < q.length && ch.toLowerCase() === q[i] ? (i++, <mark key={k} className="bg-transparent font-semibold text-link">{ch}</mark> ) : ch));
}

/** A path as a shell word: as it is when it is safe, else in single quotes. */
const shellWord = (p: string): string => (/^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replaceAll("'", "'\\''")}'`);

/**
 * `@path` mention autocomplete for any message field (composer, comment popup).
 * `shell`: the field holds a `! cmd` draft right now; the pick is then the plain path (a shell word), not an `@` mention the shell would not know.
 */
export function MentionPicker({ target, shell }: { target: RefObject<Field | null>; shell?: () => boolean }) {
  const t = useT();
  const [state, setState] = useState<Open | null>(null);
  const live = useRef<Open | null>(null);
  const ops = useRef({ close: () => {}, insert: (_p: string, _start: number) => {} });
  const set = (s: Open | null) => { live.current = s; setState(s); };

  useEffect(() => {
    const f = target.current;
    if (!f) return;
    let seq = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ctl: AbortController | undefined;
    let asked = ''; // start + query of the latest request, so a caret move inside the same token does not refetch
    const cancel = () => {
      seq++;
      clearTimeout(timer);
      timer = undefined;
      ctl?.abort();
      ctl = undefined;
      asked = '';
    };
    const close = () => { cancel(); set(null); };
    const run = (start: number, q: string) => {
      const mine = ++seq;
      ctl?.abort();
      ctl = new AbortController();
      connection.fetch(routes.complete(q), { signal: ctl.signal })
        .then((r) => (r.ok ? (r.json() as Promise<string[]>) : Promise.reject(new Error(String(r.status)))))
        .then((items) => {
          if (mine !== seq) return; // a newer keystroke won
          set({ items, sel: 0, start, q });
        })
        .catch(() => { if (mine === seq) close(); }); // network error: close silently
    };
    const update = () => {
      const before = f.text().slice(0, f.selection().from);
      const m = AT_RE.exec(before);
      // the closer trigger wins: a live `:code` after the `@` belongs to ShortcodePicker
      if (!m || SHORTCODE.test(before)) return close();
      const q = m[2].replace(/^"/, '').toLowerCase();
      const start = before.length - m[2].length - 1;
      if (asked === `${start}:${q}`) return;
      cancel();
      asked = `${start}:${q}`;
      timer = setTimeout(() => run(start, q), DEBOUNCE_MS);
    };
    const insert = (p: string, start: number) => {
      const end = f.selection().from;
      const ref = shell?.() ? shellWord(p) : /\s/.test(p) ? `@"${p}"` : `@${p}`;
      const tail = p.endsWith('/') && !shell?.() ? '' : ' '; // a folder keeps the picker going for its files (not in a shell command: the word is done)
      close();
      // the update that follows re-queries for a folder and closes for a file
      f.replace(start, end, ref + tail);
    };
    ops.current = { close, insert };
    // typing and a click look again; a caret moved by keys only while the list is open
    const off = f.onUpdate((u) => { if (u.doc || u.pointer || live.current) update(); });
    return () => { cancel(); off(); };
  }, [target]);

  return (
    <PickerList
      field={target}
      items={state && state.items}
      sel={state?.sel ?? 0}
      onSel={(sel) => state && set({ ...state, sel })}
      onPick={(p) => state && ops.current.insert(p, state.start)}
      onClose={() => ops.current.close()}
      keyOf={(p) => p}
      className="w-80 max-w-[90vw]"
      rowClass="flex items-center gap-2"
      empty={<div className="px-2 py-1 text-xs text-muted-foreground">{t('atNone')}</div>}
      row={(p) => {
        const dir = p.endsWith('/');
        const clean = p.replace(/\/$/, '');
        const cut = clean.lastIndexOf('/') + 1;
        return (
          <>
            <FileIcon path={p} dir={dir} />
            <span className="flex-none">{highlight(clean.slice(cut) + (dir ? '/' : ''), state?.q ?? '')}</span>
            <span className="truncate text-muted-foreground">{clean.slice(0, cut)}</span>
          </>
        );
      }}
    />
  );
}

/** The mention picker of any message field (`composer.pickers`); in the composer a `! cmd` draft takes plain paths. */
export function MentionPart() {
  const { kind, field } = useComposerField();
  const store = useStore<RootState>();
  return <MentionPicker target={field} shell={kind === 'chat' ? () => selectShellMode(store.getState()) : undefined} />;
}
