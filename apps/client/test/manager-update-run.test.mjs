// Agent Manager 업데이트 버튼의 결과가 누른 사람에게 닿는다 (admin/managerUpdateRun.ts).
//
// PC.VX 2026-12-27: 버튼을 두 번 눌렀고 두 번 다 매니저가 "npm is not reachable" 로 거절했다. 화면은
// "보냈다" 는 토스트만 띄웠고, 이유는 서버 로그에만 남았다.
// 실행: node --import tsx --test apps/client/test/manager-update-run.test.mjs

import assert from 'node:assert/strict';
import test from 'node:test';

import { api } from '../src/api.ts';
import { setLocale } from '../src/i18n/core.ts';
import { React, act, click, mount, setupDom } from './helpers/jsdom.mjs';
import { ToastProvider } from '../src/contexts/ToastContext.tsx';
import { ConfirmProvider } from '../src/contexts/ConfirmContext.tsx';
import { resetInstanceOpsStore } from '../src/components/admin/instanceOps.ts';
import { managerUpdateAction } from '../src/components/admin/managerUpdateAction.ts';
import { followManagerUpdate, managerUpdateNotice, setManagerUpdateOutcome } from '../src/components/admin/managerUpdateRun.ts';

const { InstanceDetail } = await import('../src/components/admin/AgentManagerPage.tsx');

const host = (over = {}) => ({
  instance_id: 'inst-old', agent_id: 'host-1', account_id: 'ws-1', mode: 'manager', hostname: 'PC.VX',
  plugin_version: '1.6.398', installed_version: '1.6.398', latest_version: '1.6.401', update_available: true,
  install_mode: 'npm-global', update_channel: 'latest', update_last_error: null,
  cli: 'mixed', cli_adapters: ['claude'], pid: 1, agent_ids: [],
  started_at: '2026-12-27T00:00:00.000Z', last_seen_at: new Date().toISOString(), ...over,
});

/** 서버 흉내. `ack` 는 부를 때마다 하나씩 쓰고 마지막 것을 되풀이한다. */
function fakeServer(t, { acks, lists = [[host()]] }) {
  const sent = [];
  const next = (queue) => (queue.length > 1 ? queue.shift() : queue[0]);
  const originals = { ...api };
  api.sendAgentManagerCommand = async (id, body) => { sent.push([id, body.command]); return { ok: true, command_id: `cmd-${sent.length}` }; };
  api.getAgentManagerCommandOutcome = async () => next(acks);
  api.listAgentManagerInstances = async () => next(lists);
  api.getAgentManagerInstanceLogs = async () => [];
  t.after(() => Object.assign(api, originals));
  return sent;
}

const follow = (inst = host()) => followManagerUpdate(inst, 'cmd', { pollMs: 1 });
const pending = { state: 'pending', detail: '' };

test('늦게 온 실패 ack 를 끝까지 기다려 이유 코드로 돌려준다', async (t) => {
  fakeServer(t, { acks: [...Array(25).fill(pending), { state: 'error', detail: 'update_manager: self-update skipped: npm did not answer', code: 'npm_slow' }] });
  assert.deepEqual(await follow(), {
    kind: 'failed', code: 'npm_slow', detail: 'update_manager: self-update skipped: npm did not answer', version: '1.6.398',
  });
});

test('재시작한 호스트가 새 버전으로 돌아와야 성공이다', async (t) => {
  const old = host();
  fakeServer(t, {
    acks: [{ state: 'ok', detail: 'update_manager ok: …', code: 'restarting' }],
    lists: [[old], [], [old, host({ instance_id: 'other', agent_id: 'host-2', plugin_version: '1.6.401' })], [host({ instance_id: 'inst-new', plugin_version: '1.6.401' })]],
  });
  assert.deepEqual(await follow(), { kind: 'updated', version: '1.6.401' });
});

test('옛 버전으로 돌아왔으면 실패이고, 매니저가 적은 이유를 붙인다', async (t) => {
  fakeServer(t, {
    // 코드를 보내지 않는 예전 Windows 매니저 — 내려간 뒤에 설치한다.
    acks: [{ state: 'ok', detail: 'update_manager ok: npm-global update scheduled: detached helper runs `npm install -g …` after exit, then restarts' }],
    lists: [[host({ instance_id: 'inst-new', update_failure_reason: 'install of v1.6.401 did not take effect' })]],
  });
  const outcome = await follow();
  assert.equal(outcome.code, 'not_applied');
  assert.match(managerUpdateNotice(outcome).body, /still runs v1\.6\.398/);
  assert.equal(managerUpdateNotice(outcome).detail, 'install of v1.6.401 did not take effect');
});

test('이미 최신 · 이미 진행 중 · 미뤄짐을 실패와 구분한다 (예전 매니저의 문장도)', async (t) => {
  for (const [ack, kind] of [
    [{ state: 'ok', detail: '', code: 'up_to_date' }, 'up_to_date'],
    [{ state: 'ok', detail: 'update_manager ok: npm-global update skipped: already running v1 — note: use restart_manager to load it' }, 'up_to_date'],
    [{ state: 'error', detail: 'update_manager: self-update already in flight', code: 'in_flight' }, 'in_flight'],
    [{ state: 'error', detail: 'update_manager: self-update already in flight' }, 'in_flight'],
    [{ state: 'ok', detail: 'update_manager ok: npm-global update deferred: another manager is installing' }, 'waiting'],
  ]) {
    fakeServer(t, { acks: [ack] });
    assert.equal((await follow()).kind, kind, JSON.stringify(ack));
  }
});

test('끊긴 호스트를 끝없이 기다리지 않는다', async (t) => {
  fakeServer(t, { acks: [pending], lists: [[host({ last_seen_at: new Date(Date.now() - 10 * 60_000).toISOString() })]] });
  assert.deepEqual(await follow(), { kind: 'unanswered', restarting: false, version: '1.6.398' });
  fakeServer(t, { acks: [pending], lists: [[]] });
  assert.equal((await follow()).kind, 'unanswered');
});

test('알림: 아는 코드는 이유와 할 일을, 모르는 사유는 매니저의 문장을 보인다', () => {
  const failed = (code, detail = 'update_manager: raw reason') => managerUpdateNotice({ kind: 'failed', code, detail, version: '1.6.398' });
  assert.match(failed('npm_slow').body, /did not answer in time.*less busy/);
  assert.equal(failed('npm_slow').detail, null);
  assert.match(failed('npm_missing').body, /Install Node\.js with npm/);
  assert.equal(failed('npm_failed').detail, 'raw reason');
  assert.deepEqual([failed(null).body, failed(null).detail], [null, 'raw reason']);
  assert.equal(managerUpdateNotice({ kind: 'updated', version: '1' }), null);
});

test('최신 버전을 아직 모르면 "최신" 이라고 하지 않는다', () => {
  const unknown = { plugin_version: '1.6.398', latest_version: null, update_available: false, install_mode: null, update_channel: 'latest' };
  assert.equal(managerUpdateAction(unknown).label, 'Checking for updates…');
  // 확인에 실패한 호스트는 누를 수 있다 — 부팅 때 npm 이 늦었던 1.6.398 은 'unknown' 에 머물러, 버튼이 비활성이면 길이 없다.
  for (const failed of [{ update_last_error: 'npm did not answer within 4 min' }, { install_mode: 'unknown' }]) {
    const action = managerUpdateAction({ ...unknown, ...failed });
    assert.deepEqual([action.kind, action.label], ['update', 'Try update']);
    assert.match(action.confirm, /reinstall from npm/);
  }
  assert.equal(managerUpdateAction({ ...unknown, update_channel: 'off' }).kind, 'latest', '고정한 호스트는 확인하지 않는 것이 정상이다');
});

test('화면: 실패하면 그 호스트에 이유가 남고, 다른 호스트에는 보이지 않으며, 다시 누를 수 있다', async (t) => {
  const dom = setupDom();
  const audio = globalThis.Audio;
  globalThis.Audio = class { play() { return Promise.resolve(); } pause() {} };
  resetInstanceOpsStore();
  t.after(async () => {
    setManagerUpdateOutcome('host-1', null);
    resetInstanceOpsStore();
    globalThis.Audio = audio;
    await setLocale('en');
    dom.cleanup();
  });
  // 지금 PC.VX 가 돌리는 1.6.398 의 답 그대로 — 코드가 없다.
  const sent = fakeServer(t, {
    acks: [{ state: 'error', detail: 'update_manager: self-update skipped: npm is not reachable (upgrade this build manually)' }],
  });
  const render = (inst) => React.createElement(ToastProvider, null,
    React.createElement(ConfirmProvider, null, React.createElement(InstanceDetail, { inst })));
  const view = mount(render(host()));
  t.after(() => view.unmount());
  await act(async () => {});
  const button = (text) => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === text);
  const notice = () => view.container.querySelector('[data-testid="manager-update-notice"]');

  await act(async () => click(button('Update → v1.6.401')));
  await act(async () => click(button('Update')));
  assert.equal(button('Updating…').disabled, true, '답을 기다리는 동안 다시 보낼 수 없다');
  assert.equal(Boolean(notice()), false);
  await act(async () => { await new Promise((done) => setTimeout(done, 2_200)); });

  assert.deepEqual(sent, [['inst-old', 'update_manager']]);
  assert.match(notice().textContent, /Update did not finish.*waits only 10 seconds for npm\. Try again/);
  assert.match(document.querySelector('.awb-toasts').textContent, /PC\.VX: This version waits only 10 seconds/);
  assert.equal(button('Update → v1.6.401').disabled, false);

  await act(async () => { await setLocale('ko'); });
  assert.match(notice().textContent, /업데이트를 끝내지 못했습니다이 버전은 npm을 10초만 기다립니다/);
  await act(async () => { await setLocale('en'); });

  view.rerender(render(host({ instance_id: 'inst-2', agent_id: 'host-2', hostname: 'ralf' })));
  await act(async () => {});
  assert.equal(Boolean(notice()), false, '다른 호스트의 알림이 섞이지 않는다');
  view.rerender(render(host({ instance_id: 'inst-new', plugin_version: '1.6.401', update_available: false })));
  await act(async () => {});
  assert.equal(Boolean(notice()), false, '버전이 바뀐 뒤에는 낡은 알림을 보이지 않는다');
});
