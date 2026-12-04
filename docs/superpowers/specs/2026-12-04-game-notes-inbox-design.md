# Notes from a running game as comments (issue 758)

## Intent

A game in development stops on a picture of its screen; the player draws on it (rectangle, ellipse, pen, arrow, colours
1–5, the same tools as Nota Bene's image markup) and comments each mark. Those notes should land in the window of the
project the game is built from, as pending comments on that picture, and go to the agent with the next message like any
other comment, from the computer or the phone. Today they stay in the game's own folder.

The game runs on the computer whose server serves the project: the person opens Nota Bene in the game's folder; a game
built for another computer runs there under that computer's Nota Bene, reached through remote.

## Goals, non-goals, anti-goals

- Goal: a stop made in the game appears in the window within a second or two, numbered marks on the picture, each
  comment opening the picture with its shapes, as if drawn in Nota Bene.
- Goal: engine-agnostic. The contract is a folder and a JSON file; any engine or tool can write it.
- Non-goal: a Godot addon shipped by Nota Bene, a network endpoint, sending straight to the agent.
- Anti-goal: a game holding a window token, or a format that copies Nota Bene's internals (rendered frames, sizes).

## Approaches

1. **Inbox folder (chosen).** The game writes into `<root>/.nota-bene/inbox/`; the server imports. No token, no
   network, works wherever the game and the window share a disk.
2. Game as a socket client. Needs the window's token and protocol in the game; breaks with each protocol bump.
3. Local HTTP route with a key. Only worth it for a game on another computer than its window, which is not the case.

## Design

**The stop.** `<root>/.nota-bene/inbox/<stop>/`: `shot.png` (or `.jpg`; the clean picture) and `note.json`, written
last (the server reads a stop only once `note.json` is complete: write it to a temp name and rename):

```json
{
  "v": 1,
  "where": "Depot yard · map 3, seed 81723 · car Rhino · 58 fps",
  "comments": [
    { "text": "the ramp hides the mine", "shapes": [{ "kind": "rect", "color": "#ff3b30", "x": 0.1, "y": 0.2, "w": 0.3, "h": 0.2 }] },
    { "text": "too dark overall", "shapes": [] }
  ]
}
```

Shapes are the media anchor's own (`rect`, `ellipse`, `arrow`, `pen`; coordinates 0–1 of the picture; colour as
`#rrggbb`), checked by the same parser as a client's comment. `where` is optional free text, at most a few hundred
characters. A comment with no shapes is about the whole picture.

**Import.** Each window watches its root's inbox (and scans it at start). For a complete stop it moves the picture to
`<root>/.nota-bene/notes/<stop>.<ext>` (kept, like marks, out of git by the folder's own ignore file), adds one pending
comment per entry to the window's current session with a media anchor on that file (the picture's width and height
read from its header), the text followed by `where` on its own line, and broadcasts `comments`. Then it removes the
stop's folder. A stop that fails the checks is moved to `inbox/<stop>.rejected/` with a one-line `reason.txt`, and the
window shows an error once.

**Checks.** Only names the server makes from a stop's folder name; no symlinks; picture by magic bytes, PNG or JPEG,
within `MARK_MAX_BYTES`; `note.json` within 64 KB; at most 20 comments; the anchor parser drops anything else.

**The rendered pictures (changed at approval).** The game renders them, the server draws nothing: for comment k
the stop holds `<k>.jpg` (the picture with that comment's marks) and `<k>.png` (the marks alone, transparent), both
the size of the shot. They become the comment's `frame.jpg`/`layer.png` and its attached image, so the comment is
complete on arrival and every client sends it as it is.

**Detail (changed at approval).** An optional `detail.md` (coordinates, the last ticks of a ride) moves to
`.nota-bene/notes/<stop>.md` and each comment of the stop ends with its path.

**Docs.** The format and an example in `docs/guide.md`; the inbox in `docs/architecture.md` beside `marks.ts`
(the second place the server writes into a project).

## Left to the builder

- Watcher details (debounce, a stop half-written by a crashing game, a window without a session id yet: the comment
  store's `adopt` path).
- The game side (in the game's own repository, not here): writing a stop instead of, or as well as, its current notes
  folder when it runs from the editor in a project with a `.nota-bene` folder.
