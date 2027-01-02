// The password manager's login form (VaultLoginForm.tsx):
//   - a linked sign-in ("Sign in with Google") saves the site, provider, account
//     and a browser profile, and no password; the profile name follows the
//     account until the owner types their own
//   - a password login can keep a browser profile too
//   - an invalid profile name is refused before anything is sent
//   - a login the owner approves each time (a payment or finance account) keeps no browser
//     profile: a session left on a host could be used without asking
import { ui } from './helpers/i18n.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { setupDom, mount, run, click, typeInto, React } from './helpers/jsdom.mjs';
import { LoginForm } from '../src/components/VaultLoginForm.tsx';

const h = React.createElement;

function render(t, props = {}) {
  setupDom();
  if (!globalThis.crypto?.randomUUID) Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
  const saved = [];
  const view = mount(h(LoginForm, { busy: false, onSave: entry => saved.push(entry), onCancel: () => {}, ...props }));
  t.after(() => view.unmount());
  const field = label => {
    const node = [...view.container.querySelectorAll('label')].find(l => l.firstChild?.textContent === ui(label))?.querySelector('input, select');
    if (!node) throw new Error('Missing field ' + label);
    return node;
  };
  const choose = (label, value) => run(() => {
    const select = field(label);
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
    setter.call(select, value);
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
  const submit = () => run(() => view.container.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })));
  const alert = () => view.container.querySelector('[role="alert"]')?.textContent ?? '';
  return { view, saved, field, choose, submit, alert };
}

test('a linked sign-in saves the provider account and a shared browser profile, without a password', (t) => {
  const form = render(t, { providerLogins: [{ id: '0f0e0d0c-0b0a-4908-8706-050403020100', label: 'https://accounts.google.com · jane@gmail.com' }] });
  form.choose('Type', 'federated');
  assert.equal(form.view.container.querySelectorAll('input[type="password"]').length, 0);
  typeInto(form.field('Website domain'), 'shop.example.com');
  typeInto(form.field('Account'), 'Jane.Doe@gmail.com');
  assert.equal(form.field('Browser profile').value, 'google-jane-doe');
  form.choose('Sign in with', 'kakao');
  assert.equal(form.field('Browser profile').value, 'kakao-jane-doe');
  form.choose('Provider account login (optional)', '0f0e0d0c-0b0a-4908-8706-050403020100');
  form.submit();
  assert.equal(form.alert(), '');
  assert.equal(form.saved.length, 1);
  const { id, ...entry } = form.saved[0];
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(entry, { kind: 'federated', origin: 'https://shop.example.com', provider: 'kakao', account: 'Jane.Doe@gmail.com',
    profile: 'kakao-jane-doe', providerLogin: '0f0e0d0c-0b0a-4908-8706-050403020100' });

  // A name the owner typed stays, and must be a valid profile name.
  typeInto(form.field('Browser profile'), 'Shared Profile');
  form.submit();
  assert.equal(form.saved.length, 1);
  assert.equal(form.alert(), ui('Use up to 63 lowercase letters, digits and hyphens for the browser profile, starting with a letter or digit.'));
  typeInto(form.field('Browser profile'), 'shared');
  typeInto(form.field('Account'), 'other@gmail.com');
  form.submit();
  assert.equal(form.saved.at(-1).profile, 'shared');
});

test('editing a linked sign-in keeps its fields, and a password login can keep a browser profile', (t) => {
  const linked = { id: '9b2f0c4e-1d3a-4c5b-8e6f-7a8b9c0d1e2f', kind: 'federated', origin: 'https://shop.example.com', provider: 'google',
    account: 'jane@gmail.com', profile: 'google-jane' };
  const edit = render(t, { entry: linked });
  assert.equal(edit.field('Browser profile').value, 'google-jane');
  edit.submit();
  assert.deepEqual(edit.saved[0], linked);
  edit.view.unmount();

  const website = render(t);
  typeInto(website.field('Website domain'), 'bank.example.com');
  typeInto(website.field('Username'), 'jane');
  typeInto(website.field('Password'), 'fixture-password');
  typeInto(website.field('Browser profile (optional)'), 'bank-jane');
  website.submit();
  assert.deepEqual({ ...website.saved[0], id: undefined },
    { id: undefined, kind: 'website', origin: 'https://bank.example.com', username: 'jane', password: 'fixture-password', profile: 'bank-jane' });
  typeInto(website.field('Browser profile (optional)'), 'bank jane');
  website.submit();
  assert.equal(website.saved.length, 1);
});

test('a login the owner approves each time is saved without a browser profile', (t) => {
  const saved = { id: '4c1d2e3f-5a6b-4c7d-8e9f-0a1b2c3d4e5f', kind: 'website', origin: 'https://pay.example.com', username: 'jane',
    password: 'fixture-password', profile: 'pay-jane' };
  const form = render(t, { entry: saved });
  const ask = [...form.view.container.querySelectorAll('label')].find(label => label.textContent === ui('Ask me before each use')).querySelector('input');
  assert.equal(ask.checked, false);
  assert.equal(form.field('Browser profile (optional)').value, 'pay-jane');
  click(ask);
  assert.throws(() => form.field('Browser profile (optional)'), /Missing field/);
  assert.equal(form.view.container.querySelector('[role="note"]').textContent,
    ui('Saving takes the browser profile off this login, because a signed-in session kept on a host could be used without asking. A session already saved on a host stays until you sign out of the site there or delete that profile.'));
  form.submit();
  const { profile, ...kept } = saved;
  assert.deepEqual(form.saved[0], { ...kept, ask: true });

  // Unmarked again, the profile field is back and the mark is not saved.
  click(ask);
  typeInto(form.field('Browser profile (optional)'), 'pay-jane');
  form.submit();
  assert.deepEqual(form.saved[1], saved);
  form.view.unmount();

  const marked = render(t, { entry: { ...kept, ask: true } });
  assert.equal([...marked.view.container.querySelectorAll('input[type="checkbox"]')].some(node => node.checked), true);
  assert.equal(Boolean(marked.view.container.querySelector('[role="note"]')), false, 'nothing to warn about without a profile');
});
