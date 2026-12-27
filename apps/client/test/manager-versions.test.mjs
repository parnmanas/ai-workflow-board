// Which managers count as "not the newest version" (src/runtime/managerVersions.ts) — the rule behind the
// dot beside Hosts in the menu and the host colours.
// 실행: node --import tsx --test test/manager-versions.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { newerManagerVersion, newestManagerVersion } from '../src/runtime/managerVersions.ts';
import { managerUpdateAction } from '../src/components/admin/managerUpdateAction.ts';

const current = { plugin_version: '1.6.402', latest_version: '1.6.402', update_channel: 'latest' };

test('a manager is behind when npm has a newer version, and current when it runs it', () => {
  assert.equal(newerManagerVersion({ ...current, plugin_version: '1.6.401' }), '1.6.402');
  assert.equal(newerManagerVersion(current), null);
  assert.equal(newerManagerVersion({ ...current, plugin_version: '1.6.99', latest_version: '1.6.100' }), '1.6.100', 'numbers, not text');
  assert.equal(newerManagerVersion({ ...current, plugin_version: '1.6.403' }), null, 'ahead of npm is not behind');
});

test('a host whose own check failed or is too old to check is compared with what another host read', () => {
  const failed = { plugin_version: '1.6.401', latest_version: null, update_channel: 'latest' };
  const old = { plugin_version: '1.6.120' };
  const newest = newestManagerVersion([failed, old, current]);
  assert.equal(newest, '1.6.402');
  assert.equal(newerManagerVersion(failed, newest), '1.6.402');
  assert.equal(newerManagerVersion(old, newest), '1.6.402');
  assert.equal(newestManagerVersion([failed, old]), null);
  assert.equal(newerManagerVersion(failed, null), null, 'nobody knows: no claim');
  assert.equal(newerManagerVersion({ plugin_version: 'unknown' }, newest), null);
});

test('a pinned build and another npm channel are not measured against latest', () => {
  assert.equal(newerManagerVersion({ plugin_version: '1.6.300', latest_version: null, update_channel: 'off' }, '1.6.402'), null);
  assert.equal(newerManagerVersion({ plugin_version: '1.6.300', latest_version: '1.6.301', update_channel: 'beta' }, '1.6.402'), '1.6.301');
  assert.equal(newestManagerVersion([{ plugin_version: '1.7.0', latest_version: '1.7.0', update_channel: 'beta' }, current]), '1.6.402');
});

test('a newer build already on disk counts until the manager restarts', () => {
  const inst = { plugin_version: '1.6.401', latest_version: null, installed_version: '1.6.402', restart_required: true, update_channel: 'latest' };
  assert.equal(newerManagerVersion(inst), '1.6.402');
  assert.equal(newerManagerVersion({ ...inst, restart_required: false }), null);
});

test('the update button agrees with the dot: offered as soon as another host saw the release, never "latest" while behind', () => {
  const inst = { ...current, plugin_version: '1.6.402', update_available: false, install_mode: 'npm-global' };
  assert.equal(managerUpdateAction(inst).kind, 'latest');
  const offered = managerUpdateAction(inst, '1.6.403');
  assert.deepEqual([offered.kind, offered.label], ['update', 'Update → v1.6.403']);
  // Skipped after a failure on this host: behind, but the button cannot take it.
  const skipped = managerUpdateAction({ ...inst, latest_version: '1.6.403', update_skipped_version: '1.6.403', update_failed_version: '1.6.403', update_failure_reason: 'boot verification failed' }, '1.6.403');
  assert.deepEqual([skipped.kind, skipped.label], ['unknown', 'Update → v1.6.403']);
  assert.match(skipped.title, /boot verification failed/);
  // A later release is offered again.
  assert.equal(managerUpdateAction({ ...inst, latest_version: '1.6.403', update_skipped_version: '1.6.403' }, '1.6.404').label, 'Update → v1.6.404');
  // The check failed on this host: it can still only try.
  assert.equal(managerUpdateAction({ ...inst, plugin_version: '1.6.401', latest_version: null, install_mode: 'unknown' }, '1.6.402').label, 'Try update');
});
