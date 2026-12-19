import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Provider } from 'react-redux';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteState } from '@nota-bene/shared';
import { App } from '@/App.tsx';
import { setLang } from '@/core/i18n/index.ts';
import { serverEvent } from '@/core/store/store.ts';
import { makeStore } from '@/core/testing';
import { openView, selectTabs } from '@/core/tabs/slice.ts';

const OFF: RemoteState = {
  configured: false, enabled: true, running: false, online: false, relay: null, hostFingerprint: null, devices: [],
  pairing: null, lastError: null, startError: null, accessKey: false, hosts: [], elsewhere: null,
};
const ONLINE: RemoteState = {
  ...OFF, configured: true, running: true, online: true, relay: 'wss://relay.example.com', hostFingerprint: 'abcd-efgh-ijkl-mnop',
  devices: [
    { id: 'aaaa', name: 'Test phone', fingerprint: 'qrst-uvwx-yz23-4567', online: true, pairedAt: Date.UTC(2026, 0, 2) },
    { id: 'bbbb', fingerprint: 'zzzz-yyyy-xxxx-wwww', online: true, pairedAt: 0 },
  ],
};

let posts: { url: string; body: unknown }[];
let answer: (url: string, body: unknown) => Response;
beforeEach(() => {
  localStorage.clear();
  setLang('en');
  posts = [];
  answer = () => Response.json({ state: ONLINE });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      const body: unknown = JSON.parse(String(init.body ?? '{}'));
      posts.push({ url, body });
      return answer(url, body);
    }
    return new Response('[]');
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function setup(o: { protocol?: number; state?: RemoteState } = {}) {
  const store = makeStore({ url: 'ws://x', connect: () => ({ send: () => true, close() {} }) });
  render(<Provider store={store}><App /></Provider>);
  act(() => {
    store.dispatch(serverEvent({ kind: 'hello', protocol: o.protocol ?? 21 }));
    if (o.state) store.dispatch(serverEvent({ kind: 'remote', state: o.state }));
  });
  return store;
}
/** Opens the settings menu (Radix opens it on a key press on its trigger). */
const menu = () => fireEvent.keyDown(document.getElementById('settingsBtn')!, { key: 'Enter' });
const row = () => document.getElementById('remoteMenu');
const dot = () => document.getElementById('settingsDot');
const open = () => { menu(); fireEvent.click(row()!); };

describe('settings menu: Remote access and Usage', () => {
  it('the header has no Remote or Usage button any more', () => {
    setup({ state: ONLINE });
    expect(document.getElementById('remoteBtn')).toBeNull();
    expect(document.getElementById('usageBtn')).toBeNull();
  });

  it('is hidden for a server older than protocol 20, with no dot on the gear', () => {
    setup({ protocol: 19, state: ONLINE });
    expect(dot()).toBeNull();
    menu();
    expect(row()).toBeNull();
    expect(document.getElementById('usageMenu')).not.toBeNull();
  });

  it.each([
    ['off', OFF, null],
    ['connecting', { ...ONLINE, online: false, devices: [] }, null],
    ['online', { ...ONLINE, devices: [] }, null],
    ['trouble', { ...ONLINE, online: false, running: false, lastError: { code: 4401, message: 'the relay refused the host key proof', at: 1 } }, /the relay refused the host key proof/],
    ['trouble', { ...ONLINE, online: false, running: false, lastError: { code: 4402, message: 'x', at: 1 } }, /the relay does not admit this computer: enter the access key/],
    ['trouble', { ...ONLINE, online: false, lastError: { code: 4405, message: 'x', at: 1 } }, /used on the most computers allowed/],
    ['trouble', { ...ONLINE, online: false, running: false, startError: 'remote/hosts.json is not valid JSON' }, /hosts\.json is not valid JSON/],
    ['elsewhere', { ...ONLINE, online: false, running: false, elsewhere: 4777 }, null],
  ] as [string, RemoteState, RegExp | null][])('%s', (want, state, why) => {
    setup({ state });
    if (want === 'off' || want === 'elsewhere') expect(dot()).toBeNull();
    else expect(dot()!.dataset.state).toBe(want);
    menu();
    expect(row()!.dataset.state).toBe(want);
    // the row has no tooltip (issue 463): its state word says it; the Remote tab says why it is not working
    expect(row()!.title).toBe('');
    if (why) {
      fireEvent.click(row()!);
      expect(document.getElementById('remoteWhy')).toHaveTextContent(why);
    }
  });

  it('off when access is turned off, even with a relay saved', () => {
    setup({ state: { ...ONLINE, enabled: false } });
    expect(dot()).toBeNull();
    menu();
    expect(row()!.dataset.state).toBe('off');
  });

  it('online shows how many phones are connected; the row opens one Remote tab, Usage opens Usage', () => {
    const store = setup({ state: ONLINE });
    menu();
    expect(row()!.querySelector('[data-phones]')!.textContent).toBe('· 2');
    fireEvent.click(row()!);
    open();
    expect(selectTabs(store.getState()).active).toBe('remote');
    expect(selectTabs(store.getState()).open.filter((t) => t.kind === 'remote')).toHaveLength(1);
    menu();
    fireEvent.click(document.getElementById('usageMenu')!);
    expect(selectTabs(store.getState()).active).toBe('usage');
  });
});

describe('Remote tab', () => {
  it('without a relay: the field, Save, a guide link; Save posts the address and a refusal is shown', async () => {
    setup({ state: OFF });
    open();
    expect(screen.getByRole('link', { name: 'How to set up a relay' }).getAttribute('href')).toMatch(/guide\.md#remote-access$/);
    expect(document.getElementById('remotePair')).toBeNull();
    answer = () => Response.json({ error: 'the relay must be a wss:// URL' }, { status: 400 });
    fireEvent.change(screen.getByLabelText('Relay'), { target: { value: ' http://relay.example.com ' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[0]!); // the relay's; the access key's comes after
    expect(await screen.findByRole('alert')).toHaveTextContent('the relay must be a wss:// URL');
    expect(posts).toEqual([{ url: '/remote/config', body: { relay: 'http://relay.example.com' } }]);
  });

  it('the switch posts access off', async () => {
    setup({ state: ONLINE });
    open();
    answer = () => Response.json({ state: { ...ONLINE, enabled: false } });
    fireEvent.click(screen.getByLabelText('Allow access from paired devices'));
    await waitFor(() => expect(posts).toEqual([{ url: '/remote/config', body: { enabled: false } }]));
  });

  it('another server runs remote access: the tab names it and offers nothing to change here', () => {
    setup({ protocol: 28, state: { ...ONLINE, online: false, running: false, elsewhere: 4777 } });
    open();
    expect(document.getElementById('remoteAccess')).toHaveTextContent('In another server127.0.0.1:4777');
    expect(screen.queryByLabelText('Allow access from paired devices')).toBeNull();
    expect(screen.queryByLabelText('Relay')).toBeNull();
    expect(document.getElementById('remotePair')).toBeNull();
    expect(document.getElementById('remoteComputers')).toBeNull();
  });

  it('pairing shows the server\'s QR, the code text and the fingerprint; the outcome replaces it', async () => {
    const store = setup({ state: ONLINE });
    open();
    answer = (url) => (url === '/remote/pair'
      ? Response.json({ uri: 'nbremote://pair?v=1&r=x', qr: '<svg data-test-qr="1"></svg>', hostFingerprint: 'abcd-efgh-ijkl-mnop', expiresAt: Date.now() + 5 * 60_000 })
      : Response.json({ ok: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Pair a device' }));
    await waitFor(() => expect(document.querySelector('#remoteQr svg[data-test-qr]')).not.toBeNull());
    expect(document.getElementById('remoteUri')).toHaveTextContent('nbremote://pair?v=1&r=x');
    expect(screen.getByText('Scan the code with the Nota Bene app, or paste it on the other computer under Connect to a computer, within 5 min.')).toBeTruthy();
    act(() => { store.dispatch(serverEvent({ kind: 'remote-pair', result: 'refused', fingerprint: 'evil-evil-evil-evil' })); });
    expect(document.getElementById('remotePairOutcome')).toHaveTextContent('evil-evil-evil-evil');
    expect(document.getElementById('remoteQr')).not.toBeNull(); // a refusal keeps the code
    act(() => { store.dispatch(serverEvent({ kind: 'remote-pair', result: 'paired', device: { id: 'cccc', name: 'New phone', fingerprint: 'nnnn-nnnn-nnnn-nnnn', online: true, pairedAt: 1 } })); });
    expect(document.getElementById('remoteQr')).toBeNull();
    expect(document.getElementById('remotePairOutcome')).toHaveTextContent('Paired New phone, fingerprint nnnn-nnnn-nnnn-nnnn');
    expect(screen.getByRole('button', { name: 'Pair again' })).toBeTruthy();
  });

  it('cancel withdraws the code', async () => {
    setup({ state: ONLINE });
    open();
    answer = (url) => (url === '/remote/pair'
      ? Response.json({ uri: 'nbremote://pair?v=1', qr: '<svg></svg>', hostFingerprint: 'abcd-efgh-ijkl-mnop', expiresAt: Date.now() + 60_000 })
      : Response.json({ ok: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Pair a device' }));
    await waitFor(() => expect(document.getElementById('remoteQr')).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(document.getElementById('remoteQr')).toBeNull();
    expect(posts.map((p) => p.url)).toEqual(['/remote/pair', '/remote/pair/cancel']);
  });

  it('pairing waits for the connector online', () => {
    const store = setup({ state: { ...ONLINE, online: false } });
    open();
    expect((screen.getByRole('button', { name: 'Pair a device' }) as HTMLButtonElement).disabled).toBe(true);
    act(() => { store.dispatch(serverEvent({ kind: 'remote', state: ONLINE })); });
    expect((screen.getByRole('button', { name: 'Pair a device' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('phones: name, fingerprint, online; Revoke asks first, then posts the id', async () => {
    setup({ state: ONLINE });
    open();
    const row = document.querySelector('[data-phone="aaaa"]')!;
    expect(row).toHaveTextContent('Test phone');
    expect(row).toHaveTextContent('qrst-uvwx-yz23-4567');
    expect(row).toHaveTextContent('online');
    expect(document.querySelector('[data-phone="bbbb"]')).toHaveTextContent('a device');
    answer = () => Response.json({ ok: true });
    fireEvent.click(row.querySelector('button')!);
    expect(posts).toEqual([]);
    expect(row).toHaveTextContent('Revoke this device?');
    fireEvent.click(screen.getAllByRole('button', { name: 'Revoke' })[0]!);
    await waitFor(() => expect(posts).toEqual([{ url: '/remote/revoke', body: { id: 'aaaa' } }]));
  });

  it('access key: a password field and Save while none is saved; a refusal is shown; then saved, Change and Remove', async () => {
    const store = setup({ state: ONLINE });
    open();
    const field = screen.getByLabelText('Access key') as HTMLInputElement;
    expect(field.type).toBe('password');
    answer = () => Response.json({ error: 'this is a phone pairing code, not an access key; an access key starts with nbk1_' }, { status: 400 });
    fireEvent.change(field, { target: { value: ' nbremote://pair?v=1 ' } });
    fireEvent.click(within(document.getElementById('remoteAccess')!).getAllByRole('button', { name: 'Save' }).at(-1)!);
    expect(await screen.findByRole('alert')).toHaveTextContent('phone pairing code');
    answer = () => Response.json({ state: { ...ONLINE, accessKey: true } });
    fireEvent.change(field, { target: { value: 'nbk1_abc' } });
    fireEvent.click(within(document.getElementById('remoteAccess')!).getAllByRole('button', { name: 'Save' }).at(-1)!);
    await waitFor(() => expect(posts.at(-1)).toEqual({ url: '/remote/config', body: { accessKey: 'nbk1_abc' } }));
    act(() => { store.dispatch(serverEvent({ kind: 'remote', state: { ...ONLINE, accessKey: true } })); });
    expect(await screen.findByText('Saved')).toBeTruthy();
    expect(screen.queryByLabelText('Access key')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(posts.at(-1)).toEqual({ url: '/remote/config', body: { accessKey: null } }));
  });

  it('a tab open before the state arrives shows a saved key once it does', () => {
    const store = setup({});
    act(() => { store.dispatch(openView('remote')); });
    expect(screen.getByLabelText('Access key')).toBeTruthy();
    act(() => { store.dispatch(serverEvent({ kind: 'remote', state: { ...ONLINE, accessKey: true } })); });
    expect(screen.getByText('Saved')).toBeTruthy();
    expect(screen.queryByLabelText('Access key')).toBeNull();
  });

  it('a protocol-20 server takes no access key: no key row', () => {
    setup({ protocol: 20, state: ONLINE });
    open();
    expect(screen.queryByLabelText('Access key')).toBeNull();
    expect(screen.queryByText('Saved')).toBeNull();
  });

  it('the relay\'s refusals are explained in the tab', () => {
    const store = setup({ state: { ...ONLINE, online: false, running: false, lastError: { code: 4402, message: 'x', at: 1 } } });
    open();
    expect(document.getElementById('remoteWhy')).toHaveTextContent(/enter the access key you were given/);
    act(() => { store.dispatch(serverEvent({ kind: 'remote', state: { ...ONLINE, online: false, accessKey: true, lastError: { code: 4405, message: 'x', at: 1 } } })); });
    expect(document.getElementById('remoteWhy')).toHaveTextContent(/close Nota Bene on another computer/);
  });

  it('connect to a computer: shown without a relay of its own; the code is posted, the outcome or the refusal shown (issue 297)', async () => {
    setup({ protocol: 28, state: OFF });
    open();
    answer = () => Response.json({ error: 'the computer refused the code: it expired, was already used, or was withdrawn' }, { status: 400 });
    fireEvent.change(screen.getByLabelText('Pairing code'), { target: { value: ' nbremote://pair?v=1&s=x ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('the computer refused the code');
    answer = () => Response.json({ ok: true, host: { id: 'wxyz', name: 'Studio', fingerprint: 'hhhh-hhhh-hhhh-hhhh', state: 'online', pairedAt: 1 } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    expect(await screen.findByText('Connected to Studio, host fingerprint hhhh-hhhh-hhhh-hhhh: compare it with the other computer.')).toBeTruthy();
    expect(posts.map((p) => p.body)).toEqual([{ code: 'nbremote://pair?v=1&s=x' }, { code: 'nbremote://pair?v=1&s=x' }]);
  });

  it('paired computers: name, state; Forget asks first, then posts the id; an older server shows no section', async () => {
    const hosts = [
      { id: 'wxyz', name: 'Studio', fingerprint: 'hhhh-hhhh-hhhh-hhhh', state: 'online' as const, pairedAt: 1 },
      { id: 'vvvv', fingerprint: 'gggg-gggg-gggg-gggg', state: 'revoked' as const, pairedAt: 1 },
    ];
    setup({ protocol: 28, state: { ...OFF, hosts } });
    open();
    const studio = document.querySelector('[data-computer="wxyz"]')!;
    expect(studio).toHaveTextContent('Studio');
    expect(studio).toHaveTextContent('online');
    expect(document.querySelector('[data-computer="vvvv"]')).toHaveTextContent('a computer');
    expect(document.querySelector('[data-computer="vvvv"]')).toHaveTextContent('revoked by that computer');
    answer = () => Response.json({ ok: true });
    fireEvent.click(within(studio as HTMLElement).getByRole('button', { name: 'Forget' }));
    expect(posts).toEqual([]);
    expect(studio).toHaveTextContent('Forget this computer here?');
    fireEvent.click(within(studio as HTMLElement).getAllByRole('button', { name: 'Forget' })[0]!);
    await waitFor(() => expect(posts).toEqual([{ url: '/remote/forget', body: { id: 'wxyz' } }]));
    cleanup();
    setup({ protocol: 27, state: { ...OFF, hosts } });
    open();
    expect(document.getElementById('remoteComputers')).toBeNull();
  });

  it('a known refusal is shown by its code in the UI language, with its value; an unknown one as the server said it (issue 507)', async () => {
    setLang('de');
    setup({ protocol: 28, state: OFF });
    open();
    answer = () => Response.json({ error: 'the relay could not be reached (closed with 1006)', code: 'relayUnreachable', detail: '1006' }, { status: 400 });
    fireEvent.change(document.getElementById('remoteConnectCode')!, { target: { value: 'nbremote://pair?v=1' } });
    fireEvent.submit(document.getElementById('remoteConnectCode')!.closest('form')!);
    expect(await screen.findByRole('alert')).toHaveTextContent('Fehlgeschlagen: das Relay war nicht erreichbar (geschlossen mit 1006)');
    answer = () => Response.json({ error: 'something new', code: 'fromANewerServer' }, { status: 400 });
    fireEvent.submit(document.getElementById('remoteConnectCode')!.closest('form')!);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Fehlgeschlagen: something new'));
  });

  it('an older server: the tab says to restart it', () => {
    const store = setup({ protocol: 20, state: ONLINE });
    open();
    act(() => { store.dispatch(serverEvent({ kind: 'hello', protocol: 19 })); });
    expect(screen.getByText(/older than remote access from the window/)).toBeTruthy();
  });
});
