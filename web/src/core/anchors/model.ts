/**
 * A text root whose text is not all in its DOM (issue 778): a file in CodeMirror renders only the lines in view. The
 * editor registers a model on the root, and the anchor functions of ./text answer from its document instead.
 * Positions are the document's own (raw); ./text maps them to and from the collapsed anchor text.
 */
export interface TextModel {
  /** the whole document */
  raw(): string;
  /** moves whenever the document changes */
  version(): number;
  /** the DOM range of raw `from`..`to`, or null when that text is not in view */
  rangeOf(from: number, to: number): Range | null;
  /** the selection in raw positions; null when nothing is selected */
  selection(): { from: number; to: number } | null;
  /** brings raw `from`..`to` into view */
  reveal(from: number, to: number): void;
  /** the document changed or the view moved: what is drawn over it is drawn again */
  subscribe(fn: () => void): () => void;
}

const models = new WeakMap<Element, TextModel>();

/** Puts `m` on `root` until the returned function takes it off. */
export function registerTextModel(root: Element, m: TextModel): () => void {
  models.set(root, m);
  return () => { if (models.get(root) === m) models.delete(root); };
}

export const textModelOf = (root: Element): TextModel | undefined => models.get(root);
