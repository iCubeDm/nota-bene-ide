import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLAUDE_CAPABILITIES } from '@nota-bene/shared';
import { setIdleCompactPref } from '../prefs.ts';
import { idleCompaction } from './idleWiring.ts';

let home: string;
const prevHome = process.env.NOTA_BENE_HOME;
beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nb-idlew-')));
  process.env.NOTA_BENE_HOME = home;
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (prevHome === undefined) delete process.env.NOTA_BENE_HOME; else process.env.NOTA_BENE_HOME = prevHome;
  fs.rmSync(home, { recursive: true, force: true });
});

const config = { afterMs: 120_000, awayMs: 60_000, retryMs: 30, cacheMs: 600_000, minTokens: 100 };
const make = (o: { blocked?: boolean; caps?: Partial<typeof CLAUDE_CAPABILITIES>; root?: string; compact?: () => void } = {}) =>
  idleCompaction({
    config, offInSettings: () => o.blocked ?? false, provider: 'claude', root: () => o.root ?? '/p',
    capabilities: { ...CLAUDE_CAPABILITIES, ...o.caps }, busy: () => false, contextUsed: () => 1000, compact: o.compact ?? (() => {}),
  });

describe('idleCompaction', () => {
  it('the state: on by default per project, the settings block, the timing in minutes', () => {
    const { state } = make();
    expect(state()).toEqual({ on: true, blocked: false, minutes: 2, awayMinutes: 1, minTokens: 100 });
    setIdleCompactPref('claude', '/p', false);
    expect(state().on).toBe(false);
    expect(make({ root: '/other' }).state().on).toBe(true);
    expect(make({ blocked: true }).state().blocked).toBe(true);
  });

  it('compacts only with both capabilities, on, and not blocked', () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const compacts = (o: Parameters<typeof make>[0] = {}) => {
      let n = 0;
      const { idle } = make({ ...o, compact: () => { n++; } });
      idle.turnEnded();
      vi.advanceTimersByTime(config.afterMs);
      idle.stop();
      return n > 0;
    };
    expect(compacts()).toBe(true);
    expect(compacts({ blocked: true })).toBe(false);
    expect(compacts({ caps: { idleCompact: false } })).toBe(false);
    expect(compacts({ caps: { compact: false } })).toBe(false);
    setIdleCompactPref('claude', '/p', false);
    expect(compacts()).toBe(false);
    expect(log.mock.calls).toEqual([['[idle] started']]);
  });
});
