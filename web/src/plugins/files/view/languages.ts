import { LanguageDescription, type LanguageSupport } from '@codemirror/language';
import { languages } from '@codemirror/language-data';
import { tagHighlighter, tags as t } from '@lezer/highlight';

export const HIGHLIGHT_MAX = 200_000; // a 1-2 MB file parsed on every keystroke freezes the tab

/** Apps Script is JavaScript by another extension. */
const ALIASES: Record<string, string> = { gs: 'x.js' };

/** The language of a file by its name, loaded on demand; null: none known (plain text). */
export function languageFor(path: string): Promise<LanguageSupport | null> {
  const name = path.split('/').pop() ?? path;
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  const desc = LanguageDescription.matchFilename(languages, (ext && ALIASES[ext]) || name);
  return desc ? desc.load() : Promise.resolve(null);
}

/** Tokens carry highlight.js's classes, so the theme's `hljs.css` colours a file as it colours a reply's code block. */
export const hljsClasses = tagHighlighter([
  { tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.operatorKeyword, t.definitionKeyword, t.modifier, t.self], class: 'hljs-keyword' },
  { tag: [t.string, t.special(t.string), t.character], class: 'hljs-string' },
  { tag: t.regexp, class: 'hljs-regexp' },
  { tag: [t.comment, t.lineComment, t.blockComment], class: 'hljs-comment' },
  { tag: t.docComment, class: 'hljs-doctag' },
  { tag: [t.number, t.integer, t.float], class: 'hljs-number' },
  { tag: [t.bool, t.null, t.atom], class: 'hljs-literal' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.function(t.variableName))], class: 'hljs-title' },
  { tag: [t.className, t.typeName, t.namespace], class: 'hljs-type' },
  { tag: [t.standard(t.variableName), t.standard(t.name)], class: 'hljs-built_in' },
  { tag: [t.propertyName, t.definition(t.propertyName)], class: 'hljs-property' },
  { tag: t.attributeName, class: 'hljs-attr' },
  { tag: t.attributeValue, class: 'hljs-string' },
  { tag: [t.tagName, t.angleBracket], class: 'hljs-name' },
  { tag: [t.meta, t.processingInstruction, t.annotation], class: 'hljs-meta' },
  { tag: [t.operator, t.derefOperator, t.arithmeticOperator, t.logicOperator, t.compareOperator], class: 'hljs-operator' },
  { tag: t.heading, class: 'hljs-section' },
  { tag: t.emphasis, class: 'hljs-emphasis' },
  { tag: t.strong, class: 'hljs-strong' },
  { tag: [t.link, t.url], class: 'hljs-link' },
  { tag: t.inserted, class: 'hljs-addition' },
  { tag: t.deleted, class: 'hljs-deletion' },
]);
