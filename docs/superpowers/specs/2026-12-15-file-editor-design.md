# A file is read, edited and commented in one editor

## Intent

Working on a small Apps Script project in Nota Bene, the user found text awkward to work with. A file tab shows
highlighted text that takes comments; **✎** swaps it for a bare `<textarea>` (no line numbers, no highlighting, no
search, Tab and ⌘S only). Moving a file's code into the Apps Script web editor meant selecting it by hand: nothing
copies a whole file.

Wanted: a real code editor, and small tools around a file, starting with copying its whole text. The user chose one
view for reading, editing and commenting over a separate editor behind ✎.

## Goals

- A text file opens in CodeMirror 6: line numbers, highlighting by file type, search and replace (⌘F), several
  cursors, bracket matching, folding, go to line. Reading and editing are the same view; ✎ goes.
- Comments work in it as today: select text, comment; highlights on commented text; a card jumps to its text;
  a comment whose text is gone is an orphan.
- **Copy all** copies a text file's whole text: in the file tab's bar and in the tree's right-click menu.
- Markdown keeps its rendered view; a ‹View | Code› switch, as an HTML page has, shows its text in the editor.

## Non-goals

- The phone: it renders files itself and is unchanged.
- Diffs, the chat, tool panels and code blocks in replies keep their current rendering.
- Language intelligence (completion, types, lint), a minimap, Monaco.
- Autosave.

## Anti-goals

- Comments that already exist must still find their text, and the agent's batch must read as today
  (`anchors/quote.ts` is the contract the phone mirrors). No protocol change.
- An agent's write must never be lost under unsaved typing, nor typing under an agent's write (today's rule).
- The editor must not freeze a tab on a large file (today highlighting stops at `HIGHLIGHT_MAX`, 200 000 chars).

## Constraints

- `web/src/core/` vs `web/src/plugins/` boundaries (`scripts/boundaries.test.ts`); a feature imports only `@/sdk`.
- Every new string in all `LANGS`; a control with a shortcut names it in its tooltip (`withKey`).
- CodeMirror 6 is already a dependency (`@codemirror/state`, `view`, `commands`, `language`, `lang-markdown`, used by
  the message field). New packages: `@codemirror/search`, `@codemirror/language-data` (languages load on demand, so
  the main bundle does not grow by every grammar). `.gs` is JavaScript.
- Colours follow the theme: the editor's highlighting uses the same palette as today's highlight.js theme
  (`web/src/core/components/markdown/hljs.css`), so a theme looks the same in a file and in a reply's code block.

## Approaches considered

- **A. CodeMirror behind ✎**: reading stays as is, ✎ opens CodeMirror instead of the textarea. Least work, but reading
  and editing stay two views.
- **B. Monaco**: richer (IntelliSense), several MB with workers and its own theming, a second editor beside
  CodeMirror. Too heavy for the need.
- **C. One CodeMirror view for reading, editing and comments** (chosen by the user): the most coherent; comments have
  to be drawn by the editor, which is the bulk of the work.

## How it works (decided)

### The editor

- The text view of a file tab (`TextBody` for non-markdown text, today's `<pre>` + `CodeText`) becomes the editor.
  It loads the file as `FileEditor` does now (`routes.edit`, with its `base` version) and replaces both.
- Save: Alt+S or Cmd/Ctrl+S, and a Save button that is enabled while there are unsaved changes; an unsaved mark (●)
  in the bar. Unsaved text survives a closed tab and a reload (`nb.edit.<path>` drafts, as now).
- Read-only, with the same editor and the same comments: another branch or worktree (`fileRef`), a source that is
  gone. Read-only shows no Save. Size limits stay as they are (the viewer and the edit route both stop at 2 MB); over
  `HIGHLIGHT_MAX` the editor shows plain text with today's "no highlighting" note.
- The agent writes the file while it is open:
  - nothing unsaved → the editor takes the new text in place, keeping scroll and cursor as far as they still exist;
  - unsaved typing → as soon as the tab sees the file change on disk (not only when Save gets a 409), the bar offers
    today's choice: overwrite, or take the version on disk.
- Wrap (↩, Alt+Z) toggles the editor's line wrapping. Tab indents; Esc then Tab leaves the editor (CodeMirror's
  standard escape for keyboard users).
- Line ends: the editor holds `\n`; the server already saves a mostly-CRLF file with CRLF (`server/src/fileEdit.ts`).

### Comments in the editor

Today a text anchor (`TextAnchor`: `start`, `end`, `quote`, `prefix`, `suffix`) is offsets into the rendered text of
the pane's DOM with whitespace runs collapsed (`core/anchors/text.ts`); highlights, jumps and orphan checks build a
DOM `Range` from it. CodeMirror renders only the lines in view, so a `Range` for text off screen does not exist.

- The editor maps anchors on its **document string**, with the same collapsing rule: `collapsedLength` and
  `rawIndexOf` already apply it to a plain string and are pinned against the DOM model in `text.test.ts`. For a code
  file the rendered text today is the file's text collapsed, so an existing comment resolves to the same place, and a
  new one is stored exactly as today's view would store it.
- Highlights are drawn by today's comment layer (click, card, flash unchanged) from line boxes the editor gives for
  the text in view; they are resolved again from the anchors when the document changes, so they follow edits as long as
  the quote still resolves.
- A selection in the editor offers **Comment** as a selection in the pane does today, with the same popup. Typing
  over a selection edits, as in any editor; **Alt+M** comments on the selection (⌘⇧M is Chrome's profile switch on a
  Mac), and its tooltip names it. In a read-only editor, typing over a selection opens the comment with that
  character, as today.
- Sending a batch that holds comments on a file with unsaved changes asks first: **Save and send** saves those files
  and sends; Cancel sends nothing. A save that fails (a conflict, read-only) sends nothing and shows why.
- A card's jump scrolls the editor to the comment's text, selects nothing, and flashes it as today.
- A comment is an orphan when its anchor does not resolve in the document (`resolveAnchor` on the collapsed string).
- A comment made before an unsaved edit stays where its text is in the editor; what it stores and sends is its
  anchor on the text it was made on, as today. Saving does not rewrite anchors.
- This is one seam in `core/anchors`: a text root can carry a text model (the document, a selection's positions, a
  range for text in view, scroll-to, a change signal). Where the comments code calls `textOf` / `rangeForAnchor` on a
  file pane, the model answers; the files plugin registers it, the comments plugin only reads it.

### Markdown and HTML

- A `.md` file opens rendered, as now, with a ‹View | Code› switch in the bar (`TextFileView`, as the HTML page's
  ‹Page | Source›). **Code** is the editor. Comments made on the rendered view keep anchoring there; comments made in
  Code anchor on the source text.
- A card's jump to a markdown comment opens the view where its anchor resolves, rendered first.
- An HTML page's **Source** is the editor too (it is the base text view).
- A rendered view (‹View›, ‹Page›, the timeline) shows the file on disk, not unsaved text. Switching to a view that
  writes the file itself (the timeline, `writes: true`) is off while Code/Source has unsaved changes; its tooltip says
  to save first.

### Copy all

- A button in the file tab's bar (text files, any source or branch) copies the file's whole text as on disk, or what
  the editor holds when it has unsaved changes; a short toast confirms.
- The tree's right-click menu on a text file: **Copy text**, which fetches the file and copies it. Off for several
  picked files and for non-text files.
- Shipped first, on its own, on today's views.

## Delivery

Two pull requests, each tied to its issue, each usable on its own:

1. **Copy all** (tab bar and tree menu), on today's views.
2. **The editor** for text files: CodeMirror view, saving, drafts, conflicts, read-only cases, comments through the
   seam with decorations, HTML Source, Markdown ‹View | Code›. ✎ and `FileEditor`'s textarea go; a leftover
   `nb.edit.<path>` draft opens in the editor as unsaved text.

Checks: unit tests for the string anchor mapping (an anchor made in the old DOM view resolves to the same document
offsets in the editor), Chromium e2e for select-and-comment, highlight, jump, edit-moves-highlight, agent write with
and without unsaved typing. The user tests each PR by hand before it is merged.

## Left to the builder

- Folding, go-to-line and search keymaps beyond CodeMirror's defaults (⌘F stays search).
- Whether the file's whole text is re-collapsed per change or incrementally; the editor must stay responsive on a
  file of `HIGHLIGHT_MAX` characters.
