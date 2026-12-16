import { diff } from '@codemirror/merge';
import { RangeSetBuilder, StateField, type EditorState, type Extension, type RangeSet, type Text } from '@codemirror/state';
import { gutter, GutterMarker } from '@codemirror/view';

class Mark extends GutterMarker {
  constructor(kind: 'add' | 'mod' | 'del') { super(); this.elementClass = `cm-changed-${kind}`; }
  eq(o: Mark) { return o.elementClass === this.elementClass; }
}
const ADD = new Mark('add'), MOD = new Mark('mod'), DEL = new Mark('del');

/** One character per distinct line (none of them a surrogate), so the character diff is a diff of whole lines. */
function encoder() {
  const ids = new Map<string, string>();
  return (lines: Iterable<string>): string | null => {
    let s = '';
    for (const l of lines) {
      let c = ids.get(l);
      if (c === undefined) {
        const n = ids.size < 0xd800 ? ids.size : ids.size + 0x800;
        if (n > 0xffff) return null; // too many distinct lines to tell apart
        ids.set(l, (c = String.fromCharCode(n)));
      }
      s += c;
    }
    return s;
  };
}

function marksOf(head: readonly string[], doc: Text): RangeSet<Mark> {
  const b = new RangeSetBuilder<Mark>();
  const enc = encoder();
  const a = enc(head), d = enc(doc.iterLines());
  if (a === null || d === null) return b.finish();
  for (const c of diff(a, d)) {
    // lines only removed: marked on the line after them (the last line when they were at the end)
    if (c.fromB === c.toB) { const l = doc.line(Math.min(c.fromB + 1, doc.lines)); b.add(l.from, l.from, DEL); continue; }
    const m = c.fromA === c.toA ? ADD : MOD;
    for (let n = c.fromB + 1; n <= c.toB; n++) { const l = doc.line(n); b.add(l.from, l.from, m); }
  }
  return b.finish();
}

/**
 * The gutter beside the line numbers that marks the lines changed against `head` (the file as of the last commit, issue 778):
 * added, changed, and where lines were removed, line by line as git counts them. It follows the text as it is typed.
 */
export function changedLines(head: string): Extension {
  const lines = head.split('\n');
  const marks = (s: EditorState) => marksOf(lines, s.doc);
  const field = StateField.define<RangeSet<Mark>>({ create: marks, update: (v, tr) => (tr.docChanged ? marks(tr.state) : v) });
  return [field, gutter({ class: 'cm-changeGutter', markers: (v) => v.state.field(field) })];
}
