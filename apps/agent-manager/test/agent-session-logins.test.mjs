// 계정의 로그인(agent-env)을 받지 못한 세션 — docs/agent-sessions.md "로그인을 받지 못한 세션".
// 사람이 연 세션은 그대로 열고 그 사실을 전사와 상태에 남긴다. 지켜보는 사람이 없는 실행(`require_logins`)은 프로세스를 띄우지 않는다.
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { setAgentEnvFetcherForTests } from '../dist/lib/agent-env-credentials.js';
import { sessionLab } from './fixtures/session-lab.mjs';

const ACCOUNT = { request: { account_id: 'acc-1' } };
const unreachable = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };
const logins = async () => ({ env: { LAB_LOGIN: 'yes' }, skipped: [] });
const noPauses = { pausesMs: [1, 1] };

afterEach(() => setAgentEnvFetcherForTests(null));

test('a session opens without its logins and says so, until a restart gets them', async (t) => {
  setAgentEnvFetcherForTests(unreachable, noPauses);
  const s = await sessionLab(t, ACCOUNT);
  const why = 'connection failed (ECONNREFUSED), 3 tries';
  assert.equal(s.rpc().result.logins_missing, why);
  assert.equal(s.states.find((state) => state.reason === 'opened').logins_missing, why);
  const notice = s.rows('system').find((row) => row.payload.code === 'logins_missing');
  assert.match(notice.payload.text, /ECONNREFUSED.*Restart the session/);
  await s.prompt('works anyway');
  assert.deepEqual(s.ends(), [['works anyway', 'end_turn']]);
  assert.equal((await s.log()).at(-1).login, undefined);

  setAgentEnvFetcherForTests(logins, noPauses);
  await s.send('restart');
  assert.equal(s.states.find((state) => state.reason === 'resumed').logins_missing, null);
  await s.openSession();
  assert.equal(s.rpc().result.logins_missing, null);
  await s.prompt('with logins');
  assert.equal((await s.log()).at(-1).login, 'yes');
  assert.equal(s.rows('system').filter((row) => row.payload.code === 'logins_missing').length, 1);
});

test('a run nobody watches does not start without its logins', async (t) => {
  setAgentEnvFetcherForTests(unreachable, noPauses);
  const s = await sessionLab(t, { ...ACCOUNT, open: false });
  await s.openSession({ require_logins: true });
  assert.equal(s.rpc().ok, false);
  assert.equal(s.rpc().code, 'logins_unavailable');
  assert.match(s.rpc().error, /could not get this account's logins .*ECONNREFUSED/);
  assert.deepEqual(await s.log(), [], 'no process was started');
  assert.deepEqual(s.runner._snapshot(), []);

  setAgentEnvFetcherForTests(logins, noPauses);
  await s.openSession({ require_logins: true });
  assert.equal(s.rpc().ok, true);
  assert.equal(s.rpc().result.logins_missing, null);

  // 뜬 프로세스는 이미 로그인을 받았으므로 다음 프롬프트는 다시 묻지 않는다. 내려갔다가 다시 떠야 하면 같은 규칙이다.
  setAgentEnvFetcherForTests(unreachable, noPauses);
  await s.send('prompt', { turn_id: 'running', text: 'go on', require_logins: true });
  assert.deepEqual(s.ends(), [['running', 'end_turn']]);
  await s.send('close');
  await s.send('prompt', { turn_id: 'reopens', text: 'go on', require_logins: true });
  assert.deepEqual(s.ends(), [['running', 'end_turn']], 'the turn never started');
  assert.deepEqual([s.states.at(-1).reason, s.states.at(-1).turn_id], ['prompt_failed', 'reopens']);
});
