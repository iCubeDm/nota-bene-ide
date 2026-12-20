// omp's RPC mode (`omp --mode rpc`) as far as the account tests use it: NDJSON commands in, `response` and
// `extension_ui_request` frames out. The accounts live in `$PI_CODING_AGENT_DIR/accounts.json` ({ provider: account[] }).
// FAKE_OMP_LOGIN: what `login` does (`ok`; `code`: asks for a code, `good` signs in; `secret`: fails as omp does for a
// secret prompt; `device`: a device code to type on the provider's page; `file`: a link that is no web page; `hang`).
// FAKE_OMP: `hang` answers nothing, `junk` answers shapes nobody expects, `stubborn` hangs ignoring SIGTERM, as does a child
// it starts (both pids go to FAKE_OMP_PIDS). FAKE_OMP_LOG: a line per start.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\n');
const dir = process.env.PI_CODING_AGENT_DIR ?? '';
const file = path.join(dir, 'accounts.json');
const read = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
const write = (all) => fs.writeFileSync(file, JSON.stringify(all));
const ok = (m, data) => send({ id: m.id, type: 'response', command: m.type, success: true, ...(data === undefined ? {} : { data }) });
const no = (m, error) => send({ id: m.id, type: 'response', command: m.type, success: false, error });
const signIn = (m) => {
  const all = read();
  (all[m.providerId] ??= []).push({ credentialId: 7, provider: m.providerId, label: 'new@example.com', type: 'oauth', active: true });
  write(all);
  ok(m, { providerId: m.providerId });
};
if (process.env.FAKE_OMP_LOG) fs.appendFileSync(process.env.FAKE_OMP_LOG, `start ${dir} ${process.argv.slice(2).join(' ')}\n`);
if (process.env.FAKE_OMP === 'stubborn') {
  process.on('SIGTERM', () => {});
  const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  fs.writeFileSync(process.env.FAKE_OMP_PIDS, `${process.pid} ${child.pid}`);
}
send({ type: 'ready', protocolVersion: 1, supportedProtocolVersions: [1, 2] });
let login = null;
for await (const line of readline.createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (process.env.FAKE_OMP === 'hang' || process.env.FAKE_OMP === 'stubborn') continue;
  if (process.env.FAKE_OMP === 'junk') { ok(m, { providers: 'none', accounts: [{ nope: 1 }] }); continue; }
  if (m.type === 'get_login_providers') ok(m, { providers: [{ id: 'anthropic', name: 'Anthropic' }, { id: 'github-copilot', name: 'GitHub Copilot' }, 'junk'] });
  else if (m.type === 'get_logout_accounts') ok(m, { accounts: read()[m.providerId] ?? [] });
  else if (m.type === 'logout') {
    const all = read();
    const before = (all[m.providerId] ?? []).length;
    all[m.providerId] = (all[m.providerId] ?? []).filter((a) => a.credentialId !== m.credentialId);
    if (all[m.providerId].length === before) no(m, 'no such credential');
    else { write(all); ok(m, {}); }
  } else if (m.type === 'login') {
    const mode = process.env.FAKE_OMP_LOGIN ?? 'ok';
    if (mode === 'secret') { no(m, `This sign-in asks for a secret; run \`omp login ${m.providerId}\` in a terminal`); continue; }
    if (mode === 'device') {
      send({ type: 'extension_ui_request', id: 'u1', method: 'open_url', url: 'https://auth.example.com/device', instructions: 'Enter code ABCD-1234' });
      continue;
    }
    if (mode === 'file') { send({ type: 'extension_ui_request', id: 'u1', method: 'open_url', url: 'file:///tmp/x' }); continue; }
    send({ type: 'extension_ui_request', id: 'u1', method: 'open_url', url: 'https://auth.example.com/omp', launchUrl: 'http://localhost:54545/go' });
    if (mode === 'ok') setTimeout(() => signIn(m), 20);
    else if (mode === 'code') { login = m; send({ type: 'extension_ui_request', id: 'u2', method: 'input', title: 'Paste the code' }); }
  } else if (m.type === 'extension_ui_response' && m.id === 'u2' && login) {
    if (m.value === 'good') signIn(login); else no(login, 'that code was not accepted');
    login = null;
  }
}
