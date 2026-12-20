import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Provider } from 'react-redux';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PALETTE } from '@nota-bene/shared';
import { setLang, t } from '@/core/i18n/index.ts';
import { getToasts } from '@/core/shell/toast.ts';
import { makeStore } from '@/core/testing';
import { nav, type Profile, type ProjectsList } from './api.ts';
import { Profiles } from './Profiles.tsx';

const MAIN = { id: 'main', name: 'Personal', colour: PALETTE[0]!, folder: null };
const WORK = { id: 'abc123', name: 'Work', colour: PALETTE[1]!, folder: '/tmp/nb/profiles/abc123/claude' };
const LOGINS = { main: [{ id: 'default', name: 'me@example.com' }], abc123: [{ id: 'default', name: '' }, { id: 'l2', name: 'a@example.com', org: 'Org', plan: 'team' }] };
const tag = (p: Profile) => ({ id: p.id, name: p.name, colour: p.colour, icon: null });
const row = (root: string, p: Profile, current = false) =>
  ({ provider: 'claude' as const, port: 4791, root, title: null, session: null, state: 'idle' as const, current, clients: 0, unseen: 0, last: null, profile: tag(p) });

let calls: { url: string; method: string; body: Record<string, unknown> | undefined }[];
let profiles: Profile[];
let list: ProjectsList;
let del: () => Response;
let canvases: { w: number; h: number }[];
let puts: Blob[];
let use: () => Response;
let omp: (id: string) => Response | Promise<Response>;
let ompLogin: () => Response;
beforeEach(() => {
  setLang('en');
  calls = [];
  profiles = [MAIN, WORK];
  list = { running: [row('/tmp/work-api', WORK), row('/tmp/blog', MAIN, true)], recent: [{ root: '/tmp/billing', provider: 'claude', at: 1, running: false, profile: tag(WORK) }], hidden: [] };
  del = () => Response.json({ moved: { claude: 0, codex: 0 } });
  canvases = [];
  puts = [];
  use = () => Response.json({ current: 'c2' });
  omp = () => Response.json(null);
  ompLogin = () => Response.json({ url: 'https://login.example.com/authorize?x' });
  URL.createObjectURL = vi.fn(() => 'blob:logo');
  URL.revokeObjectURL = vi.fn();
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 1024, height: 512, close() {} })));
  vi.stubGlobal('OffscreenCanvas', class {
    constructor(w: number, h: number) { canvases.push({ w, h }); }
    getContext() { return { drawImage() {} }; }
    async convertToBlob({ type }: { type: string }) { return new Blob(['resized'], { type }); }
  });
  vi.stubGlobal('fetch', vi.fn(async (u: string, init?: RequestInit) => {
    const url = String(u);
    if (init?.method === 'PUT' && init.body instanceof Blob) puts.push(init.body);
    const body = init?.body && typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    calls.push({ url, method: init?.method ?? 'GET', body });
    if (url === '/system/profiles') return Response.json({ profiles });
    if (url === '/system/projects') return Response.json(list);
    if (url === '/system/profiles/save') {
      const made = { id: 'new001', name: String(body?.name), colour: String(body?.colour), folder: '/tmp/nb/profiles/new001/claude' };
      profiles = [...profiles, made];
      return Response.json(made);
    }
    if (url.startsWith('/system/profiles/icon')) return Response.json({ icon: 'v1' });
    if (url === '/system/profiles/delete') return del();
    if (url === '/system/profiles/logins/add') return Response.json({ login: 'l3', url: 'https://claude.ai/oauth/authorize?x' });
    if (url === '/system/profiles/logins/code') return Response.json({ login: { id: 'l3', name: 'b@example.com' } });
    if (url === '/system/profiles/logins/remove') return Response.json({});
    if (url === '/system/profiles/codex/add') return Response.json({ login: 'c3', url: 'https://auth.example.com/oauth/authorize?x' });
    if (url === '/system/profiles/codex/use') return use();
    if (url === '/system/profiles/codex/remove') return Response.json({});
    if (url.startsWith('/system/profiles/omp?')) return omp(new URL(url, 'http://x').searchParams.get('id')!);
    if (url === '/system/profiles/omp/login') return ompLogin();
    if (url === '/system/profiles/omp/code' || url === '/system/profiles/omp/logout') return Response.json({});
    return new Response('[]');
  }));
  vi.spyOn(nav, 'go').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const setup = async () => {
  render(<Provider store={makeStore({ url: 'ws://x', socket: false })}><Profiles /></Provider>);
  await screen.findByText('Work');
};
const posted = (url: string) => calls.filter((c) => c.url === url).map((c) => c.body);

it('a card per profile with icon, name, folder path, ✎ and Delete… (none on main)', async () => {
  await setup();
  const cards = screen.getAllByRole('listitem');
  expect(cards).toHaveLength(2);
  const [main, work] = cards.map((c) => within(c));
  expect(main!.getByText('Personal')).toBeInTheDocument();
  expect(main!.getByRole('button', { name: t('profEdit') })).toBeInTheDocument();
  expect(main!.queryByRole('button', { name: t('profDelete') })).toBeNull();
  expect(work!.getByText('/tmp/nb/profiles/abc123/claude')).toBeInTheDocument();
  expect(work!.getByRole('button', { name: t('profEdit') })).toBeInTheDocument();
  expect(work!.getByRole('button', { name: t('profDelete') })).toBeInTheDocument();
  expect(cards[1]!.querySelector('[data-mark]')).not.toBeNull();
});

it('New profile: name, icon, colour from PALETTE, Empty (default) or Copy of “<main>”, Create', async () => {
  await setup();
  fireEvent.click(screen.getByRole('button', { name: t('profAdd') }));
  const dlg = within(await screen.findByRole('dialog'));
  expect(dlg.getByText(t('profNew'))).toBeInTheDocument();
  expect(dlg.getByText(t('profIconHint'))).toBeInTheDocument();
  expect(dlg.getAllByRole('radio', { name: /^#/ }).map((r) => r.getAttribute('aria-label'))).toEqual([...PALETTE]);
  expect(dlg.getByRole('radio', { name: t('profEmpty') })).toBeChecked();
  expect(dlg.getByRole('button', { name: t('profCreate') })).toBeDisabled(); // no name yet
  fireEvent.change(dlg.getByLabelText(t('profName')), { target: { value: ' Studio ' } });
  fireEvent.click(dlg.getByRole('radio', { name: PALETTE[2]! }));
  fireEvent.click(dlg.getByRole('radio', { name: t('profCopy', 'Personal') }));
  fireEvent.click(dlg.getByRole('button', { name: t('profCreate') }));
  await waitFor(() => expect(posted('/system/profiles/save')).toEqual([{ name: 'Studio', colour: PALETTE[2], copyMain: true }]));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(calls.filter((c) => c.url === '/system/profiles').length).toBeGreaterThan(1); // the list is read again
});

it('Delete…: lists its projects, Remove from the list (default) or Move to “<main>”', async () => {
  await setup();
  fireEvent.click(within(screen.getAllByRole('listitem')[1]!).getByRole('button', { name: t('profDelete') }));
  const dlg = within(await screen.findByRole('dialog'));
  expect(dlg.getByText(t('profDeleteQ', 'Work'))).toBeInTheDocument();
  expect(dlg.getByText(t('profProjects', 'billing, work-api'))).toBeInTheDocument();
  expect(dlg.getByRole('radio', { name: t('profRemove') })).toBeChecked();
  fireEvent.click(dlg.getByRole('radio', { name: t('profMoveTo', 'Personal') }));
  fireEvent.click(dlg.getByRole('button', { name: t('del') }));
  await waitFor(() => expect(posted('/system/profiles/delete')).toEqual([{ id: 'abc123', projects: 'main' }]));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(nav.go).not.toHaveBeenCalled(); // not this window's profile
});

it('deleting the current window\'s profile sends the page Home, after the delete only', async () => {
  list = { ...list, running: [row('/tmp/work-api', WORK, true)] };
  del = () => new Response('busy', { status: 409 });
  await setup();
  const open = async () => {
    fireEvent.click(within(screen.getAllByRole('listitem')[1]!).getByRole('button', { name: t('profDelete') }));
    return within(await screen.findByRole('dialog'));
  };
  fireEvent.click((await open()).getByRole('button', { name: t('del') }));
  await waitFor(() => expect(getToasts().some((x) => x.title === t('profBusy'))).toBe(true));
  expect(nav.go).not.toHaveBeenCalled();
  del = () => Response.json({ moved: { claude: 0, codex: 0 } });
  fireEvent.click((await screen.findAllByRole('button', { name: t('del') })).at(-1)!);
  await waitFor(() => expect(nav.go).toHaveBeenCalledWith('/'));
});

it('a delete refused over Codex conversations says to choose Remove', async () => {
  del = () => Response.json({ codexKept: 2 }, { status: 409 });
  await setup();
  fireEvent.click(within(screen.getAllByRole('listitem')[1]!).getByRole('button', { name: t('profDelete') }));
  fireEvent.click(await screen.findByRole('button', { name: t('del') }));
  await waitFor(() => expect(getToasts().some((x) => x.title === t('profCodexDelete'))).toBe(true));
});

it('a picked icon is sent once the profile is saved', async () => {
  await setup();
  fireEvent.click(screen.getByRole('button', { name: t('profAdd') }));
  const dlg = within(await screen.findByRole('dialog'));
  fireEvent.change(dlg.getByLabelText(t('profName')), { target: { value: 'Studio' } });
  fireEvent.change(dlg.getByLabelText(t('profIcon'), { selector: 'input[type=file]' }), { target: { files: [new File(['x'], 'logo.png', { type: 'image/png' })] } });
  expect(dlg.getByText('logo.png')).toBeInTheDocument();
  // the picked file shows in the mark before the save
  await waitFor(() => expect(screen.getByRole('dialog').querySelector('[data-mark] img')?.getAttribute('src')).toBe('blob:logo'));
  fireEvent.click(dlg.getByRole('button', { name: t('profCreate') }));
  await waitFor(() => expect(calls.some((c) => c.url === '/system/profiles/icon?id=new001' && c.method === 'PUT')).toBe(true));
  // resized under the server's 256 KB cap first
  expect(canvases).toEqual([{ w: 256, h: 128 }]);
  expect(puts[0]).toMatchObject({ type: 'image/png', size: 7 });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('a name already taken is said in the dialog, which stays', async () => {
  vi.mocked(fetch).mockImplementation(async (u) => String(u) === '/system/profiles/save' ? new Response('name taken', { status: 400 }) : String(u) === '/system/profiles' ? Response.json({ profiles }) : new Response('[]'));
  await setup();
  fireEvent.click(within(screen.getAllByRole('listitem')[1]!).getByRole('button', { name: t('profEdit') }));
  const dlg = within(await screen.findByRole('dialog'));
  fireEvent.change(dlg.getByLabelText(t('profName')), { target: { value: 'personal' } });
  fireEvent.click(dlg.getByRole('button', { name: t('save') }));
  expect(await dlg.findByRole('alert')).toHaveTextContent(t('profNameTaken'));
});

it('a copy of main that failed is said in the dialog, which stays (issue 776)', async () => {
  vi.mocked(fetch).mockImplementation(async (u) => String(u) === '/system/profiles/save' ? new Response('copy failed', { status: 500 }) : String(u) === '/system/profiles' ? Response.json({ profiles }) : new Response('[]'));
  await setup();
  fireEvent.click(screen.getByRole('button', { name: t('profAdd') }));
  const dlg = within(await screen.findByRole('dialog'));
  fireEvent.change(dlg.getByLabelText(t('profName')), { target: { value: 'Studio' } });
  fireEvent.click(dlg.getByRole('radio', { name: t('profCopy', 'Personal') }));
  fireEvent.click(dlg.getByRole('button', { name: t('profCreate') }));
  expect(await dlg.findByRole('alert')).toHaveTextContent(t('whyCopyFailed'));
});

it('what a copy of main left out is listed in a toast, home as ~', async () => {
  const lagging = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (u, init) => String(u) === '/system/profiles/save'
    ? Response.json({ id: 'new002', name: 'Studio', colour: PALETTE[2], skipped: ['/Users/u/.claude/plugins/p/auth.json', '/Users/u/.claude/skills/home'] })
    : lagging(u, init));
  await setup();
  fireEvent.click(screen.getByRole('button', { name: t('profAdd') }));
  const dlg = within(await screen.findByRole('dialog'));
  fireEvent.change(dlg.getByLabelText(t('profName')), { target: { value: 'Studio' } });
  fireEvent.click(dlg.getByRole('radio', { name: t('profCopy', 'Personal') }));
  fireEvent.click(dlg.getByRole('button', { name: t('profCreate') }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(getToasts().find((x) => x.title === t('profNotCopied'))?.msg).toBe('~/.claude/plugins/p/auth.json\n~/.claude/skills/home');
});

it('the name takes at most 64 characters, as the server does', async () => {
  await setup();
  fireEvent.click(screen.getByRole('button', { name: t('profAdd') }));
  expect(within(await screen.findByRole('dialog')).getByLabelText(t('profName'))).toHaveAttribute('maxlength', '64');
});

it('a new profile\'s icon goes to the id the save answers, not to a name found in the list', async () => {
  const lagging = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (u, init) => {
    if (String(u) !== '/system/profiles/save') return lagging(u, init);
    calls.push({ url: String(u), method: 'POST', body: undefined });
    return Response.json({ id: 'new002', name: 'Studio', colour: PALETTE[2], folder: null });
  });
  await setup();
  fireEvent.click(screen.getByRole('button', { name: t('profAdd') }));
  const dlg = within(await screen.findByRole('dialog'));
  fireEvent.change(dlg.getByLabelText(t('profName')), { target: { value: 'Studio' } });
  fireEvent.change(dlg.getByLabelText(t('profIcon'), { selector: 'input[type=file]' }), { target: { files: [new File(['x'], 'logo.png', { type: 'image/png' })] } });
  fireEvent.click(dlg.getByRole('button', { name: t('profCreate') }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(calls.filter((c) => c.method === 'PUT').map((c) => c.url)).toEqual(['/system/profiles/icon?id=new002']);
  expect(getToasts().some((x) => x.title === t('profIconFailed'))).toBe(false);
});

it('a card lists its Claude logins; Sign out asks, then removes', async () => {
  profiles = [{ ...MAIN, logins: LOGINS.main }, { ...WORK, logins: LOGINS.abc123 }];
  await setup();
  const [main, work] = screen.getAllByRole('listitem').map((c) => within(c));
  expect(main!.getByText('me@example.com')).toBeInTheDocument();
  expect(main!.queryByRole('button', { name: t('loginSignOut') })).toBeNull(); // the person's own login
  expect(within(work!.getByRole('group', { name: 'Claude' })).getByText(t('loginDefault'))).toBeInTheDocument();
  expect(work!.getByText('a@example.com · Org · team')).toBeInTheDocument();
  const reads = calls.filter((c) => c.url === '/system/profiles').length;
  fireEvent.click(work!.getAllByRole('button', { name: t('loginSignOut') })[1]!);
  const dlg = within(await screen.findByRole('dialog'));
  expect(dlg.getByText(t('loginSignOutAsk', 'a@example.com'))).toBeInTheDocument();
  fireEvent.click(dlg.getByRole('button', { name: t('loginSignOut') }));
  await waitFor(() => expect(posted('/system/profiles/logins/remove')).toEqual([{ id: 'abc123', login: 'l2' }]));
  await waitFor(() => expect(calls.filter((c) => c.url === '/system/profiles').length).toBeGreaterThan(reads));
});

it('+ Add login: the link, then the code; the list reloads', async () => {
  profiles = [{ ...MAIN, logins: LOGINS.main }, { ...WORK, logins: LOGINS.abc123 }];
  await setup();
  const work = within(screen.getAllByRole('listitem')[1]!);
  fireEvent.click(work.getByRole('button', { name: t('loginAdd') }));
  expect(await work.findByRole('link', { name: 'claude.ai ↗' })).toHaveAttribute('href', 'https://claude.ai/oauth/authorize?x');
  expect(posted('/system/profiles/logins/add')).toEqual([{ id: 'abc123' }]);
  const reads = calls.filter((c) => c.url === '/system/profiles').length;
  fireEvent.change(work.getByRole('textbox', { name: t('signInCode', 'claude.ai') }), { target: { value: ' abc ' } });
  fireEvent.click(work.getByRole('button', { name: t('agentSignInSend') }));
  await waitFor(() => expect(posted('/system/profiles/logins/code')).toEqual([{ id: 'abc123', login: 'l3', code: 'abc' }]));
  await waitFor(() => expect(calls.filter((c) => c.url === '/system/profiles').length).toBeGreaterThan(reads));
});

it('a sign-in approved in this browser ends the flow once the list has the login', async () => {
  profiles = [{ ...MAIN, logins: LOGINS.main }, { ...WORK, logins: LOGINS.abc123 }];
  await setup();
  const work = () => within(screen.getAllByRole('listitem')[1]!);
  fireEvent.click(work().getByRole('button', { name: t('loginAdd') }));
  expect(await work().findByRole('link', { name: 'claude.ai ↗' })).toBeInTheDocument();
  profiles = [{ ...MAIN, logins: LOGINS.main }, { ...WORK, logins: [...LOGINS.abc123, { id: 'l3', name: 'b@example.com' }] }];
  fireEvent.focus(window);
  expect(await work().findByText('b@example.com')).toBeInTheDocument();
  expect(work().queryByRole('link', { name: 'claude.ai ↗' })).toBeNull();
  expect(work().getByRole('button', { name: t('loginAdd') })).toBeInTheDocument();
});

it('a second login of an account the profile has says which account it was', async () => {
  profiles = [{ ...MAIN, logins: LOGINS.main }, { ...WORK, logins: LOGINS.abc123 }];
  await setup();
  const real = fetch;
  vi.stubGlobal('fetch', vi.fn(async (u: string, init?: RequestInit) =>
    String(u) === '/system/profiles/logins/code' ? Response.json({ where: 'login-duplicate', error: 'a@example.com' }, { status: 409 }) : real(u, init)));
  const work = within(screen.getAllByRole('listitem')[1]!);
  fireEvent.click(work.getByRole('button', { name: t('loginAdd') }));
  fireEvent.change(await work.findByRole('textbox', { name: t('signInCode', 'claude.ai') }), { target: { value: 'abc' } });
  fireEvent.click(work.getByRole('button', { name: t('agentSignInSend') }));
  expect(await work.findByText(t('loginDuplicate', 'a@example.com'))).toBeInTheDocument();
});

const CODEX = { current: 'c1', canAdd: true, logins: [{ id: 'default', name: '' }, { id: 'c1', name: 'b@example.com', plan: 'plus' }, { id: 'c2', name: 'c@example.com', org: 'Team', plan: 'pro' }] };
const MAIN_CODEX = { current: 'default', canAdd: true, logins: [{ id: 'default', name: 'me@example.com', plan: 'plus' }] };
const chatgpt = (card: number) => within(within(screen.getAllByRole('listitem')[card]!).getByRole('radiogroup', { name: 'ChatGPT' }));

it('a card lists its ChatGPT accounts, the active one marked; a pick switches the profile, or says why it could not', async () => {
  profiles = [{ ...MAIN, codex: MAIN_CODEX }, { ...WORK, codex: CODEX }];
  use = () => Response.json({ where: 'busy', error: '' }, { status: 409 });
  await setup();
  const chat = chatgpt(1);
  expect(chat.getByRole('radio', { name: 'b@example.com · plus' })).toBeChecked();
  expect(chat.getByRole('radio', { name: t('loginDefaultCodex') })).not.toBeChecked();
  fireEvent.click(chat.getByRole('radio', { name: 'c@example.com · Team · pro' }));
  await waitFor(() => expect(getToasts().some((x) => x.title === t('switchFail') && x.msg === t('codexBusy'))).toBe(true));
  use = () => Response.json({ where: 'codex-signed-out', error: 'c2' }, { status: 409 });
  fireEvent.click(chat.getByRole('radio', { name: 'c@example.com · Team · pro' }));
  await waitFor(() => expect(getToasts().some((x) => x.title === t('switchFail') && x.msg === t('codexSignedOut'))).toBe(true));
  // a failure the server keeps in its log is said in the page's language, not as its English text
  use = () => Response.json({ error: '' }, { status: 503 });
  fireEvent.click(chat.getByRole('radio', { name: 'c@example.com · Team · pro' }));
  await waitFor(() => expect(getToasts().some((x) => x.title === t('switchFail') && x.msg === t('serverLogDetail'))).toBe(true));
  use = () => Response.json({ current: 'c2' });
  const reads = calls.filter((c) => c.url === '/system/profiles').length;
  fireEvent.click(chat.getByRole('radio', { name: 'c@example.com · Team · pro' }));
  await waitFor(() => expect(calls.filter((c) => c.url === '/system/profiles').length).toBeGreaterThan(reads));
  expect(posted('/system/profiles/codex/use')).toEqual(Array(4).fill({ id: 'abc123', login: 'c2' }));
});

it('Sign out of a ChatGPT account asks first; Personal\'s own has none', async () => {
  profiles = [{ ...MAIN, codex: MAIN_CODEX }, { ...WORK, codex: CODEX }];
  await setup();
  expect(chatgpt(0).queryByRole('button', { name: t('loginSignOut') })).toBeNull();
  fireEvent.click(chatgpt(1).getAllByRole('button', { name: t('loginSignOut') })[2]!);
  const dlg = within(await screen.findByRole('dialog'));
  expect(dlg.getByText(t('loginSignOutAsk', 'c@example.com'))).toBeInTheDocument();
  fireEvent.click(dlg.getByRole('button', { name: t('loginSignOut') }));
  await waitFor(() => expect(posted('/system/profiles/codex/remove')).toEqual([{ id: 'abc123', login: 'c2' }]));
});

it('+ Add account: the link and no code; it ends once the list has the account', async () => {
  profiles = [{ ...MAIN, codex: MAIN_CODEX }, { ...WORK, codex: CODEX }];
  await setup();
  fireEvent.click(chatgpt(1).getByRole('button', { name: t('codexAdd') }));
  expect(await chatgpt(1).findByRole('link', { name: 'auth.example.com ↗' })).toHaveAttribute('href', 'https://auth.example.com/oauth/authorize?x');
  expect(posted('/system/profiles/codex/add')).toEqual([{ id: 'abc123' }]);
  expect(chatgpt(1).queryByRole('textbox')).toBeNull();
  profiles = [{ ...MAIN, codex: MAIN_CODEX }, { ...WORK, codex: { ...CODEX, logins: [...CODEX.logins, { id: 'c3', name: 'd@example.com' }] } }];
  fireEvent.focus(window);
  expect(await chatgpt(1).findByRole('radio', { name: 'd@example.com' })).not.toBeChecked();
  expect(chatgpt(1).queryByRole('link')).toBeNull();
});

it('no ChatGPT group without Codex; with Codex keeping its sign-in in the keychain, no + Add account and no switch', async () => {
  profiles = [{ ...MAIN, codex: { ...CODEX, canAdd: false } }, { ...WORK, codex: null }];
  await setup();
  expect(within(screen.getAllByRole('listitem')[1]!).queryByRole('radiogroup', { name: 'ChatGPT' })).toBeNull();
  expect(chatgpt(0).queryByRole('button', { name: t('codexAdd') })).toBeNull();
  expect(chatgpt(0).getByRole('radio', { name: 'c@example.com · Team · pro' })).toBeDisabled();
});

const OMP = {
  providers: [{ id: 'anthropic', name: 'Anthropic' }, { id: 'openrouter', name: 'OpenRouter' }],
  accounts: [{ providerId: 'anthropic', credentialId: 7, label: 'd@example.com', active: true }, { providerId: 'openrouter', credentialId: 'k1', label: 'key', type: 'api_key', active: false }],
};
const ompOf = (card: number) => within(within(screen.getAllByRole('listitem')[card]!).getByRole('group', { name: 'omp' }));
const ompReads = () => calls.filter((c) => c.url === '/system/profiles/omp?id=abc123').length;

it('omp\'s accounts show once omp answers, the others not waiting; none when omp is missing or fails; Sign out asks first', async () => {
  profiles = [{ ...MAIN, logins: LOGINS.main }, { ...WORK, logins: LOGINS.abc123, codex: CODEX }];
  const late = Promise.withResolvers<Response>();
  omp = (id) => (id === 'abc123' ? late.promise : Response.json({ error: 'omp did not answer' }, { status: 503 }));
  await setup();
  const work = within(screen.getAllByRole('listitem')[1]!);
  expect(work.getByRole('group', { name: 'Claude' })).toBeInTheDocument();
  expect(work.getByRole('radiogroup', { name: 'ChatGPT' })).toBeInTheDocument();
  expect(work.queryByRole('group', { name: 'omp' })).toBeNull();
  late.resolve(Response.json(OMP));
  await work.findByRole('group', { name: 'omp' });
  expect(ompOf(1).getByText(/^Anthropic · d@example\.com/)).toHaveAttribute('aria-current', 'true');
  expect(ompOf(1).getByText('OpenRouter · key')).not.toHaveAttribute('aria-current');
  expect(within(screen.getAllByRole('listitem')[0]!).queryByRole('group', { name: 'omp' })).toBeNull();
  const reads = ompReads();
  fireEvent.click(ompOf(1).getAllByRole('button', { name: t('loginSignOut') })[1]!);
  const dlg = within(await screen.findByRole('dialog'));
  expect(dlg.getByText(t('loginSignOutAsk', 'OpenRouter · key'))).toBeInTheDocument();
  fireEvent.click(dlg.getByRole('button', { name: t('loginSignOut') }));
  await waitFor(() => expect(posted('/system/profiles/omp/logout')).toEqual([{ id: 'abc123', provider: 'openrouter', credential: 'k1' }]));
  await waitFor(() => expect(ompReads()).toBeGreaterThan(reads));
});

it('+ Sign in to a provider: the pick opens its link, with a field for a code it may ask; omp\'s refusal is shown', async () => {
  omp = (id) => Response.json(id === 'abc123' ? OMP : null);
  await setup();
  await within(screen.getAllByRole('listitem')[1]!).findByRole('group', { name: 'omp' });
  expect(within(screen.getAllByRole('listitem')[0]!).queryByRole('group', { name: 'omp' })).toBeNull();
  const add = async (provider: string) => {
    await userEvent.click(ompOf(1).getByRole('button', { name: t('ompAdd') }));
    await userEvent.click(await screen.findByRole('menuitem', { name: provider }));
  };
  await add('OpenRouter');
  expect(await ompOf(1).findByRole('link', { name: 'login.example.com ↗' })).toHaveAttribute('href', 'https://login.example.com/authorize?x');
  expect(posted('/system/profiles/omp/login')).toEqual([{ id: 'abc123', provider: 'openrouter' }]);
  let reads = ompReads();
  fireEvent.change(ompOf(1).getByRole('textbox', { name: t('signInCode', 'login.example.com') }), { target: { value: 'xyz' } });
  fireEvent.click(ompOf(1).getByRole('button', { name: t('agentSignInSend') }));
  await waitFor(() => expect(posted('/system/profiles/omp/code')).toEqual([{ id: 'abc123', code: 'xyz' }]));
  await waitFor(() => expect(ompReads()).toBeGreaterThan(reads));
  expect(ompOf(1).queryByRole('link')).toBeNull();
  ompLogin = () => Response.json({ url: null });
  reads = ompReads();
  await add('Anthropic');
  await waitFor(() => expect(ompReads()).toBeGreaterThan(reads));
  expect(ompOf(1).queryByRole('link')).toBeNull();
  ompLogin = () => Response.json({ error: 'a secret prompt: run omp login anthropic' }, { status: 503 });
  await add('Anthropic');
  expect(await ompOf(1).findByText('a secret prompt: run omp login anthropic')).toBeInTheDocument();
});

it('a sign-in finished in the browser shows while the page keeps the focus', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    profiles = [{ ...MAIN, codex: MAIN_CODEX }, { ...WORK, codex: CODEX }];
    await setup();
    fireEvent.click(chatgpt(1).getByRole('button', { name: t('codexAdd') }));
    await chatgpt(1).findByRole('link', { name: 'auth.example.com ↗' });
    profiles = [{ ...MAIN, codex: MAIN_CODEX }, { ...WORK, codex: { ...CODEX, logins: [...CODEX.logins, { id: 'c3', name: 'd@example.com' }] } }];
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(await chatgpt(1).findByRole('radio', { name: 'd@example.com' })).toBeInTheDocument();
    expect(chatgpt(1).queryByRole('link')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("omp's code field names the provider's page, not its loopback launcher; a device code omp words is shown", async () => {
  omp = (id) => Response.json(id === 'abc123' ? OMP : null);
  await setup();
  await within(screen.getAllByRole('listitem')[1]!).findByRole('group', { name: 'omp' });
  const add = async (provider: string) => {
    await userEvent.click(ompOf(1).getByRole('button', { name: t('ompAdd') }));
    await userEvent.click(await screen.findByRole('menuitem', { name: provider }));
  };
  ompLogin = () => Response.json({ url: 'http://localhost:54545/go', page: 'https://auth.example.com/omp' });
  await add('Anthropic');
  expect(await ompOf(1).findByRole('textbox', { name: t('signInCode', 'auth.example.com') })).toBeInTheDocument();
  cleanup();
  ompLogin = () => Response.json({ url: 'http://127.0.0.1:54545/go' });
  await setup();
  await within(screen.getAllByRole('listitem')[1]!).findByRole('group', { name: 'omp' });
  await add('Anthropic');
  expect(await ompOf(1).findByRole('textbox', { name: t('signInCodeAny') })).toBeInTheDocument();
  cleanup();
  ompLogin = () => Response.json({ url: 'https://auth.example.com/device', instructions: 'Enter code ABCD-1234' });
  await setup();
  await within(screen.getAllByRole('listitem')[1]!).findByRole('group', { name: 'omp' });
  await add('OpenRouter');
  expect(await ompOf(1).findByText('Enter code ABCD-1234')).toBeInTheDocument();
});
