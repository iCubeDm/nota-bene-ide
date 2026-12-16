# One editor to read, edit and comment a file — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A text file opens in CodeMirror 6 for reading, editing and comments at once; ✎ and the textarea go (issue #778).

**Architecture:** A `CodeEditor` component in the files plugin replaces the `<pre>` view and `FileEditor`. Comments keep
their anchors and their layer: a **text model** seam in `core/anchors` lets a text root (the file pane) answer from the
editor's document instead of its DOM (CodeMirror renders only the lines in view). Unsaved text lives in the existing
`nb.edit.<path>` drafts, now a small module both the editor and the comments' send read.

**Tech Stack:** React, Redux Toolkit, CodeMirror 6 (`@codemirror/*` pinned exact in `web/package.json`), Vitest + jsdom,
Playwright (Chromium).

**Spec:** `docs/superpowers/specs/2026-12-15-file-editor-design.md`

## Global Constraints

- A feature imports only `@/sdk` (and `@/sdk/ui`); `scripts/boundaries.test.ts` enforces it. The seam lives in `web/src/core/anchors/` and is exported from `web/src/core/sdk/index.ts`.
- Every new string in all six `LANGS` (`web/src/core/i18n/{en,ru,de,es,pt-BR,zh-CN}.ts`); a control with a shortcut names it in its tooltip (`withKey`/`withKeys`).
- No protocol change; `TextAnchor` and `anchors/quote.ts` unchanged.
- New dependencies pinned exact like the others: `@codemirror/search`, `@codemirror/language-data`, `@lezer/highlight`.
- Colours: the editor's tokens carry highlight.js classes (`hljs-keyword`, …) inside an `.hljs` box, so `web/src/core/components/markdown/hljs.css` themes them; no new palette.
- `.gs` highlights as JavaScript. Over `HIGHLIGHT_MAX` (200 000 chars) no language, and the bar keeps its "no highlighting" note.
- Tests on ports 4790–4795 only; run suites as `rtk test <cmd>`.

## Review Focus

1. Typing inside a commented fragment: the highlight follows while the quote still resolves (fuzzy), else the comment is simply not drawn; nothing throws. → Task 3 test "typing inside a commented fragment".
2. A CRLF file: a comment made in today's `<pre>` view (raw text with `\r\n`) resolves to the same text in the editor (doc holds `\n`). → Task 2 test "CRLF".
3. A file of `HIGHLIGHT_MAX` chars: the collapsed text is built once per document version, not per comment per paint. → Task 2 test "cached per version".
4. An agent writes the file while its tab is hidden, with and without unsaved text: on activation the editor shows the disk text, or the choice. → Task 4 test "hidden tab".
5. A selection whose end is scrolled out of view: the comment covers the whole selection (offsets come from the editor state, not the DOM). → Task 3 test "selection beyond the view".

---

### Task 1: The editor component

**Files:**
- Modify: `web/package.json` (+ lockfile via `npm install`)
- Create: `web/src/plugins/files/view/CodeEditor.tsx`, `web/src/plugins/files/view/languages.ts`
- Test: `web/src/plugins/files/view/CodeEditor.test.tsx`

**Interfaces:**
- Produces: `CodeEditor(props: { path: string; doc: string; readOnly: boolean; wrap: boolean; onChange(text: string): void; onSave(): void; onView?(view: EditorView | null): void }): JSX.Element` — `doc` replaces the document when it differs from the editor's (keeping selection/scroll where they still exist); `onView` hands out the live view for Task 3/4.
- Produces: `languageFor(path: string): Promise<LanguageSupport | null>` in `languages.ts` (`.gs` → JavaScript; `LanguageDescription.matchFilename` from `@codemirror/language-data` otherwise).

- [ ] **Step 1: Install** `npm install -w web --save-exact @codemirror/search @codemirror/language-data @lezer/highlight`. Expected: three pinned entries in `web/package.json`.
- [ ] **Step 2: Write the failing tests** in `CodeEditor.test.tsx`:
  - `renders the document with line numbers` — doc `'a\nb\nc'`: `.cm-lineNumbers` has `1`,`2`,`3`; `.cm-content` text is `abc` by lines.
  - `highlights .gs as JavaScript with highlight.js classes` — doc `'function f() { return 1 }'`, path `Code.gs`: `await waitFor` a `.hljs-keyword` with text `function` inside `.hljs`.
  - `no language over HIGHLIGHT_MAX` — a doc of `HIGHLIGHT_MAX + 1` chars: no `.hljs-keyword`.
  - `read-only takes no input; editable reports changes` — dispatch an insert via the view from `onView`: readOnly → `onChange` not called and `contenteditable="false"`; editable → `onChange('xa\nb')`.
  - `Alt/⌘+S saves` — keydown `KeyS` with `metaKey` on `.cm-content` → `onSave` once.
  - `wrap toggles line wrapping` — rerender `wrap` false→true: `.cm-lineWrapping` appears.
  - `a new doc replaces the text and keeps the cursor` — cursor at 2, rerender with `doc` prefixed by `'x'`: text updated, `onChange` not called.
- [ ] **Step 3: Run** `rtk test npx vitest run web/src/plugins/files/view/CodeEditor.test.tsx`. Expected: FAIL, module not found.
- [ ] **Step 4: Implement** `CodeEditor` and `languages.ts`. Extensions: `lineNumbers`, `highlightActiveLineGutter`, `foldGutter`, `bracketMatching`, `history`, `drawSelection`, `EditorState.allowMultipleSelections`, `rectangularSelection`, `highlightSelectionMatches`, keymaps (`defaultKeymap`, `historyKeymap`, `searchKeymap`, `foldKeymap`, `indentWithTab`, go-to-line `Mod-Alt-g` from search), `syntaxHighlighting(tagHighlighter([...tags → 'hljs-*']))`, compartments for language, wrap and read-only (`EditorState.readOnly` + `EditorView.editable`). The host div has class `hljs nb-code`, font as today's `<pre>`. Save key: `Alt-s` and `Mod-s`, preventDefault.
- [ ] **Step 5: Run** the same command. Expected: PASS.
- [ ] **Step 6: Commit** `gh-778: a CodeMirror editor component for files`.

### Task 2: The text model seam

**Files:**
- Create: `web/src/core/anchors/model.ts`
- Modify: `web/src/core/anchors/text.ts`, `web/src/core/sdk/index.ts`
- Test: `web/src/core/anchors/model.test.ts`

**Interfaces:**
- Produces (exported from `@/sdk`):
  - `interface TextModel { raw(): string; version(): number; rangeOf(from: number, to: number): Range | null; selection(): { from: number; to: number } | null; reveal(from: number, to: number): void; subscribe(fn: () => void): () => void }` — positions are document (raw) positions; `rangeOf` returns null for text not in view.
  - `registerTextModel(root: Element, m: TextModel): () => void`; `textModelOf(root: Element): TextModel | undefined`.
  - `collapse(raw: string): string` in `text.ts`: the same whitespace rule as `build` (pinned against it).
  - `textOf(root)` / `rangeForAnchor(root, anchor)` answer from the model when `root` has one (collapsed text; range via `rawIndexOf` → `rangeOf`).
  - `anchorResolves(root: Element, anchor: Anchor): boolean` — resolves against the text whether or not it is in view.
  - `selectionAnchorOffsets(root: Element): { start: number; end: number } | null` — the model's selection in collapsed offsets.
  - `revealAnchor(root: Element, anchor: Anchor): boolean` — scrolls the model to the resolved text; false when it does not resolve.
- [ ] **Step 1: Write the failing tests** (a fake model over a string):
  - `collapse matches the DOM model` — for several strings (runs of spaces, tabs, `\r\n`, leading/trailing space) `collapse(s) === textOf(<pre>s</pre>)`.
  - `CRLF: an anchor made on the pre's text resolves on the \n document` — anchor from `makeAnchor(src, textOf(pre with 'a\r\n  b\r\nc'), …)` on `b`; model raw `'a\n  b\nc'`: `rangeForAnchor` calls `rangeOf(4, 5)`.
  - `text and range come from the model` — `textOf(root)` is `collapse(raw)`; out of view `rangeOf` null → `rangeForAnchor` null but `anchorResolves` true.
  - `cached per version` — `raw()` called once across 100 `textOf` calls at one `version()`; again after it moves.
  - `selection offsets` — model selection `{from: 4, to: 5}` on `'a\n  b\nc'` → `{start: 2, end: 3}`.
  - `unregister restores the DOM path`.
- [ ] **Step 2: Run** `rtk test npx vitest run web/src/core/anchors`. Expected: FAIL.
- [ ] **Step 3: Implement** `model.ts` (a `WeakMap<Element, TextModel>` and a per-root `{version, collapsed}` cache) and the model branches in `text.ts`.
- [ ] **Step 4: Run** the same. Expected: PASS, existing `text.test.ts` unchanged and green.
- [ ] **Step 5: Commit** `gh-778: a text root can answer anchors from an editor's document`.

### Task 3: Comments through the seam

**Files:**
- Modify: `web/src/plugins/comments/SelectionButton.tsx`, `HighlightLayer.tsx`, `card/useCommentSource.ts`, `web/src/plugins/files/FileView.tsx` (jump), i18n (Comment tooltip names Alt+M)
- Test: `web/src/plugins/comments/SelectionButton.test.tsx`, `HighlightLayer.test.tsx`, `card/*` tests as touched

**Interfaces:**
- Consumes: Task 2's `textModelOf`, `selectionAnchorOffsets`, `anchorResolves`, `revealAnchor`, `rangeForAnchor`.
- [ ] **Step 1: Write the failing tests** (a root with a fake `TextModel` registered):
  - `selection beyond the view` — model selection covers raw 0..40 while `rangeOf` returns a range only for 0..10: the comment's anchor quote is the collapsed 0..40.
  - `Alt+M comments on the selection, anywhere` — with a selection (DOM or model) Alt+M (`code: 'KeyM'`, `altKey`) calls `onComment` with it; in an editable target, a printable key does not.
  - `highlights repaint when the model changes` — subscribe fired → layer repaints from fresh `rangeOf` (no cached range reused for a model root).
  - `typing inside a commented fragment` — raw changes so the quote no longer matches exactly: drawn via fuzzy resolve or not drawn; no throw.
  - `orphan is judged on the whole text` — model with the quote out of view: card not orphan; quote gone from `raw`: orphan.
  - `jump reveals then flashes` — `FileView` jump on a model root calls `reveal` with the resolved raw range, then flashes once `rangeOf` returns a range.
- [ ] **Step 2: Run** `rtk test npx vitest run web/src/plugins/comments web/src/plugins/files/FileView.jump.test.tsx`. Expected: new tests FAIL.
- [ ] **Step 3: Implement**: `readSelection` asks `selectionAnchorOffsets(root)` first when the pane root has a model (rect from `rangeOf` of the visible part); Alt+M in the capture `onKey`; `rangeOf` in `HighlightLayer` skips the cache for model roots and the effect subscribes to the model of its pane's root; orphan checks use `anchorResolves`; jumps use `revealAnchor` and flash on the next frame.
- [ ] **Step 4: Run** the same. Expected: PASS.
- [ ] **Step 5: Commit** `gh-778: comments read an editor's document for anchors, highlights and jumps`.

### Task 4: The file tab is the editor

**Files:**
- Create: `web/src/plugins/files/view/drafts.ts`, `web/src/plugins/files/view/EditorBody.tsx`
- Modify: `web/src/plugins/files/FileView.tsx`, `view/TextBody.tsx`; delete `view/FileEditor.tsx`, `view/CodeText.tsx` (keep `HIGHLIGHT_MAX` in `languages.ts`); i18n
- Test: `web/src/plugins/files/FileView.edit.test.tsx` (rewritten), `FileView.test.tsx` (adapted)

**Interfaces:**
- Consumes: Task 1's `CodeEditor`, Task 2's `registerTextModel`.
- Produces `drafts.ts`: `type Draft = { text: string; base: string | null }`; `readDraft(path)`, `writeDraft(path, d: Draft | null)`, `hasDraft(path)`, `draftPaths(): string[]` (every `nb.edit.*`), `saveDraft(path, overwrite: boolean): Promise<'ok' | 'conflict' | string>` (POST `routes.edit()`, clears the draft on ok), `subscribeDrafts(fn): () => void`.
- [ ] **Step 1: Write the failing tests** in `FileView.edit.test.tsx`:
  - `a text file opens in the editor, editable on this checkout` — `.cm-content[contenteditable="true"]`, no ✎ button.
  - `another source is read-only` — `src` of a worktree: `contenteditable="false"`, no Save.
  - `typing keeps a draft; ⌘S saves it with its base` — POST body `{ path, text, base }`; draft gone; ● gone.
  - `a draft opens as unsaved text after a reload`.
  - `the agent writes with nothing unsaved: the editor takes it` — turn refresh with new body → doc is the new text, no prompt.
  - `the agent writes over unsaved typing: the choice at once` — bar shows overwrite / take disk without pressing Save; take disk → doc is disk text, draft gone.
  - `hidden tab` — the write lands while inactive; on activation, as the two tests above.
  - `Copy all copies the editor's text, unsaved included`.
- [ ] **Step 2: Run** `rtk test npx vitest run web/src/plugins/files`. Expected: new tests FAIL.
- [ ] **Step 3: Implement**: `EditorBody` renders the pane (`data-pane`, `data-file-path`, `data-file-ref`, `HighlightLayer`) around `CodeEditor`, registers a `TextModel` on the pane (raw = doc, `rangeOf` via `view.domAtPos` for positions inside `view.visibleRanges`, `reveal` via `EditorView.scrollIntoView(from, { y: 'center' })`, version = a counter bumped on doc change), and owns save, draft and conflict (bar as `FileEditor`'s). Editable: text + base from `routes.edit`; read-only: `data.text`. Wrap ↩ / Alt+Z drives `wrap`. ✎, `FileEditor`, `CodeText` go; `TextBody` keeps notes (too large, binary, gone, error).
- [ ] **Step 4: Run** `rtk test npx vitest run web/src/plugins/files web/src/plugins/comments` and `npx tsc -b`. Expected: PASS, no type errors.
- [ ] **Step 5: Commit** `gh-778: a text file's tab is the editor: read, edit, save, conflicts`.

### Task 5: Markdown ‹View | Source› and HTML Source

**Files:**
- Modify: `web/src/plugins/files/plugin.ts` (a `TextFileView` `md`), `view/TextBody.tsx` (markdown moves to the view), i18n (`mdView`, `mdViewTip`)
- Test: `web/src/plugins/files/FileView.test.tsx`

**Interfaces:**
- Consumes: the `TextFileView` registry (`match`, `label`, `tip`, `jump`, `render`).
- [ ] **Step 1: Write the failing tests**:
  - `markdown opens rendered with a View | Source switch; Source is the editor` — `.md` shows `.nb-prose`; clicking Source shows `.cm-editor`, editable.
  - `a markdown comment jumps to the view where it resolves` — a comment whose quote is only in the rendered text opens View; one only in the source opens Source.
  - `in Source a rendered-view comment is not judged orphan`.
  - `an HTML page's Source is the editor`.
- [ ] **Step 2: Run** `rtk test npx vitest run web/src/plugins/files web/src/plugins/page`. Expected: FAIL.
- [ ] **Step 3: Implement**: the `md` view (order 30, `match: kind === 'md'`, `jump: (c) => resolves in the rendered text`) renders today's markdown pane; switching to a `writes` view is disabled while `hasDraft(path)` (tooltip `saveFirst`).
- [ ] **Step 4: Run** the same. Expected: PASS.
- [ ] **Step 5: Commit** `gh-778: markdown has View and Source; an HTML page's Source is the editor`.

### Task 6: A send with comments on unsaved files asks to save

**Files:**
- Modify: `web/src/plugins/comments/send.ts`, `web/src/plugins/files/plugin.ts` (files service: `unsavedOf(paths: string[]): string[]`, `saveAll(paths: string[]): Promise<string | null>` — null on success, else the reason), i18n (`unsavedSendTitle`, `unsavedSendSave`)
- Test: `web/src/plugins/comments/send.test.tsx`

- [ ] **Step 1: Write the failing tests**:
  - `comments on a file with a draft: the send asks first` — `take` returns `'blocked'`; a toast names the file with **Save and send**; nothing is marked sending.
  - `Save and send saves, then sends` — POST edit, then the batch goes with the comment.
  - `a failed save sends nothing and says why` — 409 → toast with the conflict reason, comments still pending.
  - `comments on saved files send at once`.
- [ ] **Step 2: Run** `rtk test npx vitest run web/src/plugins/comments/send.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement** in `commentsPart.take`, before marking: paths of pending file comments of this checkout (`source.ref` absent) with `unsavedOf` → toast with the action (`saveAll` then `sendBatch(false)`) and return `'blocked'`. Check what `'blocked'` does to the composer's draft and keep it.
- [ ] **Step 4: Run** the same. Expected: PASS.
- [ ] **Step 5: Commit** `gh-778: a send with comments on unsaved files saves them first, when asked`.

### Task 7: End to end, guide, changelog

**Files:**
- Create: `e2e/editor.spec.ts`, fixture `e2e/fixtures/project/src/Code.gs`
- Modify: `e2e/files.spec.ts` / `e2e/comments.spec.ts` where they read the old `<pre>` or ✎; `docs/guide.md` (Files section: the editor, keys, comments, Copy all); `CHANGELOG.md` (Unreleased)

- [ ] **Step 1: Write** `e2e/editor.spec.ts` (`@files`): open `src/Code.gs` → line numbers and a highlighted `function`; select a word with the mouse, Comment, write, save comment → highlight drawn over it; type a line above → highlight still over the word; ⌘S → file on disk changed; Alt+M on a keyboard selection opens the popup; agent-side write via the fixture server's file write with nothing unsaved → editor shows it; with unsaved typing → the choice appears.
- [ ] **Step 2: Run** `npm run e2e -- --grep "@files"` after fixing old specs. Expected: all pass.
- [ ] **Step 3:** Guide and CHANGELOG; full `rtk test npm test`, `npx tsc -b`, `npm run build -w web`. Expected: all green.
- [ ] **Step 4: Commit** `gh-778: e2e, guide and changelog for the file editor`.
