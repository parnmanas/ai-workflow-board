// Codex model choices on every host missed gpt-6.3-astra. The manager read only the
// operator's ~/.codex/models_cache.json. AWB sessions run in their own CODEX_HOME, so
// that file stayed at an old client's list.
//
// These tests drive a fake `codex app-server` (a node script speaking the same
// JSON-RPC lines) and real cache files in temp homes:
//   1) The adapter asks app-server `model/list` first. It pages, drops hidden
//      models and does not hang after answering.
//   2) If app-server fails, the adapter falls back to the newest cache of the same
//      Codex account. A cache with another identity is never used or merged.

import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'awb-codex-models-'));
process.env.AWB_AGENT_MANAGER_HOME = join(root, 'manager');
const sessionHomes = join(root, 'manager', 'session-homes', 'codex');
mkdirSync(sessionHomes, { recursive: true });

const { CodexCliAdapter } = await import('../dist/lib/cli-adapters/codex.js');
const { codexAppServerModels, newestCodexModelCache } = await import('../dist/lib/cli-adapters/codex-models.js');

test.after(() => rmSync(root, { recursive: true, force: true }));

// FAKE_MODE: ok (two pages, one hidden model) | error (RPC error) | exit (dies) | hang (never answers).
// It records the CODEX_HOME it ran with so the test can check which login was asked.
const fakeBin = join(root, 'fake-codex.mjs');
writeFileSync(fakeBin, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const mode = process.env.FAKE_MODE || 'ok';
if (process.argv[2] !== 'app-server') process.exit(2);
if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, (process.env.CODEX_HOME || '') + '\\n');
if (mode === 'exit') process.exit(3);
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (mode === 'hang') return;
  if (msg.method === 'initialize') { out({ method: 'configWarning', params: {} }); out({ id: msg.id, result: { codexHome: process.env.CODEX_HOME } }); return; }
  if (msg.method !== 'model/list') return;
  if (mode === 'error') { out({ id: msg.id, error: { code: -32000, message: 'not logged in' } }); return; }
  if (!msg.params.cursor) out({ id: msg.id, result: { data: [
    { id: 'gpt-6.3-astra', model: 'gpt-6.3-astra', hidden: false },
    { id: 'gpt-secret', model: 'gpt-secret', hidden: true },
    { id: 'gpt-6.2-sol', model: 'gpt-6.2-sol', hidden: false },
  ], nextCursor: 'page2' } });
  else out({ id: msg.id, result: { data: [{ id: 'gpt-6-luna', model: 'gpt-6-luna', hidden: false }, { id: 'gpt-6.2-sol', model: 'gpt-6.2-sol' }], nextCursor: null } });
});
rl.on('close', () => process.exit(0));
`);
chmodSync(fakeBin, 0o755);

function writeCache(home, { fetchedAt, identity, slugs, hidden = [] }) {
  mkdirSync(home, { recursive: true });
  const models = [
    ...slugs.map((slug) => ({ slug, visibility: 'list' })),
    ...hidden.map((slug) => ({ slug, visibility: 'hide' })),
  ];
  writeFileSync(join(home, 'models_cache.json'), JSON.stringify({ fetched_at: fetchedAt, client_version: '0.1.0', ...(identity === undefined ? {} : { identity }), models }));
}

function withEnv(values, fn) {
  const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  return fn().finally(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test('app-server model/list: pages, drops hidden models, ends without being killed', async () => {
  const started = Date.now();
  const result = await codexAppServerModels(fakeBin, { ...process.env, FAKE_MODE: 'ok' }, root, 10_000);
  assert.deepEqual(result, { models: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6-luna'] });
  assert.ok(Date.now() - started < 5_000, 'closing stdin must let app-server exit; the timeout must not be what ends it');
});

test('app-server failures report a reason instead of throwing', async () => {
  assert.deepEqual(await codexAppServerModels(fakeBin, { ...process.env, FAKE_MODE: 'error' }, root, 10_000), { models: null, error: 'not logged in' });
  assert.deepEqual(await codexAppServerModels(fakeBin, { ...process.env, FAKE_MODE: 'exit' }, root, 10_000), { models: null, error: 'exit 3' });
  assert.deepEqual(await codexAppServerModels(fakeBin, { ...process.env, FAKE_MODE: 'hang' }, root, 300), { models: null, error: 'timeout' });
  assert.equal((await codexAppServerModels(join(root, 'missing-codex'), process.env, root, 10_000)).models, null);
});

test('adapter asks app-server with the operator CODEX_HOME, even when that home has a stale cache', async () => {
  const mainHome = join(root, 'live-main');
  writeCache(mainHome, { fetchedAt: '2026-12-10T08:33:48Z', identity: 'acct-a', slugs: ['gpt-6.2-sol'] });
  const fakeLog = join(root, 'live-homes.log');
  const adapter = new CodexCliAdapter();
  adapter.resolveBin = () => fakeBin;
  await withEnv({ CODEX_HOME: mainHome, FAKE_MODE: 'ok', FAKE_LOG: fakeLog }, async () => {
    assert.deepEqual(await adapter.listModels(), ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6-luna']);
  });
  const { readFileSync } = await import('node:fs');
  assert.equal(readFileSync(fakeLog, 'utf8').trim(), mainHome);
});

test('fallback takes the newest cache of the same Codex account, never another account', async () => {
  const mainHome = join(root, 'fallback-main');
  writeCache(mainHome, { fetchedAt: '2026-12-10T08:33:48Z', identity: 'acct-a', slugs: ['gpt-6.2-sol', 'gpt-6.2-astra'] });
  // Same account, newer client: this is the list the picker should show.
  writeCache(join(sessionHomes, 'cred-same'), { fetchedAt: '2026-12-12T01:06:23Z', identity: 'acct-a', slugs: ['gpt-6.3-astra', 'gpt-6.2-sol'], hidden: ['gpt-internal'] });
  // Same account but older than the operator's cache: ignored.
  writeCache(join(sessionHomes, 'cred-old'), { fetchedAt: '2026-10-05T23:48:54Z', identity: 'acct-a', slugs: ['gpt-6-astra'] });
  // Another account, newest of all: must not leak its models.
  writeCache(join(sessionHomes, 'cred-other'), { fetchedAt: '2026-12-12T09:00:00Z', identity: 'acct-b', slugs: ['gpt-other-only'] });
  // Old cache without identity: cannot prove the account, so ignored.
  writeCache(join(sessionHomes, 'cred-unknown'), { fetchedAt: '2026-12-12T10:00:00Z', slugs: ['gpt-unknown'] });
  mkdirSync(join(sessionHomes, 'cred-empty'), { recursive: true });

  assert.deepEqual(await newestCodexModelCache(mainHome, sessionHomes), ['gpt-6.3-astra', 'gpt-6.2-sol']);

  const adapter = new CodexCliAdapter();
  adapter.resolveBin = () => fakeBin;
  await withEnv({ CODEX_HOME: mainHome, FAKE_MODE: 'error' }, async () => {
    assert.deepEqual(await adapter.listModels(), ['gpt-6.3-astra', 'gpt-6.2-sol']);
  });
});

test('fallback keeps the operator cache when it has no identity or is the newest', async () => {
  const noIdentity = join(root, 'no-identity-main');
  writeCache(noIdentity, { fetchedAt: '2026-01-01T00:00:00Z', slugs: ['gpt-old'], hidden: ['gpt-hidden'] });
  assert.deepEqual(await newestCodexModelCache(noIdentity, sessionHomes), ['gpt-old']);

  const newest = join(root, 'newest-main');
  writeCache(newest, { fetchedAt: '2026-12-31T00:00:00Z', identity: 'acct-a', slugs: ['gpt-main'] });
  assert.deepEqual(await newestCodexModelCache(newest, sessionHomes), ['gpt-main']);

  assert.deepEqual(await newestCodexModelCache(join(root, 'no-home'), sessionHomes), []);
});
