import { afterEach, expect, it, vi } from 'vitest';

const at = vi.hoisted(() => ({ base: '/a/claude-aaaaaa' }));
vi.mock('@/sdk', async (orig) => {
  const real = await orig<typeof import('@/sdk')>();
  return { ...real, connection: { ...real.connection, get base() { return at.base; } } };
});
const { draftPaths, readDraft, writeDraft } = await import('./drafts.ts');

afterEach(() => localStorage.clear());

it('a draft belongs to its agent: the same path in another agent’s window has none', () => {
  writeDraft('README.md', { text: 'mine', base: 'v1' });
  expect(readDraft('README.md')?.text).toBe('mine');
  expect(draftPaths()).toEqual(['README.md']);
  at.base = '/a/codex-bbbbbb';
  expect(readDraft('README.md')).toBeNull();
  expect(draftPaths()).toEqual([]);
});
