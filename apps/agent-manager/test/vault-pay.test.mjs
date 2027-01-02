// A payment with a saved card, a bank account or an approve-each-use login is
// stated by the agent and approved by its owner in AWB:
//   vault-pay request --login <id> --amount <n> --currency <code> --merchant <text>
//     - sends exactly what was stated, with the caller's session, and prints the
//       request ID and how to go on; nothing is released by asking
//     - --wait reports the owner's answer; exit 0 only for an approval
//     - an interrupted wait leaves the request open (a tool's time limit must
//       not make the agent ask twice)
//   vault-pay status | cancel --request <id>
//   vault-pay result --request <id> --outcome paid|failed|unknown
//     - inside the with-logins command the request is the one that run used
//   The server's refusals are explained in words an agent can act on.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after } from 'node:test';

import { runVaultPay } from '../dist/lib/vault-pay.js';

const main = fileURLToPath(new URL('../dist/main.js', import.meta.url));
const LOGIN = '11111111-2222-4333-8444-555555555555';
const PAYMENT = '99999999-8888-4777-8666-555555555555';
const KEY = 'awb_test_host_key';
const BASE = '/api/agent-manager/vault/payments';

let replies = {};
const requests = [];
const server = createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => { raw += chunk; });
  req.on('end', () => {
    requests.push({ method: req.method, url: req.url, key: req.headers['x-agent-key'], body: raw ? JSON.parse(raw) : null });
    const reply = replies[req.url] ?? { status: 404, body: { error: 'Not Found' } };
    res.writeHead(reply.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(typeof reply.body === 'function' ? reply.body(raw ? JSON.parse(raw) : null) : reply.body));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}`;
const home = await mkdtemp(join(tmpdir(), 'awb-vault-pay-'));
after(async () => {
  server.close();
  await rm(home, { recursive: true, force: true });
});

// Minimal env so this test never sees the real session's config.
function baseEnv(extra = {}) {
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, APPDATA: home, XDG_CONFIG_HOME: home, AWB_URL: url, AWB_API_KEY: KEY, ...extra };
  if (process.env.SYSTEMROOT) env.SYSTEMROOT = process.env.SYSTEMROOT;
  return env;
}
function run(args, env = baseEnv()) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [main, 'vault-pay', ...args], { env, windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}
// The same command in process, so a wait can poll quickly.
async function inProcess(args, options = {}) {
  const output = { stdout: '', stderr: '' };
  const code = await runVaultPay(args, { env: baseEnv(), pollMs: 20, ...options,
    stdout: (text) => { output.stdout += text; }, stderr: (line) => { output.stderr += line + '\n'; } });
  return { code, ...output };
}
const expires = new Date(Date.now() + 600_000).toISOString();
const state = (status, extra = {}) => ({
  id: PAYMENT, status, login: LOGIN, amount: '12.99', currency: 'USD', merchant: 'Example Shop', expires_at: expires,
  resolved_at: null, issued_at: null, settled_at: null, ...extra,
});
const ASK = ['request', '--login', LOGIN, '--amount', '12.99', '--currency', 'usd', '--merchant', ' Example Shop '];

test('states one payment to the owner and says how to go on', async () => {
  requests.length = 0;
  replies = { [BASE]: { status: 200, body: state('pending') } };
  const asked = await run([...ASK, '--purpose', 'Monthly plan', '--url', 'https://shop.example/checkout', '--timeout', '45'],
    baseEnv({ AWB_SESSION_ID: 'session-fixture', AWB_SESSION_CLI: 'claude' }));
  assert.equal(asked.code, 0, asked.stderr);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].key, KEY);
  assert.deepEqual(requests[0].body, {
    login: LOGIN, amount: '12.99', currency: 'USD', merchant: 'Example Shop', purpose: 'Monthly plan', url: 'https://shop.example/checkout',
    timeout_seconds: 2700, session_id: 'session-fixture', cli: 'claude',
  });
  assert.equal(asked.stdout, [`request: ${PAYMENT}`, 'status: pending', `login: ${LOGIN}`, 'amount: 12.99 USD', 'merchant: Example Shop', `expires: ${expires}`].join('\n') + '\n');
  assert.match(asked.stderr, /nothing is released yet/);
  assert.match(asked.stderr, /an agent cannot/);
  assert.ok(asked.stderr.includes(`with-logins --login ${LOGIN} --payment ${PAYMENT} -- <command>`));
  assert.ok(asked.stderr.includes(`vault-pay result --request ${PAYMENT} --outcome paid|failed|unknown`));

  const json = await run([...ASK, '--json']);
  assert.equal(json.code, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), {
    request: PAYMENT, status: 'pending', login: LOGIN, amount: '12.99', currency: 'USD', merchant: 'Example Shop',
    expires_at: expires, resolved_at: null, issued_at: null, settled_at: null,
  });
});

test('refuses a request it cannot state, before asking the server', async () => {
  requests.length = 0;
  replies = { [BASE]: { status: 200, body: state('pending') } };
  const bad = [
    ['request', '--login', LOGIN, '--amount', '12.99', '--currency', 'USD'],
    ['request', '--login', 'not-an-id', '--amount', '12.99', '--currency', 'USD', '--merchant', 'Shop'],
    ['request', '--login', LOGIN, '--amount', '12,99', '--currency', 'USD', '--merchant', 'Shop'],
    ['request', '--login', LOGIN, '--amount', '-5', '--currency', 'USD', '--merchant', 'Shop'],
    ['request', '--login', LOGIN, '--amount', '5', '--currency', 'dollars', '--merchant', 'Shop'],
    ['request', '--login', LOGIN, '--amount', '5', '--currency', 'USD', '--merchant', '   '],
    [...ASK, '--url', 'http://shop.example/checkout'],
    [...ASK, '--timeout', '0'],
    [...ASK, '--timeout', '1441'],
    [...ASK, '--approve'],
    ['status'], ['status', '--request', 'nope'], ['cancel'],
    ['result', '--request', PAYMENT], ['result', '--request', PAYMENT, '--outcome', 'approved'],
    ['result', '--request', PAYMENT, '--outcome', 'paid', '--amount', 'ten'],
    ['approve', '--request', PAYMENT], [],
  ];
  for (const args of bad) {
    const result = await run(args);
    assert.equal(result.code, 2, args.join(' '));
    assert.match(result.stderr, /Usage: awb-agent-manager vault-pay request --login <id>/);
    assert.equal(result.stdout, '');
  }
  assert.equal(requests.length, 0, 'a request that cannot be stated never reaches the server');
});

test('explains why the server would not take a request', async () => {
  for (const [reason, words] of [
    ['not_granted', /may not use that card, account or login/], ['no_approval_needed', /needs no approval; run `awb-agent-manager with-logins/],
    ['invalid_payment', /does not fit the currency/], ['too_many_requests', /asked too often in the last hour/],
    ['too_many_pending', /already waiting for the owner/],
  ]) {
    replies = { [BASE]: { status: 403, body: { error: 'vault_payment_refused', reason } } };
    const refused = await run(ASK);
    assert.equal(refused.code, 1, reason);
    assert.match(refused.stderr, /vault-pay: the owner was not asked \(/);
    assert.match(refused.stderr, words);
    assert.equal(refused.stdout, '');
  }
  // A reason this build does not know is passed on as the server gave it.
  replies = { [BASE]: { status: 403, body: { error: 'vault_payment_refused', reason: 'something_new' } } };
  assert.match((await run(ASK)).stderr, /the owner was not asked \(HTTP 403 vault_payment_refused: something_new\)/);
  replies = {};
  assert.match((await run(ASK)).stderr, /no on-demand vault route; update the server/);
  const unreachable = await run(ASK, baseEnv({ AWB_URL: 'http://127.0.0.1:1' }));
  assert.equal(unreachable.code, 1);
  const unpaired = await run(ASK, baseEnv({ AWB_URL: '', AWB_API_KEY: '' }));
  assert.equal(unpaired.code, 1);
  assert.match(unpaired.stderr, /no AWB_URL\/AWB_API_KEY/);
});

test('--wait reports the owner’s answer and succeeds only for an approval', async () => {
  for (const [status, code, words] of [
    ['approved', 0, /the owner approved\. Run the payment before/], ['declined', 1, /the owner declined/],
    ['cancelled', 1, /withdrawn, or this Runtime Host no longer has the item/], ['expired', 1, /ran out of time/],
  ]) {
    let polls = 0;
    requests.length = 0;
    replies = {
      [BASE]: { status: 200, body: state('pending') },
      [`${BASE}/${PAYMENT}`]: { status: 200, body: () => state((polls += 1) < 3 ? 'pending' : status) },
    };
    const waited = await inProcess([...ASK, '--wait']);
    assert.equal(waited.code, code, waited.stderr);
    assert.match(waited.stderr, words);
    assert.match(waited.stdout, new RegExp('^request: ' + PAYMENT + '\\nstatus: pending\\n'));
    assert.equal(polls, 3);
    assert.ok(requests.slice(1).every((request) => request.method === 'GET'), 'waiting only reads');
  }

  // Looking again later: the same wait, and the final state on stdout.
  let polls = 0;
  replies = { [`${BASE}/${PAYMENT}`]: { status: 200, body: () => state((polls += 1) < 3 ? 'pending' : 'approved') } };
  const later = await inProcess(['status', '--request', PAYMENT, '--wait', '--json']);
  assert.equal(later.code, 0, later.stderr);
  assert.equal(JSON.parse(later.stdout).status, 'approved');
  assert.equal(polls, 3);

  // Without --wait the state is the answer, whatever it is.
  replies = { [`${BASE}/${PAYMENT}`]: { status: 200, body: state('declined') } };
  const read = await inProcess(['status', '--request', PAYMENT]);
  assert.equal(read.code, 0);
  assert.match(read.stdout, /status: declined/);
  const waitedOnEnded = await inProcess(['status', '--request', PAYMENT, '--wait']);
  assert.equal(waitedOnEnded.code, 1);

  // The request vanished (another key, or removed): the wait ends instead of polling on.
  replies = { [BASE]: { status: 200, body: state('pending') }, [`${BASE}/${PAYMENT}`]: { status: 404, body: { error: 'vault_payment_missing' } } };
  const lost = await inProcess([...ASK, '--wait']);
  assert.equal(lost.code, 1);
  assert.match(lost.stderr, /lost the request \(this host key made no such request\)/);
});

test('an interrupted wait leaves the request open', { skip: process.platform === 'win32' && 'signals end a Windows process at once' }, async () => {
  requests.length = 0;
  let child;
  // The signal arrives while the command is waiting: its first look at the request.
  replies = { [BASE]: { status: 200, body: state('pending') },
    [`${BASE}/${PAYMENT}`]: { status: 200, body: () => { child.kill('SIGTERM'); return state('pending'); } } };
  child = spawn(process.execPath, [main, 'vault-pay', ...ASK, '--wait'], { env: baseEnv(), windowsHide: true });
  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 128 + 15);
  assert.match(stdout, new RegExp('request: ' + PAYMENT));
  assert.match(stderr, /stopped waiting; the request is still open/);
  assert.ok(stderr.includes(`vault-pay status --request ${PAYMENT} --wait`));
  assert.ok(!requests.some((request) => request.url.endsWith('/cancel')), 'the request was not withdrawn');
});

test('withdraws a request and reports what came of a payment', async () => {
  requests.length = 0;
  replies = {
    [`${BASE}/${PAYMENT}/cancel`]: { status: 200, body: state('cancelled') },
    [`${BASE}/${PAYMENT}/result`]: { status: 200, body: (body) => state(body.outcome, { settled_at: expires }) },
  };
  const withdrawn = await run(['cancel', '--request', PAYMENT]);
  assert.equal(withdrawn.code, 0, withdrawn.stderr);
  assert.match(withdrawn.stderr, /the request is withdrawn/);
  assert.deepEqual(requests[0], { method: 'POST', url: `${BASE}/${PAYMENT}/cancel`, key: KEY, body: {} });

  const paid = await run(['result', '--request', PAYMENT, '--outcome', 'paid', '--reference', ' ORDER-1042 ', '--amount', '12.99', '--note', 'receipt mailed']);
  assert.equal(paid.code, 0, paid.stderr);
  assert.deepEqual(requests[1].body, { outcome: 'paid', reference: 'ORDER-1042', amount: '12.99', note: 'receipt mailed' });
  assert.match(paid.stdout, /status: paid/);
  assert.match(paid.stderr, /recorded as paid/);

  // The payment program reports on the approval its own run used.
  const inside = await run(['result', '--outcome', 'failed'], baseEnv({ AWB_VAULT_PAYMENT: PAYMENT }));
  assert.equal(inside.code, 0, inside.stderr);
  assert.equal(requests[2].url, `${BASE}/${PAYMENT}/result`);
  assert.deepEqual(requests[2].body, { outcome: 'failed' });
  assert.match(inside.stderr, /recorded as not paid/);
  // Two approvals in one run: which one is meant has to be said.
  assert.equal((await run(['result', '--outcome', 'paid'], baseEnv({ AWB_VAULT_PAYMENT: PAYMENT + ',' + LOGIN }))).code, 2);

  // Already used: it cannot be withdrawn any more, and the agent is told what to do instead.
  replies = { [`${BASE}/${PAYMENT}/cancel`]: { status: 200, body: state('issued') } };
  const late = await run(['cancel', '--request', PAYMENT]);
  assert.equal(late.code, 1);
  assert.match(late.stderr, /not withdrawn: the values were released\. Report what came of it/);

  for (const [reason, words] of [['payment_not_used', /never released, so there is nothing to report/], ['already_settled', /already recorded/]]) {
    replies = { [`${BASE}/${PAYMENT}/result`]: { status: 403, body: { error: 'vault_payment_result_refused', reason } } };
    const refused = await run(['result', '--request', PAYMENT, '--outcome', 'paid']);
    assert.equal(refused.code, 1, reason);
    assert.match(refused.stderr, /vault-pay: the result was not recorded \(/);
    assert.match(refused.stderr, words);
  }
  replies = { [`${BASE}/${PAYMENT}`]: { status: 404, body: { error: 'vault_payment_missing' } } };
  const missing = await run(['status', '--request', PAYMENT]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /the request could not be read \(this host key made no such request\)/);
});
