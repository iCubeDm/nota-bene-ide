// The phone runs its own port of received() (mobile/app/lib/chat/draft_sync.dart): this writes what the desktop's
// received() makes of every state the phone can be in and every kind of draft event, one case a line, which the app's
// draft_sync_test replays. The phone never switches sessions itself, so `switching` and `typedInSwitch` stay false.
// UPDATE_FIXTURES=1 rewrites the JSON after a deliberate change of either side.
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { ServerEvent } from '@nota-bene/shared';
import { received } from './draftSync.ts';

type DraftEvent = Extract<ServerEvent, { kind: 'draft' }>;

const out = path.resolve(__dirname, '../../../../mobile/app/test/fixtures/draft/received.json');

it('the draft rule of every state and event', () => {
  const cases: string[] = [];
  // scope absent: no draft taken yet; null: an id-less session
  for (const scope of [undefined, null, 's1'])
    for (const pending of [null, 'w1'])
      for (const dirty of [false, true])
        for (const sessionId of [null, 's1', 's2'])
          for (const ack of [undefined, 'w1', 'w2']) {
            const before = { ...(scope === undefined ? {} : { scope }), pending, dirty };
            const event: DraftEvent = { kind: 'draft', sessionId, text: 'theirs', ...(ack ? { ack } : {}) };
            const { sync: { typedInSwitch: _, ...after }, ...r } = received({ ...before, typedInSwitch: false }, event, false);
            cases.push(JSON.stringify({ before, event, after, ...r }));
          }
  const json = `[\n${cases.join(',\n')}\n]\n`;
  if (process.env.UPDATE_FIXTURES) {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, json);
  }
  expect(json).toBe(fs.readFileSync(out, 'utf8'));
});
