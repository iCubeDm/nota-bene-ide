import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useT, useAppSelector, selectCommands, type Field } from '@/sdk';
import { PickerList } from '@/sdk/ui';
import { highlight } from './MentionPicker.tsx';
import { rankCommands, slashToken } from './slashRank.ts';

interface Open { q: string; sel: number }

/**
 * `/command` menu for the composer: the session's skills and commands, offered while the caret is in the first word of a
 * draft that starts with `/`. Picking writes `/name ` and leaves the caret after it. No list yet (the agent is not up) or
 * nothing matching: closed, and typing goes on as it was (a command typed by hand that is not offered still runs).
 * `suppress` keeps it shut while the draft is a recalled prompt.
 */
export function SlashPicker({ target, suppress }: { target: RefObject<Field | null>; suppress?: () => boolean }) {
  const t = useT();
  const commands = useAppSelector(selectCommands);
  const [state, setState] = useState<Open | null>(null);
  const dismissed = useRef<string | null>(null); // Esc: shut for this word (while the first word is exactly it), until it changes or the caret leaves
  const items = useMemo(() => (state ? rankCommands(commands, state.q) : []), [commands, state?.q]);
  const q = state?.q.toLowerCase() ?? '';

  useEffect(() => {
    const f = target.current;
    if (!f) return;
    // any caret move counts, also with the menu closed: an arrow key can move the caret into the word
    return f.onUpdate(() => {
      // a prompt recalled from the history is not being typed: the menu must not take the arrows that walk the history
      if (suppress?.()) return setState(null);
      const text = f.text();
      const q = slashToken(text, f.selection().from);
      const word = q === null ? null : /^\/\S*/.exec(text)![0]; // the whole first word, wherever the caret is in it
      if (word !== dismissed.current) dismissed.current = null; // another word, a cleared or sent draft: nothing to carry over
      if (dismissed.current !== null) return;
      setState((s) => (q === null ? null : s && s.q === q ? s : { q, sel: 0 })); // the same word keeps the selection
    });
  }, [target]);

  return (
    <PickerList
      field={target}
      items={state && items.length ? items : null}
      sel={state ? Math.min(state.sel, items.length - 1) : 0} // the list can shrink under the selection (a pushed list)
      onSel={(sel) => state && setState({ ...state, sel })}
      onPick={(c) => {
        const f = target.current;
        if (!f) return;
        const text = f.text();
        const word = /\s/.exec(text);
        // the whole first word is replaced, wherever the caret was in it, with the one space after it
        const end = word ? word.index + (text[word.index] === ' ' ? 1 : 0) : text.length;
        setState(null);
        // the update that follows finds the caret past the space and keeps the menu closed
        f.replace(0, end, `/${c.name} `);
      }}
      onClose={(esc) => {
        if (esc) dismissed.current = /^\/\S*/.exec(target.current?.text() ?? '')?.[0] ?? null;
        setState(null);
      }}
      keyOf={(c) => c.name}
      label={t('slashLabel')}
      className="w-[26rem] max-w-[90vw] overflow-x-hidden"
      rowClass="flex min-w-0 flex-col gap-px"
      // never wider than the field: the menu stays in the chat column (the Comments panel sits to its right)
      fit={(list, field) => { list.style.width = `${Math.min(416, field.getBoundingClientRect().width)}px`; }}
      row={(c) => (
        <>
          <div className="flex min-w-0 items-baseline gap-2">
            <span className="min-w-0 shrink truncate font-mono">/{highlight(c.name, q)}</span>
            {c.hint && <span className="min-w-0 shrink-[2] truncate font-mono text-[0.71875rem] text-muted-foreground">{c.hint}</span>}
            {c.builtin && <span className="ml-auto flex-none rounded bg-muted px-1 text-[0.65625rem] text-muted-foreground">{t('slashBuiltin')}</span>}
          </div>
          {c.description && <div className="truncate text-[0.71875rem] text-muted-foreground">{c.description}</div>}
        </>
      )}
    />
  );
}
