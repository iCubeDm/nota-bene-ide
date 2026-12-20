import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Provider } from 'react-redux';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setLang } from '@/core/i18n/index.ts';
import { serverEvent } from '@/core/store/store.ts';
import { makeStore } from '@/core/testing';
import { PROTOCOL, CLAUDE_CAPABILITIES, type UpdateStatus } from '@nota-bene/shared';
import { App } from '@/App.tsx';
import { openSettingsAt, selectTabs } from '@/core/tabs/slice.ts';
import { theme } from '@/core/shell/theme.ts';
import { PLUGINS } from '@/plugins.ts';

let posts: { url: string; body: unknown }[];
let actionReply: () => Response;
let prefsReply: () => Response;
let dict: { on: boolean; phase: string; downloadMb: number; diskMb: number; dir: string; model: string; dictationLang?: string };
let storage: { unreferenced: { files: number; bytes: number } };
let update: UpdateStatus;
let updateCheck: boolean;
let checkReply: () => Response;
beforeEach(() => {
  localStorage.clear();
  setLang('en');
  posts = [];
  actionReply = () => Response.json({ status: 200 });
  prefsReply = () => Response.json({ defaultMode: 'plan' });
  dict = { on: false, phase: 'none', downloadMb: 430, diskMb: 770, dir: '/srv/nb/whisper', model: 'whisper-small' };
  storage = { unreferenced: { files: 3, bytes: 3_000_000 } };
  update = { current: 'v0.9-12-gabc', latest: null, phase: 'none', canUpdate: false, auto: false, busy: false, log: '/tmp/update.log' };
  updateCheck = true;
  checkReply = () => Response.json(update);
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      posts.push({ url, body: init.body === undefined ? undefined : JSON.parse(String(init.body)) });
      if (url === '/system/storage/clean') return Response.json({ moved: 3, bytes: 3_000_000, trash: '/Users/me/.nota-bene/trash/attachments/x' });
      if (url === '/system/update/check') return checkReply();
      if (url === '/system/prefs') return prefsReply();
      if (url === '/dictation/install') { dict = { ...dict, phase: 'installing' }; return Response.json({ ok: true }, { status: 202 }); }
      if (url === '/dictation/lang') dict = { ...dict, dictationLang: JSON.parse(String(init.body)).lang };
      if (url === '/dictation/on') dict = { ...dict, on: JSON.parse(String(init.body)).on };
      return actionReply();
    }
    if (url === '/dictation') return Response.json(dict);
    if (url === '/system/storage') return Response.json({ attachments: { bytes: 5e6, files: 9 }, comments: { bytes: 2e4, files: 3 }, history: { bytes: 4096, files: 2 }, trash: { bytes: 0, files: 0 }, marks: { bytes: 1e6, files: 4, root: '/Users/me/a' }, ...storage });
    if (url === '/system/about') return Response.json({ version: 'v0.9-12-gabc', stateDir: '/Users/me/.nota-bene', logs: [], node: 'v23.6.0', pid: 42 });
    if (url === '/system/prefs') return Response.json({ defaultMode: 'auto', updateCheck });
    if (url === '/system/update') return Response.json(update);
    return new Response('[]');
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

/** ⚙ is a menu: its last item opens the tab */
function openTab() {
  fireEvent.keyDown(screen.getByRole('button', { name: 'Settings' }), { key: 'Enter' });
  fireEvent.click(screen.getByRole('menuitem', { name: 'All settings…' }));
}
const VOICE = 'Voice messages (Whisper)';
/** the Settings tab, on section `tab` when given */
function setup(tab?: string) {
  const store = makeStore({ url: 'ws://x', connect: () => ({ send: () => true, close() {} }) });
  render(<Provider store={store}><App /></Provider>);
  openTab();
  if (tab) show(tab);
  return store;
}
const show = (tab: string) => fireEvent.click(within(screen.getByRole('tablist', { name: 'Settings' })).getByRole('tab', { name: tab }));

it('⚙ → All settings opens one Settings tab; a second time activates the same one; it closes like a file tab', () => {
  const store = setup();
  openTab();
  expect(selectTabs(store.getState()).open.filter((t) => t.kind === 'settings')).toHaveLength(1);
  expect(selectTabs(store.getState()).active).toBe('settings');
  expect(screen.getByRole('tab', { name: /Settings/ })).toBeInTheDocument();
  fireEvent.click(within(screen.getByRole('tab', { name: /Settings/ })).getByRole('button', { name: 'Close' }));
  expect(selectTabs(store.getState()).open.map((t) => t.id)).toEqual(['chat']);
});

it('Storage: sizes, and the clean asks first, then reports where the files went', async () => {
  setup('Storage');
  expect(await screen.findByText('Media marks of this project')).toBeInTheDocument();
  expect(screen.getByText('Chat history before compaction')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /Clean unreferenced files · 3/ }));
  const dialog = await screen.findByRole('dialog');
  expect(dialog).toHaveTextContent('Move 3 files (3 MB) to the trash');
  expect(posts).toEqual([]);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Clean unreferenced files' }));
  expect(await screen.findByText('Moved 3 (3 MB) to ~/.nota-bene/trash/attachments/x')).toHaveAttribute('role', 'status');
});

it('Defaults: the update check is switched on the server; the variable leaves the box off with the reason', async () => {
  let prefs: unknown = { defaultMode: 'auto', updateCheck: true, updateCheckForcedOff: false };
  const real = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (url, init) => (url === '/system/prefs' && !init?.method ? Response.json(prefs) : real(url, init)));
  const seen = vi.fn();
  window.addEventListener('nb-update-recheck', seen);
  setup('Defaults');
  const box = await screen.findByRole('checkbox', { name: 'Check npm for new versions' });
  expect(box).toBeChecked();
  prefs = { defaultMode: 'auto', updateCheck: false, updateCheckForcedOff: false };
  fireEvent.click(box);
  await waitFor(() => expect(posts).toContainEqual({ url: '/system/prefs', body: { updateCheck: false } }));
  await waitFor(() => expect(seen).toHaveBeenCalled());
  await waitFor(() => expect(box).not.toBeChecked());
  window.removeEventListener('nb-update-recheck', seen);
  cleanup();
  prefs = { defaultMode: 'auto', updateCheck: false, updateCheckForcedOff: true };
  setup('Defaults');
  expect(await screen.findByRole('checkbox', { name: 'Check npm for new versions' })).toBeDisabled();
  expect(screen.getByText('Off by NOTA_BENE_NO_UPDATE_CHECK')).toBeInTheDocument();
});

it('Defaults: Update automatically posts to the server and is off while the update check is off', async () => {
  let prefs: unknown = { defaultMode: 'auto', updateCheck: true, updateCheckForcedOff: false };
  let auto = false;
  const real = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (url === '/system/prefs' && !init?.method) return Response.json(prefs);
    if (url === '/system/update' && !init?.method) return Response.json({ auto });
    if (url === '/system/update/auto') { posts.push({ url, body: JSON.parse(String(init!.body)) }); auto = (JSON.parse(String(init!.body)) as { on: boolean }).on; return new Response(null, { status: 204 }); }
    return real(url, init);
  });
  setup('Defaults');
  const box = await screen.findByRole('checkbox', { name: 'Update automatically' });
  await waitFor(() => expect(box).toBeEnabled());
  expect(box).not.toBeChecked();
  expect(screen.getByText(/Installs new releases and restarts each window when it is idle/)).toBeInTheDocument();
  fireEvent.click(box);
  await waitFor(() => expect(posts).toContainEqual({ url: '/system/update/auto', body: { on: true } }));
  await waitFor(() => expect(box).toBeChecked());
  cleanup();
  prefs = { defaultMode: 'auto', updateCheck: false, updateCheckForcedOff: false };
  setup('Defaults');
  expect(await screen.findByRole('checkbox', { name: 'Update automatically' })).toBeDisabled();
});

it('Defaults: the audit log is on by default, names its folder and is switched on the server', async () => {
  let prefs: unknown = { defaultMode: 'auto', audit: true, auditDir: '/home/u/.nota-bene/audit' };
  const real = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (url, init) => (url === '/system/prefs' && !init?.method ? Response.json(prefs) : real(url, init)));
  setup('Defaults');
  const box = await screen.findByRole('checkbox', { name: 'Write an audit log of system events' });
  expect(box).toBeChecked();
  expect(screen.getByText(/To \/home\/u\/\.nota-bene\/audit, one file a day/)).toBeInTheDocument();
  prefs = { defaultMode: 'auto', audit: false, auditDir: '/home/u/.nota-bene/audit' };
  fireEvent.click(box);
  await waitFor(() => expect(posts).toContainEqual({ url: '/system/prefs', body: { audit: false } }));
  await waitFor(() => expect(box).not.toBeChecked());
});

it('Defaults: the sounds show the server\'s choice and save both cues together', async () => {
  let prefs: unknown = { defaultMode: 'auto', sounds: { ask: true, done: false } };
  const real = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (url, init) => (url === '/system/prefs' && !init?.method ? Response.json(prefs) : real(url, init)));
  setup('Defaults');
  const ask = await screen.findByRole('checkbox', { name: 'When the agent waits for you (a permission, a plan, a question)' });
  const done = screen.getByRole('checkbox', { name: 'When a turn ends' });
  expect(ask).toBeChecked();
  expect(done).not.toBeChecked();
  expect(screen.getByRole('button', { name: 'Play: When a turn ends' })).toBeInTheDocument();
  prefs = { defaultMode: 'auto', sounds: { ask: true, done: true } };
  fireEvent.click(done);
  await waitFor(() => expect(posts).toContainEqual({ url: '/system/prefs', body: { sounds: { ask: true, done: true } } }));
  await waitFor(() => expect(done).toBeChecked());
});

it('Defaults: the shell of ! commands is a Windows setting; auto names what it takes, a missing choice is marked', async () => {
  const found = { 'git-bash': null, pwsh: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', powershell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', cmd: 'C:\\Windows\\system32\\cmd.exe' };
  let prefs: unknown = { defaultMode: 'auto', shell: 'auto', shells: found };
  const real = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (url, init) => (url === '/system/prefs' && !init?.method ? Response.json(prefs) : real(url, init)));
  setup('Defaults');
  const box = await screen.findByRole('combobox', { name: 'Shell for ! commands' });
  expect(within(box).getAllByRole('option').map((o) => o.textContent)).toEqual(['Auto (PowerShell 7)', 'Git Bash (not installed)', 'PowerShell 7', 'Windows PowerShell', 'cmd']);
  expect(screen.getByText(/^Git Bash if it is installed/)).toBeInTheDocument();
  prefs = { defaultMode: 'auto', shell: 'git-bash', shells: found };
  fireEvent.change(box, { target: { value: 'git-bash' } });
  await waitFor(() => expect(posts).toContainEqual({ url: '/system/prefs', body: { shell: 'git-bash' } }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Git Bash is not installed');
});

it('Defaults: no shell setting where the server does not offer it (macOS, Linux: $SHELL)', async () => {
  setup('Defaults');
  await screen.findByRole('combobox', { name: 'Agent mode for projects without their own' });
  expect(screen.queryByRole('combobox', { name: 'Shell for ! commands' })).toBeNull();
});

it('Defaults: the mode is saved on the server; About shows the version', async () => {
  setup('Defaults');
  const mode = await screen.findByRole('combobox', { name: 'Agent mode for projects without their own' });
  fireEvent.change(mode, { target: { value: 'plan' } });
  await waitFor(() => expect(posts).toContainEqual({ url: '/system/prefs', body: { defaultMode: 'plan' } }));
  // a failed save says so (the select snaps back to the stored value)
  prefsReply = () => new Response('no', { status: 500 });
  fireEvent.change(mode, { target: { value: 'default' } });
  expect(await screen.findByText('Could not load: 500')).toBeInTheDocument();
  show('About');
  expect(await screen.findByText('v0.9-12-gabc')).toBeInTheDocument();
  expect(screen.getByText(/in the Claude Code task/)).toBeInTheDocument();
  show('Defaults');
  act(() => void fireEvent.change(screen.getByRole('combobox', { name: 'Interface language' }), { target: { value: 'ru' } }));
  expect(await screen.findByRole('tab', { name: 'Хранилище' })).toBeInTheDocument();
});

it('About names the agent of the window where a log would be', async () => {
  const store = setup('About');
  expect(await screen.findByText(/in the Claude Code task/)).toBeInTheDocument();
  act(() => void store.dispatch(serverEvent({ kind: 'hello', protocol: PROTOCOL, capabilities: { ...CLAUDE_CAPABILITIES, provider: 'codex' } })));
  expect(await screen.findByText(/in the Codex task/)).toBeInTheDocument();
});

it('the sections and the Defaults rows keep their order, whichever plugin registers them (issue 511)', async () => {
  setup();
  const strip = within(screen.getByRole('tablist', { name: 'Settings' }));
  expect(strip.getAllByRole('tab').map((h) => h.textContent)).toEqual(['Profiles and accounts', 'Storage', VOICE, 'Defaults', 'Themes', 'About']);
  show('Defaults');
  const defaults = screen.getByRole('tabpanel', { name: 'Defaults' });
  await within(defaults).findByRole('combobox', { name: 'Agent mode for projects without their own' });
  const labels = [...defaults.querySelectorAll('.w-56')].map((n) => n.textContent);
  expect(labels).toEqual(['Interface language', 'Interface scale', 'Projects rail', 'Agent mode for projects without their own', 'Sounds', 'Check npm for new versions', 'Update automatically', 'Write an audit log of system events']);
  show(VOICE);
  expect(screen.getByRole('tabpanel', { name: VOICE })).toHaveAttribute('id', 'settings-dictation');
});

it('Defaults: the rows sit under their headings in the fixed order; a row of no group comes after them, under none', async () => {
  const late = { id: 'late', settings: [{ id: 'late', in: 'defaults', order: 1, render: () => <div className="w-56">Late row</div> }] };
  const store = makeStore({ url: 'ws://x', connect: () => ({ send: () => true, close() {} }), plugins: [...PLUGINS, late] });
  render(<Provider store={store}><App /></Provider>);
  openTab();
  show('Defaults');
  const defaults = screen.getByRole('tabpanel', { name: 'Defaults' });
  await within(defaults).findByRole('combobox', { name: 'Agent mode for projects without their own' });
  expect(within(defaults).getAllByRole('heading').map((h) => h.textContent)).toEqual(['Interface', 'Agent', 'Notifications', 'Updates', 'Logs']);
  expect(within(screen.getByRole('region', { name: 'Interface' })).getByRole('combobox', { name: 'Interface scale' })).toBeInTheDocument();
  expect(within(screen.getByRole('region', { name: 'Updates' })).getByRole('checkbox', { name: 'Update automatically' })).toBeInTheDocument();
  expect([...defaults.querySelectorAll('.w-56')].at(-1)).toHaveTextContent('Late row');
  expect(screen.getByText('Late row').closest('section')).toBeNull();
});

it('About: the version, Check for updates and its state', async () => {
  update = { ...update, current: '2.4.1' };
  setup('About');
  expect(await screen.findByText('2.4.1')).toBeInTheDocument();
  const row = screen.getByText('2.4.1').parentElement!;
  expect(await within(row).findByRole('status')).toHaveTextContent('Up to date');
  update = { ...update, latest: '2.5.0', phase: 'available' };
  fireEvent.click(within(row).getByRole('button', { name: 'Check for updates' }));
  expect(within(row).getByRole('status')).toHaveTextContent('Checking…');
  await waitFor(() => expect(within(row).getByRole('status')).toHaveTextContent('Newer version 2.5.0'));
  expect(posts.map((p) => p.url)).toEqual(['/system/update/check']);
  checkReply = () => new Response('no', { status: 500 });
  fireEvent.click(within(row).getByRole('button', { name: 'Check for updates' }));
  await waitFor(() => expect(within(row).getByRole('status')).toHaveTextContent('Check failed'));
});

it.each([['a source checkout', 'v0.9-12-gabc', true], ['the update check off', '2.4.1', false]])('About: no check for %s', async (_, current, on) => {
  update = { ...update, current };
  updateCheck = on;
  setup('About');
  expect(await screen.findByText(current)).toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Check for updates' })).toBeDisabled());
  expect(screen.queryByText('Up to date')).toBeNull();
});

it('About: the links open the guide, the changelog and the issues in a new tab; the paths copy', async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  setup('About');
  const links = await screen.findAllByRole('link');
  expect(links.map((a) => [a.textContent, a.getAttribute('href'), a.getAttribute('target')])).toEqual([
    ['Guide', 'https://github.com/iCubeDm/nota-bene-ide/blob/main/docs/guide.md', '_blank'],
    ['Changelog', 'https://github.com/iCubeDm/nota-bene-ide/blob/main/CHANGELOG.md', '_blank'],
    ['Issues', 'https://github.com/iCubeDm/nota-bene-ide/issues', '_blank'],
  ]);
  fireEvent.click(await screen.findByRole('button', { name: 'Copy path: ~/.nota-bene' }));
  expect(writeText).toHaveBeenCalledWith('/Users/me/.nota-bene');
  expect(await screen.findByText('Copied')).toBeInTheDocument();
  Reflect.deleteProperty(navigator, 'clipboard');
});

it('Storage: each category shows its share of the total; a cleanable one has its own Clean, which asks first', async () => {
  storage = { ...storage, cleanable: { attachments: { files: 2, bytes: 2_000_000 }, history: { files: 0, bytes: 0 } } } as typeof storage;
  setup('Storage');
  const share = async (name: string) => Number((await screen.findByRole('meter', { name })).getAttribute('aria-valuenow'));
  // 5 MB + 20 KB + 4 KB + 1 MB + 0 of 6,024,096 bytes
  expect([await share('Pasted images'), await share('Comments'), await share('Chat history before compaction'), await share('Media marks of this project'), await share('Trash')]).toEqual([83, 0, 0, 17, 0]);
  const attachments = screen.getByRole('meter', { name: 'Pasted images' }).parentElement!;
  expect(within(screen.getByRole('meter', { name: 'Chat history before compaction' }).parentElement!).queryByRole('button')).toBeNull();
  fireEvent.click(within(attachments).getByRole('button', { name: 'Clean · 2' }));
  const dialog = await screen.findByRole('dialog');
  expect(dialog).toHaveTextContent('Move 2 files (2 MB) to the trash: pasted images');
  expect(posts).toEqual([]);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Clean' }));
  await waitFor(() => expect(posts).toEqual([{ url: '/system/storage/clean', body: { categories: ['attachments'] } }]));
  // the clean of everything stays
  expect(screen.getByRole('button', { name: /Clean unreferenced files · 3/ })).toBeInTheDocument();
});

it('the sections are tabs: one shows at a time, the arrows, Home and End move along them', async () => {
  setup();
  const strip = screen.getByRole('tablist', { name: 'Settings' });
  const tab = (name: string) => within(strip).getByRole('tab', { name });
  expect(tab('Profiles and accounts')).toHaveAttribute('aria-selected', 'true');
  expect(tab('Profiles and accounts')).toHaveAttribute('tabindex', '0');
  expect(tab('Storage')).toHaveAttribute('tabindex', '-1');
  expect(screen.getAllByRole('tabpanel', { name: /./ }).map((p) => p.id)).toEqual(['settings-profiles']);
  fireEvent.click(tab('Themes'));
  expect(tab('Themes')).toHaveAttribute('aria-selected', 'true');
  expect(tab('Profiles and accounts')).toHaveAttribute('aria-selected', 'false');
  expect(screen.getByRole('tabpanel', { name: 'Themes' })).toBeInTheDocument();
  expect(screen.queryByRole('tabpanel', { name: 'Profiles and accounts' })).toBeNull();
  fireEvent.keyDown(tab('Themes'), { key: 'ArrowRight' });
  expect(tab('About')).toHaveAttribute('aria-selected', 'true');
  expect(tab('About')).toHaveFocus();
  fireEvent.keyDown(tab('About'), { key: 'ArrowRight' });
  expect(tab('Profiles and accounts')).toHaveAttribute('aria-selected', 'true');
  fireEvent.keyDown(tab('Profiles and accounts'), { key: 'ArrowLeft' });
  expect(tab('About')).toHaveAttribute('aria-selected', 'true');
  fireEvent.keyDown(tab('About'), { key: 'Home' });
  expect(tab('Profiles and accounts')).toHaveFocus();
  fireEvent.keyDown(tab('Profiles and accounts'), { key: 'End' });
  expect(tab('About')).toHaveAttribute('aria-selected', 'true');
});

it('the section shown stays when the Settings tab is closed and opened again', () => {
  setup('Themes');
  fireEvent.click(within(screen.getByRole('tab', { name: /^Settings/ })).getByRole('button', { name: 'Close' }));
  openTab();
  expect(within(screen.getByRole('tablist', { name: 'Settings' })).getByRole('tab', { name: 'Themes' })).toHaveAttribute('aria-selected', 'true');
});

it('openSettingsAt opens the tab at a section, also when it is open on another one', () => {
  const store = makeStore({ url: 'ws://x', connect: () => ({ send: () => true, close() {} }) });
  render(<Provider store={store}><App /></Provider>);
  act(() => void store.dispatch(openSettingsAt('about')));
  expect(selectTabs(store.getState()).active).toBe('settings');
  expect(screen.getByRole('tabpanel', { name: 'About' })).toBeInTheDocument();
  act(() => void store.dispatch(openSettingsAt('themes')));
  expect(screen.getByRole('tabpanel', { name: 'Themes' })).toBeInTheDocument();
  expect(selectTabs(store.getState()).settings).toEqual({ section: 'themes', profile: null });
  act(() => void store.dispatch(openSettingsAt('profiles', 'p-w1')));
  expect(selectTabs(store.getState()).settings).toEqual({ section: 'profiles', profile: 'p-w1' });
});

it('the language select follows a change made elsewhere (a hello), with no copy of its own', async () => {
  setup('Defaults');
  const sel = (await screen.findByRole('combobox', { name: 'Interface language' })) as HTMLSelectElement;
  expect(sel.value).toBe('en');
  act(() => setLang('ru')); // what adoptServerLang does when the server's value arrives
  expect(await screen.findByDisplayValue('Русский')).toBeInTheDocument();
});

it('Themes: radios with a swatch of the theme\'s own tokens', async () => {
  theme.choose('darcula');
  setup('Themes');
  const group = screen.getByRole('radiogroup', { name: 'Themes' });
  const radios = within(group).getAllByRole('radio');
  expect(radios.map((r) => r.textContent)).toEqual(['Darcula', 'Plannotator', 'Solarized Dark', 'IntelliJ Light', 'GitHub Light', 'Solarized Light']);
  expect(radios[0]).toBeChecked();
  // dark first, then light, each under its heading
  const order = [...group.querySelectorAll('[data-theme-heading], [role="radio"]')].map((n) => n.textContent);
  expect(order).toEqual(['Dark themes', 'Darcula', 'Plannotator', 'Solarized Dark', 'Light themes', 'IntelliJ Light', 'GitHub Light', 'Solarized Light']);
  const swatch = radios[1].querySelector('[data-theme="plannotator"]')!;
  expect([...swatch.querySelectorAll('span')].map((s) => (s as HTMLElement).style.backgroundColor))
    .toEqual(['var(--background)', 'var(--card)', 'var(--primary)']);
  fireEvent.click(radios[1]);
  expect(radios[1]).toBeChecked();
  expect(theme.get()).toBe('plannotator');
  theme.choose('darcula');
});

it('Themes: the preview wears the hovered or focused theme, else the current one', () => {
  theme.choose('darcula');
  setup('Themes');
  const preview = () => document.querySelector('[data-theme-preview]')!;
  const radio = (name: string) => within(screen.getByRole('radiogroup', { name: 'Themes' })).getByRole('radio', { name });
  expect(preview()).toHaveAttribute('data-theme', 'darcula');
  expect(preview()).toHaveAttribute('aria-hidden', 'true');
  fireEvent.mouseEnter(radio('GitHub Light'));
  expect(preview()).toHaveAttribute('data-theme', 'github-light');
  fireEvent.mouseLeave(radio('GitHub Light'));
  expect(preview()).toHaveAttribute('data-theme', 'darcula');
  fireEvent.focus(radio('Solarized Dark'));
  expect(preview()).toHaveAttribute('data-theme', 'solarized-dark');
  fireEvent.mouseEnter(radio('IntelliJ Light')); // the pointer wins over the focus while it is there
  expect(preview()).toHaveAttribute('data-theme', 'intellij-light');
  fireEvent.mouseLeave(radio('IntelliJ Light'));
  expect(preview()).toHaveAttribute('data-theme', 'solarized-dark');
  fireEvent.blur(radio('Solarized Dark'));
  expect(preview()).toHaveAttribute('data-theme', 'darcula');
  // a pick moves the fallback
  fireEvent.click(radio('Solarized Light'));
  fireEvent.blur(radio('Solarized Light'));
  expect(preview()).toHaveAttribute('data-theme', 'solarized-light');
  theme.choose('darcula');
});

it('Dictation, not installed: Install asks first, naming the size and the folder; the POST follows the confirm only', async () => {
  setup(VOICE);
  fireEvent.click(await screen.findByRole('button', { name: 'Install Whisper (≈ 430 MB download, 770 MB on disk)' }));
  expect(posts.filter((p) => p.url === '/dictation/install')).toHaveLength(0);
  const dialog = await screen.findByRole('dialog');
  expect(dialog).toHaveTextContent('≈ 430 MB');
  expect(dialog).toHaveTextContent('≈ 770 MB on disk');
  expect(dialog).toHaveTextContent('/srv/nb/whisper');
  expect(dialog).toHaveTextContent('end-to-end encrypted, and the audio of voice messages is kept beside the attachments');
  expect(dialog).not.toHaveTextContent('~/.nota-bene');
  expect(dialog).not.toHaveTextContent('nothing leaves');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  expect(posts.filter((p) => p.url === '/dictation/install')).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: 'Install Whisper (≈ 430 MB download, 770 MB on disk)' }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Install' }));
  await waitFor(() => expect(posts.filter((p) => p.url === '/dictation/install')).toHaveLength(1));
  expect(await screen.findByText('Installing Whisper…')).toBeInTheDocument();
});

it('Dictation installing: a spinner line, polled every 2 s until it is ready', async () => {
  dict = { ...dict, phase: 'installing' };
  setup(VOICE);
  expect(await screen.findByText('Installing Whisper…')).toBeInTheDocument();
  dict = { ...dict, phase: 'ready' };
  expect(await screen.findByRole('checkbox', { name: "Use Whisper for voice messages and the phone's microphone" }, { timeout: 4000 })).toBeInTheDocument();
}, 8000);

it('Dictation failed: the error line and Retry, which installs again without asking', async () => {
  dict = { ...dict, phase: 'failed' };
  setup(VOICE);
  expect(await screen.findByText(/Whisper install failed/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(posts.filter((p) => p.url === '/dictation/install')).toHaveLength(1));
});

it('Dictation ready: the checkbox posts on; Remove asks first, then posts remove', async () => {
  dict = { ...dict, phase: 'ready' };
  setup(VOICE);
  const box = await screen.findByRole('checkbox', { name: "Use Whisper for voice messages and the phone's microphone" });
  expect(box).not.toBeChecked();
  fireEvent.click(box);
  await waitFor(() => expect(posts.find((p) => p.url === '/dictation/on')?.body).toEqual({ on: true }));
  fireEvent.click(screen.getByRole('button', { name: 'Remove Whisper' }));
  expect(posts.some((p) => p.url === '/dictation/remove')).toBe(false);
  const dialog = await screen.findByRole('dialog');
  expect(dialog).toHaveTextContent('/srv/nb/whisper');
  expect(dialog).not.toHaveTextContent('~/.nota-bene');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
  await waitFor(() => expect(posts.some((p) => p.url === '/dictation/remove')).toBe(true));
});

it('Dictation: switching Whisper on or off, or removing it, tells the capabilities the mic reads', async () => {
  dict = { ...dict, phase: 'ready' };
  const store = setup(VOICE);
  store.dispatch(serverEvent({ kind: 'hello', protocol: PROTOCOL, capabilities: CLAUDE_CAPABILITIES }));
  fireEvent.click(await screen.findByRole('checkbox', { name: "Use Whisper for voice messages and the phone's microphone" }));
  await waitFor(() => expect(store.getState().controls.capabilities?.dictation).toBe('whisper'));
  fireEvent.click(screen.getByRole('checkbox', { name: "Use Whisper for voice messages and the phone's microphone" }));
  await waitFor(() => expect(store.getState().controls.capabilities?.dictation).toBeUndefined());
  fireEvent.click(screen.getByRole('checkbox', { name: "Use Whisper for voice messages and the phone's microphone" }));
  await waitFor(() => expect(store.getState().controls.capabilities?.dictation).toBe('whisper'));
  fireEvent.click(screen.getByRole('button', { name: 'Remove Whisper' }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove' }));
  await waitFor(() => expect(store.getState().controls.capabilities?.dictation).toBeUndefined());
});

it('Dictation: the Spoken language select shows the host choice (Auto by default) and posts a change', async () => {
  dict = { ...dict, phase: 'ready' };
  const store = setup(VOICE);
  store.dispatch(serverEvent({ kind: 'hello', protocol: PROTOCOL, capabilities: CLAUDE_CAPABILITIES }));
  const sel = await screen.findByRole('combobox', { name: 'Spoken language' });
  expect(sel).toHaveValue('auto');
  expect(within(sel).getByRole('option', { name: 'Detect automatically' })).toBeInTheDocument();
  expect(screen.getByText('Falls back to the interface language when unsure')).toBeInTheDocument();
  fireEvent.change(sel, { target: { value: 'de' } });
  await waitFor(() => expect(posts.find((p) => p.url === '/dictation/lang')?.body).toEqual({ lang: 'de' }));
  await waitFor(() => expect(store.getState().controls.dictationLang).toBe('de'));
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'Spoken language' })).toHaveValue('de'));
  expect(screen.queryByText('Falls back to the interface language when unsure')).toBeNull();
});

it('Dictation: a language another window chose is picked up by the sends, and one outside the six still has an option', async () => {
  dict = { ...dict, phase: 'ready', dictationLang: 'uk' };
  const store = setup(VOICE);
  store.dispatch(serverEvent({ kind: 'hello', protocol: PROTOCOL, capabilities: CLAUDE_CAPABILITIES }));
  const sel = await screen.findByRole('combobox', { name: 'Spoken language' });
  await waitFor(() => expect(store.getState().controls.dictationLang).toBe('uk'));
  expect(sel).toHaveValue('uk');
  expect(within(sel).getByRole('option', { name: 'Ukrainian' })).toBeInTheDocument();
});

