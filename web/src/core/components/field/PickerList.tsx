import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { placeListFor, revealSelected } from '../../lib/placeList.ts';
import type { Field } from './field.ts';

interface Props<T> {
  field: RefObject<Field | null>;
  /** The rows while the list is open (none: `empty` shows); null while it is closed. */
  items: readonly T[] | null;
  sel: number;
  onSel: (sel: number) => void;
  onPick: (item: T) => void;
  /** `esc`: the person dismissed the list with Escape. Also called on a blur of the field, open or not. */
  onClose: (esc?: boolean) => void;
  keyOf: (item: T) => string;
  row: (item: T) => ReactNode;
  /** The list's width. */
  className: string;
  rowClass: string;
  label?: string;
  empty?: ReactNode;
  /** Sizes the list before it is placed. */
  fit?: (list: HTMLElement, field: HTMLElement) => void;
}

/**
 * The option list of a message field's autocomplete (`@path`, `/command`, `:code`), placed next to the field; the focus
 * stays in the field. While it is open, keys are taken at WINDOW capture, so Enter/Tab/Esc never reach the host's own
 * handlers (the composer's send, a popup's Esc): ↑/↓ move and wrap, Enter or Tab picks, Esc closes. Cmd/Ctrl+Enter
 * (send / add), Shift+Tab (the composer's mode cycle) and Enter or Tab with no rows close it and pass through.
 */
export function PickerList<T>(p: Props<T>) {
  const { field, items, sel } = p;
  const menu = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const latest = useRef(p);
  latest.current = p;

  useEffect(() => {
    const f = field.current;
    if (!f) return;
    const close = () => latest.current.onClose();
    const onKey = (e: KeyboardEvent) => {
      const { items, sel, onSel, onPick, onClose } = latest.current;
      if (!items || e.target !== f.element || e.isComposing) return;
      const pick = (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) || (e.key === 'Tab' && !e.shiftKey);
      if ((e.key === 'Enter' && (e.metaKey || e.ctrlKey)) || (e.key === 'Tab' && e.shiftKey) || (pick && !items.length)) return onClose();
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (!items.length) return;
        onSel((sel + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length);
      } else if (pick) onPick(items[sel]!);
      else if (e.key === 'Escape') onClose(true);
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    f.element.addEventListener('blur', close);
    window.addEventListener('keydown', onKey, true);
    return () => {
      f.element.removeEventListener('blur', close);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [field]);

  // above the field when it fits, else the roomier side, height capped to that side (placeList)
  useLayoutEffect(() => {
    const f = field.current;
    if (!items || !f || !menu.current) return;
    latest.current.fit?.(menu.current, f.element);
    setPos(placeListFor(menu.current, f.element));
  }, [items, field]);
  // the selected option scrolls into view inside the list only: scrollIntoView would scroll the document too
  useLayoutEffect(() => {
    if (menu.current) revealSelected(menu.current);
  }, [sel, items, pos]);

  if (!items) return null;
  return (
    <div
      ref={menu}
      role="listbox"
      aria-label={p.label}
      className={`fixed z-20 max-h-[min(20rem,40vh)] overflow-y-auto rounded-[10px] border border-border bg-popover p-1 shadow-[0_10px_32px_color-mix(in_oklch,var(--shade)_50%,transparent)] ${p.className}`}
      style={{ left: pos?.left ?? 0, top: pos?.top ?? 0, visibility: pos ? 'visible' : 'hidden' }}
    >
      {items.length === 0 && p.empty}
      {items.map((it, k) => (
        <div
          key={p.keyOf(it)}
          role="option"
          aria-selected={k === sel}
          onMouseDown={(e) => e.preventDefault() /* keep focus in the field */}
          onClick={() => { field.current?.focus(); p.onPick(it); }}
          className={`cursor-pointer rounded-md px-2 py-1 text-[0.78125rem] text-foreground ${k === sel ? 'bg-primary/15' : 'hover:bg-accent'} ${p.rowClass}`}
        >
          {p.row(it)}
        </div>
      ))}
    </div>
  );
}
