# Nota Bene — agent instructions

Shared project instructions for Claude Code, Codex and other coding agents.
Load the reference relevant to the task; do not read every document at startup.

## Philosophy (mandatory)

Do less, but smartly. Be lazy enough to find the concise solution that keeps working: not a workaround or a patch,
nothing anyone has to come back to, because it fits the project's long-term direction. Keep documentation to what is
necessary; everything else goes to a separate reference.

Occam's razor applies to everything: code, UI, text, tests, docs and process. Add no entity, step or word that the
result does not need.

## Project map

- `shared/`: browser/server protocol and normalized agent events.
- `mobile/protocol/`: Dart types generated from `shared/`; after a protocol change run `npm run gen:protocol` (CI fails on stale output).
- `server/`: Node server, SessionManager, agent backends, files/auth/persistence.
- `web/`: React/Redux UI. `bin/`: launcher. `plugin/`: Claude Code `/nb` plugin.
- `web/src/core/` holds the core, `web/src/plugins/` the features; `web/src/core/sdk/` (alias `@/sdk`) is the only core module a feature folder imports; `scripts/boundaries.test.ts` enforces it.
- Architecture: [docs/architecture.md](docs/architecture.md).
- Development, launcher and packaging: [agent reference](docs/agent-reference.md#rebuild-root).
- Auth, state, socket and protocol invariants: [agent reference](docs/agent-reference.md#access-token).
- Running inside a Nota Bene window: [runtime precautions](docs/agent-reference.md#you-may-be-running-inside-this-tool).
- Why a window did something (a stopped turn, a dropped socket): its [audit log](docs/agent-reference.md#audit-log).
- User-facing behavior: [docs/guide.md](docs/guide.md).
- Release checks and packaging: [agent reference](docs/agent-reference.md#releasing).

## Development constraints

- Checkout requires Node >=23.6; it runs server TypeScript directly. Published package supports Node >=22.
- Preserve existing Claude, Codex and omp features and behavior. All three backends are shipped;
  omp runs on the generic ACP adapter (`server/src/agent/acp/`), so another ACP agent is a profile there.
- Keep provider SDK shapes inside their adapters. Use the shared event contract and explicit capabilities.
- Prefer focused changes and composition; preserve persistence and session-generation invariants.
- Comments say only what the code cannot: the reason, an invariant, a trap, an external fact — one or two lines at the
  line they explain. Issue, protocol and version numbers, requirement ids and history ("used to", "before …", "now …")
  go in the commit and the changelog. Change code, change or delete its comment in the same diff.
- A control with a shortcut names it in its tooltip (`withKey` in `web/src/core/shell/keymap.ts`), new controls included.
- Every feature merged into `main` supports every UI language: user-visible text goes through `web/src/core/i18n`, and each
  new or changed string gets a real translation in all of `LANGS` in the same change. `npx tsc -b` catches a missing key,
  not a string hard-coded in a component, so check that by hand.
- `main` takes only squash-merged pull requests tied to an issue: [workflow](docs/agent-reference.md#workflow).
- This repository is public: use neutral fixtures/examples. Keep personal paths, real session ids,
  private project details and review artifacts out of tracked files and commit messages.

## Validation and live processes

- Unit tests: `npm test` (Vitest isolates the invoking NB provider and launcher flags;
  provider-specific tests choose their provider explicitly). Types: `npx tsc -b`. UI build: `npm run build -w web`.
- E2E: `npm run e2e`; media fixtures need ffmpeg. Use checks appropriate to the actual change.
- Full suites across checkouts share ports: serialize them. Trust the test process exit code;
  a successful log filter is not evidence that the tests passed.
- Tests/manual smoke use only 4790–4795; 4790 is for manual smoke. Dev uses 4780/5173.
  Use a temporary project, `NOTA_BENE_HOME` and `CLAUDE_JOURNAL_VAULT` for real-agent smoke tests.
- A shared Whisper host may be serving the user's windows under `~/.nota-bene/whisper-host/`: leave it alone, use a temporary
  `NOTA_BENE_HOME` for anything that starts one, and stop only your own: [Whisper host](docs/agent-reference.md#whisper-host).
- If working through a live Nota Bene window, never kill, restart or probe its own server.
  Validate on a separate test instance before requesting a restart; verify the restart read-only.
- Web edits need a build and page reload; server/shared edits need a server restart.
  The ↻ Agent button restarts the agent; the server restart is in its adjacent menu.
- Parse-check Mermaid before showing or committing diagrams; inspect visual output from current code.

Keep personal workflow preferences and session memory outside this public repository.
