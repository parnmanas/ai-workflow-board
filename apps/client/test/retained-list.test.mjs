// 목록 불러오기 실패를 빈 목록으로 기억하지 않는다 — src/utils/retainedList.ts.
// 실행: node --import tsx --test apps/client/test/retained-list.test.mjs
//
// 운영 보고(2026-12-11): 배포로 서버가 재시작하는 10초 사이에 operator 목록을 한 번 불러오다 실패했고, 화면이
// 그 실패를 빈 목록으로 탭 전역 캐시에 넣었다. 서버가 돌아와도 다시 묻지 않아 사이드바의 OPERATORS 섹션이
// 통째로 사라진 채 남았다. 고정하는 것:
//   1. 실패해도 마지막으로 받은 목록이 그대로 보인다.
//   2. 서버가 돌아오면 사용자가 아무것도 하지 않아도 재시도로 목록이 돌아온다.
//   3. 처음 부르는 순간 실패해도(재시작 중에 탭을 연 경우) 재시도로 목록이 나타난다.
//   4. 권한 없음 같은 4xx 는 재시도를 예약하지 않는다. 재시도 횟수는 유한하다.
//   5. 무효화 뒤 늦게 온 옛 응답이 새 목록을 덮지 않는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { RetainedList, LIST_RETRY_DELAYS_MS, listRetryDelayMs, isRetryableListError } from '../src/utils/retainedList.ts';

function fakeTimers() {
  const pending = new Map();
  let next = 1;
  return {
    pending,
    timers: {
      set: (fn, ms) => { const id = next++; pending.set(id, { fn, ms }); return id; },
      clear: (id) => { pending.delete(id); },
    },
    /** 예약된 재시도 하나를 지금 실행한다. 그 대기 시간을 돌려준다. */
    fire() {
      const [id, entry] = pending.entries().next().value ?? [];
      assert.ok(id, 'a retry is scheduled');
      pending.delete(id);
      entry.fn();
      return entry.ms;
    },
  };
}

/** 서버 하나를 흉내 낸다 — up 이 false 면 재시작 중(연결 실패), status 가 있으면 그 HTTP 오류. */
function fakeServer(list) {
  const server = { up: true, status: null, list, calls: 0 };
  server.fetch = async () => {
    server.calls += 1;
    if (!server.up) throw new TypeError('Failed to fetch');
    if (server.status) throw Object.assign(new Error(`HTTP ${server.status}`), { status: server.status });
    return server.list;
  };
  return server;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
const OPERATORS = [{ id: 'rolf', name: 'Rolf' }, { id: 'jarvis', name: '자비스' }];

test('a failed refresh during a server restart keeps the last list and comes back on its own', async () => {
  const server = fakeServer(OPERATORS);
  const clock = fakeTimers();
  const store = new RetainedList(server.fetch, clock.timers);
  const seen = [];
  store.subscribe((items) => seen.push(items));

  assert.deepEqual(await store.load(), OPERATORS);

  // 서버가 재시작한다. 그 사이 목록이 바뀌었다는 알림(탭 복귀·스트림 재연결)이 와서 다시 묻는다.
  server.up = false;
  store.invalidate();
  assert.deepEqual(await store.load(), OPERATORS, 'the failure does not turn into an empty list');
  assert.deepEqual(store.current, OPERATORS);
  assert.equal(store.isFresh, false, 'the next load asks again instead of serving the failure');
  assert.equal(clock.pending.size, 1, 'a retry is scheduled');

  // 아직 재시작 중 — 첫 재시도도 실패하고, 간격을 늘려 다시 예약한다.
  assert.equal(clock.fire(), LIST_RETRY_DELAYS_MS[0]);
  await flush();
  assert.deepEqual(store.current, OPERATORS);
  assert.equal(clock.pending.size, 1);

  // 서버가 돌아왔다 — 다음 재시도가 새 목록을 받아 구독자(사이드바)에 넘긴다.
  server.up = true;
  server.list = [...OPERATORS, { id: 'ragnar', name: 'Ragnar' }];
  assert.equal(clock.fire(), LIST_RETRY_DELAYS_MS[1]);
  await flush();
  assert.equal(store.current.length, 3);
  assert.equal(store.isFresh, true);
  assert.equal(clock.pending.size, 0, 'no retry after a success');
  assert.equal(seen.at(-1).length, 3, 'subscribers receive the recovered list');
  assert.ok(seen.every((items) => items.length > 0), 'subscribers never saw an empty list');
});

test('a tab opened mid-restart (first load fails) shows the operators once the server is back', async () => {
  const server = fakeServer(OPERATORS);
  server.up = false;
  const clock = fakeTimers();
  const store = new RetainedList(server.fetch, clock.timers);
  const seen = [];
  store.subscribe((items) => seen.push(items));

  assert.deepEqual(await store.load(), []);
  assert.equal(store.loaded, false);
  // 실패를 캐시하지 않는다 — 다른 화면이 다시 부르면 서버에 다시 묻는다.
  const callsBefore = server.calls;
  await store.load();
  assert.equal(server.calls, callsBefore + 1, 'a later load asks the server again');

  server.up = true;
  clock.fire();
  await flush();
  assert.deepEqual(store.current, OPERATORS);
  assert.equal(store.loaded, true);
  assert.deepEqual(seen.at(-1), OPERATORS);
});

test('a fresh list is shared; concurrent loads share one request', async () => {
  const server = fakeServer(OPERATORS);
  const store = new RetainedList(server.fetch, fakeTimers().timers);
  const [a, b] = await Promise.all([store.load(), store.load()]);
  assert.equal(server.calls, 1);
  assert.equal(a, b);
  await store.load();
  assert.equal(server.calls, 1, 'a fresh list is served from memory');
  await store.load(true);
  assert.equal(server.calls, 2, 'force asks again');
});

test('a permission error is not retried on a timer, and retries are bounded', async () => {
  const server = fakeServer(OPERATORS);
  server.status = 403;
  const clock = fakeTimers();
  const store = new RetainedList(server.fetch, clock.timers);
  await store.load();
  assert.equal(clock.pending.size, 0, '4xx other than 408/429 is not retried');

  server.status = 503;
  store.invalidate();
  await store.load();
  let fired = 0;
  while (clock.pending.size > 0) { clock.fire(); fired += 1; await flush(); }
  assert.equal(fired, LIST_RETRY_DELAYS_MS.length, 'the retry schedule ends');
  assert.equal(listRetryDelayMs(LIST_RETRY_DELAYS_MS.length), null);

  assert.equal(isRetryableListError(new TypeError('Failed to fetch')), true);
  assert.equal(isRetryableListError({ status: 502 }), true);
  assert.equal(isRetryableListError({ status: 429 }), true);
  assert.equal(isRetryableListError({ status: 401 }), false);
});

test('an older response that lands late does not overwrite the newer list', async () => {
  let resolveOld;
  const responses = [
    new Promise((resolve) => { resolveOld = resolve; }),
    Promise.resolve([{ id: 'new', name: 'New' }]),
  ];
  const store = new RetainedList(() => responses.shift(), fakeTimers().timers);
  const first = store.load();
  await flush();
  store.invalidate();
  const second = store.load();
  assert.deepEqual(await second, [{ id: 'new', name: 'New' }]);
  resolveOld([{ id: 'old', name: 'Old' }]);
  assert.deepEqual(await first, [{ id: 'new', name: 'New' }], 'the superseded caller gets the newer list');
  assert.deepEqual(store.current, [{ id: 'new', name: 'New' }]);
});

test('every sidebar list keeps its last list on failure instead of clearing it', () => {
  const read = (path) => fs.readFileSync(new URL(path, import.meta.url), 'utf8');
  const operator = read('../src/voice/operator.ts');
  assert.match(operator, /new RetainedList<VoiceOperator>/, 'operators go through the retained list');
  assert.doesNotMatch(operator, /\.catch\(\(\) => \[\]\)/, 'operators never cache a failure as []');

  const hosts = read('../src/hooks/useAgentSessionsNav.ts');
  const hostCatch = hosts.slice(hosts.indexOf('} catch (err: any) {'), hosts.indexOf('} finally {'));
  assert.doesNotMatch(hostCatch, /setHosts\(\[\]\)/, 'session hosts are not cleared on failure');
  assert.match(hostCatch, /listRetryDelayMs/, 'session hosts retry after a failure');

  const work = read('../src/hooks/useWorkNavLists.ts');
  assert.doesNotMatch(work, /catch[^}]*set(Teams|Missions)\(\[\]\)/s, 'teams/missions are not cleared on failure');

  const layout = read('../src/components/AppLayout.tsx');
  const roomFetch = layout.slice(layout.indexOf('const fetchSidebarRooms'), layout.indexOf('}, []);', layout.indexOf('const fetchSidebarRooms')));
  assert.doesNotMatch(roomFetch, /setSidebarRooms\(\[\]\)/, 'chat rooms are not cleared on failure');

  const announcer = read('../src/voice/VoiceAnnouncer.tsx');
  assert.match(announcer, /if \(reconnected\) announceOperatorsChanged\(\)/, 'operators are re-asked when the board stream reconnects');
});
