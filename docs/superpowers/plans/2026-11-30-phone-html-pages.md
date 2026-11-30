# HTML pages on the phone Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The phone opens a project `.html` file as the page and takes comments on it with the desktop's own anchors; a
picture on a page is marked up with the image tools on both sides (issue 754).

**Architecture:** Protocol 43 adds `MediaAnchor.page`. The web's page code (cleaning, element/area anchors, text
anchors) is bundled by `npm run mobile:assets` into `mobile/app/assets/page/page.js` and evaluated in the phone's WebView,
which reports taps to a Flutter `PageScreen` over a JavaScript channel. The desktop's Mark mode opens a page picture's
image tab in markup, carrying the page context.

**Tech Stack:** TypeScript (shared, web React/Redux, vitest jsdom), esbuild, Flutter (`webview_flutter`), Dart codegen
(`npm run gen:protocol`).

**Spec:** `docs/superpowers/specs/2026-11-30-phone-html-pages-design.md`

## Global Constraints

- Branch `gh-754-html` in `.worktrees/gh-754-html`; commit subjects `gh-754: ...`; trailer
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. No force-push, no `git stash`, files to `~/.Trash` (never `rm`).
- `PROTOCOL` 42 → 43; feature `pageMedia: 43`. After any `shared/` change run `npm run gen:protocol` (CI fails on stale output).
- Every user-visible string in all six languages (`web/src/core/i18n/*.ts`, `mobile/app/lib/l10n/*.arb`); a real translation each.
- Page scripts never run on either side. The only script in the phone WebView is the bundle.
- The phone lays the page out at the device width (`width=device-width` viewport when the page has none), pinch zoom on.
- Phone page comments and page-picture markup only when `connection.has(Feature.pageMedia)`; viewing works on any host.
- Tests: `rtk test npm test -- <files>` for web/shared/scripts, `npx tsc -b`, `cd mobile/app && rtk test flutter test <files>`,
  `cd mobile/protocol && rtk test dart test`. `dart format --set-exit-if-changed .` in `mobile/` before each commit.
- Only ports 4790–4795 for anything that listens; never touch the user's live servers.
- Public repo: neutral fixtures (`docs/map.html`, `img/shot.png`).

## Review Focus

1. A page whose picture is missing or over the limit: the page still opens, the `<img>` keeps its place (selectors stay
   valid), the picture is not offered for markup. → Task 4 test `a resource left out keeps its element`.
2. A desktop text comment on an `.html` file opened from the phone's Comments pane lands in `PageScreen`, not the
   source view. → Task 6 test `a text comment on a page opens the page`.
3. A tap on a nested `div` with bare text in a card grid targets that `div`, not `body` and not the whole grid. → Task 4
   test `a tap in a card targets the card's text block`.
4. A host at 42: the page opens read-only, no tap menu, no markup, no crash. → Task 6 test `an older host shows the page without comments`.
5. A page picture whose `src` has `?v=2` or a `#frag`, or climbs out with `../`: the image path is the project path
   without query (as `embedPath`), and a path outside the project is not offered. → Task 3 test and Task 4 test
   `a picture's project path`.

---

### Task 1: Protocol 43, `MediaAnchor.page`

**Files:**
- Modify: `shared/src/protocol.ts` (MediaAnchor type ~line 44, `isMediaAnchorShape` ~515, `PROTOCOL` 163)
- Modify: `shared/src/features.ts` (add `pageMedia: 43` with a doc line)
- Modify: `shared/fixtures/protocol.json` (one media anchor with `page`, appended at the end of its list)
- Regenerate: `mobile/protocol/lib/**` via `npm run gen:protocol`
- Test: `shared/src/protocol.test.ts` (or the file that tests `isAnchor`/`parseClientMessage` for media anchors), `mobile/protocol/test/protocol_test.dart`

**Interfaces:**
- Produces: `type MediaPage = { source: FileSource; selector: string; trail: string[] }`;
  `MediaAnchor.page?: MediaPage` (exported from `@nota-bene/shared`); `FEATURES.pageMedia = 43`; Dart `MediaAnchor.page`
  of generated type `MediaPage`.

- [ ] **Step 1: failing tests.** `it('a media anchor may say which page it stands on')`: a comment whose media anchor has
  `page: { source: { kind: 'file', path: 'docs/map.html' }, selector: 'body>:nth-child(3)', trail: ['h2 «Map»', 'img «Town»'] }`
  parses; with `selector: ''`, a trail of 13 entries (`PAGE_LIST_MAX` 12), or `source` not a FileSource it is refused.
- [ ] **Step 2:** run `rtk test npm test -- shared/src/protocol.test.ts` → FAIL (page dropped/unknown).
- [ ] **Step 3:** add the type and validation (reuse `isPageList`, `PAGE_SELECTOR_MAX`; trail must be non-empty);
  `PROTOCOL = 43`; feature entry; fixture; `npm run gen:protocol`.
- [ ] **Step 4:** `rtk test npm test -- shared` and `cd mobile/protocol && rtk test dart test` → PASS (fixture round-trips; no `null` fields in the fixture).
- [ ] **Step 5:** commit `gh-754: a media anchor may name the page its picture stands on (protocol 43)`.

### Task 2: The batch line and page quotes, both sides

**Files:**
- Modify: `web/src/core/i18n/{en,ru,de,es,pt-BR,zh-CN}.ts` (new key `onPage`)
- Modify: `web/src/plugins/comments/compose.ts` (media item tail), `web/src/core/anchors/quote.ts` only if the card line needs it
- Modify: `scripts/protocol/mobileStrings.ts` (`onPage` as a template key; `pageArea`, `pageNear`, `pageElement` reach the phone)
- Modify: `mobile/app/lib/comments/comments.dart` (`composeSend` quote/tail for `PageAnchor` and `MediaAnchor.page`, the
  card quote `anchorQuote`, `pendingOf` accepts `PageAnchor`)
- Test: `web/src/plugins/comments/mobileBatch.test.ts` (fixtures under `mobile/app/test/fixtures/batch/`), `web/src/plugins/comments/compose.test.ts`, `mobile/app/test/comments_test.dart`

**Interfaces:**
- Consumes: Task 1 `MediaAnchor.page`.
- Produces: i18n `onPage: (path: string, trail: string) => string`, en text `` `   on the page ${path}: ${trail}` ``
  (three-space indent like `filesLine`); written right after the shape quote lines, before `imgRefMedia`/`filesLine`.
  Dart: `List<String> pageLines(PageAnchor a, String lang)` and `String pageQuote(PageAnchor a, String lang)` matching `quote.ts`.

- [ ] **Step 1: failing tests.** In `mobileBatch.test.ts` add comments `pageEl` (element `PageAnchor` on `docs/map.html`,
  trail `['h2 «Map»', 'svg#map «Town»', 'g.node «Market»']`), `pageArea` (with `box` and `near`) and `pageImage` (media
  anchor on `img/shot.png` with `page`); regenerate fixtures with `UPDATE_FIXTURES=1`. In `compose.test.ts`:
  `it('a picture marked on a page says which page and where')` expects the `on the page docs/map.html: h2 «Map» › img «Town»` line.
  In `comments_test.dart` the existing fixture comparison covers the three new comments.
- [ ] **Step 2:** run both → FAIL.
- [ ] **Step 3:** implement desktop line, mobile strings, Dart port; `npm run gen:protocol`.
- [ ] **Step 4:** `rtk test npm test -- web/src/plugins/comments` and `cd mobile/app && rtk test flutter test test/comments_test.dart` → PASS.
- [ ] **Step 5:** commit `gh-754: the batch names a marked picture's page; the phone writes page comments`.

### Task 3: Desktop, a page picture opens in markup

**Files:**
- Create: `web/src/plugins/page/clean.ts` (the `@/sdk`-free half of `prep.ts`)
- Modify: `web/src/plugins/page/prep.ts` (uses `cleanPage`; marks pointed `<img>`s with `data-nb-file="<project path>"`)
- Modify: `web/src/plugins/page/HtmlBody.tsx` (Mark-mode click on `img[data-nb-file]` of an image kind → `markPageImage`)
- Modify: `web/src/core/sdk/registry.ts` (`MediaService.markPageImage`), `web/src/plugins/media/plugin.ts`,
  `web/src/plugins/media/markup/slice.ts` (draft field `page?: MediaPage`), `web/src/plugins/media/useMediaMarkup.ts` (anchor gets `page`)
- Modify: the page's highlight of comments so a media comment whose `page.source.path` is this page outlines its `<img>` (resolved by `page.selector`/`trail` as `resolvePage` does)
- Test: `web/src/plugins/page/prep.test.ts`, a new `web/src/plugins/page/HtmlBody.markImage.test.tsx`, `web/src/plugins/media/useMediaMarkup.test.tsx`

**Interfaces:**
- Produces: `cleanPage(html: string): { doc: Document; scripts: boolean }` (scripts, handlers, `javascript:` links,
  `<base>`, `meta[http-equiv]` removed; CSP meta prepended); `projectPathOf(src: string, baseDir: string | undefined): string | null`
  (relative src → project path, query/fragment stripped, `null` when it climbs out of the project) in `clean.ts`;
  `MediaService.markPageImage(d: AppDispatch, path: string, page: MediaPage): void` (opens the file tab, turns its markup on, stores `page` in the draft).

- [ ] **Step 1: failing tests.** `prep.test.ts`: `it('a picture keeps its project path')` — `<img src="shot.png?v=2">` in
  `docs/map.html` gets `data-nb-file="docs/shot.png"`; `<img src="../../x.png">` gets none. `HtmlBody.markImage.test.tsx`:
  `it('in Mark mode a click on a project picture opens it in markup with the page')` — the file tab `img/shot.png` is
  active, its draft is on and holds `page.source.path === 'docs/map.html'`; `it('a picture from the web is an element comment')`.
  `useMediaMarkup.test.tsx`: `it('a drawing on a page picture carries the page')`.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3:** implement. Leaving markup or closing the tab clears the draft's `page` (as the draft resets today).
- [ ] **Step 4:** `rtk test npm test -- web/src/plugins/page web/src/plugins/media` and `npx tsc -b` → PASS.
- [ ] **Step 5:** commit `gh-754: on the desktop a page's picture is marked up as an image`.

### Task 4: The phone's page bundle

**Files:**
- Create: `scripts/mobile-page.ts` (the bundle entry; may import `web/src/plugins/page/{clean,anchor}.ts`,
  `web/src/core/anchors/{text,resolve}.ts`, never `@/sdk`), `scripts/mobile-page.test.ts` (`// @vitest-environment jsdom`)
- Modify: `scripts/mobile-assets.mjs` (esbuild `scripts/mobile-page.ts` → `mobile/app/assets/page/page.js`, iife, minified),
  `mobile/app/.gitignore` (`assets/page/page.js`), `mobile/app/pubspec.yaml` (`assets/page/`)

**Interfaces:**
- Consumes: Task 3 `cleanPage`, `projectPathOf`; `anchor.ts` (`pickTarget`, `elementAnchor`, `areaAnchor`, `nearOf`,
  `toUserBox`, `areaRect`, `resolvePage`, `trailOf`, `selectorOf`); `text.ts` (`textOf`, `rangeForAnchor`).
- Produces `window.nbPage`:
  - `resources(html: string, baseDir: string): string[]` — project paths of pointed images, posters, SVG `image`/`use`, stylesheets.
  - `build(html: string, baseDir: string, inline: Record<string, string>): string` — the cleaned document as a string:
    relative resources replaced by `inline[path]` (`data:` URL) or their attribute removed when absent; a
    `<meta name="viewport" content="width=device-width, initial-scale=1">` when the page has none; images keep `data-nb-file`.
  - `attach(source: FileSource, canComment: boolean): void` after load; posts to channel `NbPage` JSON messages:
    `{t:'tap', anchor: PageAnchor, quote: string, rect}`, `{t:'image', path: string, page: MediaPage, rect}`,
    `{t:'area', anchor: PageAnchor, rect}`, `{t:'mark', id: string}`, `{t:'link', path?: string, url?: string}`.
    `rect` is `{x,y,w,h}` in WebView logical pixels.
  - `marks(list: {id: string; anchor: Anchor; n: number; sent: boolean}[]): void` — outlines page anchors, media anchors
    by `page`, text anchors by `rangeForAnchor(document.body, a)`; returns via `{t:'stale', ids}` those that do not resolve.
  - `target(el: Element | null): void` — outlines the current tap target (null clears).
  - `phoneTarget(el: Element): Element | null` (exported for tests): in an SVG `pickTarget`; else the nearest element
    (itself included) that is `p, h1–h6, li, blockquote, td, th, figure, figcaption, pre, dt, dd` or has a non-blank text
    node child; never `body`/`html`.
- Gestures inside the bundle: a tap (no move > 8 px, < 500 ms) on a link posts `link`; on `img[data-nb-file]` of an
  image extension (png, jpg, jpeg, gif, webp, bmp) posts `image`; else `tap` with `phoneTarget`. A long press (500 ms)
  inside an SVG then a drag posts `area` on release (`preventDefault` from the long press on, so the page does not scroll).
  With `canComment` false only `link` is posted.

- [ ] **Step 1: failing tests** in `scripts/mobile-page.test.ts`: `it('a tap in a card targets the card's text block')`
  (`<div class=grid><div class=card><b>Mill</b> grinds</div></div>` → the `.card`); `it('an inline element climbs to its paragraph')`;
  `it('body is never a target')`; `it('a resource left out keeps its element')` (`build` with an empty `inline` keeps
  `<img>` at the same `selectorOf`); `it('a picture's project path')` (`resources` returns `docs/shot.png` for
  `shot.png?v=2`, nothing for `../../x.png` or `https://…`); `it('a desktop text anchor is outlined on the page')`
  (`marks` with a `TextAnchor` made by `makeAnchor` over `textOf(body)` resolves; one that no longer fits is in `stale`);
  `it('scripts never survive build')`.
- [ ] **Step 2:** run `rtk test npm test -- scripts/mobile-page.test.ts` → FAIL.
- [ ] **Step 3:** implement; `npm run mobile:assets` produces `mobile/app/assets/page/page.js`.
- [ ] **Step 4:** tests PASS; `npx tsc -b` PASS; `node -e` check the file exists and is under 200 KB.
- [ ] **Step 5:** commit `gh-754: the phone's page bundle, built from the desktop's page code`.

### Task 5: The phone opens a page

**Files:**
- Create: `mobile/app/lib/files/page_screen.dart`, `mobile/app/lib/files/page_engine.dart`
- Modify: `mobile/app/lib/chat/paths.dart` (`FileKind.html` for `.html`/`.htm`), `mobile/app/lib/chat/files.dart` (`openFile` routes it),
  `mobile/app/lib/l10n/*.arb` (`pageSource`, `pageOpenFailed`)
- Test: `mobile/app/test/page_screen_test.dart`

**Interfaces:**
- Produces: `abstract class PageEngine { Future<List<String>> resources(String html, String baseDir); Future<void> show(String html, String baseDir, Map<String, String> inline, FileSource source, bool canComment); Future<void> marks(List<Map<String, Object?>> list); Future<void> target(bool clear); Stream<Map<String, Object?>> get events; Widget get view; void dispose(); }`;
  `WebViewPageEngine` (loads `assets/page/page.js` source once, evaluates it with `runJavaScript` in an empty document for
  `resources`/`build`, then `loadHtmlString(built)` and evaluates it again after `onPageFinished` before `attach`;
  `JavaScriptChannel('NbPage')`; navigation requests other than the initial load are prevented);
  `PageScreen({required WindowTab tab, required String path, PageEngine Function()? engine})`.
- Behaviour: the file read through `tab.repository.get('/file?path=…')` (status mapping and the 2 MB `fileMaxBytes` as in
  `FileScreen`); each resource read the same way, kept when ≤ `imageMaxBytes` and status 200, encoded as
  `data:<mime by extension>;base64,…`; at most 4 reads at a time. App bar: the file name, an action **Source** opening
  `TextFileScreen`. `link` events: `path` → `openFile`, `url` → `launchUrl` external.

- [ ] **Step 1: failing tests** with a fake `PageEngine`: `it opens an .html file as the page` (`openFile` on
  `docs/map.html` shows `PageScreen`), `the page's pictures are read from beside it and inlined`, `a missing picture is
  left out`, `Source shows the text`, `a link to a project file opens it`, `a page over 2 MB says too large`.
- [ ] **Step 2:** `cd mobile/app && rtk test flutter test test/page_screen_test.dart` → FAIL.
- [ ] **Step 3:** implement; strings in all six `.arb`; `flutter gen-l10n` if the project runs it explicitly.
- [ ] **Step 4:** PASS; `dart format --set-exit-if-changed .`; `flutter analyze` clean.
- [ ] **Step 5:** commit `gh-754: the phone opens an HTML file as the page`.

### Task 6: The phone comments on a page

**Files:**
- Modify: `mobile/app/lib/files/page_screen.dart`, `mobile/app/lib/files/image_screen.dart` (`ImageScreen(page:)`,
  `saveMediaComment(page:)` sets `MediaAnchor.page`), `mobile/app/lib/chat/paragraph.dart` (extract the label bubble and
  the Comment/Copy bar into a public `TargetMenu` used by both), `mobile/app/lib/comments/comments.dart`
  (`forPage(String path)`: page anchors on it, text anchors on it, media anchors whose `page.source.path` is it),
  `mobile/app/lib/comments/comments_pane.dart` (a `PageAnchor`, a `TextAnchor` on an `.html` file, a `MediaAnchor` with
  `page` open `PageScreen`… the media one opens its image as today), `mobile/app/lib/l10n/*.arb` if new strings
- Test: `mobile/app/test/page_screen_test.dart`, `mobile/app/test/comments_test.dart`, `mobile/app/test/image_screen_test.dart`, the paragraph tests that exist

**Interfaces:**
- Consumes: Task 4 events/`marks`/`target`; Task 5 `PageEngine`, `PageScreen`; Task 2 `pageQuote`.
- Produces: `TargetMenu({required Rect target, required void Function(QuickLabelId) onLabel, required VoidCallback onComment, required VoidCallback onCopy, Set<QuickLabelId> active})`.
- Behaviour: `tap` → engine `target` outline + `TargetMenu`; a label makes a pending comment with that label (the same
  label again on the same element takes it back, as in a reply); **Comment** opens `showCommentSheet(quote: pageQuote(anchor))`;
  **Copy** copies `quote`. `image` → `ImageScreen(tab, path, page:)`. `area` → comment sheet directly. `mark` → the edit
  sheet for that comment (sent ones read-only, as `FileScreen._edit`). `marks` sent on open and whenever `tab.comments` changes;
  `stale` ids show "fragment changed" on their cards (the existing stale mechanism). Host without `Feature.pageMedia`:
  `attach(canComment: false)`, no menu.

- [ ] **Step 1: failing tests:** `a tap on a block offers labels and Comment`, `a label makes a page comment`
  (anchor equals the event's `PageAnchor`), `a picture opens its markup and the comment names the page`, `an area
  opens the comment sheet`, `a tap on a comment's outline opens it`, `a text comment on a page opens the page`
  (Comments pane), `an older host shows the page without comments`, `a page comment is sent with the batch`
  (`pendingOf` includes it); existing paragraph tests still pass with `TargetMenu`.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3:** implement.
- [ ] **Step 4:** `cd mobile/app && rtk test flutter test` (whole app suite: the paragraph refactor touches the chat) → PASS; `dart format`; `flutter analyze`.
- [ ] **Step 5:** commit `gh-754: the phone comments on a page and marks up its pictures`.

### Task 7: Docs and a real-device check

**Files:**
- Modify: `docs/guide.md` (HTML section: a picture in Mark mode; the phone section: pages open as pages, how to comment;
  remove "Comments on HTML pages and desktop-attached images stay on the desktop" → only desktop-attached images stay),
  `CHANGELOG.md` (one line under Unreleased), `CHANNEL.md` only if it lists anchor kinds.

- [ ] **Step 1:** edit docs.
- [ ] **Step 2:** full checks: `rtk test npm test`, `npx tsc -b`, `npm run build -w web`, `cd mobile/app && rtk test flutter test`, `cd mobile/protocol && rtk test dart test`.
- [ ] **Step 3:** commit `gh-754: guide and changelog`; push; PR "gh-754: …" with `Closes #754` and the Claude Code footer.
- [ ] **Step 4:** build the APK from the branch (`gh workflow run mobile.yml --ref gh-754-html`), install with `adb install -r`, and ask the user to check on the phone (a restart of their server is needed for protocol 43). Do not merge without «сливай».
