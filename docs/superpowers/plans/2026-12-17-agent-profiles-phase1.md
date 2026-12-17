# Profiles, phase 1 — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Projects belong to profiles; each profile's agents (Claude, Codex, omp) run with that profile's own folders and
logins; profiles are shown as groups, strips and a chip on this computer, remote ones and the phone; projects move
between profiles with their conversations; a profile can be deleted.

**Architecture:** A server-side profile store maps folders to profiles and gives each agent its environment
(`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, omp's folder variable). Every agent is built for its folder's profile; everything
that read an agent folder from `process.env` takes the agent's. Each window's `/info` carries
`profile: { id, name, colour, icon }`, so the project list, the host stream and the phone draw the same groups.

**Tech Stack:** Node (TypeScript run directly), Claude Agent SDK, Codex app-server and ACP over stdio, React/Redux,
Flutter (mobile), Vitest, `flutter test`.

**Spec:** `docs/superpowers/specs/2026-12-17-agent-profiles-design.md` (approved 2026-12-17). Phase 1 only: no several
logins per profile, no limit card, no meter menu (phase 2).

## Global Constraints

- The main profile is the server's own folders (no override); it can be renamed, not deleted. Its id is `main`.
- Other profiles' folders: `<state>/profiles/<id>/claude`, `/codex`, `/omp`; `<state>` = `stateBaseDir()`.
- With fewer than two profiles nothing shows: no group heads, no strips, no chip, no Profile field or menu.
- A folder whose profile cannot be resolved (record gone, `profiles.json` unreadable) never falls back to main: the
  agent does not start and says why (anti-goal: a work project silently running under the personal account).
- Deleting moves to the Trash (`system.ts` `moveToTrash`), never erases.
- Every user-visible string in all `LANGS` (`web/src/core/i18n/*.ts`) and in every `mobile/app/lib/l10n/app_*.arb`;
  no explanatory text in the UI (the user cut it repeatedly).
- Feature folders import only `@/sdk` (`scripts/boundaries.test.ts`).
- Public repo: neutral fixtures (`Personal`, `Work`, `/tmp/...`), no private names.
- Tests and smoke only on ports 4790–4795, with a temp `NOTA_BENE_HOME` and `CLAUDE_JOURNAL_VAULT`.
- Run suites as `rtk test npx vitest run <files>`; survey large files with `rtk read -l aggressive <file>`.
- Commits: subject `gh-776: …`, trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Rulings made while planning (from reading the code)

- **Claude SDK session helpers memoize the config folder per process** (`sdk.mjs`: `It = pu(() => mu() …)`, `mu()` reads
  `process.env.CLAUDE_CONFIG_DIR`). `listSessions`, `getSessionInfo`, `renameSession`, `deleteSession`,
  `getSessionMessages`, `getSubagentMessages` therefore always see the server's folder. For a non-main profile they run
  in a `worker_threads` Worker started with `env: { ...process.env, CLAUDE_CONFIG_DIR }` (its own module instance, its
  own memo). `query()` takes `options.env` and spawns the CLI with it, so it needs no worker.
- **Profile icons are png/jpeg/webp** (as project pictures, `ProjectIconStore`), not SVG: the phone draws no SVG and an
  SVG can carry script. The mockup's "PNG, SVG" becomes "PNG, JPEG, WebP".
- **Signing in stays in the window in phase 1**: a new profile's first agent asks to sign in with the existing card
  (#769, #771). Settings shows no login list until phase 2; the new-profile dialog's button is **Create**.
- **omp**: its folder variable and session layout are unverified (issue 781). Phase 1 passes `PI_CODING_AGENT_DIR` (one
  constant, `OMP_DIR_VAR`), does not copy omp settings into a new profile, and does not move omp sessions on a move.
- **`agent/choice.ts` stays**: it detects whether Claude is installed, not which profile runs.
- **Usage is per signed-in account** (user, 2026-12-17). In phase 1 a profile has one login per agent, so the account is
  the profile: each profile has its own usage store (main: `<state>/usage/`, others: `<state>/profiles/<id>/usage/`),
  fed only from its own folders, with its own limit records. The Usage tab opens on its window's profile and switches
  between profiles' accounts when there are two or more. Phase 2 (several logins in a profile) splits it per login.
- **The `/nb` card** is an ask in the feed (toolName `nb_move_session`), so `!`, Inbox and the `ask` sound come with it;
  web and phone render that toolName with their own localized card.
- **Launcher**: a `CLAUDE_CONFIG_DIR` / `CODEX_HOME` inside `<state>/profiles/` in the launching shell is a profile hint for
  a folder with no profile, and is removed from the environment of a server it starts (so main stays main).

## Review Focus

1. The same folder under another spelling (symlink, trailing slash, `wirePath` vs real path) must map to the same
   profile: keys are `realpathNative` paths. Test in Task 1.
2. A profile record missing for a folder that names it: the agent refuses to start with a clear error, never main.
   Test in Task 2.
3. Moving a project while one of its agents is working: refused (409, `busy`), nothing moved. Test in Task 5.
4. A remote computer on an older protocol (no `profile`): its rows stay ungrouped after the groups, nothing breaks.
   Test in Task 6.
5. Deleting the profile of the project open in this window: the page goes Home, no reconnect loop to a stopped agent.
   Test in Task 8.

---

### Task 1: Profile store

**Files:**
- Create: `server/src/profiles.ts`, `server/src/profiles.test.ts`

**Interfaces:**
- Produces:
  - `type ProfileId = string` (`main` or 6 base32 chars)
  - `type Profile = { id: ProfileId; name: string; colour: string; icon?: string /* picture version */ }`
  - `const PALETTE: readonly string[]` = `['#4f7cff', '#2fa37a', '#d9822b', '#c7457a', '#8a63d2', '#3aa6b9', '#b8a12d', '#7a7f87']`
  - `class ProfileStore` (file `<state>/profiles.json`: `{ profiles: Profile[]; folders: Record<string /* real path */, ProfileId> }`, written with `updateJson`):
    - `list(): Profile[]` (main first; main present even when the file is absent, name `'Personal'` default, colour `PALETTE[0]`)
    - `get(id): Profile | null`
    - `create(p: { name: string; colour: string }): Profile` / `update(id, patch: Partial<Omit<Profile,'id'>>): Profile` / `remove(id): void` (throws for `main`)
    - `profileOf(root: string): ProfileId | 'missing'` — `main` when unassigned; `'missing'` when assigned to an id not in `profiles` or the file is unreadable
    - `assign(root: string, id: ProfileId): void` (`main` deletes the entry) / `foldersOf(id): string[]`
    - `propose(root: string): ProfileId` — the profile all assigned siblings (same parent folder) share, else `main`
  - `profileDirs(id: ProfileId, base?: string): { claude: string; codex: string; omp: string; usage: string } | null` — null for `main`
  - `const OMP_DIR_VAR = 'PI_CODING_AGENT_DIR'`
  - `agentEnv(id: ProfileId, provider: AgentProvider, base?: string): Record<string, string>` — `{}` for main; else exactly one of `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `OMP_DIR_VAR` set to the created folder

- [ ] **Step 1: Write the failing tests** in `server/src/profiles.test.ts` (temp `NOTA_BENE_HOME` per test):
  - `list() on a fresh state has only main` → `[{ id: 'main', name: 'Personal', colour: PALETTE[0] }]`
  - `create then profileOf after assign` → `profileOf('/tmp/x/work-api')` equals the new id; another folder is `main`
  - `profileOf follows the real path` → assign through a symlink, look up through the target: same id (Review Focus 1)
  - `profileOf is missing for a removed profile or a torn file` → after `remove(id)` with the folder still assigned (bypass by writing the file) and after writing `{` to the file: `'missing'`
  - `remove('main') throws`
  - `propose: siblings agree` → two siblings in `Work` → `Work`; one in `Work`, one unassigned → `main`
  - `agentEnv` → main: `{}`; `('w', 'claude')`: `{ CLAUDE_CONFIG_DIR: <state>/profiles/w/claude }` and the folder exists; codex → `CODEX_HOME`; omp → `PI_CODING_AGENT_DIR`
- [ ] **Step 2: Run** `rtk test npx vitest run server/src/profiles.test.ts` — Expected: FAIL, module not found.
- [ ] **Step 3: Implement** `server/src/profiles.ts`; ids from `randomBytes` in the base32 alphabet of `state.ts`; folders created with `ensureStateDir` (700).
- [ ] **Step 4: Run** the same command — Expected: PASS.
- [ ] **Step 5: Commit** `gh-776: profile store: profiles, folder membership, agent environment`

### Task 2: Agents run with their folder's profile

**Files:**
- Modify: `server/src/main.ts:150-162` (`backendFor`; the Claude limit recorders keyed by profile, each on its profile's `UsageStore` from Task 10), `server/src/server.ts:93,262,272,427,464` (`backends(provider, cwd)`, `usage(provider, cwd)`)
- Modify: `server/src/agent/claude/sdk.ts` (`sdkBackend(o)`, `SdkSession` `options.env`, every `defaultProjectsDir()` → the backend's `projectsDir`), `server/src/agent/claude/login.ts:36` (spawn `env`)
- Create: `server/src/agent/claude/profileSdk.ts`, `server/src/agent/claude/profileSdkWorker.ts`, `server/src/agent/claude/profileSdk.test.ts`
- Modify: `server/src/agent/codex/backend.ts:14` (`env` → `CodexRpc`), `server/src/agent/acp/omp.ts` / `acp/backend.ts` (`env` → `AcpRpc`)
- Modify: `server/src/agent/types.ts:70` (`projectsDir?: string` on the backend), `server/src/sessions.ts:110-116,213-219`, `server/src/session/target.ts:45,59` (use `backend.projectsDir`), `server/src/idle.ts:40` caller (pass the agent's env)
- Test: `server/src/main.test.ts` or a new `server/src/profileAgents.test.ts`

**Interfaces:**
- Consumes: `ProfileStore.profileOf`, `agentEnv`, `profileDirs` (Task 1).
- Produces:
  - `sdkBackend(o?: { env?: Record<string,string> }): AgentBackend` — `projectsDir` = `<CLAUDE_CONFIG_DIR or ~/.claude>/projects`
  - `claudeSessions(configDir: string | null): SessionApi` in `profileSdk.ts`, `SessionApi` = the six SDK helpers' signatures; `null` → the in-process SDK; a folder → one lazily started Worker per folder, kept, closed by `closeClaudeSessions()`
  - `codexBackend({ stateDir, env })`, `ompBackend(env?)`
  - `ServerOptions.backends: (provider: AgentProvider, cwd: string) => AgentBackend` — throws `ProfileMissingError` (message: `This folder's profile is gone. Move the project to a profile in Settings → Profiles.`) when `profileOf` is `'missing'`

- [ ] **Step 1: Write the failing tests**
  - `profileSdk.test.ts`: `a profile's sessions come from its own folder` — write a minimal transcript (`{"type":"user","cwd":"/tmp/p","sessionId":"<uuid>",…}`, copy the shape from an existing fixture in `server/src/agent/claude/*.test.ts`) under a temp `<dir>/projects/-tmp-p/<uuid>.jsonl`; `await claudeSessions(dir).listSessions({ dir: '/tmp/p' })` contains `<uuid>`; `claudeSessions(null).listSessions(...)` does not
  - `profileAgents.test.ts`: `backends builds a Claude agent with the profile's CLAUDE_CONFIG_DIR` (assign a folder to a profile, call the `backendFor` factory exported from `main.ts` as `backendFactory(store)`, assert `backend.projectsDir` under `<state>/profiles/<id>/claude`); `a missing profile refuses` → throws `ProfileMissingError` (Review Focus 2); `codex gets CODEX_HOME` via an injected `connect` capturing the env
- [ ] **Step 2: Run** `rtk test npx vitest run server/src/agent/claude/profileSdk.test.ts server/src/profileAgents.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** Worker: `new Worker(new URL('./profileSdkWorker.ts', import.meta.url), { env })`, request/response by id over `postMessage`; errors cross as `{ message, notFound }` so `SessionNotFoundError` survives. Check the worker loads under the published build (`npm run build` output) as well as from the checkout; if the build cannot load a `.ts` worker, ledger a ruling and point it at the built `.js`.
- [ ] **Step 4: Run** the Step 2 command, then `rtk test npx vitest run server` — Expected: PASS.
- [ ] **Step 5: Commit** `gh-776: each agent runs with its folder's profile; SDK session helpers per profile`

### Task 3: Windows carry their profile

**Files:**
- Modify: `shared/src/host.ts:18-84` (`HostWindow.profile`, `HostRecent.profile`, `HOST_WINDOW_INFO` + `'profile'`), `shared/src/protocol.ts:172` (`PROTOCOL = 46`), regenerate `mobile/protocol` (`npm run gen:protocol`)
- Modify: `server/src/agent.ts:360` (`/info.profile`), `server/src/projects.ts:23-140` (`RunningRow.profile`, `ProbedInfo.profile`, recent rows, `remoteRows`)
- Test: `server/src/projects.test.ts`, `shared/src/protocol.test.ts`

**Interfaces:**
- Produces: `type ProfileTag = { id: string; name: string; colour: string; icon: string | null }` in `shared/src/host.ts`; `HostWindow.profile?: ProfileTag`; `HostRecent.profile?: ProfileTag`; `RunningRow.profile?: ProfileTag`; recent entries `profile?: ProfileTag`.

- [ ] **Step 1: Write the failing tests**: `/info carries the folder's profile tag`; `listProjects rows carry it`; `remoteRows passes a computer's profile through, and a row without one has none` (Review Focus 4); `recent rows carry the profile of their folder`.
- [ ] **Step 2: Run** `rtk test npx vitest run server/src/projects.test.ts shared` — Expected: FAIL.
- [ ] **Step 3: Implement**; then `npm run gen:protocol`.
- [ ] **Step 4: Run** the Step 2 command and `npx tsc -b` — Expected: PASS, no type errors.
- [ ] **Step 5: Commit** `gh-776: windows, rows and the host stream carry the profile (protocol 46)`

### Task 4: Profile routes: list, create, edit, icon, copy of main

**Files:**
- Create: `server/src/profileRoutes.ts`, `server/src/profileRoutes.test.ts`, `server/src/profileCopy.ts`
- Modify: `server/src/server.ts:283` (mount next to `projectRoutes`), `server/src/projectIcon.ts` (reuse `ProjectIconStore` with `dir: <state>/profile-icons`, keyed by profile id)

**Interfaces:**
- Produces (key tier, as `/system/projects/*`):
  - `GET /system/profiles` → `{ profiles: (Profile & { folder: string | null /* claude folder, null for main */ })[] }`
  - `POST /system/profiles/save` `{ id?, name, colour, copyMain?: boolean }` → `Profile`; 400 on an empty or duplicate name or a colour outside `PALETTE`
  - `PUT|DELETE /system/profiles/icon?id=` (png/jpeg/webp ≤ `MAX_ICON_BYTES`), `GET /system/profiles/icon?id=&v=`
  - per window `GET /profile-icon` (as `/project-icon`, for the phone)
  - `copyMain(to: ProfileId): void` in `profileCopy.ts`: Claude `settings.json`, `CLAUDE.md`, `skills/`, `agents/`, `commands/`, `plugins/`, and `mcpServers` from the main `.claude.json` into `<to>/claude/.claude.json`; Codex `config.toml`, `AGENTS.md`, `prompts/`, `skills/`. Never `.credentials.json`, `auth.json`, `projects/`, `sessions/`, history.

- [ ] **Step 1: Write the failing tests**: create/rename/recolour round-trip; duplicate name → 400; icon PUT then the list's `icon` is the version; a `.svg` body → 415; `copyMain copies skills and MCP, never credentials` (temp main folder with `.credentials.json` and `auth.json`: absent in the copy).
- [ ] **Step 2: Run** `rtk test npx vitest run server/src/profileRoutes.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same — Expected: PASS.
- [ ] **Step 5: Commit** `gh-776: profile routes: list, create, edit, icon, copy of the main profile`

### Task 5: Moving a project, deleting a profile

**Files:**
- Create: `server/src/profileMove.ts`, `server/src/profileMove.test.ts`
- Modify: `server/src/profileRoutes.ts`

**Interfaces:**
- Consumes: Task 1 store, Task 4 routes, the server's agent map (`agents`, close and `openAgent` in `server.ts`).
- Produces:
  - `moveSessions(root: string, from: ProfileId, to: ProfileId): { claude: number; codex: number }` — Claude: every `<from>/projects/<encoded root>/` entry (transcripts and their subagent folders) into the same name under `<to>`, merging; Codex: every rollout under `<from>/sessions/**` whose `session_meta.cwd` is `root`, to the same relative path under `<to>`. Moves, never copies.
  - `POST /system/profiles/move` `{ root, id }` → 200 `{ moved }`; 409 `busy` when an agent of the folder is working (Review Focus 3); else stops the folder's agents, moves, assigns, reopens them on their sessions.
  - `POST /system/profiles/delete` `{ id, projects: 'remove' | 'main' }` → stops its agents; `main`: `moveSessions` + assign each folder to main; `remove`: forget each folder (as `/system/projects/forget`) and trash Nota Bene's records of it (compaction archives, comments, recordings, seen, recent: find each store's per-folder files in `archive.ts`, `comments.ts`, `voice/`, `seen.ts`, `recent.ts`); signs out (`claude auth logout` with the profile's env, `codex logout` with its `CODEX_HOME`); trashes `<state>/profiles/<id>` and its icon; removes the record.

- [ ] **Step 1: Write the failing tests**: `moveSessions moves a Claude transcript and its subagent folder, leaves none behind`; `moves only the Codex rollouts of that folder`; `move refuses a working folder with 409 and moves nothing`; `delete with main moves the sessions and reassigns`; `delete with remove trashes the profile folder (under ~/.Trash in the test's temp home) and forgets the folders`.
- [ ] **Step 2: Run** `rtk test npx vitest run server/src/profileMove.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same and `rtk test npx vitest run server` — Expected: PASS.
- [ ] **Step 5: Commit** `gh-776: move a project with its conversations; delete a profile`

### Task 6: Opening a folder in its profile; the `/nb` card

**Files:**
- Modify: `server/src/projectRoutes.ts:115-135,225-240` (`open`/`create` take `profile?: ProfileId`; assign before opening when given), `GET /system/profiles/propose?dir=` → `{ id }`
- Modify: `bin/nota-bene.mjs` (profile hint: a `CLAUDE_CONFIG_DIR`/`CODEX_HOME` under `<state>/profiles/<id>/` → sent with the open as `profile`, and dropped from the env of a server it spawns), `server/src/attach.ts` (carries `profile`)
- Modify: `server/src/server.ts:257-275` (`openAgent` with a session whose transcript is in another profile's folder: hold it behind an ask)
- Test: `server/src/projectRoutes.test.ts`, `server/src/attach.test.ts`, `bin` tests (`bin.test.ts`)

**Interfaces:**
- Produces: the ask `{ toolName: 'nb_move_session', input: { from: ProfileTag, to: ProfileTag, session: string } }`; allow → `moveSessions` for that one session's files, then resume; deny → start a new conversation and leave the session where it is.

- [ ] **Step 1: Write the failing tests**: `open with profile assigns the folder first`; `propose returns the siblings' profile`; `the launcher hint puts a new folder in the hinted profile, and a server it spawns has no CLAUDE_CONFIG_DIR from the hint`; `a /nb session from another profile opens behind nb_move_session; allow moves the transcript and resumes it; deny starts a fresh one`.
- [ ] **Step 2: Run** `rtk test npx vitest run server/src/projectRoutes.test.ts server/src/attach.test.ts bin` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same — Expected: PASS.
- [ ] **Step 5: Commit** `gh-776: every way of opening a folder uses its profile; /nb asks before moving a session`

### Task 7: Web: groups, strips, chip

**Files:**
- Modify: `web/src/plugins/projects/api.ts` (types `ProfileTag`, `RunningRow.profile`, `RecentRow.profile`; `profilesResource` on `/system/profiles`; `moveProject(root, id)`; `saveProfile`, `deleteProfile`, `setProfileIcon`)
- Modify: `web/src/plugins/projects/rows.ts` (`ProjectRow.profile`; `groupByProfile`), `rows.test.ts`
- Create: `web/src/plugins/projects/ProfileMark.tsx`
- Modify: `Tile.tsx` (strip), `ProjectRail.tsx` (group heads with the icon), `ProjectSwitcher.tsx` (`ProjectsList` group heads; row menu **Profile ▸** with ✓ on the current one; drag a row onto another group; `ProjectTitle` chip), `Starter.tsx` (**Profile** field, default from `/system/profiles/propose`)
- Modify: `web/src/core/i18n/*.ts`
- Test: `rows.test.ts`, `ProjectRail.test.tsx`, `ProjectSwitcher.test.tsx`, `Starter.test.tsx`

**Interfaces:**
- Consumes: Task 3 tags, Task 4/5/6 routes.
- Produces: `groupByProfile<T extends { profile?: ProfileTag }>(rows: T[]): { profile: ProfileTag | null; rows: T[] }[]` — main (`id === 'main'`) first, then by name; same name from several computers is one group; rows without a profile (older remote) last under `null`; a single group when there is at most one distinct profile.

- [ ] **Step 1: Write the failing tests**: `groupByProfile: main first, then by name, remote same-name merged, untagged last`; `one profile: one headless group`; `the rail draws a head per group and a strip per tile only with two profiles`; `Profile ▸ moves the row (calls moveProject)`; `the chip shows the window's profile only with two profiles`; `Open folder proposes the siblings' profile`.
- [ ] **Step 2: Run** `rtk test npx vitest run web/src/plugins/projects` — Expected: FAIL.
- [ ] **Step 3: Implement**; strings: `profField` («Профиль»), `profMenu` («Профиль»), `profBusy` (a move refused while working), each in all `LANGS`.
- [ ] **Step 4: Run** the same, `rtk test npx vitest run web/src/core/i18n scripts/boundaries.test.ts`, `npm run build -w web` — Expected: PASS, build ok.
- [ ] **Step 5: Commit** `gh-776: web: profile groups, strips, chip, Profile menu and field`

### Task 8: Web: Settings → Profiles; the `/nb` card

**Files:**
- Create: `web/src/plugins/projects/Profiles.tsx`, `Profiles.test.tsx`, `web/src/plugins/projects/MoveSessionAsk.tsx`
- Modify: `web/src/plugins/projects/settings.tsx` (section `{ id: 'profiles', order: 30, title: 'setProfiles', render: Profiles }`), the feed's per-tool card registry for `nb_move_session` (find where permission cards pick a renderer by `toolName` in `web/src/plugins/feed`; register through `@/sdk`), `web/src/core/i18n/*.ts`

**Interfaces:**
- Consumes: `profilesResource`, `saveProfile`, `setProfileIcon`, `deleteProfile` (Task 7).

- [ ] **Step 1: Write the failing tests**: `a card per profile with icon, name, folder path, ✎ and Delete… (none on main)`; `New profile: name, icon, colour from PALETTE, Empty (default) or Copy of “<main>”, Create`; `Delete…: lists its projects, Remove from the list (default) or Move to “<main>”`; `deleting the current window's profile sends the page Home` (Review Focus 5); `nb_move_session renders «Conversation from “Personal”» with Move to “Work” and New conversation`.
- [ ] **Step 2: Run** `rtk test npx vitest run web/src/plugins/projects web/src/plugins/feed` — Expected: FAIL.
- [ ] **Step 3: Implement**; strings in all `LANGS`, no hints beyond the dialog's short ones in the approved mockup.
- [ ] **Step 4: Run** the same, the i18n and boundaries tests, `npm run build -w web` — Expected: PASS.
- [ ] **Step 5: Commit** `gh-776: Settings → Profiles; the move-session card`

### Task 9: Mobile: groups, strip, chip, the `/nb` card

**Files:**
- Modify: `mobile/app/lib/hosts/hosts_screen.dart:30-195` (group by profile when two or more profiles across hosts; the computer's name in a row when two or more computers; per-computer connection state as a slim line above the groups; one profile: today's groups by computer)
- Modify: `mobile/app/lib/hosts/project_icon.dart` (strip), `mobile/app/lib/store/project_icons.dart` (profile icons by version via `/profile-icon`), `mobile/app/lib/chat/chat_header.dart` (chip), the permission card for `nb_move_session` in `mobile/app/lib/chat/feed.dart`, `mobile/app/lib/l10n/app_*.arb`
- Test: `mobile/app/test/hosts_screen_test.dart`, `project_icon_test.dart`, `chat_header_test.dart`, `feed_test.dart`

- [ ] **Step 1: Write the failing tests**: `two profiles: groups by profile across hosts, same name merged`; `one profile: groups by host as before`; `a row names its computer with two hosts`; `the chip in the chat header`; `nb_move_session card with its two buttons`.
- [ ] **Step 2: Run** `cd mobile/app && flutter test test/hosts_screen_test.dart test/project_icon_test.dart test/chat_header_test.dart test/feed_test.dart` — Expected: FAIL.
- [ ] **Step 3: Implement**; `flutter gen-l10n` after the arb edits.
- [ ] **Step 4: Run** the same and `flutter analyze` — Expected: PASS, no issues.
- [ ] **Step 5: Commit** `gh-776: phone: profile groups, strip, chip, move-session card`

### Task 10: Usage per account

**Files:**
- Modify: `server/src/usage/store.ts:15,49` (`usageDir(profile)`), `server/src/usage/importer.ts:49,70,80` (`defaultSource(provider, profile)` reads that profile's folder only), `server/src/usage/routes.ts:24-60` (one `UsageService` per provider and profile, made on first use; `/usage?provider=&period=&profile=`, default the window's profile; `/usage/reset` takes `profile` too)
- Modify: `web/src/core/sdk/routes.ts:65-66`, `web/src/plugins/usage/UsageView.tsx` (resource key gains `profile`; a profile switch in the tab's head with `ProfileMark`-like icon and name, only with two or more profiles), `web/src/core/i18n/*.ts`
- Modify: `mobile/app/lib/usage/` (the phone's usage view asks for its window's profile)
- Test: `server/src/usage/routes.test.ts`, `server/src/usage/store.test.ts`, `web/src/plugins/usage/UsageView.test.tsx`

**Interfaces:**
- Consumes: `profileDirs`, `ProfileStore.list` (Task 1); `ProfileTag` (Task 3); `profilesResource` (Task 7).
- Produces: `usageDir(profile: ProfileId = 'main'): string`; `defaultSource(provider: UsageProvider, profile: ProfileId = 'main'): UsageSource`; `UsageReport.profile: string`.

- [ ] **Step 1: Write the failing tests**: `a work profile's transcripts count only in its own report`; `limit records of a work agent land in the work store`; `the report defaults to the window's profile`; `the Usage tab switches profiles only when there are two`.
- [ ] **Step 2: Run** `rtk test npx vitest run server/src/usage web/src/plugins/usage` — Expected: FAIL.
- [ ] **Step 3: Implement.** The main store keeps its path and files, so existing history stays.
- [ ] **Step 4: Run** the same and `cd mobile/app && flutter test test/usage*` — Expected: PASS.
- [ ] **Step 5: Commit** `gh-776: usage per account`

### Task 11: Docs and a live check

**Files:**
- Modify: `docs/guide.md` (Profiles: create, put a project in one, move, delete), `docs/architecture.md` (the profile store, agent env, the SDK worker, `HostWindow.profile`)

- [ ] **Step 1: Write** the two sections, short, in the docs' own style.
- [ ] **Step 2: Live check** on port 4790 with a temp `NOTA_BENE_HOME` and a temp project: create `Work`, open the project in it, confirm the Claude agent asks to sign in (its own folder, not main's), move it back to `Personal`, delete `Work` with "Move to main". Read back `<state>/profiles.json` and the Trash.
- [ ] **Step 3: Run** `rtk test npm test`, `npx tsc -b`, `npm run build -w web`, `npm run e2e` — Expected: all pass.
- [ ] **Step 4: Commit** `gh-776: docs: profiles`
