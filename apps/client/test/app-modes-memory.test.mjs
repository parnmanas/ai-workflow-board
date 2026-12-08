// Workspace memory is per user AND per account, holds navigation ids only, and
// rejects anything that is not a same-origin path inside the named workspace.
// docs/app-modes.md "최근 작업 공간 기억".
//
// 실행: node --import tsx --test test/app-modes-memory.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

class MemoryStorage {
  constructor() { this.map = new Map(); }
  getItem(k) { return this.map.has(k) ? this.map.get(k) : null; }
  setItem(k, v) { this.map.set(k, String(v)); }
  removeItem(k) { this.map.delete(k); }
  clear() { this.map.clear(); }
  key(i) { return [...this.map.keys()][i] ?? null; }
  get length() { return this.map.size; }
}
globalThis.localStorage = new MemoryStorage();

const memory = await import('../src/modes/memory.ts');
const {
  memoryKey,
  loadRecentWorkspace,
  saveRecentWorkspace,
  loadLastPath,
  saveLastPath,
  loadRecentProjects,
  rememberProject,
  loadRecentSessions,
  rememberSession,
  loadAssistantResults,
  rememberAssistantResult,
} = memory;

const alice = { userId: 'user-a', accountId: 'acct-1' };
const aliceOther = { userId: 'user-a', accountId: 'acct-2' };
const bob = { userId: 'user-b', accountId: 'acct-1' };

test('keys carry both user and account; no key without both', () => {
  assert.equal(memoryKey(alice, 'workspace'), 'awb.ws.v1:user-a:acct-1:workspace');
  assert.equal(memoryKey({ userId: 'user-a', accountId: null }, 'workspace'), null);
  assert.equal(memoryKey({ userId: null, accountId: 'acct-1' }, 'workspace'), null);
  // Ids that could break out of the key namespace are refused.
  assert.equal(memoryKey({ userId: 'a:b/../c', accountId: 'acct-1' }, 'workspace'), null);
});

test('recent workspace does not leak between users or accounts', () => {
  localStorage.clear();
  saveRecentWorkspace(alice, 'business');
  assert.equal(loadRecentWorkspace(alice), 'business');
  assert.equal(loadRecentWorkspace(aliceOther), null, 'another account of the same user starts fresh');
  assert.equal(loadRecentWorkspace(bob), null, 'another user on the same browser starts fresh');
  localStorage.setItem(memoryKey(alice, 'workspace'), JSON.stringify('payroll'));
  assert.equal(loadRecentWorkspace(alice), null, 'an unknown workspace id is ignored');
});

test('last path is kept per workspace and only for a URL that workspace owns', () => {
  localStorage.clear();
  saveLastPath(alice, 'dev', '/sessions/m1/claude/s1');
  saveLastPath(alice, 'automation', '/missions/m9?tab=steps');
  assert.equal(loadLastPath(alice, 'dev'), '/sessions/m1/claude/s1');
  assert.equal(loadLastPath(alice, 'automation'), '/missions/m9?tab=steps');
  assert.equal(loadLastPath(bob, 'dev'), null);
  assert.equal(loadLastPath(aliceOther, 'dev'), null);

  // Paths owned by another workspace, common screens, settings, external or oversized URLs are refused.
  saveLastPath(alice, 'business', '/sessions/m1/claude/s1');
  saveLastPath(alice, 'business', '/settings/credentials');
  saveLastPath(alice, 'business', '//evil.example/business/mail');
  saveLastPath(alice, 'business', 'https://evil.example/business/mail');
  saveLastPath(alice, 'business', `/business/mail?${'x'.repeat(600)}`);
  assert.equal(loadLastPath(alice, 'business'), null);

  // A tampered store is validated again on read.
  localStorage.setItem(memoryKey(alice, 'last-paths'), JSON.stringify({ dev: '//evil.example/x', business: '/settings/password-manager', automation: 42 }));
  assert.equal(loadLastPath(alice, 'dev'), null);
  assert.equal(loadLastPath(alice, 'business'), null);
  assert.equal(loadLastPath(alice, 'automation'), null);
});

test('inventory remembers the last inventory page, and only an inventory page', () => {
  localStorage.clear();
  saveLastPath(alice, 'inventory', '/inventory/reservations?status=all');
  assert.equal(loadLastPath(alice, 'inventory'), '/inventory/reservations?status=all');
  saveLastPath(alice, 'inventory', '/tickets');
  assert.equal(loadLastPath(alice, 'inventory'), '/inventory/reservations?status=all');
});

test('projects and sessions keep ids only, deduplicated, newest first', () => {
  localStorage.clear();
  rememberProject(alice, 'p1');
  rememberProject(alice, 'p2');
  rememberProject(alice, 'p1');
  rememberProject(alice, '__new__');
  rememberProject(alice, '<script>');
  assert.deepEqual(loadRecentProjects(alice), ['p1', 'p2']);
  assert.deepEqual(loadRecentProjects(bob), []);

  rememberSession(alice, { managerId: 'm1', cli: 'claude', sessionId: 's1' }, new Date('2026-01-01T00:00:00Z'));
  rememberSession(alice, { managerId: 'm1', cli: 'claude', sessionId: 's2' }, new Date('2026-01-02T00:00:00Z'));
  rememberSession(alice, { managerId: 'm1', cli: 'claude', sessionId: 's1' }, new Date('2026-01-03T00:00:00Z'));
  rememberSession(alice, { managerId: 'm1', cli: 'claude', sessionId: 'bad id with spaces' });
  assert.deepEqual(loadRecentSessions(alice).map((s) => s.sessionId), ['s1', 's2']);
  const stored = localStorage.getItem(memoryKey(alice, 'sessions'));
  assert.deepEqual(Object.keys(JSON.parse(stored)[0]).sort(), ['at', 'cli', 'managerId', 'sessionId'], 'no titles, messages or other content is stored');
});

test('assistant results are scoped and validated (link must be a local path)', () => {
  localStorage.clear();
  const result = { key: 'intake:1', workspace: 'dev', kind: 'dev.ticket', title: 'Fix login', status: 'created', path: '/tickets?ticket=t1', at: '2026-01-01T00:00:00Z' };
  rememberAssistantResult(alice, result);
  rememberAssistantResult(alice, { ...result, status: 'replayed' });
  assert.equal(loadAssistantResults(alice).length, 1, 'a retried request replaces its card instead of adding one');
  assert.equal(loadAssistantResults(alice)[0].status, 'replayed');
  assert.deepEqual(loadAssistantResults(bob), []);
  assert.deepEqual(loadAssistantResults(aliceOther), []);
  localStorage.setItem(memoryKey(alice, 'assistant-results'), JSON.stringify([{ ...result, path: 'https://evil.example' }, { ...result, workspace: 'nope' }]));
  assert.deepEqual(loadAssistantResults(alice), []);
});
