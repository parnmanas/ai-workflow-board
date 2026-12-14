// 휴대폰 푸시(FCM HTTP v1) — services/push/{fcm,push-notice,push.service}.ts.
//
// 고정하는 것:
//   1. 서비스 계정 키: 모양 검사(type · project_id · client_email · RSA PEM), token_uri 가 Google 이 아니면 거절(키를
//      엉뚱한 곳에 보내지 않는다). JWT assertion 은 그 키로 검증된다.
//   2. FCM 클라이언트: 접근 토큰 캐시, 401 이면 새 토큰으로 한 번 더, 429/5xx 는 쉬었다 다시, UNREGISTERED ·
//      SENDER_ID_MISMATCH · 토큰 INVALID_ARGUMENT 는 토큰을 버린다. 키 값은 오류 문장에 없다.
//   3. 알림 → 메시지: 같은 서버 안 경로만(//host · \ · 다른 스킴 없음), 채널 분류, 티켓 변경은 보내지 않음,
//      data 값은 전부 문자열이고 4KB 안.
//   4. PushService: 키가 없거나 다른 프로젝트면 토큰을 지우고 off, 회수된 단말은 401, 휴대폰 하나의 토큰은 마지막
//      단말에만, 같은 토큰은 한 번만 보낸다, 버려진 토큰은 지운다, 에이전트에 노출된 키는 쓰지 않는다.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { DataSource } from 'typeorm';

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'push-fcm-test-key';

const { UserDevice } = await import('../dist/entities/UserDevice.js');
const { Credential } = await import('../dist/entities/Credential.js');
const { encrypt } = await import('../dist/services/encryption.service.js');
const { hashDeviceToken } = await import('../dist/modules/auth/device-auth.service.js');
const { FcmClient, FcmConfigError, parseServiceAccount, signAssertion, classifyFcmError, GOOGLE_TOKEN_URI } = await import('../dist/services/push/fcm.js');
const {
  inAppPath, noticeFromChannelPayload, noticeFromVoiceAnnouncement, noticeFromVaultHandoff, noticeFromOtpProposal, fcmMessageFor,
} = await import('../dist/services/push/push-notice.js');
const { PushService } = await import('../dist/services/push/push.service.js');
const { MULTILINE_CREDENTIAL_FIELDS, normalizeCredentialFields } = await import('../dist/common/credential-fields.js');

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });

function serviceAccount(overrides = {}) {
  return {
    type: 'service_account',
    project_id: 'awb-push-test',
    private_key_id: 'kid123',
    private_key: PEM,
    client_email: 'firebase-adminsdk-x@awb-push-test.iam.gserviceaccount.com',
    token_uri: GOOGLE_TOKEN_URI,
    ...overrides,
  };
}

function response(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

/** Google OAuth + FCM 을 흉내 낸다. sends 에 보낸 메시지를, replies 에서 토큰별 답을 꺼낸다. */
function fakeGoogle({ replies = {}, tokenStatus = 200 } = {}) {
  const calls = { token: 0, sends: [], authHeaders: [] };
  let tokenSeq = 0;
  const fetch = async (url, init) => {
    if (url === GOOGLE_TOKEN_URI) {
      calls.token += 1;
      const params = new URLSearchParams(init.body);
      assert.equal(params.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
      if (tokenStatus !== 200) return response(tokenStatus, { error: 'invalid_grant' });
      tokenSeq += 1;
      return response(200, { access_token: `ya29.token-${tokenSeq}`, expires_in: 3600, token_type: 'Bearer' });
    }
    assert.match(url, /^https:\/\/fcm\.googleapis\.com\/v1\/projects\/awb-push-test\/messages:send$/);
    const { message } = JSON.parse(init.body);
    calls.sends.push(message);
    calls.authHeaders.push(init.headers.Authorization);
    const queue = replies[message.token];
    const next = Array.isArray(queue) ? queue.shift() : queue;
    if (!next) return response(200, { name: `projects/awb-push-test/messages/${calls.sends.length}` });
    return next();
  };
  return { fetch, calls };
}

const fcmError = (status, errorCode, message = 'error', extra = {}) => () => response(status, {
  error: {
    code: status, message, status: extra.status || 'X',
    details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode }],
  },
}, extra.headers || {});

describe('service account key', () => {
  it('accepts a Firebase service account JSON (string or object)', () => {
    const sa = parseServiceAccount(JSON.stringify(serviceAccount()));
    assert.equal(sa.project_id, 'awb-push-test');
    assert.equal(sa.client_email, 'firebase-adminsdk-x@awb-push-test.iam.gserviceaccount.com');
    assert.equal(parseServiceAccount(serviceAccount()).private_key_id, 'kid123');
  });

  it('refuses malformed keys without echoing secret values', () => {
    const bad = [
      ['not json', '{'],
      ['wrong type', serviceAccount({ type: 'authorized_user' })],
      ['bad project', serviceAccount({ project_id: 'X' })],
      ['bad email', serviceAccount({ client_email: 'someone@gmail.com' })],
      ['foreign token_uri', serviceAccount({ token_uri: 'https://evil.example/token' })],
      ['bad key', serviceAccount({ private_key: '-----BEGIN PRIVATE KEY-----\nnope\n-----END PRIVATE KEY-----\n' })],
    ];
    for (const [label, input] of bad) {
      assert.throws(() => parseServiceAccount(input), (error) => {
        assert.ok(error instanceof FcmConfigError, label);
        assert.ok(!error.message.includes('BEGIN'), `${label}: message leaks key material`);
        return true;
      }, label);
    }
  });

  it('signs an RS256 assertion for the FCM scope that verifies with the public key', () => {
    const sa = parseServiceAccount(serviceAccount());
    const jwt = signAssertion(sa, Date.UTC(2026, 11, 14, 1, 0, 0));
    const [h, c, sig] = jwt.split('.');
    const header = JSON.parse(Buffer.from(h, 'base64url'));
    const claims = JSON.parse(Buffer.from(c, 'base64url'));
    assert.deepEqual(header, { alg: 'RS256', typ: 'JWT', kid: 'kid123' });
    assert.equal(claims.iss, sa.client_email);
    assert.equal(claims.aud, GOOGLE_TOKEN_URI);
    assert.equal(claims.scope, 'https://www.googleapis.com/auth/firebase.messaging');
    assert.equal(claims.exp - claims.iat, 3600);
    assert.ok(createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, Buffer.from(sig, 'base64url')));
  });

  it('keeps the spaces of a pasted service account JSON (the PEM header has them)', () => {
    assert.ok(MULTILINE_CREDENTIAL_FIELDS.includes('service_account_json'));
    const raw = JSON.stringify(serviceAccount(), null, 2);
    const normalized = normalizeCredentialFields({ service_account_json: `\n${raw}\n` });
    assert.equal(normalized.service_account_json, raw);
    assert.doesNotThrow(() => parseServiceAccount(normalized.service_account_json));
  });
});

describe('FCM client', () => {
  const sa = () => parseServiceAccount(serviceAccount());
  const noSleep = { sleep: async () => {} };

  it('caches the access token across sends and sends data messages', async () => {
    const google = fakeGoogle();
    const client = new FcmClient(sa(), { fetch: google.fetch, ...noSleep });
    const a = await client.send({ token: 'tok-a', data: { awb: '1' } });
    const b = await client.send({ token: 'tok-b', data: { awb: '1' } });
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.equal(google.calls.token, 1);
    assert.deepEqual(google.calls.authHeaders, ['Bearer ya29.token-1', 'Bearer ya29.token-1']);
  });

  it('gets a new access token after 401 and retries once', async () => {
    const google = fakeGoogle({ replies: { 'tok-a': [() => response(401, { error: { code: 401, status: 'UNAUTHENTICATED', message: 'expired' } })] } });
    const client = new FcmClient(sa(), { fetch: google.fetch, ...noSleep });
    const result = await client.send({ token: 'tok-a', data: {} });
    assert.equal(result.ok, true);
    assert.equal(google.calls.token, 2);
    assert.deepEqual(google.calls.authHeaders, ['Bearer ya29.token-1', 'Bearer ya29.token-2']);
  });

  it('retries 429/5xx with the server-given delay, then gives up', async () => {
    const waits = [];
    const google = fakeGoogle({
      replies: {
        'tok-a': [fcmError(429, 'QUOTA_EXCEEDED', 'slow down', { headers: { 'retry-after': '7' } }), fcmError(503, 'UNAVAILABLE')],
        'tok-b': [fcmError(500, 'INTERNAL'), fcmError(500, 'INTERNAL'), fcmError(500, 'INTERNAL')],
      },
    });
    const client = new FcmClient(sa(), { fetch: google.fetch, sleep: async (ms) => { waits.push(ms); } });
    assert.equal((await client.send({ token: 'tok-a', data: {} })).ok, true);
    assert.deepEqual(waits, [7000, 4000]);
    const failed = await client.send({ token: 'tok-b', data: {} });
    assert.equal(failed.ok, false);
    assert.equal(failed.retryable, true);
    assert.equal(failed.dropToken, false);
    assert.equal(google.calls.sends.filter((m) => m.token === 'tok-b').length, 3);
  });

  it('tells which errors mean the token is gone', () => {
    const drop = (status, code, message) => classifyFcmError(status, { error: { message, details: [{ errorCode: code }] } }, null).dropToken;
    assert.equal(drop(404, 'UNREGISTERED', 'Requested entity was not found.'), true);
    assert.equal(drop(403, 'SENDER_ID_MISMATCH', 'SenderId mismatch'), true);
    assert.equal(drop(400, 'INVALID_ARGUMENT', 'The registration token is not a valid FCM registration token'), true);
    assert.equal(drop(400, 'INVALID_ARGUMENT', 'Invalid JSON payload received'), false);
    assert.equal(drop(403, 'THIRD_PARTY_AUTH_ERROR', 'auth'), false);
    const quota = classifyFcmError(429, { error: { details: [{ errorCode: 'QUOTA_EXCEEDED' }] } }, '120');
    assert.equal(quota.retryable, true);
    assert.equal(quota.retryAfterMs, 60_000);
  });

  it('reports a refused key as AUTH without retrying the message', async () => {
    const google = fakeGoogle({ tokenStatus: 400 });
    const client = new FcmClient(sa(), { fetch: google.fetch, ...noSleep });
    const result = await client.send({ token: 'tok-a', data: {} });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'AUTH');
    assert.match(result.error, /invalid_grant/);
    assert.equal(google.calls.sends.length, 0);
  });
});

describe('notice → FCM message', () => {
  it('keeps paths inside the server', () => {
    assert.equal(inAppPath('https://awb.example.com/chat/r1?message=m1'), '/chat/r1?message=m1');
    assert.equal(inAppPath('/assistant/reports/t1?report=r#x'), '/assistant/reports/t1?report=r#x');
    for (const bad of ['//evil.example/x', '/\\evil', 'javascript:alert(1)', 'mailto:x@y', 'awb://sessions/x', '', null, '/a\nb']) {
      assert.equal(inAppPath(bad), undefined, String(bad));
    }
  });

  it('sorts channel notifications into phone channels and skips ticket activity', () => {
    const base = 'https://awb.example.com';
    const cases = [
      ['notify_mention', `${base}/chat?room=r&message=m`, 'mention', 'messages'],
      ['notify_chat', `${base}/chat/r1?message=m`, 'chat', 'messages'],
      ['notify_mention', `${base}/ws/a1/tickets?ticket=t&comment=c`, 'mention', 'messages'],
      ['notify_mention', `${base}/assistant/reports/topic?report=r`, 'report', 'updates'],
      ['notify_mail', `${base}/business/mail?message=m`, 'mail', 'updates'],
      ['notify_mention', `${base}/missions/m1`, 'approval', 'approvals'],
      ['notify_mention', `${base}/marketing/c1`, 'approval', 'approvals'],
      ['notify_chat', undefined, 'chat', 'messages'],
    ];
    for (const [key, url, kind, channel] of cases) {
      const notice = noticeFromChannelPayload(key, { title: 'T', body: 'B', url, actor: 'Rolf' });
      assert.equal(notice.kind, kind, url);
      assert.equal(notice.channel, channel, url);
      assert.equal(notice.body, 'Rolf: B');
    }
    assert.equal(noticeFromChannelPayload('notify_ticket', { title: 'Ticket moved', body: '', url: `${base}/x` }), null);
  });

  it('links voice announcements to the session or mission and marks decisions', () => {
    const session = noticeFromVoiceAnnouncement({
      id: 'a1', user_id: 'u1', kind: 'operator_report', text: '배포를 마쳤습니다.',
      target: { type: 'session', manager_id: 'm 1', cli: 'claude', session_id: 's/1' }, operator: { id: 'o', name: 'Rolf' },
    });
    assert.equal(session.title, '🎙 Rolf');
    assert.equal(session.path, '/sessions/m%201/claude/s%2F1');
    assert.equal(session.channel, 'work');
    assert.equal(session.announcement, 'a1');
    const mission = noticeFromVoiceAnnouncement({
      id: 'a2', user_id: 'u1', kind: 'session_needs_input', text: '확인해 주세요', target: { type: 'mission', account_id: 'x', mission_id: 'mi1' },
    });
    assert.equal(mission.path, '/missions/mi1');
    assert.equal(mission.channel, 'approvals');
    assert.equal(mission.title, '입력이 필요합니다');
    assert.equal(noticeFromVoiceAnnouncement({ id: 'a3', user_id: 'u1', kind: 'x', text: '  ' }), null);
  });

  it('pushes only open vault requests', () => {
    assert.equal(noticeFromVaultHandoff({ handoff_id: 'h1', status: 'done' }), null);
    const open = noticeFromVaultHandoff({ handoff_id: 'h1', status: 'pending', title: 'Google 로그인' });
    assert.equal(open.path, '/settings/password-manager');
    assert.equal(open.ttlSeconds, 1800);
    assert.equal(noticeFromOtpProposal({ proposal_id: 'p1', status: 'approved' }), null);
    assert.equal(noticeFromOtpProposal({ proposal_id: 'p1', status: 'pending' }).tag, 'otp:p1');
  });

  it('builds string-only data under the FCM size limit', () => {
    const long = '가'.repeat(5000);
    const message = fcmMessageFor('tok', 'dev-1', {
      kind: 'report', channel: 'updates', title: 't'.repeat(300), body: long, path: '/assistant/reports/x', tag: 'tag', ttlSeconds: 10,
    }, new Date('2026-12-14T00:00:00Z'));
    assert.equal(message.token, 'tok');
    for (const value of Object.values(message.data)) assert.equal(typeof value, 'string');
    assert.equal(message.data.device, 'dev-1');
    assert.equal(message.data.awb, '1');
    assert.ok(Array.from(message.data.title).length <= 120);
    assert.ok(Buffer.byteLength(JSON.stringify(message.data), 'utf8') < 4096);
    assert.ok(message.data.body.endsWith('…'));
    assert.deepEqual(message.android, { priority: 'HIGH', ttl: '60s' });
  });
});

describe('PushService', () => {
  let ds;
  let devices;
  let credentials;
  let service;
  let google;
  const log = { info() {}, warn() {}, error() {} };

  async function addDevice(userId, token, extra = {}) {
    return devices.save(devices.create({
      user_id: userId, name: 'Pixel', platform: 'android', app_version: '2.4.0',
      token_hash: hashDeviceToken(token), last_used_at: new Date(), revoked_at: null, ...extra,
    }));
  }

  async function storeKey(overrides = {}, row = {}) {
    await credentials.save(credentials.create({
      account_id: null, name: 'Firebase', description: '', provider: 'firebase',
      encrypted_data: encrypt(JSON.stringify({ service_account_json: JSON.stringify(serviceAccount(overrides)) })),
      agent_env: false, env_prefix: '', ...row,
    }));
    service.invalidate();
  }

  before(async () => {
    ds = new DataSource({ type: 'sqljs', entities: [UserDevice, Credential], synchronize: true, logging: false });
    await ds.initialize();
    devices = ds.getRepository(UserDevice);
    credentials = ds.getRepository(Credential);
  });
  after(async () => { await ds.destroy(); });
  beforeEach(async () => {
    await devices.clear();
    await credentials.clear();
    google = fakeGoogle();
    service = new PushService(devices, credentials, log);
    service.clientOptions = { fetch: google.fetch, sleep: async () => {} };
  });

  it('refuses revoked or unknown device credentials and malformed tokens', async () => {
    await addDevice('u1', 'awbd_revoked', { revoked_at: new Date() });
    assert.equal(await service.register('awbd_revoked', 'fcm-token-aaaaaaaaaaaaaaaaaaaaa', 'awb-push-test'), null);
    assert.equal(await service.register('awbd_unknown', 'fcm-token-aaaaaaaaaaaaaaaaaaaaa', 'awb-push-test'), null);
    assert.equal(await service.register('not-a-device', 'x', 'y'), null);
    await addDevice('u1', 'awbd_live');
    assert.equal(await service.register('awbd_live', 'bad token with spaces', 'awb-push-test'), 'invalid');
  });

  it('stores nothing while this server has no Firebase key, and checks the project', async () => {
    const d = await addDevice('u1', 'awbd_one');
    assert.deepEqual(await service.register('awbd_one', 'fcm-token-aaaaaaaaaaaaaaaaaaaaa', 'awb-push-test'), { push: 'off', reason: 'not_configured' });
    assert.equal((await devices.findOneBy({ id: d.id })).push_token, '');
    assert.deepEqual(await service.status(), { configured: false });

    await storeKey();
    assert.deepEqual(await service.status(), { configured: true, project_id: 'awb-push-test' });
    assert.deepEqual(await service.register('awbd_one', 'fcm-token-aaaaaaaaaaaaaaaaaaaaa', 'other-project'),
      { push: 'off', reason: 'project_mismatch', project_id: 'awb-push-test' });
    assert.deepEqual(await service.register('awbd_one', 'fcm-token-aaaaaaaaaaaaaaaaaaaaa', 'awb-push-test'), { push: 'fcm', project_id: 'awb-push-test' });
    const row = await devices.findOneBy({ id: d.id });
    assert.equal(row.push_token, 'fcm-token-aaaaaaaaaaaaaaaaaaaaa');
    assert.equal(row.push_project, 'awb-push-test');
    // 앱이 토큰을 지우면(빈 값) 더 보내지 않는다.
    assert.deepEqual(await service.register('awbd_one', '', 'awb-push-test'), { push: 'off', reason: 'no_token' });
    assert.equal((await devices.findOneBy({ id: d.id })).push_token, '');
  });

  it('gives one phone\'s token only to the device that registered it last', async () => {
    await storeKey();
    const alice = await addDevice('alice', 'awbd_alice');
    const bob = await addDevice('bob', 'awbd_bob');
    const phone = 'fcm-shared-phone-token-0123456789';
    await service.register('awbd_alice', phone, 'awb-push-test');
    await service.register('awbd_bob', phone, 'awb-push-test');
    assert.equal((await devices.findOneBy({ id: alice.id })).push_token, '');
    assert.equal((await devices.findOneBy({ id: bob.id })).push_token, phone);
    assert.deepEqual(await service.notifyUser('alice', { kind: 'test', channel: 'updates', title: 't', body: 'b' }), { sent: 0, failed: 0, devices: 0 });
    assert.equal(google.calls.sends.length, 0);
  });

  it('sends each distinct live token once and drops tokens FCM rejects', async () => {
    await storeKey();
    const a = await addDevice('u1', 'awbd_a', { push_token: 'tok-live-aaaaaaaaaaaaaaaaaaaa', push_project: 'awb-push-test' });
    await addDevice('u1', 'awbd_a2', { push_token: 'tok-live-aaaaaaaaaaaaaaaaaaaa', push_project: 'awb-push-test' });
    const gone = await addDevice('u1', 'awbd_b', { push_token: 'tok-gone-bbbbbbbbbbbbbbbbbbbb', push_project: 'awb-push-test' });
    await addDevice('u1', 'awbd_c', { push_token: 'tok-revoked-cccccccccccccccccc', push_project: 'awb-push-test', revoked_at: new Date() });
    await addDevice('u1', 'awbd_d', { push_token: 'tok-oldproject-ddddddddddddddd', push_project: 'old-project' });
    await addDevice('u2', 'awbd_e', { push_token: 'tok-other-user-eeeeeeeeeeeeeee', push_project: 'awb-push-test' });
    google = fakeGoogle({ replies: { 'tok-gone-bbbbbbbbbbbbbbbbbbbb': fcmError(404, 'UNREGISTERED', 'Requested entity was not found.') } });
    service.clientOptions = { fetch: google.fetch, sleep: async () => {} };
    service.invalidate();

    const result = await service.notifyUser('u1', noticeFromChannelPayload('notify_chat', { title: 'New chat message', body: 'hi', url: 'https://x.example/chat/r1' }));
    assert.deepEqual(result, { sent: 1, failed: 1, devices: 2 });
    assert.deepEqual(google.calls.sends.map((m) => m.token).sort(), ['tok-gone-bbbbbbbbbbbbbbbbbbbb', 'tok-live-aaaaaaaaaaaaaaaaaaaa']);
    const sent = google.calls.sends.find((m) => m.token === 'tok-live-aaaaaaaaaaaaaaaaaaaa');
    assert.equal(sent.data.path, '/chat/r1');
    assert.equal(sent.data.channel, 'messages');
    assert.ok([a.id, (await devices.findOneBy({ token_hash: hashDeviceToken('awbd_a2') })).id].includes(sent.data.device));
    assert.equal((await devices.findOneBy({ id: gone.id })).push_token, '');
  });

  it('pushes voice announcements and vault requests from the event bus', async () => {
    const { activityEvents } = await import('../dist/services/activity.service.js');
    await storeKey();
    await addDevice('u1', 'awbd_a', { push_token: 'tok-live-aaaaaaaaaaaaaaaaaaaa', push_project: 'awb-push-test' });
    service.onModuleInit();
    try {
      activityEvents.emit('voice_announcement', {
        id: 'ann-1', user_id: 'u1', kind: 'session_turn_finished', text: '끝났습니다',
        target: { type: 'session', manager_id: 'm1', cli: 'codex', session_id: 's1' }, created_at: new Date().toISOString(),
      });
      activityEvents.emit('vault_handoff', { user_id: 'u1', account_id: 'a', handoff_id: 'h1', login_id: 'l', status: 'pending' });
      activityEvents.emit('vault_handoff', { user_id: 'u1', account_id: 'a', handoff_id: 'h1', login_id: 'l', status: 'done' });
      for (let i = 0; i < 50 && google.calls.sends.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    } finally {
      service.onModuleDestroy();
    }
    assert.deepEqual(google.calls.sends.map((m) => m.data.kind).sort(), ['session_turn_finished', 'vault_handoff']);
    const voice = google.calls.sends.find((m) => m.data.kind === 'session_turn_finished');
    assert.equal(voice.data.announcement, 'ann-1');
    assert.equal(voice.data.path, '/sessions/m1/codex/s1');
  });

  it('does not use a Firebase key that is exposed to agents', async () => {
    await storeKey({}, { agent_env: true, env_prefix: 'FIREBASE' });
    const status = await service.status();
    assert.equal(status.configured, false);
    assert.match(status.problem, /exposed to agents/);
  });

  it('reports a broken stored key without its contents', async () => {
    await storeKey({ token_uri: 'https://evil.example/token' });
    const status = await service.status();
    assert.equal(status.configured, false);
    assert.match(status.problem, /token_uri/);
    assert.ok(!JSON.stringify(status).includes('BEGIN'));
  });
});
