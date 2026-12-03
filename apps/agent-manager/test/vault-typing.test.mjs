// vault_type: the host asks AWB, waits for the owner's approval, opens the sealed login with
// its one-use key and types it into the window that had focus when it asked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, webcrypto } from 'node:crypto';
import { VaultTyping } from '../dist/lib/host-mcp/vault-typing.js';

const subtle = webcrypto.subtle;
const utf8 = new TextEncoder();

/** The owner's browser: seals a login for the host key of a request. */
async function seal(hostKey, id, login) {
  const curve = { name: 'ECDH', namedCurve: 'P-256' };
  const host = await subtle.importKey('spki', Buffer.from(hostKey, 'base64url'), curve, false, []);
  const pair = await subtle.generateKey(curve, false, ['deriveBits']);
  const shared = await subtle.deriveBits({ name: 'ECDH', public: host }, pair.privateKey, 256);
  const key = await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: utf8.encode('awb-site-typing-v1:' + id) },
    await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']), { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const sealed = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8.encode(id) }, key, utf8.encode(JSON.stringify({ v: 1, id, ...login })));
  return Buffer.concat([Buffer.from(await subtle.exportKey('raw', pair.publicKey)), iv, Buffer.from(sealed)]).toString('base64url');
}

function harness({ window = { handle: '4242', title: 'Synthetic sign-in' }, typeError } = {}) {
  const state = { id: randomUUID(), status: 'pending', sealed: null, field: null, asked: [], results: [], typed: [], collects: 0 };
  const transport = {
    async post(path, body) {
      if (path === '/typing') {
        state.asked.push(body);
        if (state.refuse) return { status: state.refuse, data: null };
        return { status: 201, data: { id: state.id, status: 'pending', expiresAt: new Date(Date.now() + 300_000).toISOString() } };
      }
      if (path === `/typing/${state.id}/collect`) {
        state.collects++;
        if (state.status === 'sealed') { state.status = 'delivered'; return { status: 201, data: { id: state.id, status: 'approved', field: state.field, sealed: state.sealed } }; }
        return { status: 201, data: { id: state.id, status: state.status } };
      }
      if (path === `/typing/${state.id}/result`) { state.results.push(body.outcome); return { status: 201, data: {} }; }
      return { status: 404, data: null };
    },
  };
  const screen = {
    async focused() { if (!window) throw new Error('No focused window on this host desktop.'); return window; },
    async type(target, steps) { if (typeError) throw new Error(typeError); state.typed.push({ target, steps }); },
  };
  const approve = async (login) => {
    state.sealed = await seal(state.asked.at(-1).hostKey, state.id, login);
    state.field = login.field;
    state.status = 'sealed';
  };
  return { state, approve, tool: new VaultTyping(transport, screen, 5) };
}

test('the request names the focused window and the approved login is typed into that same window', async () => {
  const { state, approve, tool } = harness();
  const first = await tool.run({ note: 'Synthetic VPN account', wait_seconds: 0 });
  assert.equal(first.status, 'waiting');
  assert.equal(first.request_id, state.id);
  assert.equal(first.window_title, 'Synthetic sign-in');
  assert.deepEqual({ ...state.asked[0], hostKey: undefined }, { hostKey: undefined, windowTitle: 'Synthetic sign-in', note: 'Synthetic VPN account' });
  assert.match(state.asked[0].hostKey, /^[\w-]{80,160}$/);
  assert.deepEqual(state.typed, []);

  await approve({ field: 'username_password', username: 'synthetic.user', password: 'synthetic-secret' });
  const typed = await tool.run({ request_id: state.id, wait_seconds: 5 });
  assert.deepEqual(typed, { status: 'typed', field: 'username_password', window_title: 'Synthetic sign-in' });
  assert.equal(JSON.stringify(typed).includes('synthetic-secret'), false);
  assert.deepEqual(state.typed, [{
    target: { handle: '4242', title: 'Synthetic sign-in' },
    steps: [{ text: 'synthetic.user' }, { key: 'tab' }, { text: 'synthetic-secret' }],
  }]);
  assert.deepEqual(state.results, ['success']);
  // The one-use key is gone with the request.
  assert.equal((await tool.run({ request_id: state.id })).status, 'failed');
  assert.equal(state.asked.length, 1);
});

test('a call that waits picks up an approval that arrives meanwhile', async () => {
  const { state, approve, tool } = harness();
  const run = tool.run({ wait_seconds: 5 });
  while (state.asked.length === 0) await new Promise(resolve => setTimeout(resolve, 5));
  await approve({ field: 'password', password: 'synthetic-secret' });
  assert.equal((await run).status, 'typed');
  assert.deepEqual(state.typed[0].steps, [{ text: 'synthetic-secret' }]);
});

test('declined, expired and unavailable requests type nothing', async () => {
  for (const status of ['rejected', 'expired']) {
    const { state, tool } = harness();
    state.status = status;
    assert.equal((await tool.run({ wait_seconds: 0 })).status, status);
    assert.deepEqual(state.typed, []);
  }
  const disabled = harness();
  disabled.state.refuse = 403;
  const refused = await disabled.tool.run({});
  assert.equal(refused.status, 'unavailable');
  assert.match(refused.reason, /agent site access/);
  const headless = harness({ window: null });
  assert.equal((await headless.tool.run({})).status, 'unavailable');
  assert.deepEqual(headless.state.asked, []);
});

test('a login sealed for another key, a wrong request id or a lost window reports failure without the secret', async () => {
  const lost = harness({ typeError: 'The target window could not be brought to the foreground. Nothing more was typed.' });
  await lost.tool.run({ wait_seconds: 0 });
  await lost.approve({ field: 'password', password: 'synthetic-secret' });
  const failed = await lost.tool.run({ request_id: lost.state.id });
  assert.equal(failed.status, 'failed');
  assert.match(failed.reason, /foreground/);
  assert.deepEqual(lost.state.results, ['failed']);

  const forged = harness();
  await forged.tool.run({ wait_seconds: 0 });
  const other = Buffer.from(await subtle.exportKey('spki', (await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])).publicKey)).toString('base64url');
  forged.state.sealed = await seal(other, forged.state.id, { field: 'password', password: 'synthetic-secret' });
  forged.state.field = 'password';
  forged.state.status = 'sealed';
  const rejected = await forged.tool.run({ request_id: forged.state.id });
  assert.deepEqual(rejected, { status: 'failed', reason: 'The approved login could not be typed.' });
  assert.deepEqual(forged.state.typed, []);

  const multiline = harness();
  await multiline.tool.run({ wait_seconds: 0 });
  await multiline.approve({ field: 'password', password: 'line\nbreak' });
  assert.equal((await multiline.tool.run({ request_id: multiline.state.id })).status, 'failed');
  assert.deepEqual(multiline.state.typed, []);
});
