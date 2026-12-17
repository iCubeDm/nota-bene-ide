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

- **Profile**: a named set of agent settings (MCP, skills, `CLAUDE.md`, history) with its own logins; an icon
  (uploaded PNG/SVG, else its first letter) and a colour. Every project belongs to one profile.
- **Login**: one subscription inside a profile. A window switches the login its agent uses; the conversation goes on.
- One server, one rail, one project list, one phone pairing for all profiles.
- Nothing changes for someone with one profile: no groups, no marks, no extra field.

## Non-goals

- Switching on a limit by itself: the person decides (a button, not a setting).
- Per-window profiles: the profile is the project's.
- Sharing one login between profiles.
- The phone app in the first phase (it shows profiles later, see Phases).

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
- Every string in all `LANGS`; boundaries (`scripts/boundaries.test.ts`); deleting goes to the Trash, never erasing.

## Approaches

1. **A separate server per profile** (a `claude-dh` wrapper or `nota-bene --profile dh` setting the three variables).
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
- **Every way of opening a folder uses its profile**: the list, `nota-bene <folder>`, `/nb`, the phone's Recent. `/nb`
  handing over a session from another profile's history brings the session file along, as a move does. A server
  started with a profile's `CLAUDE_CONFIG_DIR` puts a new folder in that profile.
- **Moving a project moves all its sessions** (not a copy): history stays in one profile only, nothing counts twice in
  usage, and the project's session list keeps its history.
- **Deleting with "Remove from the list"** trashes Nota Bene's own records of those projects too (compaction
  archives, comments, recordings, seen and recent entries). With "Move to main" they stay.
- **omp** stays outside profiles in phase 1: in a project of a non-main profile omp is not offered, so it never runs
  there under the main account.
- **A remote project** shows in the group of its computer's profile with that name (the other computer reports its
  profile's name, colour and icon: a protocol change, phase 4 with the phone). Until then remote projects sit after
  the groups, as today.

## Left to the builder

- Where profile folders live (proposed: `<state>/profiles/<id>/claude` and `/codex`; the path is shown in Settings so
  the terminal can use it with `CLAUDE_CONFIG_DIR`).
- How several Claude logins share one profile: a `setup-token` token per login passed as `CLAUDE_CODE_OAUTH_TOKEN`
  (loses Claude in Chrome), or a separate credential store per login with the profile's settings shared. Spike first;
  the same for Codex (`auth.json` in `CODEX_HOME`).
- Where a login's name, plan and usage come from, and how a limit is detected from each backend.
- How the session file is found and copied on a move (Claude keys it by the project path).

## Phases

1. **Profiles** (what the user needs now): profiles in Settings, project membership, grouping and marks, per-profile
   agent folders, moving and deleting. One login per profile.
2. **Several logins per profile**: the meter menu, the limit card, + Add login.
3. **Sounds** for the limit card and sign-in (with phase 2; sign-in can come with phase 1).
4. The phone: groups and the chip.
