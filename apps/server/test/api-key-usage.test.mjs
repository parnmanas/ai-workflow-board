// Every request presents an API key. Its usage must not cost every request a commit on the same row: with the database
// on another machine's disk those commits queued up behind each other and used up the connection pool.
import 'reflect-metadata';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awb-key-usage-'));
Object.assign(process.env, { DB_TYPE: 'sqlite', SQLJS_DB_PATH: path.join(tmpDir, 'test.db'), NODE_ENV: 'test' });
const { buildDataSourceOptions } = await import('../dist/db.js');
const { ApiKey } = await import('../dist/entities/ApiKey.js');
const { Account } = await import('../dist/entities/Account.js');
const { ApiKeyService } = await import('../dist/services/api-key.service.js');
const { DataSource } = await import('typeorm');

const ds = await new DataSource(buildDataSourceOptions()).initialize();
after(async () => {
  await ds.destroy();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
const repo = ds.getRepository(ApiKey);
const account = await ds.getRepository(Account).save({ name: 'Key owner' });

/** A service whose writes to the key table are counted, with one new key. */
async function setup(t) {
  const service = new ApiKeyService(repo);
  const { apiKey, raw_key: key } = await service.createApiKey({ name: 'host', account_id: account.id });
  const update = t.mock.method(repo, 'update');
  return { service, key, update, stored: () => repo.findOneByOrFail({ id: apiKey.id }) };
}

test('uses of one key are written together after the interval, with none lost', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { service, key, update, stored } = await setup(t);
  for (let i = 0; i < 30; i++) assert.equal((await service.validateApiKey(key)).valid, true);
  assert.equal(update.mock.callCount(), 0, 'no request writes to the key row');

  t.mock.timers.tick(10_000);
  await update.mock.calls[0].result;
  assert.equal(update.mock.callCount(), 1);
  assert.equal((await stored()).use_count, 30);
  assert.ok(Math.abs(Date.now() - (await stored()).last_used_at.getTime()) < 60_000);

  // The next use starts a new interval and adds to the stored count.
  await service.validateApiKey(key);
  t.mock.timers.tick(10_000);
  await update.mock.calls[1].result;
  assert.equal((await stored()).use_count, 31);
});

test('a stopping server writes what it still holds', async t => {
  const { service, key, update, stored } = await setup(t);
  await service.validateApiKey(key);
  await service.validateApiKey(key);
  await service.onModuleDestroy();
  assert.equal((await stored()).use_count, 2);
  await service.onModuleDestroy();
  assert.equal(update.mock.callCount(), 1, 'nothing is counted twice');
});

test('a failed write never reaches a request, and a refused key is not counted', async t => {
  const { service, key, update } = await setup(t);
  update.mock.mockImplementation(async () => { throw new Error('database is away'); });
  assert.equal((await service.validateApiKey(key)).valid, true);
  await service.writeUsage();
  assert.equal((await service.validateApiKey('awb_unknown')).valid, false);
  await service.writeUsage();
  assert.equal(update.mock.callCount(), 1);
});
