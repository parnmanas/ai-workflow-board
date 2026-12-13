import test from 'node:test';
import assert from 'node:assert/strict';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAccount, createAgent, createApiKey, createUser } from './helpers/fixtures.mjs';
import { McpClient } from './helpers/mcp-client.mjs';
import { TOOL_AUTHZ_TABLE } from '../dist/modules/mcp/shared/tool-authz-gate.js';
import { WellnessController } from '../dist/modules/wellness/wellness.controller.js';
import { SAMPLE_FIT_BASE64, SAMPLE_GPX, SAMPLE_TCX } from './helpers/wellness-files.mjs';

// docs/wellness.md — 연결(Garmin 개인 API 키 · 기기 브리지 · Health Auto Export · 파일), 수집과 중복 제거,
// 소유자 전용 읽기, MCP 읽기 도구와 에이전트에게 닫은 연결. 모든 기록은 합성 데이터다.

const DAY = '2026-11-20';
const DAY2 = '2026-11-21';
const GARMIN_KEY = 'garmin-personal-api-key-fixture-0001';
const GARMIN_KEY_2 = 'garmin-personal-api-key-fixture-0002';
const jwt = (exp, n) => `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from(JSON.stringify({ exp, n })).toString('base64url')}.signature${n}`;
/** Garmin 개인 API 흉내: 키 → 24시간 JWT, 2026-11-21 의 운동 · 하루 요약 · 수면 · HRV · 체중 · VO2max. */
const garminApi = { keys: new Set([GARMIN_KEY]), tokens: 0, last: '', mode: 'ok', stale: '', recent: '', requests: [] };
const garminRun = () => ({
  activityId: 21000000001, activityName: 'Morning Run', startTimeLocal: '2026-11-21 06:10:00', startTimeGMT: '2026-11-20 21:10:00', beginTimestamp: Date.UTC(2026, 10, 20, 21, 10),
  activityType: { typeId: 1, typeKey: 'running', parentTypeId: 17 }, distance: 5012.3, duration: 1754, elapsedDuration: 1800, movingDuration: 1754, elevationGain: 42,
  averageSpeed: 2.857, calories: 361, averageHR: 151, maxHR: 172, averageRunningCadenceInStepsPerMinute: 172, steps: 5200,
});
const GARMIN_DAY = {
  calendarDate: DAY2, includesWellnessData: true, includesActivityData: true, movement: { steps: { goal: 8000, value: 9100, distanceInMeters: 7100 }, floorsAscended: { value: 12 } },
  calories: { burnedResting: 1840, burnedActive: 610, burnedTotal: 2450, consumedValue: 0 }, heartRate: { minValue: 45, maxValue: 168, restingValue: 49 },
  intensityMinutes: { moderate: 20, vigorous: 35 }, stress: { avgLevel: 31 }, hydration: { consumedInFractionalMl: 0 },
};
const GARMIN_SLEEP = {
  id: 555, calendarDate: DAY2, sleepTimeSeconds: 23000, sleepStartTimestampGMT: Date.UTC(2026, 10, 20, 14, 20), sleepEndTimestampGMT: Date.UTC(2026, 10, 20, 21, 5),
  sleepStartTimestampLocal: Date.UTC(2026, 10, 20, 23, 20), deepSleepSeconds: 5000, lightSleepSeconds: 13000, remSleepSeconds: 5000, awakeSleepSeconds: 1300,
  avgHeartRate: 50, sleepScores: { overall: { value: 82, qualifierKey: 'GOOD' } }, dailyNapDTOS: [],
};
/** 이틀 전의 달리기 — 매번 다시 읽는 최근 7일 안에 있다. */
const RECENT_AT = Date.now() - 2 * 86_400_000;
const garminTime = at => new Date(at).toISOString().replace('T', ' ').slice(0, 19);
const RECENT_DAY = garminTime(RECENT_AT + 540 * 60_000).slice(0, 10);
const garminRecentRun = () => ({
  activityId: 21000000002, activityName: garminApi.recent, startTimeLocal: garminTime(RECENT_AT + 540 * 60_000), startTimeGMT: garminTime(RECENT_AT), beginTimestamp: RECENT_AT,
  activityType: { typeId: 1, typeKey: 'running', parentTypeId: 17 }, distance: 3000, duration: 1100, elapsedDuration: 1150,
});
const GARMIN_WEIGHT = { date: Date.UTC(2026, 10, 21, 8), calendarDate: DAY2, weight: 71.0, bmi: 22.1, bodyFat: 17.5, muscleMass: 33000, boneMass: 3100, timestampGMT: Date.UTC(2026, 10, 20, 23) };

/** REST 작업 → MCP 읽기 도구. 쓰기와 연결 변경은 화면에서 소유자만 한다. */
const REST_TO_MCP = {
  overview: 'get_wellness_summary', trends: 'get_wellness_trends', workouts: 'list_wellness_workouts', workout: 'get_wellness_workout',
  sleep: 'list_wellness_sleep', metric: 'get_wellness_metric', apps: 'list_wellness_sources',
};
const REST_ONLY = {
  create: '연결을 만드는 일은 소유자가 화면에서 한다.', update: '수집 설정과 에이전트 읽기 허용은 소유자가 화면에서 바꾼다.',
  disconnect: '연결 해제와 기록 삭제는 소유자가 화면에서 한다.',
  sync: '수동 새로고침은 화면의 동작이다. 예약 수집이 같은 길을 쓴다.', token: '수신 토큰은 소유자에게 한 번만 보여 준다.',
  importFile: '파일 올리기는 브라우저 전송이다.',
};

test('Health: connections, ingest, dedupe, owner-only reads and MCP read tools', { timeout: 240000 }, async t => {
  const { app, port, modules } = await bootApp({ port: 0 });
  t.after(() => closeTestApp(app));
  const token = modules.getDataSourceToken;
  const ds = app.get(token());
  const owner = await createUser(app, token, { name: 'well-owner', role: 'user' });
  const admin = await createUser(app, token, { name: 'well-admin', role: 'admin' });
  const mine = await createAccount(app, token, 'well-mine', { ownerUserId: owner.id });
  const theirs = await createAccount(app, token, 'well-theirs', { ownerUserId: admin.id });
  const auth = app.get(modules.AuthService);
  const sessions = new Map([owner, admin].map(u => [u.id, auth.createSession(u.id)]));
  const nativeFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = nativeFetch; });
  const base = `http://127.0.0.1:${port}`;
  const call = async (path, { method = 'GET', body, user = owner, account = mine.id, headers = {}, rawBody } = {}) => {
    const response = await nativeFetch(`${base}/api${path}`, {
      method, redirect: 'manual',
      headers: { ...(user ? { Authorization: `Bearer ${sessions.get(user.id)}` } : {}), ...(rawBody ? { 'Content-Type': 'application/octet-stream' } : { 'Content-Type': 'application/json' }), ...(account ? { 'X-Account-Id': account } : {}), Origin: base, ...headers },
      ...(rawBody ? { body: rawBody } : body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let parsed = null; try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: response.status, body: parsed, headers: response.headers };
  };
  const ingest = (bearer, body, path = '/wellness/ingest') => call(path, { method: 'POST', body, user: null, account: null, headers: { Authorization: `Bearer ${bearer}` } });

  let phoneToken = '';
  let phone;
  await t.test('device bridge: one-time token, validation, dedupe and the largest value of the day', async () => {
    const empty = await call(`/wellness/overview?date=${DAY}`);
    assert.equal(empty.status, 200, JSON.stringify(empty.body));
    assert.equal(empty.body.has_data, false);
    assert.equal(empty.headers.get('cache-control'), 'no-store');

    const created = await call('/wellness/connections', { method: 'POST', body: { provider: 'health_connect', label: 'Galaxy S24', device_id: 'install-1' } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    phoneToken = created.body.ingest_token; phone = created.body.connection;
    assert.match(phoneToken, /^awbh_[A-Za-z0-9_-]{43}$/);
    assert.equal(phone.status, 'pending');
    assert.equal(phone.device_id, 'install-1', 'the phone finds its own connection by install id');
    // 토큰은 만들 때 한 번만 나오고, 저장된 것은 해시뿐이다.
    const listed = await call('/wellness/apps');
    assert.equal(JSON.stringify(listed.body).includes(phoneToken), false);
    const stored = await ds.getRepository('WellnessConnection').findOneBy({ id: phone.id });
    assert.equal(JSON.stringify(stored).includes(phoneToken), false);
    assert.match(stored.ingest_token_hash, /^[0-9a-f]{64}$/);

    const batch = {
      device: { name: 'Galaxy S24' },
      workouts: [
        { id: 'hc-run-1', app: 'com.garmin.android.apps.connectmobile', type: 'EXERCISE_TYPE_RUNNING', start: '2026-11-21T06:10:20+09:00', end: '2026-11-21T06:40:10+09:00', distance_m: 5005, calories_kcal: 356, avg_hr: 151, source_url: 'https://evil.example/x' },
        { id: 'hc-yoga-1', app: 'com.sec.android.app.shealth', type: 'EXERCISE_TYPE_YOGA', start: '2026-11-21T20:00:00+09:00', end: '2026-11-21T20:30:00+09:00' },
        { id: '', type: 'broken', start: 'not a time' },
      ],
      sleep: [{ id: 'hc-sleep-1', app: 'com.sec.android.app.shealth', start: '2026-11-20T23:30:00+09:00', end: '2026-11-21T06:00:00+09:00',
        stages: [{ stage: 'light', start: '2026-11-20T23:30:00+09:00', end: '2026-11-21T03:00:00+09:00' }, { stage: 'deep', start: '2026-11-21T03:00:00+09:00', end: '2026-11-21T04:30:00+09:00' },
          { stage: 'rem', start: '2026-11-21T04:30:00+09:00', end: '2026-11-21T05:40:00+09:00' }, { stage: 'awake', start: '2026-11-21T05:40:00+09:00', end: '2026-11-21T06:00:00+09:00' }] }],
      metrics: [
        { metric: 'steps', date: '2026-11-21', value: 7980, app: 'com.sec.android.app.shealth' },
        { metric: 'steps', date: '2026-11-21', value: 8412, app: 'com.garmin.android.apps.connectmobile' },
        { metric: 'resting_hr', date: '2026-11-21', value: 52, app: 'com.garmin.android.apps.connectmobile' },
        { metric: 'weight', at: '2026-11-21T07:30:00+09:00', value: 71.2, id: 'hc-weight-1', app: 'com.withings.wiscale2' },
        { metric: 'steps', date: '2026-11-21', value: -5 }, { metric: 'made_up', date: '2026-11-21', value: 1 },
      ],
    };
    const first = await ingest(phoneToken, batch);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.deepEqual(first.body, { ok: true, workouts: 2, sleep: 1, metrics: 4, skipped: 3 });
    // 같은 묶음을 다시 보내도 행이 늘지 않는다.
    assert.equal((await ingest(phoneToken, batch)).status, 201);
    assert.deepEqual([await ds.getRepository('WellnessWorkout').countBy({ account_id: mine.id }), await ds.getRepository('WellnessSleep').countBy({ account_id: mine.id }), await ds.getRepository('WellnessMetric').countBy({ account_id: mine.id })], [2, 1, 4]);

    const overview = (await call('/wellness/overview?date=2026-11-21')).body;
    assert.equal(overview.metrics.steps.value, 8412, 'cumulative metrics use the largest reported value');
    assert.deepEqual(overview.metrics.steps.sources.map(s => [s.source_app, s.value]), [['garmin_connect', 8412], ['samsung_health', 7980]]);
    assert.equal(overview.metrics.resting_hr.value, 52);
    assert.equal(overview.body.weight.value, 71.2);
    assert.equal(overview.body.weight.sources[0].source_app, 'withings');
    assert.deepEqual([overview.sleep.asleep_seconds, overview.sleep.deep_seconds, overview.sleep.rem_seconds, overview.sleep.awake_seconds, overview.sleep.local_date], [22200, 5400, 4200, 1200, '2026-11-21']);
    assert.deepEqual(overview.workouts_today.map(w => [w.activity_type, w.sources[0].source_app]), [['yoga', 'samsung_health'], ['run', 'garmin_connect']]);
    assert.equal(overview.workouts_today[1].sources[0].source_url, '', 'a bridge cannot plant links');
    assert.equal(overview.week.days.length, 7);
    assert.equal(overview.week.days[6].steps, 8412);
    assert.equal(overview.week.workout_count, 2);
    assert.equal((await call('/wellness/apps')).body.connections[0].status, 'connected');

    // 잘못된 토큰 · 형식 · 한도.
    assert.equal((await ingest('awbh_' + 'x'.repeat(43), batch)).status, 401);
    assert.equal((await ingest('', batch)).status, 401);
    assert.equal((await ingest(phoneToken, { metrics: 'nope' })).status, 400);
    assert.equal((await ingest(phoneToken, { workouts: Array.from({ length: 2001 }, (_, i) => ({ id: `x${i}`, start: 1, duration_s: 1 })) })).status, 400);

    // 같은 기기를 다시 등록하면 같은 연결을 쓰고, 이전 토큰은 그 즉시 쓸 수 없다.
    const again = await call('/wellness/connections', { method: 'POST', body: { provider: 'health_connect', device_id: 'install-1' } });
    assert.equal(again.body.connection.id, phone.id);
    assert.equal((await ingest(phoneToken, batch)).status, 401);
    phoneToken = again.body.ingest_token;
    const rotated = await call(`/wellness/connections/${phone.id}/token`, { method: 'POST' });
    assert.equal((await ingest(phoneToken, batch)).status, 401);
    phoneToken = rotated.body.ingest_token;
    assert.equal((await ingest(phoneToken, batch)).status, 201);
  });

  let garmin;
  await t.test('Garmin Personal API: the key is checked, stored encrypted, synced with backfill, renewed and never shown', async () => {
    const apps = (await call('/wellness/apps')).body;
    const route = apps.routes.find(r => r.id === 'garmin');
    assert.deepEqual([route.kind, route.agent_default, route.key_url], ['key', false, 'https://connect.garmin.com/app/settings/personalApiToken']);
    // Strava API 는 연결 경로가 아니다(API 정책 §5.3). Strava 기록은 Health Connect 와 파일로만 들어온다.
    assert.equal(apps.routes.some(r => r.id === 'strava'), false);
    assert.deepEqual(apps.apps.find(a => a.id === 'strava').routes, [{ route: 'health_connect', partial: true }, { route: 'file' }]);
    assert.equal(apps.ingest_url, `${base}/api/wellness/ingest`);
    assert.equal((await call('/wellness/connections', { method: 'POST', body: { provider: 'strava', credential_id: 'x' } })).status, 400);

    globalThis.fetch = async (input, init = {}) => {
      const target = new URL(String(input));
      if (target.hostname === '127.0.0.1') return nativeFetch(input, init);
      assert.equal(target.hostname, 'personal.connectapi.garmin.com');
      garminApi.requests.push(target.pathname + target.search);
      if (target.pathname === '/personalapitoken-service/personal-api/personal-api-key/token') {
        assert.equal(init.method, 'POST');
        const key = String(init.headers.Authorization).replace(/^ApiKey /, '');
        if (!garminApi.keys.has(key)) return new Response(`{"message":"invalid key ${key}"}`, { status: 401 });
        garminApi.tokens++;
        garminApi.last = jwt(Math.floor(Date.now() / 1000) + 86_400, garminApi.tokens);
        return new Response(garminApi.last, { status: 200, headers: { 'Content-Type': 'text/plain' } });
      }
      const bearer = String(init.headers.Authorization || '');
      assert.match(bearer, /^Bearer ey/);
      if (garminApi.mode === 'stale' && bearer === `Bearer ${garminApi.stale}`) return new Response('{}', { status: 401 });
      if (garminApi.mode === 'limited') return new Response('{}', { status: 429, headers: { 'Retry-After': '1800' } });
      const p = target.pathname; const q = target.searchParams;
      const range = p.match(/(\d{4}-\d{2}-\d{2})\/(\d{4}-\d{2}-\d{2})$/);
      const [from, to] = range ? [range[1], range[2]] : [q.get('startDate'), q.get('endDate')];
      const hit = from <= DAY2 && DAY2 <= to;
      if (p === '/userprofile-service/userprofile/settings') return Response.json({ displayName: 'pat-runner', timeZone: 'Asia/Seoul' });
      if (p === '/activitylist-service/activities/search/activities') {
        const recent = garminApi.recent && from <= RECENT_DAY && RECENT_DAY <= to ? [garminRecentRun()] : [];
        return Response.json(q.get('start') === '0' ? [...(hit ? [garminRun()] : []), ...recent] : []);
      }
      if (p === '/usersummary-service/v2/dailysummaries') return Response.json({ data: hit ? [GARMIN_DAY] : [] });
      if (p === '/sleep-service/sleep/dailySleepSummariesByDate') return Response.json(hit ? [GARMIN_SLEEP] : []);
      if (p.startsWith('/hrv-service/hrv/daily/')) return hit ? Response.json({ hrvSummaries: [{ calendarDate: DAY2, lastNightAvg: 61, weeklyAvg: 58 }] }) : new Response(null, { status: 204 });
      if (p.startsWith('/weight-service/weight/range/')) return Response.json({ dailyWeightSummaries: hit ? [{ summaryDate: DAY2, allWeightMetrics: [GARMIN_WEIGHT] }] : [] });
      if (p.startsWith('/metrics-service/metrics/maxmet/daily/')) return Response.json(hit ? [{ generic: { calendarDate: DAY2, vo2MaxPreciseValue: 52.4, vo2MaxValue: 52 } }] : []);
      throw new Error(`unexpected request ${target}`);
    };

    // 모양이 틀린 키와 Garmin 이 거절한 키는 저장하지 않는다.
    assert.deepEqual((await call('/wellness/connections', { method: 'POST', body: { provider: 'garmin', api_key: 'short' } })).body.error, 'invalid_key');
    const rejected = await call('/wellness/connections', { method: 'POST', body: { provider: 'garmin', api_key: 'garmin-key-that-garmin-rejects-000' } });
    assert.deepEqual([rejected.status, rejected.body.error], [400, 'key_rejected']);
    assert.equal(JSON.stringify(rejected.body).includes('garmin-key-that-garmin-rejects'), false);
    assert.equal(await ds.getRepository('WellnessConnection').countBy({ account_id: mine.id, provider: 'garmin' }), 0);
    // 다른 계정에는 만들 수 없다.
    assert.equal((await call('/wellness/connections', { method: 'POST', body: { provider: 'garmin', api_key: GARMIN_KEY }, user: admin })).status, 403);

    const created = await call('/wellness/connections', { method: 'POST', body: { provider: 'garmin', api_key: GARMIN_KEY } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    garmin = created.body.connection;
    assert.deepEqual([garmin.kind, garmin.status, garmin.ready, garmin.label, garmin.agent_access], ['key', 'connected', true, 'pat-runner', false]);
    assert.equal(garmin.device_id, '', 'the Garmin user id is not handed to the page');
    const waitFor = async (check, label) => {
      for (let i = 0; i < 200; i++) { if (await check()) return; await new Promise(r => setTimeout(r, 50)); }
      assert.fail(label);
    };
    const settled = async () => { const row = await ds.getRepository('WellnessConnection').findOneBy({ id: garmin.id }); return row.synced_at && row.lease_until === ''; };
    await waitFor(settled, 'first sync right after connecting');
    // 처음 연결은 지난 1년을 몇 번에 나눠 받는다.
    let rounds = 0; let more = true;
    while (more && rounds < 6) {
      const step = await call(`/wellness/connections/${garmin.id}/sync`, { method: 'POST' });
      assert.equal(step.status, 201, JSON.stringify(step.body));
      more = step.body.more; rounds++;
    }
    assert.equal(more, false, 'backfill finishes');
    assert.equal(garminApi.tokens, 1, 'the 24-hour token is reused');

    const row = await ds.getRepository('WellnessConnection').findOneBy({ id: garmin.id });
    assert.ok(row.encrypted_data.startsWith('enc:'));
    for (const secret of [GARMIN_KEY, garminApi.last]) {
      assert.equal(JSON.stringify(row).includes(secret), false, 'key and token are stored encrypted');
      assert.equal(JSON.stringify((await call('/wellness/apps')).body).includes(secret), false, 'key and token are never shown');
    }
    assert.deepEqual([await ds.getRepository('WellnessWorkout').countBy({ connection_id: garmin.id }), await ds.getRepository('WellnessSleep').countBy({ connection_id: garmin.id }), await ds.getRepository('WellnessMetric').countBy({ connection_id: garmin.id })], [1, 1, 17]);

    const overview = (await call(`/wellness/overview?date=${DAY2}`)).body;
    assert.equal(overview.metrics.steps.value, 9100, 'the largest step count of the day wins');
    assert.deepEqual(overview.metrics.steps.sources.map(s => [s.provider, s.source_app, s.value]), [['garmin', 'garmin_connect', 9100], ['health_connect', 'garmin_connect', 8412], ['health_connect', 'samsung_health', 7980]]);
    assert.equal(overview.metrics.active_minutes.value, 55);
    assert.equal(overview.body.weight.value, 71, 'the latest weigh-in wins');
    assert.deepEqual([overview.body.muscle_mass.value, overview.body.bone_mass.value, overview.body.vo2max.value], [33, 3.1, 52.4]);
    assert.deepEqual([overview.sleep.asleep_seconds, overview.sleep.score, overview.sleep.sources.map(s => s.provider).sort().join('+')], [23000, 82, 'garmin+health_connect']);
    // 같은 달리기가 Garmin 과 Health Connect 로 들어왔다 — 한 번만 나온다.
    const list = (await call(`/wellness/workouts?from=${DAY2}&to=${DAY2}`)).body.workouts;
    assert.deepEqual(list.map(w => [w.activity_type, w.title, w.sources.map(s => s.provider).sort().join('+')]), [['yoga', '', 'health_connect'], ['run', 'Morning Run', 'garmin+health_connect']]);
    assert.deepEqual([list[1].calories_kcal, list[1].avg_cadence, list[1].utc_offset_minutes, list[1].steps], [361, 172, 540, 5200]);
    assert.equal(overview.week.workout_count, 2, 'the merged workout counts once');

    // 최근 7일은 매번 다시 읽는다: 늦게 올라온 운동이 들어오고, 다시 받아도 행이 늘지 않고, 고친 제목은 반영된다.
    garminApi.recent = 'Evening Run';
    assert.equal((await call(`/wellness/connections/${garmin.id}/sync`, { method: 'POST' })).status, 201);
    assert.equal(await ds.getRepository('WellnessWorkout').countBy({ connection_id: garmin.id }), 2);
    garminApi.recent = 'Renamed Run';
    assert.equal((await call(`/wellness/connections/${garmin.id}/sync`, { method: 'POST' })).status, 201);
    assert.equal(await ds.getRepository('WellnessWorkout').countBy({ connection_id: garmin.id }), 2);
    assert.deepEqual((await call(`/wellness/workouts?from=${RECENT_DAY}&to=${RECENT_DAY}&type=run`)).body.workouts.map(w => w.title), ['Renamed Run']);

    // 저장해 둔 토큰이 먼저 무효가 되면 키로 한 번 다시 받는다.
    const { decryptStrict, encrypt } = await import('../dist/services/encryption.service.js');
    const readRow = async () => JSON.parse(decryptStrict((await ds.getRepository('WellnessConnection').findOneBy({ id: garmin.id })).encrypted_data));
    garminApi.mode = 'stale'; garminApi.stale = (await readRow()).token.access_token;
    assert.equal((await call(`/wellness/connections/${garmin.id}/sync`, { method: 'POST' })).status, 201);
    assert.equal(garminApi.tokens, 2);
    assert.notEqual((await readRow()).token.access_token, garminApi.stale);

    // 호출 한도: 받은 데까지 두고, 공급자가 말한 시간 뒤에 다시 받는다.
    garminApi.mode = 'limited';
    const limited = await call(`/wellness/connections/${garmin.id}/sync`, { method: 'POST' });
    assert.equal(limited.status, 201, JSON.stringify(limited.body));
    let state = await ds.getRepository('WellnessConnection').findOneBy({ id: garmin.id });
    assert.deepEqual([state.status, state.last_error], ['connected', 'rate_limited']);
    assert.ok(Date.parse(state.next_sync_at) > Date.now() + 25 * 60_000);

    // Garmin 에서 키를 지우거나 키가 만료되면, 소유자가 새 키를 넣을 때까지 예약 수집을 멈춘다.
    garminApi.mode = 'ok'; garminApi.keys.delete(GARMIN_KEY);
    const data = await readRow(); data.token.expires_at = Date.now() - 1000;
    await ds.getRepository('WellnessConnection').update({ id: garmin.id }, { encrypted_data: encrypt(JSON.stringify(data)) });
    const revoked = await call(`/wellness/connections/${garmin.id}/sync`, { method: 'POST' });
    assert.deepEqual([revoked.status, revoked.body.error], [400, 'key_rejected']);
    assert.equal(JSON.stringify(revoked.body).includes(GARMIN_KEY), false);
    state = await ds.getRepository('WellnessConnection').findOneBy({ id: garmin.id });
    assert.deepEqual([state.status, state.last_error, state.next_sync_at], ['error', 'key_rejected', null]);

    // 새 키를 넣으면 같은 연결을 이어 쓴다(에이전트 읽기 설정 · 기록 유지).
    garminApi.keys.add(GARMIN_KEY_2);
    const before = state.synced_at;
    const renewed = await call('/wellness/connections', { method: 'POST', body: { provider: 'garmin', api_key: GARMIN_KEY_2 } });
    assert.equal(renewed.status, 201, JSON.stringify(renewed.body));
    assert.deepEqual([renewed.body.connection.id, renewed.body.connection.status, renewed.body.connection.last_error, renewed.body.connection.agent_access], [garmin.id, 'connected', '', false]);
    await waitFor(async () => { const r = await ds.getRepository('WellnessConnection').findOneBy({ id: garmin.id }); return r.synced_at !== before && r.lease_until === ''; }, 'sync after a new key');
    assert.equal((await readRow()).key, GARMIN_KEY_2);
  });

  await t.test('Apple Health through Health Auto Export: units, per-device steps, sleep stages and workouts', async () => {
    const created = await call('/wellness/connections', { method: 'POST', body: { provider: 'apple_health' } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const hae = created.body.ingest_token;
    // 토큰 모양이 아닌 요청은 본문을 읽기 전에 돌려보낸다.
    const anonymous = await nativeFetch(`${base}/api/wellness/ingest/health-auto-export`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{not json' });
    assert.equal(anonymous.status, 401);
    const at = (time) => `2026-11-22 ${time} +0900`;
    const metrics = await ingest(hae, { data: { metrics: [
      { name: 'step_count', units: 'count', data: [{ qty: 1200, date: at('08:00:00'), source: 'Apple Watch' }, { qty: 800, date: at('09:00:00'), source: 'Apple Watch' }, { qty: 1500, date: at('09:00:00'), source: 'iPhone' }] },
      { name: 'weight_body_mass', units: 'lb', data: [{ qty: 157, date: at('07:00:00'), source: 'Withings' }] },
      { name: 'body_fat_percentage', units: '%', data: [{ qty: 0.18, date: at('07:00:00'), source: 'Withings' }] },
      { name: 'heart_rate', units: 'count/min', data: [{ Min: 50, Avg: 60, Max: 70, date: at('07:00:00') }] },
      { name: 'sleep_analysis', units: 'hr', data: [
        { startDate: '2026-11-21 23:40:00 +0900', endDate: at('02:00:00'), qty: 2.33, value: 'Core', source: 'Apple Watch' },
        { startDate: at('02:00:00'), endDate: at('03:30:00'), qty: 1.5, value: 'Deep', source: 'Apple Watch' },
        { startDate: at('03:30:00'), endDate: at('05:00:00'), qty: 1.5, value: 'REM', source: 'Apple Watch' },
        { startDate: at('05:00:00'), endDate: at('05:20:00'), qty: 0.33, value: 'Awake', source: 'Apple Watch' },
        { startDate: at('05:20:00'), endDate: at('06:30:00'), qty: 1.17, value: 'Core', source: 'Apple Watch' }] },
    ] } }, '/wellness/ingest/health-auto-export');
    assert.equal(metrics.status, 201, JSON.stringify(metrics.body));
    assert.deepEqual([metrics.body.metrics, metrics.body.sleep], [5, 1]);
    const workouts = await ingest(hae, { data: { workouts: [{
      id: 'hae-run-1', name: 'Outdoor Run', start: at('07:00:00'), end: at('07:30:00'), duration: 1800, source: { name: 'Nike Run Club', identifier: 'com.nike.nikeplus-gps' },
      distance: { qty: 3.1, units: 'mi' }, activeEnergyBurned: { qty: 1200, units: 'kJ' }, heartRate: { min: { qty: 120, units: 'bpm' }, avg: { qty: 148, units: 'bpm' }, max: { qty: 171, units: 'bpm' } },
      elevationUp: { qty: 30, units: 'ft' }, stepCount: [{ qty: 2000 }, { qty: 2100 }], avgSpeed: { qty: 10, units: 'km/hr' },
      route: [{ latitude: 37.5, longitude: 127 }, { latitude: 37.501, longitude: 127.001 }, { latitude: 37.502, longitude: 127.002 }],
    }] } }, '/wellness/ingest/health-auto-export');
    assert.equal(workouts.status, 201, JSON.stringify(workouts.body));
    assert.equal((await ingest(hae, { metrics: [] }, '/wellness/ingest/health-auto-export')).status, 400, 'not the Health Auto Export shape');

    const day = (await call('/wellness/overview?date=2026-11-22')).body;
    assert.equal(day.metrics.steps.value, 2000, 'watch and phone are separate sources and are not added together');
    assert.deepEqual(day.metrics.steps.sources.map(s => [s.source_app, s.value]), [['apple_watch', 2000], ['iphone', 1500]]);
    assert.ok(Math.abs(day.body.weight.value - 71.214) < 0.01, String(day.body.weight.value));
    assert.equal(day.body.body_fat.value, 18);
    assert.deepEqual([day.sleep.asleep_seconds, day.sleep.light_seconds, day.sleep.deep_seconds, day.sleep.rem_seconds, day.sleep.awake_seconds, day.sleep.sources[0].source_app], [23400, 12600, 5400, 5400, 1200, 'apple_watch']);
    const [run] = day.workouts_today;
    assert.deepEqual([run.activity_type, run.distance_m, Math.round(run.calories_kcal), run.avg_hr, run.max_hr, run.steps, run.has_route, run.sources[0].source_app], ['run', 4989, 287, 148, 171, 4100, true, 'nike_run_club']);
    assert.ok(Math.abs(run.elevation_gain_m - 9.144) < 0.01 && Math.abs(run.avg_speed_mps - 2.778) < 0.01);
  });

  await t.test('file import: GPX, TCX and FIT, the same file once', async () => {
    const gpx = await call('/wellness/import?filename=ride.gpx', { method: 'POST', rawBody: Buffer.from(SAMPLE_GPX) });
    assert.equal(gpx.status, 201, JSON.stringify(gpx.body));
    assert.deepEqual([gpx.body.workouts, gpx.body.skipped], [1, 0]);
    assert.equal((await call('/wellness/import?filename=ride.gpx', { method: 'POST', rawBody: Buffer.from(SAMPLE_GPX) })).status, 201);
    const tcx = await call('/wellness/import?filename=swim.tcx', { method: 'POST', rawBody: Buffer.from(SAMPLE_TCX) });
    assert.equal(tcx.status, 201, JSON.stringify(tcx.body));
    const fit = await call('/wellness/import?filename=run.fit', { method: 'POST', rawBody: Buffer.from(SAMPLE_FIT_BASE64, 'base64') });
    assert.equal(fit.status, 201, JSON.stringify(fit.body));
    const files = await ds.getRepository('WellnessWorkout').find({ where: { account_id: mine.id, provider: 'file' }, order: { start_at: 'ASC' } });
    assert.deepEqual(files.map(w => [w.activity_type, w.local_date, w.source_app]), [['ride', '2026-10-03', 'garmin_connect'], ['run', '2026-10-04', 'polar_flow'], ['run', '2026-11-21', 'garmin_connect']]);
    const [ride, polar, run] = files;
    assert.ok(ride.distance_m >= 395 && ride.distance_m <= 410, String(ride.distance_m));
    assert.deepEqual([ride.avg_hr, ride.max_hr, ride.title, !!ride.route], [133, 140, 'Lunch & Ride', true]);
    assert.deepEqual([polar.distance_m, polar.calories_kcal, polar.duration_seconds, polar.moving_seconds, polar.avg_hr, polar.max_hr, polar.device], [6000, 420, 1900, 1800, 135, 160, 'Polar Vantage V3']);
    assert.deepEqual([run.distance_m, run.calories_kcal, run.duration_seconds, run.avg_cadence, run.utc_offset_minutes, run.device], [5012.3, 356, 1800, 172, 540, 'Forerunner 265']);
    // FIT 의 달리기는 Garmin · Health Connect 의 같은 달리기와 한 건으로 묶인다.
    const merged = (await call('/wellness/workouts?from=2026-11-21&to=2026-11-21&type=run')).body.workouts;
    assert.deepEqual(merged.map(w => w.sources.map(s => s.provider).sort().join('+')), ['file+garmin+health_connect']);
    // Strava · Garmin 계정 내보내기의 .gz 파일도 받는다(같은 파일이면 같은 기록).
    const { gzipSync } = await import('node:zlib');
    const gz = await call('/wellness/import?filename=ride.gpx.gz', { method: 'POST', rawBody: gzipSync(Buffer.from(SAMPLE_GPX)) });
    assert.equal(gz.status, 201, JSON.stringify(gz.body));
    assert.equal(await ds.getRepository('WellnessWorkout').countBy({ account_id: mine.id, provider: 'file' }), 3);
    for (const [name, bytes] of [['notes.txt', Buffer.from('hello')], ['export.zip', Buffer.from('PK\u0003\u0004')], ['empty.gpx', Buffer.alloc(0)], ['broken.fit', Buffer.from(SAMPLE_FIT_BASE64, 'base64').subarray(0, 40)], ['broken.gz', Buffer.from([0x1f, 0x8b, 1, 2, 3])]]) {
      assert.equal((await call(`/wellness/import?filename=${name}`, { method: 'POST', rawBody: bytes })).status, 400, name);
    }
  });

  await t.test('owner only: another user, an administrator and a signed-out request see nothing', async () => {
    for (const path of ['/wellness/overview', '/wellness/trends', '/wellness/workouts', '/wellness/sleep', '/wellness/metrics/steps', '/wellness/apps']) {
      assert.equal((await call(path, { user: admin })).status, 403, `admin reading the owner account: ${path}`);
      assert.equal((await call(path, { user: null, account: null })).status, 401, `signed out: ${path}`);
      const own = await call(path, { user: admin, account: theirs.id });
      assert.equal(own.status, 200, path);
      assert.equal(/Morning Run|Renamed Run|8412|9100|71\.2/.test(JSON.stringify(own.body)), false, `no leak into another account: ${path}`);
    }
    const anyWorkout = await ds.getRepository('WellnessWorkout').findOneBy({ account_id: mine.id });
    assert.equal((await call(`/wellness/workouts/${anyWorkout.id}`, { user: admin, account: theirs.id })).status, 403);
    assert.equal((await call(`/wellness/connections/${garmin.id}`, { method: 'PATCH', body: { agent_access: true }, user: admin, account: theirs.id })).status, 403);
    assert.equal((await call(`/wellness/connections/${garmin.id}`, { method: 'DELETE', user: admin, account: theirs.id })).status, 403);
    assert.equal((await call(`/wellness/connections/${garmin.id}/sync`, { method: 'POST', user: admin, account: theirs.id })).status, 403);
    // 소유자가 바뀐 계정은 이전 소유자에게 닫힌다(계정 접근과 별개로 소유자를 직접 확인한다).
    const controller = app.get(WellnessController);
    await assert.rejects(() => controller.overview(DAY, { currentAccountId: mine.id, currentUser: { id: admin.id } }), /소유자/);
  });

  await t.test('MCP: read tools only, the key account only, and connections closed to agents stay closed', async () => {
    const clients = [];
    t.after(async () => { for (const c of clients) await c.close().catch(() => {}); });
    const clientFor = async (account, scope) => {
      const host = await createAgent(app, token, account.id, { name: `well-host-${scope}`, type: 'manager' });
      const key = await createApiKey(app, token, host.id, { scope, accountId: account.id, hostId: host.id });
      const client = new McpClient({ baseUrl: base, apiKey: key.raw_key });
      clients.push(client); await client.initialize(); return client;
    };
    const read = await clientFor(mine, 'read');
    const foreign = await clientFor(theirs, 'full');
    const ok = async (client, name, args) => {
      const result = await client.callTool(name, args);
      assert.ok(result && !result.isError, `${name}: ${JSON.stringify(result)}`);
      return result;
    };
    const tools = (await read.listTools()).filter(tool => /wellness/.test(tool.name));
    assert.deepEqual(tools.map(tool => tool.name).sort(), Object.values(REST_TO_MCP).sort());
    for (const tool of tools) {
      assert.equal(TOOL_AUTHZ_TABLE[tool.name], 'caller', tool.name);
      assert.match(tool.name, /^(get|list)_/, 'health tools only read');
    }
    const methods = Object.getOwnPropertyNames(WellnessController.prototype).filter(name => Reflect.getMetadata('method', WellnessController.prototype[name]) !== undefined);
    assert.deepEqual(methods.sort(), [...Object.keys(REST_TO_MCP), ...Object.keys(REST_ONLY)].sort(), 'every REST route has a read tool or a stated reason');

    // Garmin 연결은 AI 사용 조건을 확인하지 못해 에이전트 읽기가 꺼진 채로 시작한다. 여러 앱을 합친 요약에서도 그 값은 빠진다.
    const summary = await ok(read, 'get_wellness_summary', { date: DAY2 });
    assert.deepEqual([summary.metrics.steps.value, summary.metrics.steps.sources.map(s => s.provider)], [8412, ['health_connect', 'health_connect']], 'steps without the closed Garmin connection');
    assert.equal(summary.metrics.resting_hr.value, 52);
    assert.equal(summary.body.weight.value, 71.2);
    assert.equal(summary.body.vo2max, undefined);
    assert.deepEqual([summary.sleep.asleep_seconds, summary.sleep.sources.map(s => s.provider)], [22200, ['health_connect']]);
    assert.equal(summary.week.workout_count, 2);
    assert.equal(/9100|Renamed Run|pat-runner/.test(JSON.stringify(summary)), false, 'nothing from the closed connection, merged or not');
    // 날짜를 주지 않으면 가장 최근 기록의 현지 오프셋으로 오늘을 정한다.
    const today = await ok(read, 'get_wellness_summary', {});
    assert.equal(today.date, new Date(Date.now() + 540 * 60_000).toISOString().slice(0, 10));
    const workouts = await ok(read, 'list_wellness_workouts', { from: DAY2, to: DAY2, type: 'run' });
    assert.deepEqual(workouts.workouts.map(w => [w.title, w.sources.map(s => s.provider).sort().join('+')]), [['', 'file+health_connect']]);
    assert.equal(JSON.stringify(workouts).includes('source_url'), false);
    const one = await ok(read, 'get_wellness_workout', { workout_id: workouts.workouts[0].id });
    assert.equal('route' in one, false, 'the GPS route never reaches an agent');
    assert.equal(one.has_route, true);
    const closedGarmin = (await ds.getRepository('WellnessWorkout').findOneBy({ connection_id: garmin.id })).id;
    assert.equal((await read.callTool('get_wellness_workout', { workout_id: closedGarmin })).isError, true, 'a closed connection\'s workout cannot be opened by id');
    assert.equal((await ok(read, 'list_wellness_sleep', { from: '2026-11-15', to: DAY2 })).sleep[0].asleep_seconds, 22200);
    const metric = await ok(read, 'get_wellness_metric', { metric: 'steps', from: DAY2, to: DAY2 });
    assert.deepEqual([metric.unit, metric.days[0].value, metric.days[0].sources.length], ['count', 8412, 2]);
    assert.equal((await ok(read, 'get_wellness_metric', { metric: 'vo2max', from: DAY2, to: DAY2 })).days.length, 0);
    const trend = await ok(read, 'get_wellness_trends', { from: '2026-11-15', to: DAY2 });
    assert.deepEqual([trend.days.length, trend.days[6].steps, trend.days[6].sleep_seconds], [7, 8412, 22200]);
    const sources = await ok(read, 'list_wellness_sources', {});
    assert.deepEqual(sources.connections.map(c => c.provider).sort(), ['apple_health', 'file', 'garmin', 'health_connect']);
    const garminSource = sources.connections.find(c => c.provider === 'garmin');
    assert.deepEqual([garminSource.agent_access, garminSource.records], [false, undefined]);
    for (const secret of [GARMIN_KEY, GARMIN_KEY_2, garminApi.last, phoneToken]) assert.equal(JSON.stringify(sources).includes(secret), false);

    // 다른 계정의 키.
    assert.equal((await ok(foreign, 'get_wellness_summary', { date: DAY2 })).has_data, false);
    assert.equal((await ok(foreign, 'list_wellness_workouts', {})).workouts.length, 0);
    const denied = await foreign.callTool('get_wellness_workout', { workout_id: workouts.workouts[0].id });
    assert.equal(denied.isError, true);

    // 소유자가 Garmin 을 에이전트에게 열면 그 값이 합쳐진다.
    const opened = await call(`/wellness/connections/${garmin.id}`, { method: 'PATCH', body: { agent_access: true } });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    const withGarmin = await ok(read, 'get_wellness_summary', { date: DAY2 });
    assert.deepEqual([withGarmin.metrics.steps.value, withGarmin.body.weight.value, withGarmin.sleep.asleep_seconds], [9100, 71, 23000]);
    assert.deepEqual((await ok(read, 'list_wellness_workouts', { from: DAY2, to: DAY2, type: 'run' })).workouts[0].sources.map(s => s.provider).sort(), ['file', 'garmin', 'health_connect']);

    // Health Connect 를 닫으면 그 연결의 값만 빠진다(화면에는 그대로 보인다).
    const closed = await call(`/wellness/connections/${phone.id}`, { method: 'PATCH', body: { agent_access: false } });
    assert.equal(closed.body.connection.agent_access, false);
    const hidden = await ok(read, 'get_wellness_summary', { date: DAY2 });
    assert.deepEqual(hidden.metrics.steps.sources.map(s => s.provider), ['garmin']);
    assert.deepEqual(hidden.sleep.sources.map(s => s.provider), ['garmin']);
    assert.deepEqual((await ok(read, 'list_wellness_workouts', { from: DAY2, to: DAY2 })).workouts.map(w => w.sources.map(s => s.provider).sort().join('+')), ['file+garmin']);
    const closedSource = (await ok(read, 'list_wellness_sources', {})).connections.find(c => c.provider === 'health_connect');
    assert.deepEqual([closedSource.agent_access, closedSource.records], [false, undefined]);
    assert.equal((await call(`/wellness/overview?date=${DAY2}`)).body.metrics.steps.sources.length, 3, 'the owner still sees every source');
  });

  await t.test('disconnect keeps history unless the owner deletes it', async () => {
    const kept = await call(`/wellness/connections/${garmin.id}`, { method: 'DELETE' });
    assert.equal(kept.status, 200, JSON.stringify(kept.body));
    assert.equal(kept.body.purged, false);
    const row = await ds.getRepository('WellnessConnection').findOneBy({ id: garmin.id });
    assert.equal(row.status, 'disconnected');
    const { decryptStrict } = await import('../dist/services/encryption.service.js');
    const data = JSON.parse(decryptStrict(row.encrypted_data));
    assert.deepEqual([data.key, data.token], [undefined, undefined], 'key and token are wiped');
    assert.equal(await ds.getRepository('WellnessWorkout').countBy({ connection_id: garmin.id }), 2);
    assert.equal((await call(`/wellness/connections/${garmin.id}/sync`, { method: 'POST' })).status, 400);
    assert.equal((await call('/wellness/apps')).body.connections.find(c => c.id === garmin.id).ready, false);

    const purged = await call(`/wellness/connections/${phone.id}?purge=1`, { method: 'DELETE' });
    assert.equal(purged.body.purged, true);
    assert.equal(await ds.getRepository('WellnessConnection').countBy({ id: phone.id }), 0);
    for (const entity of ['WellnessWorkout', 'WellnessSleep', 'WellnessMetric']) assert.equal(await ds.getRepository(entity).countBy({ connection_id: phone.id }), 0, entity);
    assert.equal((await ingest(phoneToken, { metrics: [{ metric: 'steps', date: DAY2, value: 1 }] })).status, 401, 'a deleted connection no longer accepts data');
    await call(`/wellness/connections/${garmin.id}?purge=1`, { method: 'DELETE' });
    for (const entity of ['WellnessWorkout', 'WellnessSleep', 'WellnessMetric']) assert.equal(await ds.getRepository(entity).countBy({ connection_id: garmin.id }), 0, entity);
  });
});
