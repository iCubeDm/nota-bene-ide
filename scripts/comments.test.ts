// Comments say only what the code cannot (AGENTS.md): an issue or PR, a protocol number or a requirement id goes in the
// commit and the changelog, so no comment in a tracked source file names one.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

const REPO = path.resolve(import.meta.dirname, '..');
// comments and string literals: a string is matched whole, so a `//` or a label inside one is never a comment
const LEXEMES = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|'''[\s\S]*?'''|"""[\s\S]*?"""|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\[\s\S]|[^`\\])*`/g;
// `#12` (not `#fff`, `&#12;` or a URL's `/#12`), `issue 12`, `gh-12`, `epic 12`, `PR 12`, `protocol 41`, `M4-07`, `R-M7-4`
const LABEL = /(?<![\w&/])#\d+\b|\b(?:[Ii]ssues?|gh|[Ee]pics?|PRs?|[Pp]rotocols?)[ -]#?\d+|\bM\d+-\d+\b/;

// "<file>:<line>: <text>" for each comment line of `text` that names a label
function labels(file: string, text: string): string[] {
  const out: string[] = [];
  let line = 1, at = 0;
  for (const m of text.matchAll(LEXEMES)) {
    line += text.slice(at, m.index).split('\n').length - 1;
    at = m.index;
    if (m[0][0] === '/') m[0].split('\n').forEach((l, i) => LABEL.test(l) && out.push(`${file}:${line + i}: ${l.trim()}`));
  }
  return out;
}

it('no comment in the tree names an issue, a protocol number or a requirement id', () => {
  const files = execFileSync('git', ['ls-files', '-z', '--', '*.ts', '*.tsx', '*.mjs', '*.js', '*.dart', '*.go', '*.kt', ':!*.g.dart'], { cwd: REPO, encoding: 'utf8' });
  expect(files.split('\0').filter(Boolean).flatMap((f) => labels(f, fs.readFileSync(path.join(REPO, f), 'utf8')))).toEqual([]);
});

it('finds labels in comments only, and lets external facts be', () => {
  const text = [
    "#!/usr/bin/env node",
    "const s = '// issue 5', t = `#12 ${s}`; // since #305",
    "it('keeps gh-9 in a title', () => {}); /* epic 7, then",
    " * PR 9 and protocol 41+ */",
    "/// R-M7-4 and M4-07",
    "// `#fff`, `#0af3`, &#123;, https://example.test/#12, docs/guide.md#releasing, UTF-8, SHA-256, pr-6, protocol: 2",
  ].join('\n');
  expect(labels('a.ts', text)).toEqual(['a.ts:2: // since #305', 'a.ts:3: /* epic 7, then', 'a.ts:4: * PR 9 and protocol 41+ */', 'a.ts:5: /// R-M7-4 and M4-07']);
});
