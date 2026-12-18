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

const CLAUDE_ITEMS = ['CLAUDE.md', 'skills', 'agents', 'commands', 'plugins'];
const CODEX_ITEMS = ['AGENTS.md', 'prompts', 'skills'];
/** What in Claude's settings.json signs in (a key, a token, a script that fetches one): main's account, never the copy's. */
const CLAUDE_AUTH = ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport'];
const CLAUDE_AUTH_ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK'];
/** A model provider's token written into Codex's config.toml (`env_key` names a variable instead, and stays). */
const CODEX_AUTH_LINE = /^[ \t]*experimental_bearer_token[ \t]*=.*(?:\r?\n|$)/gm;

/** Copies what is there and skips what is not; a file already in the target stays as it is, so a re-run is harmless. */
function copyItems(from: string, to: string, items: string[]): void {
  for (const item of items) copyTree(path.join(from, item), path.join(to, item), new Set());
}

/**
 * `src` into `to` with what a link points to, never the link: a linked folder of main's would be shared, and the copy's
 * writes would go through. A dangling link, and a link to a folder being copied (a loop), are skipped. `within`: the real
 * paths of the folders being copied.
 */
function copyTree(src: string, to: string, within: Set<string>): void {
  let real: string, st: fs.Stats;
  try {
    real = fs.realpathSync(src);
    st = fs.statSync(real);
  } catch {
    return; // not there, dangling, or a loop of links (ELOOP)
  }
  if (st.isFile()) return writeCopy(real, to);
  if (!st.isDirectory() || within.has(real)) return;
  within.add(real);
  fs.mkdirSync(to, { recursive: true, mode: 0o700 });
  for (const n of fs.readdirSync(real)) copyTree(path.join(real, n), path.join(to, n), within);
  within.delete(real);
}

/** `from` into a new file `to`; one already there stays as it is. */
function writeCopy(from: string, to: string): void {
  try {
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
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
  writeNew(to, JSON.stringify({ mcpServers }, null, 2) + '\n');
}

/** `text` into a new file `to`; one already there stays as it is. */
function writeNew(to: string, text: string): void {
  try {
    fs.writeFileSync(to, text, { flag: 'wx', mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
}

/** Claude's settings without what signs in (as they are when nothing does); one that is not a JSON object cannot be
 *  checked, so it stays out. */
function copySettings(from: string, to: string): void {
  let text: string, settings: Record<string, unknown>;
  try {
    text = fs.readFileSync(from, 'utf8');
    settings = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return;
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return;
  const env = settings.env && typeof settings.env === 'object' ? settings.env as Record<string, unknown> : {};
  const auth = [...CLAUDE_AUTH.filter((k) => k in settings), ...CLAUDE_AUTH_ENV.filter((k) => k in env)];
  if (!auth.length) return writeNew(to, text);
  for (const k of CLAUDE_AUTH) delete settings[k];
  for (const k of CLAUDE_AUTH_ENV) delete env[k];
  writeNew(to, JSON.stringify(settings, null, 2) + '\n');
}

/** Codex's config without a provider's token written into it. */
function copyConfig(from: string, to: string): void {
  let text: string;
  try { text = fs.readFileSync(from, 'utf8'); } catch { return; }
  writeNew(to, text.replace(CODEX_AUTH_LINE, ''));
}

/** Never the sign-in (`.credentials.json`, `auth.json`, a key or token in the settings), the sessions or the history. */
export function copyMain(to: ProfileId, from: MainFolders = mainFolders(), base: string = stateBaseDir()): void {
  const dirs = profileDirs(to, base);
  if (!dirs) return; // main is the source
  const claude = ensureStateDir(dirs.claude);
  const codex = ensureStateDir(dirs.codex);
  copyItems(from.claude, claude, CLAUDE_ITEMS);
  copySettings(path.join(from.claude, 'settings.json'), path.join(claude, 'settings.json'));
  copyMcpServers(from.claudeJson, path.join(claude, '.claude.json'));
  copyItems(from.codex, codex, CODEX_ITEMS);
  copyConfig(path.join(from.codex, 'config.toml'), path.join(codex, 'config.toml'));
}
