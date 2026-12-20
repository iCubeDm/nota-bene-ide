// A Codex app-server's account methods for the login tests. Its auth.json holds the account's email in plain JSON.
// FAKE_CODEX_LOGIN: what a sign-in does (`ok`: writes auth.json for FAKE_CODEX_EMAIL; `fail`; `wait`: nothing);
// FAKE_CODEX_LOG: a file each start and logout appends a line to; FAKE_CODEX_LOGOUT=fail: a sign-out Codex refuses.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\n');
const home = process.env.CODEX_HOME;
const auth = path.join(home, 'auth.json');
const log = (line) => process.env.FAKE_CODEX_LOG && fs.appendFileSync(process.env.FAKE_CODEX_LOG, `${line}\n`);
log(`start ${home} ${process.argv.slice(2).join(' ')}`);
for await (const line of readline.createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.method === 'initialize') send({ id: m.id, result: { userAgent: 'fixture' } });
  else if (m.method === 'account/login/start') {
    send({ id: m.id, result: { type: 'chatgpt', loginId: 'L1', authUrl: 'https://auth.example.com/oauth' } });
    const mode = process.env.FAKE_CODEX_LOGIN ?? 'ok';
    setTimeout(() => {
      if (mode === 'ok') {
        fs.writeFileSync(auth, JSON.stringify({ email: process.env.FAKE_CODEX_EMAIL ?? 'new@example.com' }));
        send({ method: 'account/login/completed', params: { loginId: 'L1', success: true, error: null } });
      } else if (mode === 'fail') send({ method: 'account/login/completed', params: { loginId: 'L1', success: false, error: 'denied' } });
    }, Number(process.env.FAKE_CODEX_LOGIN_MS ?? 20));
  } else if (m.method === 'account/read') {
    let who = null;
    try { who = JSON.parse(fs.readFileSync(auth, 'utf8')); } catch {}
    send({ id: m.id, result: { account: who && { type: 'chatgpt', email: who.email, planType: 'plus', workspaceName: who.workspace ?? null }, requiresOpenaiAuth: true } });
  } else if (m.method === 'account/logout') {
    if (process.env.FAKE_CODEX_LOGOUT === 'fail') { send({ id: m.id, error: { code: -32000, message: 'offline' } }); continue; }
    fs.rmSync(auth, { force: true });
    log(`logout ${home}`);
    send({ id: m.id, result: {} });
  } else if (m.id !== undefined && m.method) send({ id: m.id, result: {} });
}
