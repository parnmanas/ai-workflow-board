// Runtime Host sudo passwords in the password manager (VaultHostPasswords.tsx, AccountVault.tsx):
//   - every host has a row; saving sends the owner's choice about agents with the password,
//     then has the host try it and shows the answer in that host's row
//   - a Windows host only keeps its password: no agent choice, no check
//   - changing one opens the saved password and sends its revision; the page never keeps it
//   - a host that was removed is still listed, to be deleted
import { ui } from './helpers/i18n.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setupDom, mount, act, click, run, typeInto, React } from './helpers/jsdom.mjs';
import { installFakeEventSource } from './helpers/boardStream.mjs';
import { AuthProvider } from '../src/contexts/AuthContext.tsx';
import { BoardStreamProvider } from '../src/contexts/BoardStreamContext.tsx';
import { api, setActiveAccountId } from '../src/api.ts';
import AccountVault from '../src/components/AccountVault.tsx';
import { sudoCheckText } from '../src/components/VaultHostPasswords.tsx';
import { describeVaultActivity } from '../src/components/VaultActivity.tsx';

const h = React.createElement;
const HOSTS = [{ id: 'host-linux', name: 'Rolf', platform: 'linux' }, { id: 'host-win', name: 'Ralf', platform: 'win32' }];
const SECRET = 'Fixture-Sudo-1';
const saved = (over = {}) => ({ id: 'login-1', revision: 'rev-1', kind: 'host', username: 'parn', host: 'host-linux', name: 'Rolf', address: '',
  hostIds: ['host-linux'], otp: false, sudo: 'ok', sudoCheckedAt: null, ...over });
const flush = () => act(async () => { for (let i = 0; i < 5; i += 1) await new Promise(resolve => setTimeout(resolve, 0)); });

async function open(t, { logins = [], answer = { status: 'ok' } } = {}) {
  const dom = setupDom({ url: 'http://localhost/settings/password-manager' });
  const previous = { storage: globalThis.localStorage, location: globalThis.location, fetch: globalThis.fetch, Audio: globalThis.Audio };
  Object.defineProperty(window, 'isSecureContext', { value: true });
  Object.assign(globalThis, { localStorage: window.localStorage, location: window.location, Audio: class { pause() {} } });
  localStorage.setItem('auth_token', 'vault-test');
  setActiveAccountId('w');
  const { uninstall } = installFakeEventSource();
  t.mock.method(api, 'getMe', async () => ({ id: 'u', status: 'active', resolved_permissions: [], accounts: [{ id: 'w', name: 'Personal', kind: 'personal', owner_user_id: 'u' }] }));
  const sent = [];
  globalThis.fetch = async (url, init) => {
    const path = new URL(url).pathname.replace('/api/site-access/vault', ''), body = init.body ? JSON.parse(init.body) : null;
    const reply = (json, status = 200) => ({ ok: status < 400, status, json: async () => json });
    if (init.method === 'POST') sent.push([path, body]);
    if (path === '') return reply({ logins, hosts: HOSTS });
    if (path === '/logins') {
      const [entry] = body.entries, host = HOSTS.find(row => row.id === entry.id);
      logins.push(saved({ id: 'login-' + entry.id, host: host.id, name: host.name, username: entry.username, hostIds: body.hostIds ?? [], sudo: null }));
      return reply({ added: 1, skipped: 0 });
    }
    const [, id, step] = /^\/logins\/([^/]+)\/(.+)$/.exec(path) ?? [], row = logins.find(login => login.id === id);
    if (step === 'reveal') return reply({ password: SECRET });
    if (step === 'edit') { Object.assign(row, { revision: 'rev-2', sudo: null, username: body.entry.username }); return reply({ saved: true }); }
    if (step === 'check-sudo') { if (!['offline', 'unknown'].includes(answer.status)) row.sudo = answer.status; return reply(answer); }
    if (step === 'remove') { logins.splice(logins.indexOf(row), 1); return reply({ removed: true }); }
    return reply({ handoffs: [], proposals: [], entries: [] });
  };
  let view;
  t.after(() => {
    view?.unmount(); uninstall(); dom.cleanup();
    Object.assign(globalThis, { localStorage: previous.storage, location: previous.location, fetch: previous.fetch, Audio: previous.Audio });
  });
  view = mount(h(AuthProvider, null, h(BoardStreamProvider, null, h(AccountVault, { userId: 'u', accountId: 'w' }))));
  await flush();
  const list = () => [...view.container.querySelectorAll('ul')].find(node => node.getAttribute('aria-label') === ui('Host admin passwords (sudo)'));
  const row = name => [...list().children].find(node => node.querySelector('strong').textContent === name);
  const button = (name, label) => [...row(name).querySelectorAll('button')].find(node => node.textContent.trim() === ui(label));
  const field = (name, label) => [...row(name).querySelectorAll('label')].find(node => node.textContent === ui(label))?.querySelector('input');
  const submit = async name => { run(() => row(name).querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))); await flush(); };
  const menu = async (name, label) => {
    click(row(name).querySelector('button[aria-haspopup="menu"]'));
    click([...document.querySelectorAll('[role="menuitem"]')].find(node => node.textContent.includes(ui(label))));
    await flush();
  };
  return { view, sent, row, list, button, field, submit, menu };
}

test('saving a host password lets its agents use it when the owner agrees, and shows what sudo answered', async (t) => {
  const page = await open(t);
  assert.deepEqual([...page.list().children].map(node => node.querySelector('strong').textContent), ['Rolf', 'Ralf']);
  click(page.button('Rolf', 'Add password'));
  assert.equal(page.field('Rolf', 'Let agents on this host run root commands without asking').checked, true);
  typeInto(page.field('Rolf', 'Username (optional)'), ' parn ');
  typeInto(page.field('Rolf', 'Password'), SECRET);
  await page.submit('Rolf');
  assert.deepEqual(page.sent, [
    ['/logins', { entries: [{ id: 'host-linux', kind: 'host', username: 'parn', password: SECRET }], hostIds: ['host-linux'] }],
    ['/logins/login-host-linux/check-sudo', { revision: 'rev-1' }],
  ]);
  assert.equal(page.row('Rolf').querySelector('[role="status"]').textContent, ui('The password works on {host}. Agents there can now run root commands.', { host: 'Rolf' }));
  assert.equal(page.row('Rolf').querySelector('[data-tone="ok"]').textContent, ui('Works'));
  assert.equal(page.view.container.querySelectorAll('[role="status"]').length, 1);
  assert.equal(Boolean(page.row('Rolf').querySelector('form')), false);
});

test('without the owner’s agreement the password is saved for the owner only', async (t) => {
  const page = await open(t);
  click(page.button('Rolf', 'Add password'));
  click(page.field('Rolf', 'Let agents on this host run root commands without asking'));
  typeInto(page.field('Rolf', 'Password'), SECRET);
  await page.submit('Rolf');
  assert.equal('hostIds' in page.sent[0][1], false);
  assert.equal(page.row('Rolf').querySelector('[role="status"]').textContent, ui('The password works on {host}.', { host: 'Rolf' }));
  assert.ok(page.row('Rolf').textContent.includes(ui('Owner only')));
});

test('a Windows host only keeps its password', async (t) => {
  const page = await open(t);
  click(page.button('Ralf', 'Add password'));
  assert.equal(page.row('Ralf').querySelectorAll('input[type="checkbox"]').length, 0);
  assert.ok(page.row('Ralf').textContent.includes(ui('Windows has no sudo. AWB keeps this password, but agents cannot run root commands with it.')));
  typeInto(page.field('Ralf', 'Password'), SECRET);
  await page.submit('Ralf');
  assert.deepEqual(page.sent.map(([path]) => path), ['/logins']);
  assert.ok(page.row('Ralf').textContent.includes(ui('No sudo on this host')));
});

test('a refused password says so in its row, and changing it starts from the saved one', async (t) => {
  const page = await open(t, { logins: [saved()], answer: { status: 'bad_password' } });
  await page.menu('Rolf', 'Check password');
  assert.equal(page.row('Rolf').querySelector('[role="alert"]').textContent.trim(), sudoCheckText('Rolf', { status: 'bad_password' }, true));
  assert.equal(page.row('Rolf').querySelector('[data-tone="bad"]').textContent, ui('Password refused'));
  assert.equal(page.view.container.innerHTML.includes(SECRET), false);
  click(page.button('Rolf', 'Edit'));
  await flush();
  assert.equal(page.field('Rolf', 'Password').value, SECRET);
  typeInto(page.field('Rolf', 'Password'), 'Fixture-Sudo-2');
  const field = page.field('Rolf', 'Password');
  await page.submit('Rolf');
  assert.deepEqual(page.sent.slice(1), [
    ['/logins/login-1/reveal', { revision: 'rev-1' }],
    ['/logins/login-1/edit', { revision: 'rev-1', entry: { id: 'host-linux', kind: 'host', username: 'parn', password: 'Fixture-Sudo-2' } }],
    ['/logins/login-1/check-sudo', { revision: 'rev-2' }],
  ]);
  assert.equal(field.value, '', 'a closed form keeps no password');
});

test('the password of a removed host stays listed until the owner deletes it', async (t) => {
  const page = await open(t, { logins: [saved({ host: 'host-gone', name: '', hostIds: ['host-gone'] })] });
  const name = ui('Unavailable host');
  assert.deepEqual([...page.list().children].map(node => node.querySelector('strong').textContent), ['Rolf', 'Ralf', name]);
  assert.equal(Boolean(page.button(name, 'Edit')), false);
  await page.menu(name, 'Remove');
  click(page.button(name, 'Delete'));
  await flush();
  assert.deepEqual(page.sent, [['/logins/login-1/remove', { revision: 'rev-1' }]]);
  assert.equal(page.list().children.length, 2);
});

test('the check and the activity say in words what happened on the host', () => {
  const texts = ['ok', 'bad_password', 'not_permitted', 'no_sudo', 'offline', 'unknown'].map(status => sudoCheckText('Rolf', { status }, false));
  assert.equal(new Set(texts).size, texts.length);
  assert.ok(texts.every(text => text.includes('Rolf')));
  const entry = (action, actor) => describeVaultActivity({ id: '1', at: '', actor, action, fields: ['password'], login_id: null, request_id: null,
    host: { id: 'h', name: 'Rolf' }, agent: null, session_id: null, cli: null, command: 'apt-get update', detail: null });
  assert.equal(entry('sudo', 'agent'), 'An agent ran a root command');
  assert.equal(entry('sudo', 'owner'), 'You ran a root command on Rolf with this password');
  assert.equal(entry('sudo_check', 'owner'), 'You checked this password on Rolf');
  assert.equal(entry('sudo_rejected', 'system'), 'sudo on Rolf refused this password');
});
