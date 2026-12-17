# Profiles and logins: several subscriptions, work kept apart, in one Nota Bene

Issue 776. Mockup: [2026-12-17-agent-profiles-mockup.html](2026-12-17-agent-profiles-mockup.html) (open it in Nota Bene).

## Intent

Two kinds of people, both seen among users:

1. **Several subscriptions** (3–4 Claude or Codex plans). One runs out mid-task; they want to go on with the same
   conversation on the next one, from the window, without restarting anything. Settings, MCP, skills and history are
   the same for all of them: one person.
2. **Personal and work accounts.** One place to work with agents, but work projects run only under the work account,
   with its own MCP servers and skills, and it is plain at a glance which project is which. Leaving the job means
   removing the work side cleanly.

Today every window of a server uses the one Claude login and the one Codex login of the account the server runs as;
the only separation is a second server with other `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `NOTA_BENE_HOME`.

## Goals

- **Profile**: a named set of agent settings (MCP, skills, `CLAUDE.md`, history) with its own logins of every agent
  (Claude, Codex, omp); an icon (uploaded PNG/SVG, else its first letter) and a colour. Every project belongs to one
  profile.
- **Login**: one subscription inside a profile. A window switches the login its agent uses; the conversation goes on.
- One server, one rail, one project list, one phone pairing for all profiles.
- The same groups, marks and chip wherever projects are shown: this computer, a remote one, the phone.
- Nothing changes for someone with one profile: no groups, no marks, no extra field.

## Non-goals

- Switching on a limit by itself: the person decides (a button, not a setting).
- Per-window profiles: the profile is the project's.
- Sharing one login between profiles.
- Managing profiles from the phone or from another computer: they are managed in the Settings of the computer they
  are on.

## Anti-goals

- A work project silently running under the personal account (or the other way): the worst failure here.
- Losing a conversation when its project moves to another profile.
- Breaking Claude Code in the terminal: the main profile stays `~/.claude` (or the `CLAUDE_CONFIG_DIR` the server was
  started with) and `~/.codex` (or `CODEX_HOME`).
- Text in the UI that explains what the layout already shows.

## Constraints

- Sign-in is the existing one from the window (#769, #771): a link and a code; it must work from the phone too.
- A Claude session signed in with a `setup-token` token has only the inference scope: Claude in Chrome is off for it.
- Claude keeps a login per config folder (on macOS a Keychain entry keyed by the folder): one config folder per
  profile gives each profile its own login.
- The server reads `CLAUDE_CONFIG_DIR` / `CODEX_HOME` globally today (`sessions.ts`, `idle.ts`, `agent/choice.ts`,
  `usage/importer.ts`, `system.ts`): these become per-profile.
- omp keeps its settings and logins in its agent folder (`~/.omp/agent`); Pi, which omp forks, moves it with
  `PI_CODING_AGENT_DIR`.
- Every string in all `LANGS`; boundaries (`scripts/boundaries.test.ts`); deleting goes to the Trash, never erasing.

## Approaches

1. **A separate server per profile** (a `claude-work` wrapper or `nota-bene --profile work` setting the three variables).
   Nearly free and works today, but two tabs, two project lists, the phone sees one; a `/nb` from a plain terminal
   lands in the wrong one. Not "one place to work", and no answer for case 1.
2. **One server; the profile is the project's, the login the window's** (chosen). The server starts each window's
   agent with its profile's folders; the window switches the login. Both cases in one model; costs making the
   server's global config readers per-profile.
3. **Logins only, no profiles** (a token per subscription, shared `~/.claude`). Solves case 1, not case 2 (work needs
   its own MCP and skills).

The user chose 2 and the layout below in the mockup review.

## Design

### Where each thing is done

| Action | Where |
|---|---|
| Switch the login | the window: the usage meter in the composer bar (`week 100% · Team ▴`) opens the profile's logins with their usage, and **+ Add login** |
| Run out of a limit | a card in the chat: «Limit of “Claude · Team” reached · until Mon 09:00 · [Continue on Team 2]» |
| Put a project in a profile | the project list: the row's menu **Profile ▸**, or dragging it to another group; **Open folder** has a **Profile** field |
| Create, rename, recolour, change icon, delete a profile; add or remove logins | Settings → Profiles |

The window header shows only the profile's chip (icon + name). It sets nothing.

### Showing profiles (only when there are two or more)

- Rail and project list are grouped by profile; the group starts with the profile's icon (rail) or icon and name (list).
- Every tile has a strip of its profile's colour at the bottom. A remote project keeps its laptop corner and stands
  in the group of its profile.
- The window header carries the profile chip.
- The same on a remote computer's projects and on the phone: each project carries its profile's name, colour and icon
  from the computer it runs on, so every place draws the same groups.

### Logins

- The meter's menu lists only the logins of the project's profile, for that window's agent (Claude logins in a Claude
  window, Codex in a Codex one). One login: the meter has no menu.
- Picking a login restarts the agent on it and resumes the same session.
- **+ Add login** runs the existing sign-in into the project's profile (the one exception to "manage in Settings":
  it is where the need arises).
- The limit card offers the next login of the profile with room left; with none, it offers **+ Add login**.

### Profiles

- The main profile is the server's current Claude and Codex folders; it can be renamed, not deleted.
- **New profile**: name, icon (upload, optional), colour, **Empty** (default) or **Copy of “<main>”** (MCP and skills
  as they are now, then separate), **Create and sign in** (the existing sign-in, into the new profile).
- **Moving a project**: its running agent restarts under the new profile and its current conversation moves with it
  (the session file is copied into the new profile's history) so it resumes there.
- **Deleting** (left the job): the dialog lists its projects: **Remove from the list** (default; files untouched) or
  **Move to “<main>”**. Its logins are signed out, its agents stop, its folders go to the Trash.

### Needing the person: always a sound

Every state that waits for the person sounds the `ask` cue and counts as "waiting" (the `!` badge, Inbox "Waiting for
you"): today's permission, plan and question, and now the limit card and a sign-in the agent needs. Today's rules stay
(once per prompt, only when no tab of it is looked at, the Settings switch).

### Calls made after the builder check (the user may overrule)

- **A profile is per folder**, whatever the agent: all of a folder's agents run under its profile. A folder with no
  profile is in the main one. **Open folder** proposes the profile of the projects in the same parent folder when they
  agree, else the main one.
- **Every way of opening a folder uses its profile**: the list, `nota-bene <folder>`, `/nb`, the phone's Recent. A
  server started with a profile's `CLAUDE_CONFIG_DIR` puts a new folder in that profile.
- **`/nb` with a session from another profile asks first** (user): the window opens on a card «Conversation from “Personal” ·
  [Move to “Work”] [New conversation]». It waits for the person, so it sounds `ask`. Moving brings the session file
  along, as a project move does; **New conversation** leaves it where it was and starts a fresh one.
- **Moving a project moves all its sessions** (not a copy): history stays in one profile only, nothing counts twice in
  usage, and the project's session list keeps its history.
- **Deleting with "Remove from the list"** trashes Nota Bene's own records of those projects too (compaction
  archives, comments, recordings, seen and recent entries). With "Move to main" they stay.
- **omp is in profiles from phase 1** (user: a profile and a folder can have logins of several providers): each
  profile has its own omp folder, passed to omp the way Claude and Codex get theirs. Sign-in to omp stays `omp login`
  in a terminal with that folder until Nota Bene signs omp in from the window (issue 781).
- **Usage is per signed-in account** (user): each account has its own usage and limits; the Usage tab opens on its
  window's account and switches between accounts. In phase 1 an account is a profile's login of that agent.
- **The phone groups by profile, not by computer, once there are two profiles**: the same groups as the desktop;
  the computer moves into the row.
- **Remote projects and the phone in phase 1** (user: the same UX everywhere): the profile travels with each window in
  the protocol. Groups of the same name from several computers are one group; a remote project keeps its laptop
  corner in it.

## Architecture: what changes

Today every agent inherits the server's environment, so all of them share one Claude, one Codex and one omp folder,
and the readers of those folders take them from `process.env`. After: the server knows which profile a folder is in
and starts each agent with that profile's folders; everything that reads an agent folder is given the profile's one.
The profile also travels with every window to the browser, remote computers and the phone.

```mermaid
flowchart TB
  subgraph Show["where profiles are shown"]
    direction LR
    WEB["web: Settings, Profiles; grouped rail and list; chip"]
    PHONE["mobile: groups, chip"]
    REM["another computer"]
  end
  HW["HostWindow.profile: shared/, mobile/protocol"]
  subgraph Server["server/: one process"]
    direction LR
    PR["profileRoutes, profileMove"] --> PS["profiles.ts"]
    PS --> ENV["agentEnv(profile, provider)"]
    ENV --> MAIN["main.ts: backendFor"]
    ENV --> RD["folder readers"]
    PS --> PJ["projects.ts: rows"]
  end
  subgraph Kids["agent processes, started with the profile's env"]
    direction LR
    C["Claude: SDK query"]
    X["Codex: CodexRpc"]
    O["omp: AcpRpc"]
  end
  subgraph Disk["agent folders"]
    direction LR
    MF["main: ~/.claude, ~/.codex, ~/.omp/agent"]
    PF["state/profiles/id: claude, codex, omp"]
  end
  WEB --> PR
  PJ --> HW
  HW --> WEB
  HW --> PHONE
  HW --> REM
  MAIN --> C
  MAIN --> X
  MAIN --> O
  Kids --> Disk
  RD --> Disk
  PR -- "move, delete" --> Disk

  classDef new fill:#d6f5d6,stroke:#2e7d32,color:#10240f
  classDef changed fill:#fff1c2,stroke:#b8860b,color:#2b2100
  class PR,PS,ENV,PF new
  class WEB,PHONE,REM,HW,MAIN,RD,PJ,C,X,O changed
```

Green: new. Yellow: changed. Unchanged parts (EventHub, SessionManager, the adapters' event mapping, files, comments)
are left out.

| Where | Change |
|---|---|
| `server/src/profiles.ts` (new) | `<state>/profiles.json`: profiles (id, name, colour, icon file, main) and folder to profile; `profileOf(root)`; `agentEnv(profile, provider)` gives `CLAUDE_CONFIG_DIR`, `CODEX_HOME` or omp's folder variable, nothing for the main profile |
| `server/src/profileRoutes.ts`, `profileMove.ts` (new) | create, edit, delete; move a folder: stop its agents, move its sessions' files, restart; delete: sign out, trash folders, remove or move projects |
| `server/src/main.ts` `backendFor` | takes the agent's profile; `sdkBackend` passes `env` to `query()`, `codexBackend` and `ompBackend` pass it to their RPC spawn (both already take `env`) |
| `sessions.ts`, `idle.ts`, `agent/choice.ts`, `usage/importer.ts`, `system.ts`, `agent/claude/login.ts` | take the folder from the agent's profile instead of `process.env` |
| `projects.ts`, `recent.ts`, `shared/src/host.ts` | running and recent rows carry the profile; `HostWindow.profile` goes to remote computers and the phone (`npm run gen:protocol`) |
| `web/`, `mobile/` | see below |

### Frontend and mobile

One rule for both: a row already carries everything needed to draw its profile, `profile: { id, name, colour, icon }`
(the icon is a version hash, fetched like a project picture, issue 565). The same shape for this computer's rows, a
remote computer's and the phone's, so grouping never looks anything up. Groups merge by name; with fewer than two
profiles there are no heads, strips or chip.

```mermaid
flowchart TB
  subgraph Srv["server"]
    ROWS["projects list and host stream: rows with profile"]
    PAPI["profile routes"]
  end
  subgraph Web["web/src/plugins/projects"]
    API["api.ts: row.profile, profilesResource, moves"]
    GRP["rows.ts: groupByProfile"]
    RAIL["ProjectRail, Tile: groups, strip"]
    LIST["ProjectsList: groups, Profile menu, drag"]
    START["Starter: Profile field"]
    CHIP["ProjectTitle: chip"]
    SETS["Profiles.tsx: Settings, Profiles; dialogs"]
    MARK["ProfileMark.tsx: icon or letter on colour"]
  end
  subgraph Mob["mobile/app/lib"]
    GEN["protocol.g.dart: HostWindow.profile"]
    HS["hosts/hosts_screen.dart: profile groups"]
    PI["hosts/project_icon.dart: strip"]
    CH["chat/chat_header.dart: chip"]
  end
  ROWS --> API
  PAPI --> API
  API --> GRP
  GRP --> RAIL
  GRP --> LIST
  API --> START
  API --> CHIP
  API --> SETS
  MARK --> RAIL
  MARK --> LIST
  MARK --> CHIP
  MARK --> SETS
  ROWS --> GEN
  GEN --> HS
  GEN --> PI
  GEN --> CH

  classDef new fill:#d6f5d6,stroke:#2e7d32,color:#10240f
  classDef changed fill:#fff1c2,stroke:#b8860b,color:#2b2100
  class PAPI,GRP,SETS,MARK new
  class ROWS,API,RAIL,LIST,START,CHIP,GEN,HS,PI,CH changed
```

**Web.** No new plugin: the projects plugin already owns the rail, the list, Open folder and the header title, so
profiles live there. Feature folders import only `@/sdk` (`scripts/boundaries.test.ts`), and nothing outside the
plugin needs a profile in phase 1.

| File | Change |
|---|---|
| `projects/api.ts` | `RunningRow`, `RecentRow`: `profile`; `profilesResource` (`/api/profiles`); `setProfile(root, id)`, create, edit, delete |
| `projects/rows.ts` | `ProjectRow.profile`; `groupByProfile(rows)`: the main profile first, then by name; inside a group today's order |
| `projects/ProfileMark.tsx` (new) | the profile's icon, or its first letter on its colour: rail and list heads, chip, Settings |
| `projects/Tile.tsx`, `ProjectRail.tsx` | the colour strip at a tile's bottom; a group head with the icon |
| `projects/ProjectSwitcher.tsx` | `ProjectsList` (the list, Home's panel too): group heads, **Profile ▸** in the row menu, drag between groups; `ProjectTitle`: the chip |
| `projects/Starter.tsx` | the **Profile** field in Open folder, its proposal from the server |
| `projects/Profiles.tsx` (new) | Settings → Profiles, through the plugin's `settings` (as `settings.tsx` adds the rail row): cards, the new-profile and delete dialogs |
| `core/i18n` | every new string in all `LANGS` |

The `/nb` card (and later the limit card) is a question the server puts in the feed, the same item as an agent's
question: the `!` badge, Inbox "Waiting for you" and the `ask` sound come with it, so `core/shell/sounds.ts` does not
change.

**Mobile.** The phone gets `HostWindow.profile` from `npm run gen:protocol`; no new requests.

| File | Change |
|---|---|
| `mobile/protocol` | regenerated: `HostWindow.profile`, `HostRecent.profile` |
| `hosts/hosts_screen.dart` | with two or more profiles the list groups by profile, merged across computers by name, as on the desktop; a row names its computer when there are two or more; a computer's connection state (connecting, offline) stays as a slim line above the groups. With one profile: today's groups by computer |
| `hosts/project_icon.dart` | the colour strip under a project's picture; `store/project_icons.dart` also fetches profile icons (same version hashes) |
| `chat/chat_header.dart` | the chip |

## Left to the builder

- Where profile folders live (proposed: `<state>/profiles/<id>/claude` and `/codex`; the path is shown in Settings so
  the terminal can use it with `CLAUDE_CONFIG_DIR`).
- How several Claude logins share one profile: a `setup-token` token per login passed as `CLAUDE_CODE_OAUTH_TOKEN`
  (loses Claude in Chrome), or a separate credential store per login with the profile's settings shared. Spike first;
  the same for Codex (`auth.json` in `CODEX_HOME`).
- Where a login's name, plan and usage come from, and how a limit is detected from each backend.
- How the session file is found and copied on a move (Claude keys it by the project path).
- omp's folder variable: `PI_CODING_AGENT_DIR` per Pi's docs; check it on omp itself (it may be `PI_CONFIG_DIR` or
  its own name); issue 781).

## Phases

1. **Profiles** (what the user needs now): profiles in Settings, project membership, grouping and marks on this
   computer, remote ones and the phone, per-profile folders of all three agents, moving and deleting, the `/nb` card
   and its sound. One login per agent per profile.
2. **Several logins per profile**: the meter menu, the limit card, + Add login.
3. **Sounds** for the limit card and sign-in (with phase 2; sign-in can come with phase 1).
