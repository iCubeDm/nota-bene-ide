// A new profile may start from the main profile's settings (issue 776): the configuration, never the sign-in or the history.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { profileDirs, type ProfileId } from './profiles.ts';
import { ensureStateDir, stateBaseDir } from './state.ts';

/** The main profile's own folders: where the Claude CLI and Codex look when nothing overrides them. */
export type MainFolders = { claude: string; claudeJson: string; codex: string };

export function mainFolders(env: NodeJS.ProcessEnv = process.env): MainFolders {
  const claude = env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  // the CLI keeps `.claude.json` inside CLAUDE_CONFIG_DIR when it is set, else beside `~/.claude`
  return { claude, claudeJson: env.CLAUDE_CONFIG_DIR ? path.join(claude, '.claude.json') : path.join(os.homedir(), '.claude.json'), codex: env.CODEX_HOME || path.join(os.homedir(), '.codex') };
}

const CLAUDE_ITEMS = ['settings.json', 'CLAUDE.md', 'skills', 'agents', 'commands', 'plugins'];
const CODEX_ITEMS = ['config.toml', 'AGENTS.md', 'prompts', 'skills'];

/** Copies what is there and skips what is not; a file already in the target stays as it is, so a re-run is harmless. */
function copyItems(from: string, to: string, items: string[]): void {
  for (const item of items) {
    const src = path.join(from, item);
    if (!fs.existsSync(src)) continue;
    fs.cpSync(src, path.join(to, item), { recursive: true, force: false, errorOnExist: false });
  }
}

/** Only `mcpServers` of `.claude.json` (the rest of that file is the account's), into the target's own, unless it has one. */
function copyMcpServers(from: string, to: string): void {
  let mcpServers: unknown;
  try {
    mcpServers = (JSON.parse(fs.readFileSync(from, 'utf8')) as { mcpServers?: unknown } | null)?.mcpServers;
  } catch {
    return; // missing or not JSON: nothing to copy
  }
  if (!mcpServers || typeof mcpServers !== 'object' || Array.isArray(mcpServers)) return;
  try {
    fs.writeFileSync(to, JSON.stringify({ mcpServers }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
}

/** Never the sign-in (`.credentials.json`, `auth.json`), the sessions or the history: they are not in the lists above. */
export function copyMain(to: ProfileId, from: MainFolders = mainFolders(), base: string = stateBaseDir()): void {
  const dirs = profileDirs(to, base);
  if (!dirs) return; // main is the source
  const claude = ensureStateDir(dirs.claude);
  const codex = ensureStateDir(dirs.codex);
  copyItems(from.claude, claude, CLAUDE_ITEMS);
  copyMcpServers(from.claudeJson, path.join(claude, '.claude.json'));
  copyItems(from.codex, codex, CODEX_ITEMS);
}
