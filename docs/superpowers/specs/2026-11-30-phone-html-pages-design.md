# HTML pages on the phone, and marking up a page's pictures

## Why

Working from the phone, the user cannot look at an HTML page an agent made: the app shows its source. So agents are
asked to render pages into PNG first, a detour on every review. The phone should open the page as the desktop does and
take comments on it, and a picture on a page (desktop or phone) should be marked up like any image.

## Goals

1. The phone opens a project `.html` file as the page: the desktop's page view (scripts off, project images and
   stylesheets loaded) laid out at the phone's width, so the page's own narrow-screen layout applies; scroll and pinch
   zoom. A page made only for a wide screen may lay out differently than on the desktop (accepted by the user).
2. The phone comments on the page: a tap on a block or a diagram shape, an area of a diagram. These
   comments are the desktop's page comments (same anchors), shown and found on both sides, sent from either. The
   desktop's comments on selected page text show on the phone too.
3. A picture on a page that is a project file is marked up with the image tools (rect, ellipse, arrow, pen), on the
   phone and on the desktop; the agent learns which page and where on it the picture stands.

## Non-goals

- Running a page's scripts anywhere (the desktop's rule stays: the window holds the access key).
- Free text selection on the phone page: the user chose tap-a-block, as in the phone's Markdown view.
- Marking up a picture that is not a project file (`data:`, `http(s):`): it is commented as an element, whole.
- CSS `url()` resources inside stylesheets on the phone (backgrounds, fonts): left out; the page falls back.
- Editing a page from the phone.
- A comment on the page as a whole, on either side (dropped by the user; the message itself says that).

## Anti-goals

- A phone page whose anchors differ from the desktop's: a phone comment the desktop cannot find (or the reverse) is a
  failure even if each side works alone.
- A second implementation of the page anchor logic in Dart.

## Approaches

1. **The desktop's page code in the phone's WebView (chosen).** The app shows the page in a WebView and loads, beside
   it, a bundle of the web's own page code (`web/src/plugins/page/anchor.ts`, the cleaning of `prep.ts`), built by
   `npm run mobile:assets` as mermaid already is. Anchors are computed by the same code on both sides.
2. Native rendering in Flutter (an HTML widget package): weak CSS and SVG, a different DOM, anchors that drift from the
   desktop's. Rejected.
3. A server-side snapshot (headless browser on the computer: screenshot plus element map): a heavy dependency, no live
   page, the PNG detour automated. Rejected.

## Design

### Protocol (42 → 43)

- **Picture on a page:** `MediaAnchor.page?: { source: FileSource; trail: string[]; selector: string }`, the page the
  marked picture stands on and the `<img>`'s place there (as a `PageAnchor` would carry it). The batch adds one line under
  the media item: `on the page <path>: <trail joined by ›>`. Old clients ignore the field.
- A feature flag (`pageMedia`, 43) gates the phone's page comments and page-picture markup: offered only to a host at
  43 or later (an older desktop would drop `page`; a phone that sends page comments is new, so one gate for both).
- Dart types regenerated (`npm run gen:protocol`); a fixture with `page` in `shared/fixtures/protocol.json`.

### The page bundle (`mobile/app/assets/page/page.js`)

- Built by `scripts/mobile-assets.mjs` with esbuild from a small entry in `web/src/plugins/page/` that imports
  `anchor.ts`, the cleaning half of `prep.ts` and the text-anchor resolution (`web/src/core/anchors/text.ts`,
  `resolve.ts`, over the page body's rendered text as the desktop's frame uses it) and exposes them to the WebView. Git-ignored like `mermaid.min.js`;
  CI's Mobile workflow already runs `mobile:assets`.
- `prep.ts` is split so the cleaning (scripts, handlers, `javascript:` links, `<base>`, CSP) does not depend on
  `@/sdk`'s `fileUrl`; the desktop keeps pointing resources at `/file`, the phone inlines them (below).
- The bundle is the only script in the WebView. It reports taps, long-press drags and layout to Flutter over a
  JavaScript channel and draws the comment outlines; it has no network and no key.

### Phone: opening a page

- `FileKind.html` (`.html`, `.htm`) opens a new `PageScreen` instead of the text view; a **Source** action shows the
  current text view. Over 2 MB (`fileMaxBytes`): the text view's "too large".
- The WebView lays the page out at the device width (a `width=device-width` viewport when the page has none) with
  pinch zoom; the desktop prep's `html{overflow-y:hidden}` is not applied, the WebView scrolls.
- The page's relative images (`img`, `source`, `image`/`use` in SVG, `video` poster) and stylesheets are read through
  the window's `/file` and inlined as `data:` URLs before `loadHtmlString`. Per resource the image limit the phone
  already uses; a missing or too large one is left out silently. The page is cleaned by the bundle's prep first.
- A link to a project file opens it in the app (`openFile` as from chat); a web link in the browser; an anchor link
  scrolls.

### Phone: commenting

- **Tap a block** (paragraph, heading, list item, quote, table cell, figure, `pre`) or, in an SVG, a shape (`pickTarget`):
  it is outlined and the labels sheet opens, as for a Markdown block (labels, *Comment*, *Copy*). The comment is an
  element `PageAnchor` (`elementAnchor`). Outside an SVG the target is the nearest element, the tapped one included,
  that is a listed block or holds its own non-blank text (a `div` with bare text in a card or grid); inline elements
  (`span`, `b`, `code`, ...) climb to it; `body` is never a target. A tap on a link follows the link.
- **Tap a picture** that is a project file: it opens in `ImageScreen`'s markup; the comment is a `MediaAnchor` on that
  file with `page` set. A picture that is not a project file is a block (above).
- **Long-press and drag inside an SVG** draws an area: an area `PageAnchor` (`areaAnchor`, `nearOf`).
- Existing comments (page anchors on this file, the desktop's text anchors on this `.html` file located in the
  rendered text, media anchors whose `page` is this file) are outlined; a tap on one opens
  its card. A comment that no longer resolves says "fragment changed" as on the desktop.
- The phone sends page comments: `pendingOf` accepts `PageAnchor`, the batch writes them as `pageLines` does (parity
  test against `quote.ts`), the Comments pane lists them and opens the page. A text anchor on an `.html` file opens
  `PageScreen` too, never the source view (its offsets count the rendered text).

### Desktop

- In **Mark** mode a click on an `<img>` whose source is a project file opens that image's tab in markup; the comment
  carries `page`. Other pictures keep today's element comment.
- The page outlines its pictures' media comments; the image tab shows them as its own.

## Constraints

- Every UI string in all six languages (`web/src/core/i18n`, the phone's `.arb`).
- The guide's phone section and HTML section updated; "Comments on HTML pages ... stay on the desktop" goes.
- Parity tests: the phone's batch for page anchors and page-picture media anchors equals the desktop's.

## Left to the builder

- The WebView's gesture split (tap vs scroll vs long-press drag) and the outline drawing.
- How Flutter's labels sheet is positioned over a WebView block.
- Split of `prep.ts` and the bundle entry's exact API.
- Error states (unreadable page, timeouts) in the existing screens' style.
