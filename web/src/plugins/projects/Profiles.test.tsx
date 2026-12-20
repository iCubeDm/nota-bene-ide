import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Provider } from 'react-redux';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PALETTE } from '@nota-bene/shared';
import { setLang, t } from '@/core/i18n/index.ts';
import { page } from '@/core/net/local.ts';
import { getToasts } from '@/core/shell/toast.ts';
import { makeStore } from '@/core/testing';
import { openSettingsAt, selectTabs } from '@/core/tabs/slice.ts';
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

const setup = async (store = makeStore({ url: 'ws://x', socket: false })) => {
  render(<Provider store={store}><Profiles /></Provider>);
  await screen.findAllByText('Work');
  return store;
};
/** the profiles' list: a button each, then + New profile */
const plist = () => within(screen.getByRole('list', { name: t('setProfiles') }));
const pick = (i: number) => fireEvent.click(plist().getAllByRole('button')[i]!);
/** the profile shown in full, after picking the `i`th in the list */
const detailEl = (i: number) => { pick(i); return screen.getByRole('region'); };
const card = (i: number) => within(detailEl(i));
const posted = (url: string) => calls.filter((c) => c.url === url).map((c) => c.body);

it('a list of profiles: mark, name and accounts; the one picked in full: folder count, ✎ and delete (none on main)', async () => {
  profiles = [{ ...MAIN, folders: 0, logins: LOGINS.main }, { ...WORK, folders: 3, logins: LOGINS.abc123 }];
  await setup();
  const items = plist().getAllByRole('button');
  expect(items.map((b) => b.textContent)).toEqual(['PPersonal1 account', 'WWork2 accounts', t('profAdd')]);
  // none picked yet, and the window's own profile unknown: the first
  expect(items[0]).toHaveAttribute('aria-current', 'true');
  expect(screen.getByRole('region', { name: 'Personal' })).toBeInTheDocument();
  const main = card(0);
  expect(main.getByText(t('profFolders', 0))).toBeInTheDocument();
  expect(main.getByRole('button', { name: t('profEdit') })).toBeInTheDocument();
  expect(main.queryByRole('button', { name: t('profDelete') })).toBeNull();
  const work = card(1);
  expect(plist().getAllByRole('button')[1]).toHaveAttribute('aria-current', 'true');
  expect(plist().getAllByRole('button')[0]).not.toHaveAttribute('aria-current');
  expect(screen.queryByRole('region', { name: 'Personal' })).toBeNull();
  expect(work.getByText('3 folders')).toBeInTheDocument();
  expect(work.queryByText('/tmp/nb/profiles/abc123/claude')).toBeNull();
  expect(work.getByRole('button', { name: t('profDelete') })).toBeInTheDocument();
  fireEvent.click(work.getByRole('button', { name: t('profEdit') }));
  expect(within(await screen.findByRole('dialog')).getByText('/tmp/nb/profiles/abc123/claude')).toBeInTheDocument();
});

it('the window\'s own profile is picked first; a pick stays for the page, as openSettingsAt sets it', async () => {
  const real = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (u, init) => String(u) === '/info' ? Response.json({ profile: tag(WORK) }) : real(u, init));
  const store = await setup();
  await waitFor(() => expect(screen.getByRole('region', { name: 'Work' })).toBeInTheDocument());
  pick(0);
  expect(selectTabs(store.getState()).settings.profile).toBe('main');
  cleanup();
  await setup(store);
  expect(screen.getByRole('region', { name: 'Personal' })).toBeInTheDocument();
  act(() => void store.dispatch(openSettingsAt('profiles', 'abc123')));
  expect(screen.getByRole('region', { name: 'Work' })).toBeInTheDocument();
});

it('a profile made in the dialog is the one shown', async () => {
  await setup();
  fireEvent.click(screen.getByRole('button', { name: t('profAdd') }));
  const dlg = within(await screen.findByRole('dialog'));
  fireEvent.change(dlg.getByLabelText(t('profName')), { target: { value: 'Studio' } });
  fireEvent.click(dlg.getByRole('button', { name: t('profCreate') }));
  expect(await screen.findByRole('region', { name: 'Studio' })).toBeInTheDocument();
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
  fireEvent.click(card(1).getByRole('button', { name: t('profDelete') }));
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
    fireEvent.click(card(1).getByRole('button', { name: t('profDelete') }));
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
  fireEvent.click(card(1).getByRole('button', { name: t('profDelete') }));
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
  fireEvent.click(card(1).getByRole('button', { name: t('profEdit') }));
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

const group = (i: number, label: string) => within(card(i).getByRole('group', { name: label }));
/** the row of the account named `name` in card `i` */
const rowEl = (i: number, name: string) => [...detailEl(i).querySelectorAll<HTMLElement>('[data-account]')].find((r) => within(r).queryByText(name))!;
const account = (i: number, name: string) => within(rowEl(i, name));
const signOutOf = async (row: ReturnType<typeof account>) => {
  await userEvent.click(row.getByRole('button', { name: t('accMore') }));
  await userEvent.click(await screen.findByRole('menuitem', { name: t('loginSignOut') }));
};
const addVia = async (i: number, item: string) => {
  await userEvent.click(card(i).getByRole('button', { name: t('accAdd') }));
  await userEvent.click(await screen.findByRole('menuitem', { name: item }));
};

it('a card lists its Claude logins with their tags; Sign out from ⋯ asks, then removes; Personal\'s own has no ⋯', async () => {
  profiles = [{ ...MAIN, logins: LOGINS.main }, { ...WORK, logins: LOGINS.abc123 }];
  await setup();
  expect(account(0, 'me@example.com').queryByRole('button', { name: t('accMore') })).toBeNull();
  expect(within(card(1).getByRole('group', { name: 'Claude' })).getAllByText(t('loginDefault'))).toHaveLength(2); // the head and the row
  const a = account(1, 'a@example.com');
  expect([a.getByText('Org'), a.getByText('team')]).toHaveLength(2);
  const reads = calls.filter((c) => c.url === '/system/profiles').length;
  await signOutOf(a);
  const dlg = within(await screen.findByRole('dialog'));
  expect(dlg.getByText(t('loginSignOutAsk', 'a@example.com'))).toBeInTheDocument();
  fireEvent.click(dlg.getByRole('button', { name: t('loginSignOut') }));
  await waitFor(() => expect(posted('/system/profiles/logins/remove')).toEqual([{ id: 'abc123', login: 'l2' }]));
  await waitFor(() => expect(calls.filter((c) => c.url === '/system/profiles').length).toBeGreaterThan(reads));
});

it('a row says its state, the first that holds: signed out, a limit until its reset, in use; readings as meters', async () => {
  const at = new Date();
  at.setHours(18, 0, 0, 0);
  const reset = at.getTime() > Date.now() ? at.getTime() : Date.now() + 60_000;
  profiles = [MAIN, {
    ...WORK, claudeInUse: ['default', 'l2', 'l4'], logins: [
      { id: 'default', name: '', signedOut: true as const },
      { id: 'l2', name: 'a@example.com', usage: { h5: 23, week: 6, at: 1 } },
      { id: 'l3', name: 'x@example.com', usage: { h5: 100, h5Reset: reset, at: 1 } },
      { id: 'l4', name: 'y@example.com', usage: { blocked: reset, at: 1 } },
    ],
  }];
  await setup();
  expect(account(1, t('loginDefault')).getByText(t('accSignedOut'))).toBeInTheDocument();
  const inUse = account(1, 'a@example.com');
  expect(inUse.getByText(t('accInUse'))).toBeInTheDocument();
  expect(rowEl(1, 'a@example.com')).toHaveAttribute('aria-current', 'true');
  expect(inUse.getAllByRole('meter').map((m) => [m.getAttribute('aria-label'), m.getAttribute('aria-valuenow')])).toEqual([['5h', '23'], ['week', '6']]);
  const until = new Date(reset).toLocaleString('en', { ...(new Date(reset).toDateString() === new Date().toDateString() ? {} : { weekday: 'short' }), hour: '2-digit', minute: '2-digit' });
  expect(account(1, 'x@example.com').getByText(t('accLimit', until))).toBeInTheDocument();
  // folders run on a signed-out login: it says so and is not marked in use
  expect(rowEl(1, t('loginDefault'))).not.toHaveAttribute('aria-current');
  // in use but with no room: the limit is said
  expect(account(1, 'y@example.com').getByText(t('accLimit', until))).toBeInTheDocument();
  expect(rowEl(1, 'x@example.com')).not.toHaveAttribute('aria-current');
});

it('+ Add account → Claude: the link, then the code, in a box under the button; the list reloads and the box goes', async () => {
  profiles = [{ ...MAIN, logins: LOGINS.main }, { ...WORK, logins: LOGINS.abc123 }];
  await setup();
  await addVia(1, 'Claude');
  expect(await card(1).findByRole('link', { name: 'claude.ai ↗' })).toHaveAttribute('href', 'https://claude.ai/oauth/authorize?x');
  expect(posted('/system/profiles/logins/add')).toEqual([{ id: 'abc123' }]);
  const reads = calls.filter((c) => c.url === '/system/profiles').length;
  fireEvent.change(card(1).getByRole('textbox', { name: t('signInCode', 'claude.ai') }), { target: { value: ' abc ' } });
  fireEvent.click(card(1).getByRole('button', { name: t('agentSignInSend') }));
  await waitFor(() => expect(posted('/system/profiles/logins/code')).toEqual([{ id: 'abc123', login: 'l3', code: 'abc' }]));
  await waitFor(() => expect(calls.filter((c) => c.url === '/system/profiles').length).toBeGreaterThan(reads));
  await waitFor(() => expect(card(1).queryByRole('link')).toBeNull());
});

it('Cancel ends a sign-in under way, on the server too', async () => {
  await setup();
  await addVia(1, 'Claude');
  await card(1).findByRole('link', { name: 'claude.ai ↗' });
  fireEvent.click(card(1).getByRole('button', { name: t('cancel') }));
  expect(card(1).queryByRole('link')).toBeNull();
  expect(card(1).queryByRole('button', { name: t('cancel') })).toBeNull();
  await waitFor(() => expect(posted('/system/profiles/cancel')).toEqual([{ id: 'abc123' }]));
});

it('an added account signed out later starts no second sign-in', async () => {
  profiles = [MAIN, { ...WORK, codex: CODEX }];
  await setup();
  await addVia(1, 'ChatGPT');
  await card(1).findByRole('link', { name: 'auth.example.com ↗' });
  profiles = [MAIN, { ...WORK, codex: { ...CODEX, logins: [...CODEX.logins, { id: 'c3', name: 'd@example.com' }] } }];
  fireEvent.focus(window);
  expect(await group(1, 'ChatGPT').findByText('d@example.com')).toBeInTheDocument();
  profiles = [MAIN, { ...WORK, codex: CODEX }];
  fireEvent.focus(window);
  await waitFor(() => expect(group(1, 'ChatGPT').queryByText('d@example.com')).toBeNull());
  await act(async () => {});
  expect(posted('/system/profiles/codex/add')).toHaveLength(1);
  expect(card(1).queryByRole('link')).toBeNull();
});

it('a sign-in approved in this browser ends the flow once the list has the login', async () => {
  profiles = [{ ...MAIN, logins: LOGINS.main }, { ...WORK, logins: LOGINS.abc123 }];
  await setup();
  await addVia(1, 'Claude');
  expect(await card(1).findByRole('link', { name: 'claude.ai ↗' })).toBeInTheDocument();
  profiles = [{ ...MAIN, logins: LOGINS.main }, { ...WORK, logins: [...LOGINS.abc123, { id: 'l3', name: 'b@example.com' }] }];
  fireEvent.focus(window);
  expect(await card(1).findByText('b@example.com')).toBeInTheDocument();
  expect(card(1).queryByRole('link', { name: 'claude.ai ↗' })).toBeNull();
  expect(card(1).getByRole('button', { name: t('accAdd') })).toBeInTheDocument();
});

it('a second login of an account the profile has says which account it was', async () => {
  profiles = [{ ...MAIN, logins: LOGINS.main }, { ...WORK, logins: LOGINS.abc123 }];
  await setup();
  const real = fetch;
  vi.stubGlobal('fetch', vi.fn(async (u: string, init?: RequestInit) =>
    String(u) === '/system/profiles/logins/code' ? Response.json({ where: 'login-duplicate', error: 'a@example.com' }, { status: 409 }) : real(u, init)));
  await addVia(1, 'Claude');
  fireEvent.change(await card(1).findByRole('textbox', { name: t('signInCode', 'claude.ai') }), { target: { value: 'abc' } });
  fireEvent.click(card(1).getByRole('button', { name: t('agentSignInSend') }));
  expect(await card(1).findByText(t('loginDuplicate', 'a@example.com'))).toBeInTheDocument();
});

const CODEX = { current: 'c1', canAdd: true, logins: [{ id: 'default', name: '' }, { id: 'c1', name: 'b@example.com', plan: 'plus' }, { id: 'c2', name: 'c@example.com', org: 'Team', plan: 'pro' }] };
const MAIN_CODEX = { current: 'default', canAdd: true, logins: [{ id: 'default', name: 'me@example.com', plan: 'plus' }] };

it('a card lists its ChatGPT accounts, the active one in use; Use switches the profile, or says why it could not', async () => {
  profiles = [{ ...MAIN, codex: MAIN_CODEX }, { ...WORK, codex: CODEX }];
  use = () => Response.json({ where: 'busy', error: '' }, { status: 409 });
  await setup();
  const chat = group(1, 'ChatGPT');
  expect(chat.getByText('b@example.com').closest('[data-account]')).toHaveAttribute('aria-current', 'true');
  expect(account(1, 'b@example.com').queryByRole('button', { name: t('accUse') })).toBeNull();
  expect(rowEl(1, t('loginDefaultCodex'))).toBeInTheDocument();
  const c2 = () => account(1, 'c@example.com').getByRole('button', { name: t('accUse') });
  fireEvent.click(c2());
  await waitFor(() => expect(getToasts().some((x) => x.title === t('switchFail') && x.msg === t('codexBusy'))).toBe(true));
  use = () => Response.json({ where: 'codex-signed-out', error: 'c2' }, { status: 409 });
  fireEvent.click(c2());
  await waitFor(() => expect(getToasts().some((x) => x.title === t('switchFail') && x.msg === t('codexSignedOut'))).toBe(true));
  // a failure the server keeps in its log is said in the page's language, not as its English text
  use = () => Response.json({ error: '' }, { status: 503 });
  fireEvent.click(c2());
  await waitFor(() => expect(getToasts().some((x) => x.title === t('switchFail') && x.msg === t('serverLogDetail'))).toBe(true));
  use = () => Response.json({ current: 'c2' });
  const reads = calls.filter((c) => c.url === '/system/profiles').length;
  fireEvent.click(c2());
  await waitFor(() => expect(calls.filter((c) => c.url === '/system/profiles').length).toBeGreaterThan(reads));
  expect(posted('/system/profiles/codex/use')).toEqual(Array(4).fill({ id: 'abc123', login: 'c2' }));
});

it('another computer\'s page lists profiles and picks an account, with no new profile, ✎, delete or ⋯', async () => {
  profiles = [{ ...MAIN, logins: LOGINS.main }, { ...WORK, logins: LOGINS.abc123, codex: CODEX }];
  page.remote = { host: 'h1', name: 'Mac' };
  try {
    await setup();
    expect(plist().queryByRole('button', { name: t('profAdd') })).toBeNull();
    const work = card(1);
    expect(work.queryByRole('button', { name: t('profEdit') })).toBeNull();
    expect(work.queryByRole('button', { name: t('profDelete') })).toBeNull();
    expect(work.queryByRole('button', { name: t('accMore') })).toBeNull();
    expect(account(1, 'c@example.com').getByRole('button', { name: t('accUse') })).toBeInTheDocument();
  } finally {
    page.remote = null;
  }
});

it('a signed-out ChatGPT account says so and has no Use', async () => {
  profiles = [MAIN, { ...WORK, codex: { ...CODEX, logins: [...CODEX.logins, { id: 'c3', name: 'd@example.com', signedOut: true as const }] } }];
  await setup();
  const d = account(1, 'd@example.com');
  expect(d.getByText(t('accSignedOut'))).toBeInTheDocument();
  expect(d.queryByRole('button', { name: t('accUse') })).toBeNull();
});

it('Sign out of a ChatGPT account asks first; Personal\'s own has none', async () => {
  profiles = [{ ...MAIN, codex: MAIN_CODEX }, { ...WORK, codex: CODEX }];
  await setup();
  expect(within(group(0, 'ChatGPT').getByText('me@example.com').closest<HTMLElement>('[data-account]')!).queryByRole('button', { name: t('accMore') })).toBeNull();
  await signOutOf(account(1, 'c@example.com'));
  const dlg = within(await screen.findByRole('dialog'));
  expect(dlg.getByText(t('loginSignOutAsk', 'c@example.com'))).toBeInTheDocument();
  fireEvent.click(dlg.getByRole('button', { name: t('loginSignOut') }));
  await waitFor(() => expect(posted('/system/profiles/codex/remove')).toEqual([{ id: 'abc123', login: 'c2' }]));
});

it('+ Add account → ChatGPT: the link and no code; it ends once the list has the account', async () => {
  profiles = [{ ...MAIN, codex: MAIN_CODEX }, { ...WORK, codex: CODEX }];
  await setup();
  await addVia(1, 'ChatGPT');
  expect(await card(1).findByRole('link', { name: 'auth.example.com ↗' })).toHaveAttribute('href', 'https://auth.example.com/oauth/authorize?x');
  expect(posted('/system/profiles/codex/add')).toEqual([{ id: 'abc123' }]);
  expect(card(1).queryByRole('textbox')).toBeNull();
  profiles = [{ ...MAIN, codex: MAIN_CODEX }, { ...WORK, codex: { ...CODEX, logins: [...CODEX.logins, { id: 'c3', name: 'd@example.com' }] } }];
  fireEvent.focus(window);
  expect(await group(1, 'ChatGPT').findByText('d@example.com')).toBeInTheDocument();
  expect(card(1).queryByRole('link')).toBeNull();
});

it('a profile with only Claude shows its group alone; + Add account still offers ChatGPT where Codex is installed', async () => {
  profiles = [MAIN, { ...WORK, logins: LOGINS.abc123, codex: { current: 'default', canAdd: true, logins: [] } }];
  await setup();
  expect(card(1).getAllByRole('group').map((g) => g.getAttribute('aria-label'))).toEqual(['Claude']);
  await userEvent.click(card(1).getByRole('button', { name: t('accAdd') }));
  expect((await screen.findAllByRole('menuitem')).map((m) => m.textContent)).toEqual(['Claude', 'ChatGPT']);
});

it('no ChatGPT group without Codex; with Codex keeping its sign-in in the keychain, no ChatGPT to add and no Use', async () => {
  profiles = [{ ...MAIN, codex: { ...CODEX, canAdd: false } }, { ...WORK, codex: null }];
  await setup();
  expect(card(1).queryByRole('group', { name: 'ChatGPT' })).toBeNull();
  expect(account(0, 'c@example.com').queryByRole('button', { name: t('accUse') })).toBeNull();
  await userEvent.click(card(0).getByRole('button', { name: t('accAdd') }));
  expect((await screen.findAllByRole('menuitem')).map((m) => m.textContent)).toEqual(['Claude']);
});

const OMP = {
  providers: [{ id: 'anthropic', name: 'Anthropic' }, { id: 'openrouter', name: 'OpenRouter' }],
  accounts: [{ providerId: 'anthropic', credentialId: 7, label: 'd@example.com', active: true }, { providerId: 'openrouter', credentialId: 'k1', label: 'key', type: 'api_key', active: false }],
};
const ompReads = () => calls.filter((c) => c.url === '/system/profiles/omp?id=abc123').length;

it('omp\'s accounts show once omp answers, the others not waiting; none when omp is missing or fails; Sign out asks first', async () => {
  profiles = [{ ...MAIN, logins: LOGINS.main }, { ...WORK, logins: LOGINS.abc123, codex: CODEX }];
  const late = Promise.withResolvers<Response>();
  omp = (id) => (id === 'abc123' ? late.promise : Response.json({ error: 'omp did not answer' }, { status: 503 }));
  await setup();
  expect(card(1).getByRole('group', { name: 'Claude' })).toBeInTheDocument();
  expect(card(1).getByRole('group', { name: 'ChatGPT' })).toBeInTheDocument();
  expect(card(1).queryByRole('group', { name: 'omp' })).toBeNull();
  late.resolve(Response.json(OMP));
  await card(1).findByRole('group', { name: 'omp' });
  expect(group(1, 'omp').getByText('d@example.com').closest('[data-account]')).toHaveAttribute('aria-current', 'true');
  expect(account(1, 'd@example.com').getByText('Anthropic')).toBeInTheDocument();
  expect(group(1, 'omp').getByText('key').closest('[data-account]')).not.toHaveAttribute('aria-current');
  expect(card(0).queryByRole('group', { name: 'omp' })).toBeNull();
  const reads = ompReads();
  await signOutOf(account(1, 'key'));
  const dlg = within(await screen.findByRole('dialog'));
  expect(dlg.getByText(t('loginSignOutAsk', 'OpenRouter · key'))).toBeInTheDocument();
  fireEvent.click(dlg.getByRole('button', { name: t('loginSignOut') }));
  await waitFor(() => expect(posted('/system/profiles/omp/logout')).toEqual([{ id: 'abc123', provider: 'openrouter', credential: 'k1' }]));
  await waitFor(() => expect(ompReads()).toBeGreaterThan(reads));
});

it('+ Add account → an omp provider opens its link, with a field for a code it may ask; omp\'s refusal is shown', async () => {
  omp = (id) => Response.json(id === 'abc123' ? OMP : null);
  await setup();
  await card(1).findByRole('group', { name: 'omp' });
  await addVia(1, 'omp · OpenRouter');
  expect(await card(1).findByRole('link', { name: 'login.example.com ↗' })).toHaveAttribute('href', 'https://login.example.com/authorize?x');
  expect(posted('/system/profiles/omp/login')).toEqual([{ id: 'abc123', provider: 'openrouter' }]);
  let reads = ompReads();
  fireEvent.change(card(1).getByRole('textbox', { name: t('signInCode', 'login.example.com') }), { target: { value: 'xyz' } });
  fireEvent.click(card(1).getByRole('button', { name: t('agentSignInSend') }));
  await waitFor(() => expect(posted('/system/profiles/omp/code')).toEqual([{ id: 'abc123', code: 'xyz' }]));
  await waitFor(() => expect(ompReads()).toBeGreaterThan(reads));
  expect(card(1).queryByRole('link')).toBeNull();
  ompLogin = () => Response.json({ url: null });
  reads = ompReads();
  await addVia(1, 'omp · Anthropic');
  await waitFor(() => expect(ompReads()).toBeGreaterThan(reads));
  expect(card(1).queryByRole('link')).toBeNull();
  ompLogin = () => Response.json({ error: 'a secret prompt: run omp login anthropic' }, { status: 503 });
  await addVia(1, 'omp · Anthropic');
  expect(await card(1).findByText('a secret prompt: run omp login anthropic')).toBeInTheDocument();
});

it('a sign-in finished in the browser shows while the page keeps the focus', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    profiles = [{ ...MAIN, codex: MAIN_CODEX }, { ...WORK, codex: CODEX }];
    await setup();
    await addVia(1, 'ChatGPT');
    await card(1).findByRole('link', { name: 'auth.example.com ↗' });
    profiles = [{ ...MAIN, codex: MAIN_CODEX }, { ...WORK, codex: { ...CODEX, logins: [...CODEX.logins, { id: 'c3', name: 'd@example.com' }] } }];
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(await group(1, 'ChatGPT').findByText('d@example.com')).toBeInTheDocument();
    expect(card(1).queryByRole('link')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("omp's code field names the provider's page, not its loopback launcher; a device code omp words is shown", async () => {
  omp = (id) => Response.json(id === 'abc123' ? OMP : null);
  const again = async () => { await setup(); await card(1).findByRole('group', { name: 'omp' }); };
  await again();
  ompLogin = () => Response.json({ url: 'http://localhost:54545/go', page: 'https://auth.example.com/omp' });
  await addVia(1, 'omp · Anthropic');
  expect(await card(1).findByRole('textbox', { name: t('signInCode', 'auth.example.com') })).toBeInTheDocument();
  cleanup();
  ompLogin = () => Response.json({ url: 'http://127.0.0.1:54545/go' });
  await again();
  await addVia(1, 'omp · Anthropic');
  expect(await card(1).findByRole('textbox', { name: t('signInCodeAny') })).toBeInTheDocument();
  cleanup();
  ompLogin = () => Response.json({ url: 'https://auth.example.com/device', instructions: 'Enter code ABCD-1234' });
  await again();
  await addVia(1, 'omp · OpenRouter');
  expect(await card(1).findByText('Enter code ABCD-1234')).toBeInTheDocument();
});
