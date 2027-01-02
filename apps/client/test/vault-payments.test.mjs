// Cards, bank accounts and payment approvals in the password manager
// (VaultPaymentMethods.tsx, VaultPayments.tsx, AccountVault.tsx):
//   - a card is saved for the owner only, with its number, expiry date and security code; the
//     list shows its last four digits, and a number that fails the card check digit is saved
//     only when the owner chooses Save a second time
//   - a host's grant on a card only lets its agents ask
//   - changing a card starts from the saved numbers and sends its revision; a closed form keeps none
//   - a payment an agent asked for shows the amount, the merchant and which card; only the
//     owner's buttons answer it, and an approval that was not used yet can be taken back
//   - taking the approval mark off a login ends its waiting request on the page with the save
//   - the requests follow the live stream; a payment nobody reported on is recorded by the owner,
//     and the history lists what ended
//   - the activity says in words what happened to a payment
import { ui } from './helpers/i18n.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setupDom, mount, act, click, run, typeInto, React } from './helpers/jsdom.mjs';
import { installFakeEventSource } from './helpers/boardStream.mjs';
import { AuthProvider } from '../src/contexts/AuthContext.tsx';
import { BoardStreamProvider } from '../src/contexts/BoardStreamContext.tsx';
import { api, setActiveAccountId } from '../src/api.ts';
import AccountVault from '../src/components/AccountVault.tsx';
import { describeVaultActivity } from '../src/components/VaultActivity.tsx';
import { cardExpired, paymentMethodLabel } from '../src/components/VaultPaymentMethods.tsx';
import { isOpenPayment, paymentAmount, paymentStatusLabel } from '../src/components/VaultPayments.tsx';
import { cardNumberChecks, formatCardExpiry, normalizeBankNumber, normalizeCardNumber, parseCardExpiry } from '../src/components/personalVaultLogin.ts';

const h = React.createElement;
const HOSTS = [{ id: 'host-1', name: 'Workstation', platform: 'linux' }];
// A test number the card networks publish, and the same with a wrong last digit.
const NUMBER = '4242424242424242', TYPO = '4242424242424241';
const card = (over = {}) => ({ id: 'card-1', revision: 'rev-1', kind: 'card', name: 'Travel card', holder: 'JANE DOE', expMonth: 4, expYear: 2031,
  last4: '4242', brand: 'visa', hasCvc: true, hasPin: false, hostIds: ['host-1'], ...over });
const inMinutes = minutes => new Date(Date.now() + minutes * 60_000).toISOString();
const payment = (over = {}) => ({ id: 'pay-1', login_id: 'card-1', status: 'pending', amount: '12.99', currency: 'USD', merchant: 'Example Books',
  purpose: 'A paperback', url: 'https://shop.example.com/checkout', host: { id: 'host-1', name: 'Workstation' }, agent: 'Shopper', session_id: null, cli: 'claude',
  created_at: inMinutes(-1), expires_at: inMinutes(29), resolved_at: null, issued_at: null, settled_at: null, settled_by: null, paid: null, reference: null,
  note: null, ...over });
const flush = () => act(async () => { for (let i = 0; i < 5; i += 1) await new Promise(resolve => setTimeout(resolve, 0)); });

async function open(t, { logins = [], payments = [] } = {}) {
  const dom = setupDom({ url: 'http://localhost/settings/password-manager' });
  const previous = { storage: globalThis.localStorage, location: globalThis.location, fetch: globalThis.fetch, Audio: globalThis.Audio, FormData: globalThis.FormData };
  Object.defineProperty(window, 'isSecureContext', { value: true });
  // The page reads the chosen hosts out of its form, which only the document's own FormData can.
  Object.assign(globalThis, { localStorage: window.localStorage, location: window.location, Audio: class { pause() {} }, FormData: window.FormData });
  localStorage.setItem('auth_token', 'vault-test');
  setActiveAccountId('w');
  const { FakeEventSource, uninstall } = installFakeEventSource();
  t.mock.method(api, 'getMe', async () => ({ id: 'u', status: 'active', resolved_permissions: [], accounts: [{ id: 'w', name: 'Personal', kind: 'personal', owner_user_id: 'u' }] }));
  const sent = [];
  globalThis.fetch = async (url, init) => {
    const path = new URL(url).pathname.replace('/api/site-access/vault', ''), body = init.body ? JSON.parse(init.body) : null;
    // A copy, as over the network: what this stand-in changes later is seen only when the page asks again.
    const reply = (json, status = 200) => ({ ok: status < 400, status, json: async () => structuredClone(json) });
    if (init.method === 'POST') sent.push([path, body]);
    if (path === '') return reply({ logins, hosts: HOSTS });
    if (path === '/payments') return reply({ payments, now: new Date().toISOString() });
    if (path === '/logins') {
      // The list never has the number: its last four digits, and whether a code is saved.
      const [{ number, cvc, pin, ...entry }] = body.entries;
      logins.push({ ...entry, revision: 'rev-1', hostIds: [], last4: number.slice(-4), hasPin: !!pin, ...(entry.kind === 'card' ? { brand: 'visa', hasCvc: !!cvc } : {}) });
      return reply({ added: 1, skipped: 0 });
    }
    const [, paymentId, answer] = /^\/payments\/([^/]+)\/(approve|decline|paid|failed)$/.exec(path) ?? [];
    if (answer) {
      const row = payments.find(item => item.id === paymentId);
      Object.assign(row, { approve: { status: 'approved', expires_at: inMinutes(15) }, decline: { status: 'declined' },
        paid: { status: 'paid', settled_by: 'owner', paid: row.amount }, failed: { status: 'failed', settled_by: 'owner', paid: null } }[answer]);
      return reply({ id: row.id, status: row.status, changed: true });
    }
    const [, id, step] = /^\/logins\/([^/]+)\/(.+)$/.exec(path) ?? [], row = logins.find(login => login.id === id);
    if (step === 'reveal') return reply(row.kind === 'website' ? { password: 'fixture-password' } : { number: NUMBER, cvc: '123' });
    if (step === 'edit' && row.kind === 'website') {
      // As the server does: a login whose mark was taken off has nothing left to approve.
      Object.assign(row, { revision: 'rev-2', ask: body.entry.ask });
      if (!body.entry.ask) for (const item of payments) if (item.login_id === id && ['pending', 'approved'].includes(item.status)) item.status = 'cancelled';
      return reply({ saved: true });
    }
    if (step === 'edit') { Object.assign(row, { revision: 'rev-2', expMonth: body.entry.expMonth, expYear: body.entry.expYear }); return reply({ saved: true }); }
    if (step === 'host') { row.hostIds = body.hostIds; return reply({ saved: true }); }
    if (step === 'remove') { logins.splice(logins.indexOf(row), 1); return reply({ removed: true }); }
    return reply({ handoffs: [], proposals: [], entries: [] });
  };
  let view;
  t.after(() => {
    view?.unmount(); uninstall(); dom.cleanup();
    Object.assign(globalThis, { localStorage: previous.storage, location: previous.location, fetch: previous.fetch, Audio: previous.Audio, FormData: previous.FormData });
  });
  view = mount(h(AuthProvider, null, h(BoardStreamProvider, null, h(AccountVault, { userId: 'u', accountId: 'w' }))));
  await flush();
  const methods = () => view.container.querySelector('[aria-labelledby="vault-methods-heading"]');
  const requests = () => view.container.querySelector('.personal-vault-payments');
  const row = name => [...methods().querySelectorAll('ul.personal-vault-list > li')].find(node => node.querySelector('strong').textContent === name);
  const button = (scope, label) => [...scope.querySelectorAll('button')].find(node => node.textContent.trim() === ui(label));
  const field = (scope, label) => {
    const node = [...scope.querySelectorAll('label')].find(item => item.firstChild?.textContent === ui(label))?.querySelector('input, select');
    if (!node) throw new Error('Missing field ' + label);
    return node;
  };
  const choose = (select, value) => run(() => {
    Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set.call(select, value);
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
  const submit = async form => { run(() => form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))); await flush(); };
  const menu = async (scope, label) => {
    click(scope.querySelector('button[aria-haspopup="menu"]'));
    click([...document.querySelectorAll('[role="menuitem"]')].find(node => node.textContent.includes(ui(label))));
    await flush();
  };
  const stream = (type, data) => act(() => FakeEventSource.instances.at(-1).emit(type, data));
  return { view, sent, methods, requests, row, button, field, choose, submit, menu, stream };
}

test('a card is saved for the owner only, and a number with a typo needs a second Save', async (t) => {
  const page = await open(t);
  assert.ok(page.methods().textContent.includes(ui('Choose Add card or account to save a payment card or a bank account.')));
  click(page.button(page.methods(), 'Add card or account'));
  const form = page.methods().querySelector('form');
  assert.equal(page.field(form, 'Card number').type, 'text', 'a new number is typed in the open');
  typeInto(page.field(form, 'Name'), 'Travel card');
  typeInto(page.field(form, 'Card number'), '4242 4242-4242 4241');
  typeInto(page.field(form, 'Expiry date (MM/YY)'), '4/2031');
  typeInto(page.field(form, 'Security code (optional)'), '123');
  await page.submit(form);
  assert.equal(page.sent.length, 0);
  assert.equal(form.querySelector('[role="alert"]').textContent,
    ui('This number does not pass the usual card number check. Look for a typo, or choose Save again to keep it.'));
  const number = page.field(form, 'Card number');
  await page.submit(form);
  const { id, ...entry } = page.sent[0][1].entries[0];
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(page.sent.map(([path]) => path), ['/logins']);
  assert.deepEqual(page.sent[0][1], { entries: [{ id, ...entry }] }, 'no host receives a new card');
  assert.deepEqual(entry, { kind: 'card', name: 'Travel card', number: TYPO, expMonth: 4, expYear: 2031, cvc: '123' });
  assert.equal(number.value, '', 'a closed form keeps no number');

  const row = () => page.row('Travel card');
  assert.equal(row().querySelector('.personal-vault-digits').textContent, '•••• ' + ui('ends in') + ' 4241');
  for (const text of [ui('Expires {date}', { date: '04/31' }), ui('Security code saved'), ui('Owner only')]) assert.ok(row().textContent.includes(text), text);
  assert.equal(page.methods().querySelector('[role="status"]').textContent, ui('Saved. Choose Agent access to let agents on a host ask to pay with it.'));
  assert.equal(page.view.container.querySelectorAll('[role="status"]').length, 1);

  // A host's grant lets its agents ask; it releases nothing.
  click(page.button(row(), 'Agent access'));
  const access = row().querySelector('form');
  assert.equal(access.querySelector('legend').textContent, ui('Let agents on these Runtime Hosts ask to use it'));
  click(access.querySelector('input[name="host"]'));
  await page.submit(access);
  assert.deepEqual(page.sent.at(-1), ['/logins/' + id + '/host', { revision: 'rev-1', hostIds: ['host-1'] }]);
  assert.ok(row().textContent.includes('Workstation (' + ui('asks each time') + ')'));

  await page.menu(row(), 'Remove');
  assert.ok(row().textContent.includes(ui('Remove this saved card or account?')));
  click(page.button(row(), 'Delete'));
  await flush();
  assert.deepEqual(page.sent.at(-1), ['/logins/' + id + '/remove', { revision: 'rev-1' }]);
  assert.equal(page.methods().querySelectorAll('ul.personal-vault-list > li').length, 0);
});

test('changing a card starts from the saved numbers and sends its revision', async (t) => {
  const page = await open(t, { logins: [card()] });
  assert.equal(page.view.container.innerHTML.includes(NUMBER), false);
  click(page.button(page.row('Travel card'), 'Edit'));
  await flush();
  const form = page.row('Travel card').querySelector('form');
  const number = page.field(form, 'Card number');
  assert.deepEqual([number.value, number.type], [NUMBER, 'password'], 'a saved number stays covered until asked for');
  click(page.button(form, 'Show numbers'));
  assert.equal(page.field(form, 'Card number').type, 'text');
  assert.equal(page.field(form, 'Security code (optional)').value, '123');
  assert.equal(page.field(form, 'Expiry date (MM/YY)').value, '04/31');
  typeInto(page.field(form, 'Expiry date (MM/YY)'), '13/33');
  await page.submit(form);
  assert.equal(form.querySelector('[role="alert"]').textContent, ui('Enter the expiry date as MM/YY.'));
  typeInto(page.field(form, 'Expiry date (MM/YY)'), '05/33');
  typeInto(page.field(form, 'Postal code'), ' 04524 ');
  await page.submit(form);
  assert.deepEqual(page.sent, [
    ['/logins/card-1/reveal', { revision: 'rev-1' }],
    ['/logins/card-1/edit', { revision: 'rev-1', entry: { id: 'card-1', kind: 'card', name: 'Travel card', holder: 'JANE DOE', number: NUMBER,
      expMonth: 5, expYear: 2033, cvc: '123', postal: '04524' } }],
  ]);
  assert.equal(number.value, '', 'a closed form keeps no number');
  assert.ok(page.row('Travel card').textContent.includes(ui('Expires {date}', { date: '05/33' })));
  assert.equal(page.methods().querySelector('[role="status"]').textContent, ui('Saved.'));
});

test('a bank account is saved with its bank and its number', async (t) => {
  const page = await open(t);
  click(page.button(page.methods(), 'Add card or account'));
  const form = page.methods().querySelector('form');
  page.choose(page.field(form, 'Type'), 'bank');
  typeInto(page.field(form, 'Name'), 'Household account');
  typeInto(page.field(form, 'Account number or IBAN'), 'de89 3704 0044 0532 0130 00');
  await page.submit(form);
  assert.equal(form.querySelector('[role="alert"]').textContent, ui('Enter the name of the bank.'));
  typeInto(page.field(form, 'Bank'), 'Example Bank');
  typeInto(page.field(form, 'Account password (optional)'), '12345678901');
  await page.submit(form);
  assert.equal(form.querySelector('[role="alert"]').textContent, ui('The account password is 2 to 8 digits.'));
  typeInto(page.field(form, 'Account password (optional)'), '1234');
  await page.submit(form);
  const { id, ...entry } = page.sent[0][1].entries[0];
  assert.deepEqual(entry, { kind: 'bank', name: 'Household account', bank: 'Example Bank', number: 'DE89370400440532013000', pin: '1234' });
  const row = page.row('Household account');
  assert.equal(row.querySelector('small').textContent, 'Example Bank');
  assert.ok(row.textContent.includes('3000') && row.textContent.includes(ui('No holder name')));
});

test('a payment waits for the owner’s answer, and an approval that was not used can be taken back', async (t) => {
  const page = await open(t, { logins: [card()], payments: [payment()] });
  const item = () => page.requests().querySelector('li');
  assert.equal(item().getAttribute('aria-label'), ui('Payment of {amount} to {merchant}', { amount: '$12.99', merchant: 'Example Books' }));
  for (const text of [ui('With {method}', { method: 'Travel card · Visa •••• 4242' }), ui('Asked by an agent on {host}', { host: 'Workstation' }) + ' · Shopper · claude',
    ui('For: {purpose}', { purpose: 'A paperback' }), ui('Checkout page: {url}', { url: 'https://shop.example.com/checkout' })]) {
    assert.ok(item().textContent.includes(text), text);
  }
  click(page.button(item(), 'Approve payment'));
  await flush();
  assert.deepEqual(page.sent, [['/payments/pay-1/approve', {}]]);
  assert.equal(page.requests().querySelector('[role="status"]').textContent, ui('Approved. The agent can use it once, within 15 minutes.'));
  assert.equal(page.view.container.querySelectorAll('[role="status"]').length, 1);
  assert.equal(item().dataset.status, 'approved');
  assert.equal(Boolean(page.button(item(), 'Approve payment')), false);

  click(page.button(item(), 'Take back approval'));
  await flush();
  assert.deepEqual(page.sent.at(-1), ['/payments/pay-1/decline', {}]);
  assert.equal(Boolean(page.requests()), false, 'nothing waits any more');
});

test('taking the approval mark off a login ends its waiting request with the save', async (t) => {
  const wallet = { id: 'login-1', revision: 'rev-1', kind: 'website', origin: 'https://pay.example.com', username: 'jane', ask: true, hostIds: ['host-1'], otp: false };
  const page = await open(t, { logins: [wallet], payments: [payment({ login_id: 'login-1' })] });
  const login = () => page.view.container.querySelector('.personal-vault-logins li.personal-vault-login');
  assert.ok(login().textContent.includes(ui('You approve each use')));
  assert.ok(page.requests().textContent.includes(ui('With {method}', { method: 'https://pay.example.com' })));

  click(page.button(login(), 'Edit'));
  await flush();
  const form = login().querySelector('form');
  const mark = [...form.querySelectorAll('label')].find(label => label.textContent === ui('Ask me before each use')).querySelector('input');
  assert.equal(mark.checked, true);
  click(mark);
  await page.submit(form);
  assert.deepEqual(page.sent, [['/logins/login-1/reveal', { revision: 'rev-1' }], ['/logins/login-1/edit', { revision: 'rev-1',
    entry: { id: 'login-1', kind: 'website', origin: 'https://pay.example.com', username: 'jane', password: 'fixture-password' } }]]);
  // No word came over the live stream: the page read the requests again itself.
  assert.equal(Boolean(page.requests()), false, 'the request ended with the mark');
  assert.equal(login().textContent.includes(ui('You approve each use')), false);
});

test('the requests follow the live stream, and the owner records a payment nobody reported on', async (t) => {
  const payments = [];
  const page = await open(t, { logins: [card()], payments });
  assert.equal(Boolean(page.requests()), false);
  payments.push(payment({ status: 'unknown', issued_at: inMinutes(-40), expires_at: inMinutes(-10) }));
  page.stream('vault_payment', { event_type: 'vault_payment', payment_id: 'pay-1', login_id: 'card-1', status: 'unknown' });
  await flush();
  const item = page.requests().querySelector('li');
  assert.equal(item.dataset.status, 'unknown');
  assert.equal(item.querySelector('[role="note"]').textContent.endsWith(ui('Check your statement.')), true);
  assert.equal(Boolean(page.button(item, 'Approve payment')), false);
  click(page.button(item, 'Mark paid'));
  await flush();
  assert.deepEqual(page.sent, [['/payments/pay-1/paid', {}]]);
  assert.equal(Boolean(page.requests()), false);

  click(page.button(page.methods(), 'Payment history'));
  await flush();
  const ended = () => [...page.methods().querySelectorAll('.personal-vault-activity-list > li')];
  assert.deepEqual(ended().map(node => node.dataset.status), ['paid']);
  for (const text of ['$12.99 · Example Books', ui('Paid'), 'Travel card · Visa •••• 4242', ui('recorded by you')]) assert.ok(ended()[0].textContent.includes(text), text);
  // The statement says otherwise: the owner corrects it.
  click(page.button(ended()[0], 'Mark not paid'));
  await flush();
  assert.deepEqual(page.sent.at(-1), ['/payments/pay-1/failed', {}]);
  assert.deepEqual(ended().map(node => node.dataset.status), ['failed']);
  assert.ok(ended()[0].textContent.includes(ui('Not paid')));
});

test('card numbers, expiry dates and account numbers are read as people type them', () => {
  assert.equal(normalizeCardNumber(' 4242-4242 4242 4242 '), NUMBER);
  for (const bad of ['4242 4242', '4242 4242 4242 424x', '42424242424242424242']) assert.throws(() => normalizeCardNumber(bad), bad);
  assert.deepEqual([cardNumberChecks(NUMBER), cardNumberChecks(TYPO), cardNumberChecks('378282246310005')], [true, false, true]);
  for (const text of ['04/31', '4/2031', '0431', '04 - 31', '04.2031']) assert.deepEqual(parseCardExpiry(text), { expMonth: 4, expYear: 2031 }, text);
  for (const bad of ['13/31', '00/31', '04', 'April 31', '04/1999', '']) assert.throws(() => parseCardExpiry(bad), bad);
  assert.equal(formatCardExpiry(4, 2031), '04/31');
  assert.equal(normalizeBankNumber('de89 3704 0044 0532 0130 00'), 'DE89370400440532013000');
  assert.equal(normalizeBankNumber('110-234-567890'), '110234567890');
  for (const bad of ['12', '1234 5678 !', 'A'.repeat(35)]) assert.throws(() => normalizeBankNumber(bad), bad);
  // A card is good through the last day of its month.
  assert.deepEqual([cardExpired(card(), new Date(2031, 3, 30)), cardExpired(card(), new Date(2031, 4, 1)), cardExpired(card(), new Date(2032, 0, 1))], [false, true, true]);
  assert.equal(paymentMethodLabel(card()), 'Travel card · Visa •••• 4242');
  assert.equal(paymentMethodLabel(card({ brand: 'unknown' })), 'Travel card · ' + ui('Card') + ' •••• 4242');
  assert.equal(paymentMethodLabel({ id: 'bank-1', revision: 'r', kind: 'bank', name: 'Household', bank: 'Example Bank', last4: '3000', hasPin: false, hostIds: [] }),
    'Household · Example Bank •••• 3000');
});

test('amounts, states and the activity are said in words', () => {
  assert.equal(paymentAmount('12.99', 'USD'), '$12.99');
  assert.equal(paymentAmount('15000', 'KRW'), '₩15,000');
  assert.equal(paymentAmount('5', 'not a code'), '5 not a code');
  const states = ['pending', 'approved', 'issued', 'unknown', 'paid', 'failed', 'declined', 'cancelled', 'expired'];
  assert.deepEqual(states.filter(status => isOpenPayment({ status })), ['pending', 'approved', 'issued', 'unknown']);
  const labels = states.map(paymentStatusLabel);
  assert.equal(new Set(labels).size, states.length);
  assert.equal(labels.some(label => states.includes(label)), false, 'every state has words');

  const entry = (action, { actor = 'owner', fields = [], detail = null, hosts } = {}, method = true) => describeVaultActivity({ id: '1', at: '', actor, action, fields,
    login_id: 'card-1', request_id: null, host: { id: 'host-1', name: 'Workstation' }, agent: null, session_id: null, cli: null, command: null, detail, hosts }, method);
  assert.equal(entry('payment_request', { actor: 'agent' }), 'An agent asked you to approve a payment');
  assert.equal(entry('payment_approved'), 'You approved the payment an agent on Workstation asked for');
  assert.equal(entry('payment_declined'), 'You declined the payment an agent on Workstation asked for');
  assert.equal(entry('payment_declined', { detail: 'after_approval' }), 'You took back your approval of the payment an agent on Workstation asked for');
  assert.equal(entry('payment_expired', { actor: 'system' }), 'Nobody answered the payment request in time');
  assert.equal(entry('payment_expired', { actor: 'system', detail: 'unused' }), 'An approved payment was not used in time; the approval is gone');
  assert.equal(entry('payment_cancelled', { actor: 'agent', detail: 'agent' }), 'The agent withdrew its payment request');
  assert.equal(entry('payment_cancelled', { actor: 'system', detail: 'login_removed' }), 'A payment request ended because the card, account or login was removed');
  assert.equal(entry('payment_unknown', { actor: 'system' }), 'The agent did not report what came of a payment after it received the details');
  assert.equal(entry('payment_result', { actor: 'agent', detail: 'paid' }), 'The agent reported the payment as paid');
  assert.equal(entry('payment_settled', { detail: 'failed' }), 'You recorded the payment as not paid');
  assert.equal(entry('issue', { actor: 'agent', fields: ['number', 'exp_month', 'exp_year', 'cvc'] }), 'Issued number, expiry date, security code to an agent');
  assert.equal(entry('denied', { actor: 'agent', fields: ['payment'], detail: 'payment_used' }), 'Released nothing to an agent: the approval was already used');
  assert.equal(entry('denied', { actor: 'agent', fields: ['payment'], detail: 'too_many_pending' }), 'Refused an agent’s payment request: too many payment requests are waiting');
  assert.equal(entry('denied', { actor: 'agent', fields: ['payment_result'], detail: 'already_settled' }), 'Refused an agent’s payment report: the result was already recorded');
  assert.equal(entry('access', { hosts: ['Workstation'] }), 'You let agents on Workstation ask to pay with it');
  assert.equal(entry('access', { hosts: [] }), 'You set this card or account to owner only');
  assert.equal(entry('create'), 'You saved this card or account');
  assert.equal(entry('edit', { fields: ['cvc', 'expMonth', 'expYear', 'ask'] }, false), 'You changed security code, expiry date, approval of each use');
  assert.equal(entry('remove'), 'You removed this card or account');
});
