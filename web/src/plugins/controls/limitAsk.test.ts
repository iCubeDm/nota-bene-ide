import { beforeEach, expect, it } from 'vitest';
import { setLang } from '@/core/i18n/index.ts';
import { limitAsk } from './limitAsk.ts';

beforeEach(() => setLang('en'));

it('with a next login: continue on it, or wait; the title says until when', () => {
  const v = limitAsk.view({ login: { id: 'default', name: 'me@example.com' }, next: { id: 'l2', name: 'Team 2' }, resetsAt: Date.UTC(2026, 0, 5, 14) });
  expect(v.title).toMatch(/^Limit of “me@example\.com” reached · until \S/);
  expect(v.allow).toBe('Continue on “Team 2”');
  expect(v.deny).toBe('Wait');
});

it('with none left: + Add login; no time when the reset is unknown; an unnamed login is Claude', () => {
  const v = limitAsk.view({ login: { id: 'default', name: '' }, next: null, resetsAt: null });
  expect(v.title).toBe('Limit of “Claude” reached');
  expect(v.allow).toBe('+ Add login');
});

it('in a Codex window an unnamed account is ChatGPT', () => {
  const v = limitAsk.view({ provider: 'codex', login: { id: 'c2', name: 'me@example.com' }, next: { id: 'default', name: '' }, resetsAt: null });
  expect(v.allow).toBe('Continue on “ChatGPT”');
});
