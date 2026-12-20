import { expect, it } from 'vitest';
import { hasRoom, readingAt, type LoginRow } from './logins.ts';

const NOW = 1_000_000;

it('a window whose reset has passed reads as empty; one still running keeps its reading', () => {
  expect(readingAt({ h5: 100, h5Reset: NOW - 1, week: 70, weekReset: NOW + 1, at: 1 }, NOW)).toEqual({ h5: 0, week: 70 });
  expect(readingAt({ week: 40, at: 1 }, NOW)).toEqual({ week: 40 });
});

it('room: no full window, no refusal still running, not signed out', () => {
  const row = (r: Partial<LoginRow>): LoginRow => ({ id: 'l', name: 'a@example.com', ...r });
  expect(hasRoom(row({}), NOW)).toBe(true);
  expect(hasRoom(row({ usage: { week: 100, at: 1 } }), NOW)).toBe(false);
  expect(hasRoom(row({ usage: { week: 100, weekReset: NOW, at: 1 } }), NOW)).toBe(true);
  expect(hasRoom(row({ usage: { h5: 97, blocked: NOW + 1, at: 1 } }), NOW)).toBe(false);
  expect(hasRoom(row({ usage: { h5: 97, blocked: NOW, at: 1 } }), NOW)).toBe(true);
  expect(hasRoom(row({ signedOut: true }), NOW)).toBe(false);
});
