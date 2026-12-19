import { ensureSyntaxTree } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';

/**
 * `state` with its syntax tree parsed to the end. A new state parses for at most 20 ms of wall time, so on a busy machine its
 * tree stops short of the doc; the editor parses the rest later, a test that reads the tree at once does not.
 */
export function parsed(state: EditorState): EditorState {
  ensureSyntaxTree(state, state.doc.length, Infinity);
  return state.update({}).state;
}
