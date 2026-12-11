import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAccount, createUser } from './helpers/fixtures.mjs';

// "Register an operating company" skips founding: the formation stage is not applicable (not "done"),
// later stages do not wait on founding tasks, and details the owner did not enter stay empty and reported missing.
test('Business: an operating company registers with only a name and skips the formation stage', { timeout: 120000 }, async t => {
  const { app, port, modules } = await bootApp();
  t.after(() => closeTestApp(app));
  const owner = await createUser(app, modules.getDataSourceToken, { name: 'Operating owner', role: 'admin' });
  const account = await createAccount(app, modules.getDataSourceToken, 'business-operating', { ownerUserId: owner.id });
  const token = app.get(modules.AuthService).createSession(owner.id);
  const call = async (path, { method = 'GET', body } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}/api${path}`, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Account-Id': account.id },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };

  assert.equal((await call('/business/companies', { method: 'POST', body: { name: 'Bad origin', origin: 'acquired' } })).status, 400);

  const created = await call('/business/companies', { method: 'POST', body: { name: 'Running Co', origin: 'operating' } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.origin, 'operating');
  assert.equal(created.body.entity_type, '', 'no LLC default is invented for an operating company');
  assert.equal(created.body.country, '', 'no US default is invented for an operating company');
  const url = `/business/companies/${created.body.id}`;
  let state = (await call(url)).body;
  assert.deepEqual(state.profile, { origin: 'operating', formation_stage: 'not_applicable', missing_fields: ['entity_type', 'country', 'jurisdiction', 'description'] });
  assert.equal(state.tasks.length, 18);
  assert.equal(state.tasks.some(task => task.stage === 'formation'), false, 'no formation task is created, so none is marked done');
  assert.equal(state.tasks.some(task => task.status === 'done'), false);
  const bank = state.tasks.find(task => task.title === '사업자 계좌 신청과 심사');
  assert.deepEqual(bank.depends_on, [], 'banking does not wait on the skipped EIN task');
  assert.deepEqual(bank.blocked_by, []);
  assert.equal((await call(`${url}/tasks/${bank.id}`, { method: 'PATCH', body: { status: 'in_progress', revision: state.company.revision } })).status, 200);
  assert.match(state.events[0].message, /운영 중인 회사로 등록/);

  const listed = (await call('/business/companies')).body.find(row => row.id === created.body.id);
  assert.equal(listed.profile.formation_stage, 'not_applicable');

  // Formation-only actions say "not applicable" instead of starting founding work.
  state = (await call(url)).body;
  const formation = await call(`${url}/formation-work`, { method: 'POST', body: { request_id: randomUUID(), content: 'Form the company' } });
  assert.equal(formation.status, 400);
  assert.match(formation.body.error, /해당 없습니다/);
  const choice = await call(`${url}/services/formation`, { method: 'POST', body: { provider: 'doola', plan: 'starter', revision: state.company.revision } });
  assert.equal(choice.status, 400);
  assert.match(choice.body.error, /해당 없습니다/);
  const assessed = await call(`${url}/self-service/assess`, { method: 'POST', body: { provider: 'self_formation', plan: 'WY' } });
  assert.equal(assessed.status, 201);
  assert.equal(assessed.body.eligible, false);
  assert.match(assessed.body.blockers[0], /해당 없습니다/);
  assert.equal((await call(`${url}/self-service/assess`, { method: 'POST', body: { provider: 'self_bookkeeping', plan: 'cashbook' } })).body.blockers.length, 0);

  // Details are filled in later. The origin never changes through an edit.
  state = (await call(url)).body;
  const filled = await call(url, { method: 'PATCH', body: { entity_type: 'LLC', country: 'US', origin: 'formation', revision: state.company.revision } });
  assert.equal(filled.status, 200, JSON.stringify(filled.body));
  state = (await call(url)).body;
  assert.equal(state.company.origin, 'operating');
  assert.deepEqual(state.profile.missing_fields, ['jurisdiction', 'description']);
  assert.equal((await call(url, { method: 'PATCH', body: { country: 'USA', revision: state.company.revision } })).status, 400);

  // The founding flow is unchanged.
  const founding = await call('/business/companies', { method: 'POST', body: { name: 'Founding LLC' } });
  assert.equal(founding.status, 201);
  const foundingState = (await call(`/business/companies/${founding.body.id}`)).body;
  assert.equal(foundingState.company.origin, 'formation');
  assert.equal(foundingState.company.entity_type, 'LLC');
  assert.equal(foundingState.company.country, 'US');
  assert.equal(foundingState.profile.formation_stage, 'tracked');
  assert.equal(foundingState.tasks.length, 21);
  const foundingBank = foundingState.tasks.find(task => task.title === '사업자 계좌 신청과 심사');
  assert.equal(foundingBank.blocked_by.length, 1, 'a founding company still waits on its EIN task');
});
