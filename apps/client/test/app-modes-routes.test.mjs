// Every client route belongs to exactly one place: a workspace, common, settings, or an alias.
// docs/app-modes.md keeps the table for people; src/modes/registry.ts keeps it for code.
// This test fails when App.tsx or AdminPage.tsx gains a route nobody classified.
//
// 실행: node --import tsx --test test/app-modes-routes.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ROUTES,
  WORKSPACES,
  KEEP_FRAME,
  classifyPath,
  keepsFrame,
  resolveWorkspace,
  workspaceForPath,
} from '../src/modes/registry.ts';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const app = read('../src/App.tsx');
const admin = read('../src/components/admin/AdminPage.tsx');
const docs = readFileSync(new URL('../../../docs/app-modes.md', import.meta.url), 'utf8');

function routePaths(source) {
  const paths = [...source.matchAll(/<Route\s+path="([^"]*)"/g)].map((m) => m[1]);
  if (/<Route\s+index\b/.test(source)) paths.push('');
  return paths;
}

const appRoutes = routePaths(app);
const adminRoutes = routePaths(admin).map((path) => (path === '' ? 'admin' : `admin/${path}`));
const classified = new Map(ROUTES.map((entry) => [entry.path, entry.cls]));

test('every App.tsx and AdminPage.tsx route is classified as workspace, common, settings or alias', () => {
  assert.ok(appRoutes.length > 50, 'App.tsx routes were parsed');
  const missing = [...appRoutes, ...adminRoutes].filter((path) => !classified.has(path));
  assert.deepEqual(missing, [], `unclassified routes — add them to ROUTES in src/modes/registry.ts and docs/app-modes.md: ${missing.join(', ')}`);
});

test('each classified route appears once', () => {
  const seen = new Set();
  for (const { path } of ROUTES) {
    assert.ok(!seen.has(path), `duplicate route ${path}`);
    seen.add(path);
  }
});

test('released workspace routes exist in the router; unreleased ones stay unrouted', () => {
  const routed = new Set([...appRoutes, ...adminRoutes]);
  for (const { path, cls } of ROUTES) {
    if (cls.kind !== 'workspace') continue;
    const workspace = WORKSPACES.find((w) => w.id === cls.workspace);
    assert.ok(workspace, `${path} names an unknown workspace`);
    if (workspace.released) assert.ok(routed.has(path), `${path} is classified for ${workspace.id} but App.tsx has no route`);
    else assert.ok(!routed.has(path), `${path} belongs to unreleased ${workspace.id} and must not be routed yet`);
  }
});

test('every route and alias is listed in docs/app-modes.md', () => {
  const missing = [];
  for (const { path } of ROUTES) {
    if (path === '' || path === '*') continue;
    const shown = `/${path}`;
    const base = shown.replace(/\/\*$/, '');
    if (!docs.includes(`\`${shown}`) && !docs.includes(`\`${base}`)) missing.push(shown);
  }
  assert.deepEqual(missing, []);
});

test('the workspace is inferred from a direct URL; common, settings and alias URLs keep the frame', () => {
  const cases = {
    '/dev': 'dev',
    '/dev/hosts': 'dev',
    '/projects': 'dev',
    '/auto-runs': 'dev',
    '/tickets': 'dev',
    '/sessions/h1/claude/s1': 'dev',
    '/sessions/h1/claude/s1/web-preview': 'dev',
    '/terminals/h1/t1': 'dev',
    '/qa': 'dev',
    '/security': 'dev',
    '/ontology-graph': 'dev',
    '/business': 'business',
    '/business/home': 'business',
    '/business/mail': 'business',
    '/marketing/c1': 'business',
    '/automation': 'automation',
    '/missions/m1': 'automation',
    '/teams': 'automation',
    '/skills': 'automation',
    '/memory/h1': 'automation',
    '/schedules': 'automation',
    '/assistant': 'assistant',
    '/inventory': 'inventory',
    '/inventory/items/i1': 'inventory',
    '/inventory/reservations': 'inventory',
  };
  for (const [path, workspace] of Object.entries(cases)) assert.equal(workspaceForPath(path), workspace, path);
  for (const path of ['/chat', '/chat/r1', '/voice', '/library', '/resources', '/settings', '/settings/credentials',
    '/settings/password-manager', '/hosts', '/admin/logs', '/boards/x', '/nope']) {
    assert.equal(workspaceForPath(path), null, path);
  }
  assert.equal(classifyPath('/inventory/items')?.cls.kind, 'workspace');
});

test('resolveWorkspace: URL owner, then this history entry, then remembered, then the assistant', () => {
  const all = () => true;
  const none = () => false;
  assert.equal(resolveWorkspace({ pathname: '/tickets', remembered: 'business', can: all }), 'dev');
  assert.equal(resolveWorkspace({ pathname: '/chat', entryWorkspace: 'automation', remembered: 'business', can: all }), 'automation');
  assert.equal(resolveWorkspace({ pathname: '/chat', remembered: 'business', can: all }), 'business');
  assert.equal(resolveWorkspace({ pathname: '/chat', remembered: 'business', can: none }), 'assistant', 'unavailable remembered workspace is skipped');
  assert.equal(resolveWorkspace({ pathname: '/chat', remembered: 'inventory', can: none }), 'inventory', 'Inventory needs no workspace permission');
  assert.equal(resolveWorkspace({ pathname: '/inventory/history', remembered: 'dev', can: all }), 'inventory', 'the URL owner wins');
  assert.equal(resolveWorkspace({ pathname: '/business/mail', remembered: 'dev', can: none }), 'business', 'URL owner wins; the page shows its own permission notice');
  assert.equal(resolveWorkspace({ pathname: '/settings', remembered: 'nonsense', can: all }), 'assistant');
});

test('resolveWorkspace: keepFrame (operator links) keeps the entry or remembered frame; the URL owner is the fallback', () => {
  const all = () => true;
  const none = () => false;
  const session = '/sessions/m1/claude/s1';
  assert.equal(resolveWorkspace({ pathname: session, remembered: 'assistant', can: all }), 'dev', 'a plain session link is Dev');
  assert.equal(resolveWorkspace({ pathname: session, remembered: 'assistant', can: all, keepFrame: true }), 'assistant');
  assert.equal(resolveWorkspace({ pathname: session, entryWorkspace: 'business', remembered: 'assistant', can: all, keepFrame: true }), 'business', 'the history entry wins');
  assert.equal(resolveWorkspace({ pathname: session, remembered: 'business', can: none, keepFrame: true }), 'dev', 'an unavailable frame falls back to the URL owner');
  assert.equal(keepsFrame(KEEP_FRAME), true);
  for (const state of [null, undefined, 'x', {}, { awbKeepFrame: 'yes' }]) assert.equal(keepsFrame(state), false);
});

test('workspace order and homes are fixed', () => {
  assert.deepEqual(WORKSPACES.map((w) => w.id), ['assistant', 'dev', 'business', 'inventory', 'wellness', 'automation']);
  assert.deepEqual(WORKSPACES.map((w) => w.home), ['/assistant', '/dev', '/business/home', '/inventory', '/wellness', '/automation']);
  assert.equal(WORKSPACES.find((w) => w.id === 'inventory').released, true, 'inventory ships with its own pages');
  // docs/wellness.md — Health is offered to everyone; the server opens health data to the account owner only.
  const wellness = WORKSPACES.find((w) => w.id === 'wellness');
  assert.deepEqual([wellness.released, wellness.anyPermission], [true, undefined]);
  assert.deepEqual(wellness.nav.map((item) => item.path), ['/wellness', '/wellness/trends', '/wellness/workouts', '/wellness/apps']);
  assert.equal(workspaceForPath('/wellness/workouts/w1'), 'wellness');
  for (const w of WORKSPACES.filter((x) => x.released)) {
    assert.equal(workspaceForPath(w.home), w.id, `${w.id} home belongs to it`);
    for (const item of w.nav) assert.equal(workspaceForPath(item.path.split('?')[0]), w.id, `${w.id} menu item ${item.path} belongs to it`);
  }
});
