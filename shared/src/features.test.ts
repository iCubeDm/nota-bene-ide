import { expect, it } from 'vitest';
import { FEATURES, has, MIN_SERVER_PROTOCOL, PROTOCOL } from './protocol.ts';

it('no feature and not the minimum server protocol is ahead of PROTOCOL', () => {
  expect(PROTOCOL).toBeGreaterThanOrEqual(Math.max(MIN_SERVER_PROTOCOL, ...Object.values(FEATURES)));
});

it('has: at, below and above the protocol that added it, and with none', () => {
  expect(has(FEATURES.pageMedia, 'pageMedia')).toBe(true);
  expect(has(FEATURES.pageMedia - 1, 'pageMedia')).toBe(false);
  expect(has(FEATURES.pageMedia + 1, 'pageMedia')).toBe(true);
  expect(has(undefined, 'pageMedia')).toBe(false);
  expect(has(null, 'pageMedia')).toBe(false);
});
