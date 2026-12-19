import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { AttachmentStore } from '../../attachments.ts';
import { SessionNotFoundError } from '../types.ts';
import { claudeSessions, closeClaudeSessions } from './profileSdk.ts';
import { sdkBackend } from './sdk.ts';

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'nb-profile-sdk-')));
afterAll(async () => {
  await closeClaudeSessions();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A one-message transcript of a new session in `project`, kept in the Claude folder `config`. */
function transcript(config: string, project: string): string {
  const id = randomUUID();
  const dir = path.join(config, 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  const user = { type: 'user', sessionId: id, cwd: project, uuid: randomUUID(), parentUuid: null, isSidechain: false, userType: 'external', timestamp: '2026-12-17T10:00:00.000Z', message: { role: 'user', content: 'hello' } };
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), `${JSON.stringify(user)}\n`);
  return id;
}

it("issue 776: a profile's sessions come from its own folder", async () => {
  const config = path.join(tmp, 'claude'), project = path.join(tmp, 'p');
  fs.mkdirSync(project);
  const id = transcript(config, project);
  expect((await claudeSessions(config).listSessions({ dir: project })).map((s) => s.sessionId)).toContain(id);
  expect((await claudeSessions(config).getSessionInfo(id, { dir: project }))?.sessionId).toBe(id);
  expect((await claudeSessions(null).listSessions({ dir: project })).map((s) => s.sessionId)).not.toContain(id);
});

it("issue 776: the SDK's error crosses from the profile's worker with its message", async () => {
  await expect(claudeSessions(path.join(tmp, 'claude')).deleteSession(randomUUID())).rejects.toThrow(/not found/i);
});

it("issue 776: a profile's backend lists, finds and replays its own sessions", async () => {
  const config = path.join(tmp, 'claude-backend'), project = path.join(tmp, 'q');
  fs.mkdirSync(project);
  const id = transcript(config, project);
  const b = sdkBackend({ env: { CLAUDE_CONFIG_DIR: config } });
  expect(b.projectsDir).toBe(path.join(config, 'projects'));
  expect((await b.listSessions()).map((s) => s.sessionId)).toContain(id);
  expect(await b.sessionInfo(id, project)).toMatchObject({ firstPrompt: 'hello' });
  const events = await b.history(id, project, new AttachmentStore({ dir: path.join(tmp, 'attachments') }));
  expect(events).toEqual([expect.objectContaining({ kind: 'user', text: 'hello' })]);
  await expect(b.deleteSession!(randomUUID())).rejects.toThrow(SessionNotFoundError);
});
