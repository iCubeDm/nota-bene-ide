# Notes from a running game — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** a stop the game writes into `<root>/.nota-bene/inbox/` becomes pending media comments in the window.

**Architecture:** `server/src/inbox.ts` reads and checks a stop (pure on a folder), then imports it through the
window's own stores (marks, attachments, comments); `agent.ts` scans the inbox every 2 s. The game renders every
image; the server draws nothing.

**Tech Stack:** Node (TypeScript run directly), Vitest.

**Spec:** `docs/superpowers/specs/2026-12-04-game-notes-inbox-design.md` (approved with two changes, recorded there:
the game renders each comment's marked picture and layer; a longer detail file is linked from the comments).

## Global Constraints

- No new dependency; no protocol change (the comments are ordinary media comments: `images: [frame]`, `genImages: 1`).
- Nothing in the project is created unless a stop exists: the inbox is only read, `.nota-bene/notes/` is made by
  `projectDir(root, 'notes', stateDir)` at the first import.
- No symlinks followed; names come from the server; sizes capped.

## The stop (contract)

`<root>/.nota-bene/inbox/<stop>/`, `<stop>` = `/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/`:

- `shot.png` or `shot.jpg`: the clean picture.
- `<k>.jpg`, `<k>.png` for comment k = 1…n: the picture with that comment's marks (JPEG) and the marks alone on
  transparent (PNG), both the size of `shot`.
- `detail.md` (optional, ≤ 1 MB): anything longer, linked from each comment.
- `note.json` (≤ 64 KB), written last: `{ "v": 1, "where"?: string ≤ 500, "comments": [{ "text": string ≤ 10000, "shapes": MediaShape[] }] }`,
  1–20 comments, shapes as the media anchor's except `polygon`.

## Review Focus

1. A stop still being written (no `note.json` yet, or `note.json` half-written): left alone, picked up later.
2. A stop with a symlinked file or folder, or `..` in a name: rejected, nothing outside the stop read.
3. A window with no session id yet: comments go to the id-less set (`store.apply(null, …)`) and are adopted.
4. A second stop with the same name after one was imported: rejected (`notes/<stop>.*` exists), the first kept.
5. A window switching sessions: the scan skips that tick.

---

### Task 1: read and check a stop

**Files:** Create `server/src/inbox.ts`, `server/src/inbox.test.ts`.

**Interfaces — Produces:**
`readStop(dir: string): Stop` throws `InboxError(reason)`; `Stop = { picture: { bytes: Buffer; ext: 'png' | 'jpg'; width: number; height: number }; where?: string; detail?: Buffer; comments: { text: string; shapes: MediaShape[]; frame: Buffer; layer: Buffer }[] }`;
`imageSize(b: Buffer): { width; height } | null` (PNG IHDR, JPEG SOFn).

- [ ] Tests: a valid stop reads back; each failure is an `InboxError`: missing `note.json` → `incomplete` (distinct
  `InboxIncomplete`, not a rejection), bad JSON → rejected (ruling: `note.json` is renamed into place, so a half-written one is outside the contract); frame not JPEG; layer not PNG; frame size ≠ shot size; symlinked file; polygon shape; 21 comments;
  `v` ≠ 1. `imageSize` on a PNG and a baseline JPEG built in the test.
- [ ] Implement; run `rtk test npx vitest run server/src/inbox.test.ts`. Expected: PASS.

### Task 2: import a stop and scan the inbox

**Interfaces — Consumes:** `readStop`. **Produces:**
`importInbox(o: { root: string; stateDir: () => string; marks: MarkFiles; attachments: AttachmentStore; add: (cs: Comment[]) => void; now?: () => number }): { imported: number; rejected: string[] }`.

- [ ] Tests (temp project): one stop → `add` gets one comment per entry, each with a fresh UUID, media anchor on
  `.nota-bene/notes/<stop>.png` (width/height of shot, the shapes), `images: [id of <k>.jpg]`, `genImages: 1`, text =
  the text, then `where`, then `` `.nota-bene/notes/<stop>.md` `` when a detail exists; marks `frame.jpg`/`layer.png`
  written; the stop folder is gone. A bad stop → renamed `<stop>.rejected` with `reason.txt`, `add` not called. A
  stop whose name is already in `notes/` → rejected. No `.nota-bene` → nothing created.
- [ ] Implement; run the file's tests. Expected: PASS.

### Task 3: wire into the window

**Files:** `server/src/agent.ts`.

- [ ] Every 2 s (timer unref'd, stopped by `undo`), unless `manager.switching()`: `importInbox` with
  `add = (cs) => { store.apply(manager.info().id, cs.map((comment) => ({ op: 'add', comment }))); broadcastComments(); }`;
  each rejection reported once through `reportError(hub, 'inbox', …)`.
- [ ] A test in `server/src/inbox.test.ts` or the agent's tests that a stop dropped into a running test window shows up
  in its `comments` event; run `npx tsc -b` and the server tests. Expected: PASS.

### Task 4: docs

- [ ] `docs/guide.md`: a short section with the stop's layout and an example `note.json`; `docs/architecture.md`:
  `inbox.ts` row beside `marks.ts`, and the "only write into a project" lines updated; `CHANGELOG.md` Unreleased.
