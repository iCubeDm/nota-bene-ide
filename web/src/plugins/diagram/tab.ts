import { sha1 } from './sha1.ts';

export type DiagramLang = 'mermaid' | 'svg';
/** One rendered diagram (M7-01, R-M7-12): it holds its source, so it survives a reload and needs no file. */
export type DiagramTab = { id: `diagram:${string}`; kind: 'diagram'; source: string; lang: DiagramLang; title: string };
/** What opens a diagram tab and what is saved of it: its source and language (the id and title are made from them). */
type Saved = { source: string; lang: DiagramLang };

/** The title of a diagram tab: the first line of its source, up to 40 characters. */
const TITLE_MAX = 40;
/** Same source, same id, so the same diagram opened twice reuses its tab. */
export const diagramTabId = (source: string) => `diagram:${sha1(source).slice(0, 8)}` as const;
export const diagramTabOf = ({ source, lang }: Saved): DiagramTab => ({
  id: diagramTabId(source),
  kind: 'diagram',
  source,
  lang,
  title: (source.split('\n').find((l) => l.trim()) ?? '').trim().slice(0, TITLE_MAX),
});
export const loadDiagramTab = (saved: unknown): DiagramTab | null => {
  const o = saved as Saved;
  return !!o && typeof o.source === 'string' && (o.lang === 'mermaid' || o.lang === 'svg') ? diagramTabOf(o) : null;
};
