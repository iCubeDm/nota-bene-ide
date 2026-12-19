import { AT_RE, useComposerField, type Field } from '@/sdk';
import { PickerList } from '@/sdk/ui';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { loadEmoji, searchShortcodes } from './emoji.ts';

// `:` at a word start + >=2 chars, up to the caret; optionally already closed by a second colon
const TOKEN = /(^|\s):([a-z0-9_+-]{2,})(:?)$/i;

interface Item { code: string; emoji: string }
interface Open { items: Item[]; sel: number; start: number }

/** GitHub-style `:code` autocomplete for any message field. Insertion goes through the field, which tells the host of the change. */
export function ShortcodePicker({ target }: { target: RefObject<Field | null> }) {
  const [state, setState] = useState<Open | null>(null);
  const live = useRef<Open | null>(null);
  const set = (s: Open | null) => { live.current = s; setState(s); };

  const insert = (f: Field, start: number, emoji: string) => {
    const end = f.selection().from;
    const text = f.text();
    // the caret may have moved since the list was built: never insert over a stale token
    if (!/^:[a-z0-9_+-]{2,}:?$/i.test(text.slice(start, end)) || (start > 0 && !/\s/.test(text[start - 1]!))) return;
    f.replace(start, end, emoji);
  };

  useEffect(() => {
    const f = target.current;
    if (!f) return;
    let dead = false;
    const update = (typed = false) => {
      if (dead) return;
      const before = f.text().slice(0, f.selection().from);
      const m = TOKEN.exec(before);
      if (!m) return set(null);
      const code = m[2].toLowerCase();
      const start = before.length - m[0].length + m[1].length;
      // the closer trigger wins (MentionPicker has the mirror rule): an `@` after the `:` owns the keys
      const at = AT_RE.exec(before);
      if (at && before.length - at[2].length - 1 > start) return set(null);
      if (m[3]) { // closing colon: replace at once if the code exists, otherwise leave the text alone
        set(null);
        if (!typed) return; // only typing the closing colon replaces, never a caret jump
        const hit = searchShortcodes(code).find((e) => e.code.toLowerCase() === code);
        if (hit) insert(f, start, hit.emoji);
        return;
      }
      const items = searchShortcodes(code, 8);
      if (!items.length) return set(null);
      const cur = live.current;
      if (cur && cur.start === start && cur.items.map((i) => i.code).join() === items.map((i) => i.code).join()) return; // keep the selection
      set({ items, sel: 0, start });
    };
    const onInput = () => {
      // the first colon warms the (lazy, ~600 KB) emoji data; re-run once it has arrived
      const caret = f.selection().from;
      // a caret that moved while loading must not trigger the typed-only closing-colon replacement
      if (/:[a-z0-9_+-]*$/i.test(f.text().slice(0, caret))) void loadEmoji().then(() => update(f.selection().from === caret), (err) => console.warn('emoji data failed to load', err));
      update(true);
    };
    // typing; a click; a caret moved by keys while the list is open (closes it once the caret leaves the token)
    const off = f.onUpdate((u) => { if (u.doc) onInput(); else if (u.pointer || live.current) update(); });
    return () => { dead = true; off(); };
  }, [target]);

  return (
    <PickerList
      field={target}
      items={state && state.items}
      sel={state?.sel ?? 0}
      onSel={(sel) => state && set({ ...state, sel })}
      onPick={(it) => {
        const f = target.current;
        if (!f || !state) return;
        set(null);
        insert(f, state.start, it.emoji);
      }}
      onClose={() => set(null)}
      keyOf={(it) => it.code}
      className="w-60"
      rowClass="flex items-center gap-2 font-mono"
      row={(it) => (
        <>
          <span className="w-5 text-center text-[0.9375rem] leading-none">{it.emoji}</span>
          <span className="truncate">:{it.code}:</span>
        </>
      )}
    />
  );
}

/** The shortcode picker of any message field (`composer.pickers`). */
export const ShortcodePart = () => <ShortcodePicker target={useComposerField().field} />;
