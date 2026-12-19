import fs from 'node:fs';
import path from 'node:path';
import { EFFORT_LEVELS, ALL_MODES, isThemeId, isUiLang, isUiScale } from '@nota-bene/shared';
import type { AgentEffort as EffortLevel, AgentMode as Mode, AgentProvider, ModelChoice } from '@nota-bene/shared';
import { withLock, writeJsonAtomic } from './atomicFile.ts';
import { serverStateDir } from './state.ts';

/** ask: a permission, a plan or a question waits for the user; done: a turn ended (or failed). */
export type Sounds = { ask: boolean; done: boolean };
export const DEFAULT_SOUNDS: Sounds = { ask: true, done: false };
const isSounds = (v: unknown): v is Sounds => {
  const s = v as Sounds;
  return !!s && typeof s === 'object' && typeof s.ask === 'boolean' && typeof s.done === 'boolean';
};

/** The choices for the shell of `! cmd` on Windows: `auto` takes Git Bash, else PowerShell 7, else Windows PowerShell 5.1. */
export const SHELL_CHOICES = ['auto', 'git-bash', 'pwsh', 'powershell', 'cmd'] as const;
export type ShellChoice = (typeof SHELL_CHOICES)[number];
const isShellChoice = (v: unknown): v is ShellChoice => (SHELL_CHOICES as readonly unknown[]).includes(v);

/** `auto` or an ISO 639 language code, as Whisper takes it (en, ru, yue). */
export const isDictationLang = (v: unknown): v is string => typeof v === 'string' && (v === 'auto' || /^[a-z]{2,3}$/.test(v));
const isEffort = (v: unknown): v is EffortLevel => (EFFORT_LEVELS as readonly unknown[]).includes(v);
const isMode = (v: unknown): v is Mode => (ALL_MODES as readonly unknown[]).includes(v);
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
const is = <T>(test: (v: unknown) => v is T) => (v: unknown): T | undefined => (test(v) ? v : undefined);
let reported = false; // a broken file is reported once per process, not on every read

/**
 * The server-wide prefs, one for every agent (Settings → Defaults unless said): each one's check of a stored or posted
 * value, which gives it back as it is kept, or undefined. The reader, `setPref` and POST /system/prefs follow this table.
 */
export const GLOBAL_PREFS = {
  /** the mode of a project with no entry in `modes` (absent = auto) */
  defaultMode: is(isMode),
  /** the UI language, of every window of this user (not per project, not per port) */
  lang: is(isUiLang),
  /** the interface scale, like the language */
  uiScale: is(isUiScale),
  theme: is(isThemeId),
  /** asking npm for a newer version (absent = on) */
  updateCheck: is(isBool),
  /** the audit log of system events (absent = on) */
  audit: is(isBool),
  /** which events a tab nobody looks at sounds for (absent = `ask` only) */
  sounds: (v: unknown): Sounds | undefined => (isSounds(v) ? { ask: v.ask, done: v.done } : undefined),
  /** dictation with Whisper on the host: on only after the install (dictation/routes.ts) */
  whisper: is(isBool),
  /** the spoken language of dictation and voice messages: `auto` (detect it) or an ISO 639 code (dictation/routes.ts) */
  dictationLang: is(isDictationLang),
  /** the shell of `! cmd` runs on Windows (absent = auto); other systems run $SHELL whatever it says */
  shell: is(isShellChoice),
  /** the open projects in a rail on the left (absent = on) */
  projectRail: is(isBool),
};
export type GlobalPref = keyof typeof GLOBAL_PREFS;
type GlobalPrefs = { [K in GlobalPref]?: NonNullable<ReturnType<(typeof GLOBAL_PREFS)[K]>> };

export type Prefs = GlobalPrefs & {
  /** `[prefsKey(provider, root)]`: the mode that agent's sessions in a project dir start in; absent = `defaultMode` */
  modes: Record<string, Mode>;
  /**
   * `[prefsKey(provider, root)]`: the model (and effort) a project's next session of that agent starts with; absent = the
   * agent's default. Issue 662: an entry keyed by the folder alone (before it) is never read: it cannot say whose model it is
   */
  models: Record<string, ModelChoice>;
  /** `[prefsKey(provider, root)]`: idle compaction of that agent's sessions in a project dir; absent = on (the default) */
  idleCompact: Record<string, boolean>;
};

/** The per-project settings are an agent's: a server holds agents of several providers on one folder. */
export const PER_AGENT = ['modes', 'models', 'idleCompact'] as const;

/** The key of `provider`'s setting for `dir` in each of PER_AGENT. The dir is the real one: a symlinked path and its target share it. */
export function prefsKey(provider: AgentProvider, dir: string): string {
  let real: string;
  try {
    real = fs.realpathSync.native(dir);
  } catch {
    real = path.resolve(dir);
  }
  return `${provider}:${real}`;
}

function file(): string {
  return path.join(serverStateDir(), 'prefs.json');
}

/** A missing or corrupt file gives the defaults; corruption is logged once. */
export function readPrefs(): Prefs {
  let raw: string;
  try {
    raw = fs.readFileSync(file(), 'utf8');
  } catch {
    return { modes: {}, models: {}, idleCompact: {} };
  }
  try {
    const data: unknown = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('prefs.json is not an object');
    const stored = data as Record<string, unknown>;
    const { modes, models, idleCompact } = stored;
    const out: Prefs = { modes: {}, models: {}, idleCompact: {} };
    if (modes && typeof modes === 'object' && !Array.isArray(modes)) {
      for (const [k, v] of Object.entries(modes)) if (isMode(v)) out.modes[k] = v;
    }
    if (models && typeof models === 'object' && !Array.isArray(models)) {
      for (const [k, v] of Object.entries(models)) {
        const c = v as { model?: unknown; effort?: unknown } | null;
        if (c && typeof c === 'object' && typeof c.model === 'string' && c.model) {
          out.models[k] = { model: c.model, ...(isEffort(c.effort) ? { effort: c.effort } : {}) };
        }
      }
    }
    if (idleCompact && typeof idleCompact === 'object' && !Array.isArray(idleCompact)) {
      for (const [k, v] of Object.entries(idleCompact)) if (typeof v === 'boolean') out.idleCompact[k] = v;
    }
    for (const k of Object.keys(GLOBAL_PREFS) as GlobalPref[]) {
      const v = GLOBAL_PREFS[k](stored[k]);
      if (v !== undefined) Object.assign(out, { [k]: v });
    }
    return out;
  } catch (e) {
    if (!reported) {
      reported = true;
      console.error('[prefs] ignoring unreadable prefs.json:', e);
    }
    return { modes: {}, models: {}, idleCompact: {} };
  }
}

/** The raw prefs object for a read-modify-write. A corrupt file is copied to prefs.json.corrupt before it is replaced. */
function loadRaw(): Record<string, unknown> {
  let text: string;
  try {
    text = fs.readFileSync(file(), 'utf8');
  } catch {
    return {};
  }
  try {
    const data: unknown = JSON.parse(text);
    if (data && typeof data === 'object' && !Array.isArray(data)) return data as Record<string, unknown>;
  } catch {
    // fall through to the backup
  }
  try {
    fs.copyFileSync(file(), `${file()}.corrupt`);
  } catch {
    // best effort
  }
  return {};
}

export function setModePref(provider: AgentProvider, dir: string, mode: Mode): void {
  // merge into the raw object: unknown top-level keys and other projects' entries survive the save
  updateRawPrefs((raw) => {
    const modes = raw.modes && typeof raw.modes === 'object' && !Array.isArray(raw.modes) ? (raw.modes as Record<string, unknown>) : {};
    modes[prefsKey(provider, dir)] = mode;
    raw.modes = modes;
  });
}

/** the project's model choice for `provider`; atomic like setModePref */
export function setModelPref(provider: AgentProvider, dir: string, choice: ModelChoice): void {
  updateRawPrefs((raw) => {
    const m = raw.models && typeof raw.models === 'object' && !Array.isArray(raw.models) ? (raw.models as Record<string, unknown>) : {};
    m[prefsKey(provider, dir)] = { model: choice.model, ...(choice.effort ? { effort: choice.effort } : {}) };
    raw.models = m;
  });
}

export function setIdleCompactPref(provider: AgentProvider, dir: string, on: boolean): void {
  updateRawPrefs((raw) => {
    const m = raw.idleCompact && typeof raw.idleCompact === 'object' && !Array.isArray(raw.idleCompact) ? (raw.idleCompact as Record<string, unknown>) : {};
    m[prefsKey(provider, dir)] = on;
    raw.idleCompact = m;
  });
}

/** Read-modify-write of the raw prefs object, locked against other windows' (issue 562): unknown keys survive. */
export function updateRawPrefs(fn: (raw: Record<string, unknown>) => void): void {
  const f = file();
  withLock(f, () => {
    const raw = loadRaw();
    fn(raw);
    writeJsonAtomic(f, raw, { space: 2 });
  });
}

/** One of GLOBAL_PREFS, as its check gave it back. */
export function setPref<K extends GlobalPref>(key: K, value: NonNullable<Prefs[K]>): void {
  updateRawPrefs((raw) => void (raw[key] = value));
}
