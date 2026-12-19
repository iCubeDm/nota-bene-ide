import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prefsKey, readPrefs, setIdleCompactPref, setModePref, setModelPref, setPref } from './prefs.ts';
import { quiet } from './quiet.ts';

let home: string;
const prevHome = process.env.NOTA_BENE_HOME;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-prefs-'));
  process.env.NOTA_BENE_HOME = home;
});
afterEach(() => {
  if (prevHome === undefined) delete process.env.NOTA_BENE_HOME; else process.env.NOTA_BENE_HOME = prevHome;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('prefs', () => {
  it('ignores the retired importedPrototype key and keeps it on write', () => {
    fs.writeFileSync(path.join(home, 'prefs.json'), JSON.stringify({ importedPrototype: true, modes: { [prefsKey('claude', '/a')]: 'plan' } }));
    expect(readPrefs().modes[prefsKey('claude', '/a')]).toBe('plan');
    setIdleCompactPref('claude', '/b', true);
    expect(JSON.parse(fs.readFileSync(path.join(home, 'prefs.json'), 'utf8')).importedPrototype).toBe(true);
  });

  it('defaults when the file is missing', () => {
    expect(readPrefs()).toEqual({ modes: {}, models: {}, idleCompact: {} });
  });
  it('dictationLang round-trips, and an invalid stored value reads as absent', () => {
    expect(readPrefs().dictationLang).toBeUndefined();
    setPref('dictationLang', 'fr');
    expect(readPrefs().dictationLang).toBe('fr');
    setPref('dictationLang', 'auto');
    expect(readPrefs().dictationLang).toBe('auto');
    fs.writeFileSync(path.join(home, 'prefs.json'), JSON.stringify({ dictationLang: 'Russian' }));
    expect(readPrefs().dictationLang).toBeUndefined();
  });
  it('the shell of ! commands round-trips, and a value that is no choice reads as absent (auto)', () => {
    expect(readPrefs().shell).toBeUndefined();
    setPref('shell', 'pwsh');
    expect(readPrefs().shell).toBe('pwsh');
    setPref('shell', 'auto');
    expect(readPrefs().shell).toBe('auto');
    fs.writeFileSync(path.join(home, 'prefs.json'), JSON.stringify({ shell: 'fish' }));
    expect(readPrefs().shell).toBeUndefined();
  });
  it('stores a mode per project dir and keeps the others', () => {
    setModePref('claude', '/a', 'plan');
    setModePref('claude', '/b', 'default');
    expect(readPrefs().modes).toEqual({ [prefsKey('claude', '/a')]: 'plan', [prefsKey('claude', '/b')]: 'default' });
  });
  it('a symlinked dir shares the real dir key', () => {
    fs.mkdirSync(path.join(home, 'real'));
    fs.symlinkSync(path.join(home, 'real'), path.join(home, 'link'));
    setModePref('claude', path.join(home, 'link'), 'acceptEdits');
    expect(readPrefs().modes[prefsKey('claude', path.join(home, 'real'))]).toBe('acceptEdits');
  });
  it('corrupt file falls back to defaults and is overwritten by the next save', () => {
    const printed = quiet();
    fs.writeFileSync(path.join(home, 'prefs.json'), '{');
    expect(readPrefs()).toEqual({ modes: {}, models: {}, idleCompact: {} });
    setModePref('claude', '/a', 'plan');
    expect(readPrefs().modes[prefsKey('claude', '/a')]).toBe('plan');
    expect(printed()).toEqual([expect.stringContaining('[prefs] ignoring unreadable prefs.json')]);
  });
  it('keeps a known interface scale, drops any other', () => {
    fs.writeFileSync(path.join(home, 'prefs.json'), JSON.stringify({ uiScale: 1.5 }));
    expect(readPrefs().uiScale).toBe(1.5);
    fs.writeFileSync(path.join(home, 'prefs.json'), JSON.stringify({ uiScale: 3 }));
    expect('uiScale' in readPrefs()).toBe(false);
  });
  it('theme: kept when known, dropped when not', () => {
    fs.writeFileSync(path.join(home, 'prefs.json'), JSON.stringify({ theme: 'plannotator' }));
    expect(readPrefs().theme).toBe('plannotator');
    fs.writeFileSync(path.join(home, 'prefs.json'), JSON.stringify({ theme: 'neon' }));
    expect('theme' in readPrefs()).toBe(false);
  });
  it('theme: a light theme round-trips through prefs.json', () => {
    setPref('theme', 'intellij-light');
    expect(JSON.parse(fs.readFileSync(path.join(home, 'prefs.json'), 'utf8')).theme).toBe('intellij-light');
    expect(readPrefs().theme).toBe('intellij-light');
  });
  it('drops unknown mode values', () => {
    fs.writeFileSync(path.join(home, 'prefs.json'), JSON.stringify({ modes: { '/a': 'bogus', '/b': 'plan' }, lang: 'en' }));
    expect(readPrefs()).toEqual({ modes: { '/b': 'plan' }, models: {}, lang: 'en', idleCompact: {} });
  });
  it('stores a model with its effort per project, keeps the others and the modes, drops an empty effort', () => {
    setModePref('claude', '/a', 'plan');
    setModelPref('claude', '/a', { model: 'opus', effort: 'high' });
    setModelPref('claude', '/b', { model: 'sonnet' });
    setModelPref('claude', '/b', { model: 'haiku' });
    expect(readPrefs().models).toEqual({ [prefsKey('claude', '/a')]: { model: 'opus', effort: 'high' }, [prefsKey('claude', '/b')]: { model: 'haiku' } });
    expect(readPrefs().modes[prefsKey('claude', '/a')]).toBe('plan');
  });
  it('drops malformed model entries and unknown efforts on read', () => {
    fs.writeFileSync(path.join(home, 'prefs.json'), JSON.stringify({ models: { '/a': 'opus', '/b': { model: '' }, '/c': { model: 'x', effort: 'ultra' }, '/d': { model: 'y', effort: 'max' } } }));
    expect(readPrefs().models).toEqual({ '/c': { model: 'x' }, '/d': { model: 'y', effort: 'max' } });
  });
  it('leaves no tmp file', () => {
    setModePref('claude', '/a', 'plan');
    expect(fs.readdirSync(home).filter((f) => f.includes('.tmp'))).toEqual([]);
  });
  it('a mode save keeps unknown top-level keys and other projects entries', () => {
    fs.writeFileSync(path.join(home, 'prefs.json'), JSON.stringify({ future: { x: 1 }, lang: 'ru', modes: { '/old': 'plan', '/odd': 'bogus' } }));
    setModePref('claude', '/a', 'default');
    expect(JSON.parse(fs.readFileSync(path.join(home, 'prefs.json'), 'utf8'))).toEqual({
      future: { x: 1 }, lang: 'ru', modes: { '/old': 'plan', '/odd': 'bogus', [prefsKey('claude', '/a')]: 'default' },
    });
  });
  it('idle compaction is stored per project, keeps the modes, and drops non-boolean values', () => {
    setModePref('claude', '/a', 'plan');
    setIdleCompactPref('claude', '/a', false);
    setIdleCompactPref('claude', '/b', true);
    expect(readPrefs()).toMatchObject({ modes: { [prefsKey('claude', '/a')]: 'plan' }, idleCompact: { [prefsKey('claude', '/a')]: false, [prefsKey('claude', '/b')]: true } });
    fs.writeFileSync(path.join(home, 'prefs.json'), JSON.stringify({ modes: {}, idleCompact: { '/x': 'no', '/y': false } }));
    expect(readPrefs().idleCompact).toEqual({ '/y': false });
  });
  it('keeps a copy of a corrupt file before replacing it', () => {
    fs.writeFileSync(path.join(home, 'prefs.json'), '{ broken');
    setModePref('claude', '/a', 'plan');
    expect(fs.readFileSync(path.join(home, 'prefs.json.corrupt'), 'utf8')).toBe('{ broken');
  });
});
