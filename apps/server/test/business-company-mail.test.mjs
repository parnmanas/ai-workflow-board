import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { bootApp, closeTestApp } from './helpers/boot.mjs';
import { createAccount, createUser } from './helpers/fixtures.mjs';
import { encrypt } from '../dist/services/encryption.service.js';
import { BusinessMailService } from '../dist/modules/business/business-mail.service.js';
import { BusinessMailWorkflowService } from '../dist/modules/business/business-mail-workflow.service.js';
import { BusinessMailWatchService } from '../dist/modules/business/business-mail-watch.service.js';

test('Company selection and existing mailbox migration isolate each company in one Account', { timeout: 120000 }, async t => {
  const { app, port, modules } = await bootApp({ port: 0 });
  t.after(() => closeTestApp(app));
  const token = modules.getDataSourceToken;
  const ds = app.get(token());
  for (const service of [BusinessMailService, BusinessMailWorkflowService, BusinessMailWatchService]) app.get(service).onModuleDestroy();
  const owner = await createUser(app, token, { role: 'admin', name: 'Owner' });
  const stranger = await createUser(app, token, { role: 'admin', name: 'Other' });
  const account = await createAccount(app, token, 'Mail', { ownerUserId: owner.id });
  const other = await createAccount(app, token, 'Other', { ownerUserId: stranger.id });
  const company = (name, account_id = account.id) => ds.getRepository('BusinessCompany').save({ account_id, name, campaign_ids: [] });
  const a = await company('A'), b = await company('B'), foreign = await company('Foreign', other.id);
  const request = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/business/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${app.get(modules.AuthService).createSession(owner.id)}`, 'Content-Type': 'application/json', 'X-Account-Id': account.id },
      body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
  const legacy = async (company_id, name) => {
    const base = { account_id: account.id };
    const connection = await ds.getRepository('BusinessMailConnection').save({ ...base, company_id, name, provider: 'smtp_imap', credential_id: randomUUID(), enabled: false,
      encrypted_data: encrypt(JSON.stringify({ config: { addresses: [`${name}@example.test`] }, cursor: { last_uid: 77 } })) });
    // Real imports can have identical Message-IDs and conversation keys at two companies.
    const message = await ds.getRepository('BusinessMailMessage').save({ ...base, connection_id: connection.id, source_key: 'in:1', thread_key: 'same',
      direction: 'inbound', encrypted_data: encrypt(JSON.stringify({ text: name, subject: name, from: `${name}@example.test`, to: [], attachments: [] })) });
    const task = await ds.getRepository('BusinessMailTask').save({ ...base, connection_id: connection.id, message_id: message.id,
      status: 'review', encrypted_data: encrypt(JSON.stringify({ automation: { mode: 'review' }, text: name })) });
    return { connection, message, task };
  };
  const alpha = await legacy(a.id, 'alpha'), beta = await legacy(b.id, 'beta'), old = await legacy(null, 'unassigned');

  await t.test('the user preference survives new login sessions, explicit scope wins and invalid scope fails closed', async () => {
    assert.equal((await request('mail/messages')).status, 400);
    assert.equal((await request('selection', { company_id: a.id })).status, 201);
    assert.equal((await request('selection', { company_id: foreign.id })).status, 404);
    assert.equal((await request('selection')).data.company_id, a.id);
    assert.equal((await request('mail/messages')).data.messages[0].subject, 'alpha');
    assert.equal((await request(`mail/messages?company_id=${b.id}`)).data.messages[0].subject, 'beta');
    assert.equal((await request(`mail/messages?company_id=${foreign.id}`)).status, 404);
    assert.equal((await request('mail/messages?company_id=bad')).status, 400);
    assert.equal((await request('mail/connections', { name: 'Missing company' })).status, 400);
  });

  await t.test('same thread key cannot expose a sender, snippet, count, draft, body or change a different company', async () => {
    const mail = (path, body) => request(`mail/${path}${path.includes('?') ? '&' : '?'}company_id=${a.id}`, body);
    const catalog = (await mail('connections')).data;
    assert.deepEqual(catalog.connections.map(c => c.id), [alpha.connection.id]);
    assert.deepEqual(catalog.unassigned, []);
    const list = (await mail('messages?view=threads')).data;
    assert.equal(list.total, 1);
    assert.equal(list.threads[0].count, 1);
    assert.deepEqual(list.threads[0].senders, ['alpha@example.test']);
    const detail = (await mail(`messages/${alpha.message.id}?thread=1`)).data;
    assert.equal(detail.thread.total, 1);
    assert.deepEqual(detail.thread.messages.map(m => m.text), ['alpha']);
    assert.deepEqual((await mail('replies')).data.map(r => r.text), ['alpha']);
    for (const { message, task, connection } of [beta, old]) {
      assert.equal((await mail(`messages?connection_id=${connection.id}`)).data.total, 0);
      const path = `messages/${message.id}`;
      for (const [url, body] of [[path], [path+'?thread=1'], [path+'/reply'], [path+'/reply', {}],
        [path+'/confirm', { confirmed: true, revision: 0 }], [`connections/${connection.id}/sync`, {}],
        [`connections/${connection.id}/send`, { request_id: randomUUID(), from: 'x@example.test', to: ['y@example.test'], subject: 'no', text: 'no', confirm: true }],
        [`replies/${task.id}/draft`, { revision: 0, decision: 'review', text: 'changed' }],
        [`replies/${task.id}/decision`, { revision: 0, action: 'reject' }]]) {
        assert.equal((await mail(url, body)).status, 404, url);
      }
    }
  });

  await t.test('assignment preserves ciphertext, cursor, messages and jobs, rejects stale revision and rebinding', async () => {
    const repo = ds.getRepository('BusinessMailConnection');
    const before = await repo.findOneByOrFail({ id: old.connection.id });
    const inventory = (await request(`mail/connections?company_id=${b.id}&unassigned=1`)).data.unassigned;
    assert.deepEqual(inventory.map(c => c.id), [before.id]);
    assert.deepEqual(Object.keys(inventory[0]).sort(), ['addresses', 'id', 'name', 'provider', 'revision']);
    const assign = (id, revision) => request(`mail/connections/${before.id}/assign`, { company_id: id, revision });
    assert.equal((await assign(foreign.id, 0)).status, 404);
    assert.equal((await assign(a.id, 1)).status, 409);
    assert.equal((await assign(b.id, 0)).status, 201);
    assert.equal((await assign(a.id, 1)).status, 409);
    const after = await repo.findOneByOrFail({ id: before.id });
    assert.equal(after.company_id, b.id);
    assert.equal(after.encrypted_data, before.encrypted_data);
    assert.equal(after.enabled, false);
    assert.equal(await ds.getRepository('BusinessMailMessage').countBy({ account_id: account.id }), 3);
    assert.equal((await request(`mail/messages/${old.message.id}?company_id=${b.id}`)).data.text, 'unassigned');
    assert.equal((await request(`mail/messages/${old.message.id}/reply?company_id=${b.id}`)).data.text, 'unassigned');
    assert.equal((await request(`mail/messages/${old.message.id}`)).status, 404);
  });
});
