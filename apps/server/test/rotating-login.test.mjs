// 회전하는 CLI 로그인(Codex 구독 auth.json)의 되돌려 쓰기.
//
// AWB 는 credential 을 저장한 날의 토큰 쌍을 계속 내려 줬고, 호스트마다 사본을 따로
// 회전시켰다. 토큰이 만료되는 순간 Codex 가 떠 있지 않던 호스트는 이미 다른 호스트가 써 버린
// refresh token 만 들고 있어, 같은 credential 이 다른 장비에서는 되는데 그 장비에서만
// "Authentication required" 로 죽었다(2026-12-05, MacBook).
//
// 고정하는 계약:
//   1. 호스트가 마지막으로 받은 사본의 해시(base_sha256)가 지금 저장된 것과 같아야 받는다.
//   2. 같은 ChatGPT 계정의, 더 최신(last_refresh) 로그인만 받는다.
//   3. 저장은 암호문 compare-and-set — 동시에 회전한 두 호스트가 서로를 조용히 덮지 않는다.
//   4. 다른 계정의 credential, 에이전트 runtime 키, 회전하지 않는 provider 는 거부한다.

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.ENCRYPTION_KEY ||= 'rotating-login-test-key';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(__dirname, '..', 'dist');
const { evaluateRotatedLogin } = await import(pathToFileURL(path.join(DIST, 'common', 'rotating-login.js')).href);
const { AgentManagerController } = await import(
  pathToFileURL(path.join(DIST, 'modules', 'agent-manager', 'agent-manager.controller.js')).href
);
const { decrypt, encrypt } = await import(pathToFileURL(path.join(DIST, 'services', 'encryption.service.js')).href);

const sha = (s) => createHash('sha256').update(s).digest('hex');
const login = (lastRefresh, { account = 'acct-1', refresh = `rt-${lastRefresh}` } = {}) =>
  JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: account, access_token: `at-${lastRefresh}`, refresh_token: refresh }, last_refresh: lastRefresh });

const STORED = login('2026-11-25T03:08:45.673460Z');
const ROTATED = login('2026-12-05T03:04:14.376811800Z');

test('더 최신이고 base 가 맞으면 auth_json 만 바뀌고 나머지 필드는 남는다', () => {
  const verdict = evaluateRotatedLogin('codex_subscription', { auth_json: STORED, config_toml: 'model = "x"' }, sha(STORED), `${ROTATED}\n`);
  assert.equal(verdict.ok, true);
  assert.deepEqual(verdict.fields, { auth_json: ROTATED, config_toml: 'model = "x"' });
  assert.equal(verdict.sha256, sha(ROTATED), '호스트가 다음 base 로 쓸 해시');
});

test('저장된 사본에 끝 공백이 있어도 호스트가 받은(정규화된) 사본의 해시와 맞는다', () => {
  const verdict = evaluateRotatedLogin('codex_subscription', { auth_json: `${STORED}\n` }, sha(STORED), ROTATED);
  assert.equal(verdict.ok, true);
});

test('거부: base 불일치 · 더 오래됨 · 같은 시각 · 다른 계정 · 깨진 로그인 · 회전하지 않는 provider', () => {
  const stored = { auth_json: STORED };
  const cases = [
    ['base_mismatch', 409, 'codex_subscription', stored, sha('something else'), ROTATED],
    ['not_newer', 409, 'codex_subscription', stored, sha(STORED), login('2026-11-01T00:00:00Z')],
    ['not_newer', 409, 'codex_subscription', stored, sha(STORED), login('2026-11-25T03:08:45.673460Z', { refresh: 'other' })],
    ['account_mismatch', 409, 'codex_subscription', stored, sha(STORED), login('2026-12-05T03:04:14Z', { account: 'acct-2' })],
    ['invalid_login', 422, 'codex_subscription', stored, sha(STORED), '{"tokens":{"account_id":"acct-1"}}'],
    ['invalid_login', 422, 'codex_subscription', stored, sha(STORED), 'not json'],
    ['invalid_login', 422, 'codex_subscription', stored, sha(STORED), `{"pad":"${'x'.repeat(70 * 1024)}"}`],
    ['provider_not_rotating', 422, 'claude_subscription', { credentials_json: '{}' }, sha('{}'), ROTATED],
    ['base_mismatch', 409, 'codex_subscription', {}, sha(''), ROTATED],
  ];
  for (const [error, status, provider, fields, base, uploaded] of cases) {
    const verdict = evaluateRotatedLogin(provider, fields, base, uploaded);
    assert.deepEqual({ ok: verdict.ok, status: verdict.status, error: verdict.error }, { ok: false, status, error }, error);
  }
});

function fakeRes() {
  const out = { statusCode: 200, body: undefined };
  return {
    out,
    status(code) { out.statusCode = code; return this; },
    json(body) { out.body = body; return this; },
    send(body) { out.body = body; return this; },
    setHeader() {},
  };
}

/** credentialRepo 한 행 — update 는 where 의 모든 컬럼이 맞을 때만 적용한다(compare-and-set). */
function controllerWith(row, { beforeUpdate } = {}) {
  const boom = new Proxy({}, { get: (_t, prop) => () => { throw new Error(`must not call ${String(prop)}`); } });
  const logs = [];
  const log = { info: (...a) => logs.push(a), warn: (...a) => logs.push(a), error: (...a) => logs.push(a) };
  const repo = {
    findOne: async ({ where }) => (row && where.id === row.id ? { ...row } : null),
    update: async (where, patch) => {
      beforeUpdate?.();
      if (!row || Object.entries(where).some(([k, v]) => row[k] !== v)) return { affected: 0 };
      Object.assign(row, patch);
      return { affected: 1 };
    },
  };
  const controller = new AgentManagerController(
    boom, boom, boom, boom, log, boom, boom, boom, boom, boom, boom, boom, boom,
    /* hostRepo */ {}, /* credentialRepo */ repo, /* ticketRepo */ {}, /* accountRepo */ {}, /* dataSource */ {},
  );
  return { controller, logs };
}

const HOST = { currentAccountId: 'w1', currentHostId: 'host-1' };
const credRow = (over = {}) => ({
  id: 'cred-1', provider: 'codex_subscription', account_id: 'w1',
  encrypted_data: encrypt(JSON.stringify({ auth_json: STORED, config_toml: '' })), ...over,
});

test('라우트: 회전한 로그인을 암호화해 저장하고, 로그에는 토큰이 남지 않는다', async () => {
  const row = credRow();
  const { controller, logs } = controllerWith(row);
  const res = fakeRes();
  await controller.storeRotatedLogin('cred-1', { base_sha256: sha(STORED), auth_json: ROTATED }, HOST, res);
  assert.equal(res.out.statusCode, 200, JSON.stringify(res.out.body));
  assert.deepEqual(res.out.body, { ok: true, sha256: sha(ROTATED) });
  assert.ok(row.encrypted_data.startsWith('enc:'));
  assert.deepEqual(JSON.parse(decrypt(row.encrypted_data)), { auth_json: ROTATED, config_toml: '' });
  const logged = JSON.stringify(logs);
  assert.match(logged, /login rotated on host=host-1/);
  assert.ok(!logged.includes('rt-2026') && !logged.includes('at-2026'), '토큰 값은 로그에 없다');

  // 같은 업로드를 다시 보내면 base 가 이미 지나갔다 — 덮지 않는다.
  const again = fakeRes();
  await controller.storeRotatedLogin('cred-1', { base_sha256: sha(STORED), auth_json: ROTATED }, HOST, again);
  assert.deepEqual([again.out.statusCode, again.out.body.error], [409, 'base_mismatch']);
});

test('라우트: 읽은 뒤 다른 호스트가 먼저 저장하면 compare-and-set 이 막는다', async () => {
  const row = credRow();
  const other = encrypt(JSON.stringify({ auth_json: login('2026-12-05T03:05:10Z'), config_toml: '' }));
  const { controller } = controllerWith(row, { beforeUpdate: () => { row.encrypted_data = other; } });
  const res = fakeRes();
  await controller.storeRotatedLogin('cred-1', { base_sha256: sha(STORED), auth_json: ROTATED }, HOST, res);
  assert.deepEqual([res.out.statusCode, res.out.body.error], [409, 'base_mismatch']);
  assert.equal(row.encrypted_data, other, '먼저 저장된 사본이 그대로다');
});

test('라우트: 다른 계정 · runtime 키 · 호스트 키 없음 · 없는 credential · 빠진 본문을 거부한다', async () => {
  const body = { base_sha256: sha(STORED), auth_json: ROTATED };
  const attempt = async (row, req, payload = body) => {
    const before = row?.encrypted_data;
    const res = fakeRes();
    await controllerWith(row).controller.storeRotatedLogin('cred-1', payload, req, res);
    assert.equal(row?.encrypted_data, before, '거부된 요청은 저장을 바꾸지 않는다');
    return res.out.statusCode;
  };
  assert.equal(await attempt(credRow({ account_id: 'w2' }), HOST), 403);
  assert.equal(await attempt(credRow(), { ...HOST, currentRuntimeKey: 'rt-0123456789abcdef' }), 403);
  assert.equal(await attempt(credRow(), { currentAccountId: 'w1' }), 403);
  assert.equal(await attempt(null, HOST), 404);
  assert.equal(await attempt(credRow(), HOST, { auth_json: ROTATED }), 400);
  // Global credential 은 그것을 받은 어느 계정의 호스트든 base 해시로 증명하면 된다.
  assert.equal(await attempt(credRow({ account_id: null }), HOST, { base_sha256: sha('wrong'), auth_json: ROTATED }), 409);
});
