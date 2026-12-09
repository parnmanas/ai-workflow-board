// Tickets · QA · security checks · code ontology show one project at a time
// (docs/app-modes.md "프로젝트별 보기").
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  inProjectScope,
  parseProjectScope,
  projectScopeCounts,
  projectScopeOptions,
  qaScenarioMainProjectId,
  qaScenarioProjectIds,
  resolveProjectScope,
  scopeIsKnown,
  securityProfileProjectIds,
} from '../src/projects/projectScope.ts';
import { filterQaScenarios } from '../src/components/admin/qaScenario.logic.ts';
import { loadProjectScope, saveProjectScope } from '../src/modes/memory.ts';

const projects = [{ id: 'awb', name: 'AWB' }, { id: 'divekin', name: 'Divekin' }, { id: 'game', name: 'Game' }];

test('a URL value wins, then the remembered choice, then the latest opened project, then all', () => {
  assert.equal(parseProjectScope('awb'), 'awb');
  assert.equal(parseProjectScope('unassigned'), 'none');
  assert.equal(parseProjectScope('__new__'), null);
  assert.equal(parseProjectScope('../x'), null);
  assert.equal(resolveProjectScope({ url: 'game', remembered: 'awb', projects }), 'game');
  assert.equal(resolveProjectScope({ url: null, remembered: 'none', projects }), 'none');
  assert.equal(resolveProjectScope({ remembered: null, recent: ['gone', 'divekin'], projects }), 'divekin');
  assert.equal(resolveProjectScope({ remembered: null, recent: ['divekin'], projects: null }), 'all', 'recent ids wait for the list');
  assert.equal(resolveProjectScope({ projects }), 'all');
  assert.equal(scopeIsKnown('gone', projects), false);
  assert.equal(scopeIsKnown('none', projects), true);
});

test('QA scenarios belong to their project, their checkout repository and every role', () => {
  const rows = [
    { id: 'main', project_id: 'awb', repo_ref: null, name: 'Main', tags: [], enabled: true },
    // Most stored scenarios only name the repository they check out.
    { id: 'repo', project_id: null, repo_ref: { project_id: 'divekin' }, name: 'Repo', tags: [], enabled: true },
    { id: 'legacy', project_id: null, repo_ref: { resource_id: 'game' }, name: 'Legacy key', tags: [], enabled: true },
    { id: 'roles', project_id: null, repo_ref: null, roles: [{ project_id: 'awb' }, { project_id: null, repo_ref: { project_id: 'game' } }], name: 'Roles', tags: [], enabled: true },
    { id: 'loose', project_id: null, repo_ref: null, name: 'Loose', tags: [], enabled: true },
  ];
  assert.deepEqual(qaScenarioProjectIds(rows[3]), ['awb', 'game']);
  assert.equal(qaScenarioMainProjectId(rows[1]), 'divekin');
  const ids = (scope) => filterQaScenarios(rows, scope, '', 'all').map((s) => s.id);
  assert.deepEqual(ids('awb'), ['main', 'roles']);
  assert.deepEqual(ids('divekin'), ['repo']);
  assert.deepEqual(ids('game'), ['legacy', 'roles']);
  assert.deepEqual(ids('none'), ['loose']);
  assert.deepEqual(ids('all'), ['main', 'repo', 'legacy', 'roles', 'loose']);
  assert.deepEqual(projectScopeCounts(rows, qaScenarioProjectIds), { all: 5, none: 1, awb: 2, divekin: 1, game: 2 });
});

test('host and external security checks name no project', () => {
  assert.deepEqual(securityProfileProjectIds({ target_kind: 'code', target_resource_id: 'awb' }), ['awb']);
  assert.deepEqual(securityProfileProjectIds({ target_kind: 'code', target_resource_id: null }), []);
  assert.deepEqual(securityProfileProjectIds({ target_kind: 'host', target_resource_id: 'awb' }), []);
  assert.equal(inProjectScope('none', securityProfileProjectIds({ target_kind: 'url' })), true);
  assert.equal(inProjectScope('awb', securityProfileProjectIds({ target_kind: 'url' })), false);
});

test('picker lists every project by name between "all" and "no project", with counts when known', () => {
  const options = projectScopeOptions([projects[2], projects[0]], 'gone', { counts: { all: 3, none: 1, awb: 2 } });
  assert.deepEqual(options.map((o) => o.value), ['all', 'awb', 'game', 'gone', 'none']);
  assert.match(options[1].label, /AWB \(2\)/);
  assert.match(options[2].label, /Game \(0\)/);
  const single = projectScopeOptions(projects, 'all', { allowAll: false, prompt: 'Pick' });
  assert.deepEqual(single.map((o) => o.value), ['', 'awb', 'divekin', 'game']);
  assert.equal(single[0].disabled, true);
});

test('the choice is remembered per user and account', () => {
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  try {
    const me = { userId: 'u1', accountId: 'a1' };
    saveProjectScope(me, 'divekin');
    assert.equal(loadProjectScope(me), 'divekin');
    assert.equal(loadProjectScope({ userId: 'u2', accountId: 'a1' }), null);
    assert.equal(loadProjectScope({ userId: 'u1', accountId: 'a2' }), null);
    saveProjectScope(me, '__new__');
    assert.equal(loadProjectScope(me), 'divekin');
  } finally {
    delete globalThis.localStorage;
  }
});
