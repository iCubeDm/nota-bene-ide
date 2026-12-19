// The usage report: exact token accounting from the agents' transcripts (docs/superpowers/specs/2026-11-01-usage-analytics-design.md).

import type { ProfileTag } from './host.ts';

export type UsageProvider = 'claude' | 'codex';
export type UsagePeriod = 'trip' | '7d' | '30d' | 'all';
export const USAGE_PERIODS: readonly UsagePeriod[] = ['trip', '7d', '30d', 'all'];

/** Fresh input, output, cache write, cache read. `in` never includes the cached part. */
export type TokenCounts = { in: number; out: number; write: number; read: number };

/** `w`: weighted tokens, the comparison number; `sub`: the part of `w` spent by subagents. */
export type UsageRow = TokenCounts & { calls: number; w: number; sub: number };

export type UsageCallRow = TokenCounts & { ts: number; model: string; w: number; agent?: string };
export type UsageAgentRow = { id: string; label: string; model: string; calls: number; w: number };
export type UsageTaskRow = UsageRow & {
  id: string; ts: number; label: string; project: string; models: Record<string, number>; agents: UsageAgentRow[]; top: UsageCallRow[];
};
export type UsageHit = {
  ts: number; kind: '5h' | 'week'; calls: number; w: number; projects: Record<string, number>; models: Record<string, number>;
  /** the costliest tasks of the window */
  tasks: { id: string; label: string; w: number }[];
  /** from the hit to the reset, when the work went on past it */
  extra?: UsageSpend;
};
/** What went on on extra usage. `spent`: minor units of the currency, by the vendor's readings; null: no reading covers it. */
export type UsageSpend = { calls: number; w: number; spent: number | null };
/** `month`, `limit`: the last reading, for the billing period it was in */
export type UsageExtra = UsageSpend & { month: number | null; limit: number | null; currency: string | null };
/**
 * One weekly limit window, its own dataset: its percent, tokens and `perPct`, the tokens per 1% of it alone.
 * `h5`: the same for the five-hour limit over that week's own five-hour windows.
 */
export type UsageTank = { from: number; to: number; pct: number; w: number; perPct: number; h5?: { pct: number; w: number; perPct: number } };

export type UsageReport = {
  provider: UsageProvider; period: UsagePeriod;
  /** the profile reported (issue 776: usage is per signed-in account), and every profile of this computer, main first;
   *  none from a computer older than protocol 46 */
  profile?: string; profiles?: ProfileTag[];
  /** the start of the period; null: all of it */
  from: number | null;
  /** the last reset; null: never */
  trip: number | null;
  /** the first import is still running: the numbers will grow */
  importing: boolean;
  total: UsageRow;
  models: (UsageRow & { key: string })[];
  projects: (UsageRow & { key: string })[];
  tasks: UsageTaskRow[];
  hits: UsageHit[];
  /** every week since the first, idle ones too, whatever the period; `key`: its Monday, YYYY-MM-DD, local time; `hit`: the weekly limit was hit in it; `extra`: the part of `w` on extra usage, when there is one */
  weeks: { key: string; w: number; hit: boolean; extra?: number }[];
  /** every five-hour window of work, whatever the period, oldest first; `hit`: it ended on a limit hit, and what went past the hit counts in */
  windows: { from: number; w: number; hit: boolean; extra?: number }[];
  tanks: UsageTank[];
  /** Claude only; null: none */
  extra: UsageExtra | null;
};
