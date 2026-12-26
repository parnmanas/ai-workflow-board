// AWB memory 화면의 순수 로직 — docs/memory.md.
//
//   1. 탭마다 보이는 항목: 공용 / 그 프로젝트(프로젝트 범위 + 그 프로젝트 폴더 한정) / 그 호스트(호스트 범위 +
//      프로젝트가 아닌 폴더 한정). 새 항목의 기본 범위는 보고 있는 탭이다.
//   2. 범위에 필요한 대상만 서버로 보낸다 — 범위를 바꾸면 남은 대상 값이 따라가지 않는다.
//   3. MEMORY.md 크기: 줄 수와 바이트 중 먼저 닿는 쪽으로 알린다(Claude 는 200줄 또는 25KB 까지만 읽는다).
//   4. 호스트 상태와 사람이 정할 것은 다음에 할 일을 말해 준다. 지우는 선택은 위험 표시가 붙는다.
//   6. 서버 응답에 칸이 빠지거나 모양이 틀려도(옛 서버 · 옛 매니저 · 프록시 오류) 화면이 깨지지 않는다.
//   5. 자동으로 정한 범위는 근거를 말하고, 기록은 무엇이 어떻게 됐는지 말한다. 복사가 꺼져 있으면 알린다.
//
// 실행: node --import tsx --test test/awb-memory-logic.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  copyingInput, copyingNotice, draftFor, entriesIn, firstHost, folderRefKey, foldersLeftOut, normalizeOverview, normalizeReview, normalizeVersions, filedBecause, folderTail, hostState, hostsNeedingUpdate, indexLevel, indexSizeText, issueHasDiff, issueText, memoryNameError,
  projectLeftOut, scopeText, searchEntries, sourceText, targetError, targetOf, versionText,
} from '../src/components/memory/awbMemory.logic.ts';

const names = { projects: new Map([['p1', 'AWB']]), hosts: new Map([['h1', 'Rolf'], ['h2', 'Ralf']]) };
const entry = (over) => ({ id: over.name, scope: 'shared', project_id: '', host_id: '', folder: '', description: '', type: '', source: 'user', source_host_id: '', updated_at: '', created_at: '', account_id: 'a', ...over });
const entries = [
  entry({ name: 'reply-in-korean', description: 'Answer in Korean' }),
  entry({ name: 'deploy-flow', scope: 'project', project_id: 'p1', description: 'CI first' }),
  entry({ name: 'awb-on-rolf-checkout', scope: 'local', project_id: 'p1', host_id: 'h1' }),
  entry({ name: 'rolf-gpu', scope: 'host', host_id: 'h1' }),
  entry({ name: 'ops-habit', scope: 'local', host_id: 'h1', folder: '/home/u/ops' }),
  entry({ name: 'ralf-drive', scope: 'host', host_id: 'h2' }),
];

test('each tab lists the entries bound to it, and a new entry starts in that tab\'s scope', () => {
  assert.deepEqual(entriesIn(entries, { kind: 'shared' }).map((e) => e.name), ['reply-in-korean']);
  assert.deepEqual(entriesIn(entries, { kind: 'project', projectId: 'p1' }).map((e) => e.name), ['awb-on-rolf-checkout', 'deploy-flow']);
  assert.deepEqual(entriesIn(entries, { kind: 'host', hostId: 'h1' }).map((e) => e.name), ['ops-habit', 'rolf-gpu']);
  assert.deepEqual(entriesIn(entries, { kind: 'host', hostId: 'h2' }).map((e) => e.name), ['ralf-drive']);
  assert.deepEqual(searchEntries(entries, 'KOREAN').map((e) => e.name), ['reply-in-korean']);
  assert.equal(searchEntries(entries, '  ').length, entries.length);

  assert.deepEqual(draftFor({ kind: 'shared' }), { scope: 'shared', project_id: '', host_id: '', folder: '' });
  assert.deepEqual(draftFor({ kind: 'project', projectId: 'p1' }), { scope: 'project', project_id: 'p1', host_id: '', folder: '' });
  assert.deepEqual(draftFor({ kind: 'host', hostId: 'h1' }), { scope: 'host', project_id: '', host_id: 'h1', folder: '' });
});

test('only the targets a scope needs are sent, and a missing one is named', () => {
  const stale = { project_id: 'p1', host_id: 'h1', folder: '/home/u/ops ' };
  assert.deepEqual(targetOf('shared', stale), { scope: 'shared', project_id: '', host_id: '', folder: '' });
  assert.deepEqual(targetOf('project', stale), { scope: 'project', project_id: 'p1', host_id: '', folder: '' });
  assert.deepEqual(targetOf('host', stale), { scope: 'host', project_id: '', host_id: 'h1', folder: '' });
  assert.deepEqual(targetOf('local', stale), { scope: 'local', project_id: 'p1', host_id: 'h1', folder: '' }, 'a project folder wins over a typed path');
  assert.deepEqual(targetOf('local', { ...stale, project_id: '' }), { scope: 'local', project_id: '', host_id: 'h1', folder: '/home/u/ops' });
  assert.equal(targetError(targetOf('shared', stale)), null);
  assert.match(targetError({ scope: 'project', project_id: '', host_id: '', folder: '' }), /project/);
  assert.match(targetError({ scope: 'host', project_id: '', host_id: '', folder: '' }), /host/);
  assert.match(targetError({ scope: 'local', project_id: '', host_id: 'h1', folder: '' }), /folder/);

  assert.equal(memoryNameError('deploy-flow'), null);
  assert.equal(memoryNameError('한글-메모.v2'), null);
  for (const bad of ['', 'has space', 'MEMORY', '../x', 'a/b']) assert.ok(memoryNameError(bad), bad);
});

test('scope and source read as plain sentences', () => {
  assert.equal(scopeText(entries[0], names), 'Every host and project');
  assert.equal(scopeText(entries[1], names), 'AWB on every host');
  assert.equal(scopeText(entries[2], names), 'AWB on Rolf only');
  assert.equal(scopeText(entries[3], names), 'Every folder on Rolf');
  assert.equal(scopeText(entries[4], names), 'ops on Rolf only');
  assert.equal(scopeText(entry({ name: 'x', scope: 'host', host_id: 'gone' }), names), 'Every folder on a removed host');
  assert.equal(folderTail('C:\\work\\awb\\'), 'awb');
  assert.equal(sourceText({ source: 'cli', source_host_id: 'h2' }, names), 'written by a CLI on Ralf');
  assert.equal(sourceText({ source: 'user', source_host_id: '' }, names), 'edited here');
});

test('the MEMORY.md size warns before Claude stops reading, by lines or by bytes', () => {
  const limits = { index_lines: 200, index_warn_lines: 170, index_bytes: 25000, index_warn_bytes: 23000 };
  const at = (index_lines, index_bytes) => indexLevel({ index_lines, index_bytes }, limits);
  assert.deepEqual([at(169, 9000), at(170, 9000), at(200, 9000), at(201, 9000)], ['ok', 'near', 'near', 'over']);
  assert.deepEqual([at(90, 22999), at(90, 23000), at(90, 25000), at(90, 25001)], ['ok', 'near', 'near', 'over'], 'long lines run out of bytes first');
  assert.equal(at(90, undefined), 'ok', 'a state saved before bytes were counted');
  assert.equal(indexSizeText({ index_lines: 91, index_bytes: 20400 }, limits), '91 / 200 lines · 20 / 25 KB');
  assert.equal(indexSizeText({ index_lines: 4, index_bytes: 310 }, limits), '4 / 200 lines · <1 / 25 KB');
  assert.equal(indexSizeText({ index_lines: 0 }, limits), '0 / 200 lines');
});

test('a switched-off or partial copy is announced; a full one is not', () => {
  assert.equal(copyingNotice({ mode: 'all', project_ids: [], other_folders: [], paused_hosts: [], paused_folders: [] }, names), null);
  assert.equal(copyingNotice({ mode: 'all', project_ids: [], other_folders: [], paused_hosts: [...names.hosts.keys()].slice(0, 1), paused_folders: [] }, names), `Copying is paused on ${[...names.hosts.values()][0]}.`);
  assert.match(copyingNotice({ mode: 'off', project_ids: [], other_folders: [], paused_hosts: [], paused_folders: [] }, names), /neither read nor changed/);
  assert.match(copyingNotice({ mode: 'projects', project_ids: ['p1'], other_folders: [], paused_hosts: [], paused_folders: [] }, names), /AWB only/);
  assert.match(copyingNotice({ mode: 'projects', project_ids: ['p1'], other_folders: [{ host_id: 'h1', path: '/home/u/ops' }], paused_hosts: [], paused_folders: [] }, names), /AWB, ops \(Rolf\) only/);
  assert.match(copyingNotice({ mode: 'projects', project_ids: ['gone'], other_folders: [], paused_hosts: [], paused_folders: [] }, names), /a removed project only/);
  // 고른 것이 많으면 이름을 늘어놓지 않는다. 어느 프로젝트가 빠졌는지는 프로젝트 목록이 말한다.
  const many = { mode: 'projects', project_ids: ['p1', 'p2', 'p3', 'p4'], other_folders: [{ host_id: 'h1', path: '/home/u/ops' }], paused_hosts: ['h2'], paused_folders: [] };
  assert.equal(copyingNotice(many, names), 'Copying to hosts is on for the chosen folders only (projects: 4, others: 1). The rest is neither read nor changed. Copying is paused on Ralf.');
  assert.deepEqual(['p1', 'p9'].map((id) => projectLeftOut(many, id)), [false, true]);
  assert.deepEqual(['all', 'off'].map((mode) => projectLeftOut({ ...many, mode }, 'p9')), [false, false], 'the notice already says it for every project');
});

test('copying everything can leave single folders out', () => {
  const ops = { host_id: 'h1', path: '/home/u/ops', label: 'Operator' };
  const win = { host_id: 'h2', path: 'D:\\AWB\\Operators', label: 'Operator' };
  const ref = ({ host_id, path }) => ({ host_id, path });
  const hidden = { host_id: 'h2', path: 'D:\\work\\site' };
  const saved = { mode: 'projects', project_ids: ['p1'], other_folders: [ref(ops)], paused_hosts: ['h2'], paused_folders: [{ host_id: 'h2', path: 'd:/awb/operators/' }, hidden] };
  const overview = { copying: saved, other_folders: [ops, win] };
  const pick = (over) => copyingInput(overview, { mode: 'all', projects: new Set(['p1']), others: new Set([folderRefKey(ops)]), leftOut: new Set(saved.paused_folders.map(folderRefKey)), ...over });
  assert.equal(folderRefKey(win), folderRefKey(saved.paused_folders[0]), 'Windows paths match whatever their case or slashes');
  assert.notEqual(folderRefKey(ops), folderRefKey({ host_id: 'h1', path: '/home/u/OPS' }));
  assert.deepEqual(pick({}), { mode: 'all', project_ids: [], other_folders: [], paused_folders: [hidden, ref(win)] }, 'a left-out folder the screen does not list stays left out');
  assert.deepEqual(pick({ leftOut: new Set() }).paused_folders, [hidden]);
  assert.deepEqual(pick({ mode: 'projects' }), { mode: 'projects', project_ids: ['p1'], other_folders: [ref(ops)], paused_folders: [hidden, ref(win)] });
  assert.deepEqual(pick({ mode: 'projects', others: new Set([folderRefKey(win)]) }), { mode: 'projects', project_ids: ['p1'], other_folders: [ref(win)], paused_folders: [hidden] }, 'choosing a left-out folder brings it back');
  assert.deepEqual(pick({ mode: 'off' }).paused_folders, [hidden, ref(win)], 'turning copying off keeps what was left out');
  const all = { ...saved, mode: 'all', paused_folders: [ref(win)] };
  assert.equal(foldersLeftOut(all, names), 'Operators (Ralf)');
  assert.equal(copyingNotice({ ...all, paused_hosts: [] }, names), 'Copying is paused on Operators (Ralf).');
});

test('the Hosts tab opens on a host that receives memory', () => {
  const host = (host_id, online, status) => ({ host_id, name: host_id, online, status });
  assert.equal(firstHost([host('a', true, 'paused'), host('b', false, 'synced'), host('c', true, 'synced')]).host_id, 'c');
  assert.equal(firstHost([host('a', false, 'synced'), host('b', true, 'paused')]).host_id, 'b', 'all paused: the first one connected');
  assert.equal(firstHost([host('a', false, 'synced')]).host_id, 'a');
  assert.equal(firstHost([]), null);
});

test('an entry says why it was filed where it is', () => {
  assert.match(filedBecause({ scope_reason: 'marked', scope_detail: '' }), /marked it/);
  assert.match(filedBecause({ scope_reason: 'project_folder', scope_detail: '' }), /project's folder/);
  assert.match(filedBecause({ scope_reason: 'names_project', scope_detail: 'Wheelhold' }), /mentions Wheelhold/);
  assert.match(filedBecause({ scope_reason: 'work_habit', scope_detail: '' }), /how to work/);
  assert.match(filedBecause({ scope_reason: 'folder_only', scope_detail: '' }), /nothing ties it/);
  assert.equal(filedBecause({ scope_reason: 'chosen', scope_detail: '' }), 'Someone chose this.');
});

test('the history says what happened to an entry', () => {
  const v = (over) => ({ action: 'edited', source: 'cli', source_host_id: 'h2', scope: 'project', project_id: 'p1', host_id: '', folder: '', replaced_by: '', ...over });
  assert.equal(versionText(v({ action: 'created' }), names), 'Filed under: AWB on every host');
  assert.equal(versionText(v({ action: 'created', source: 'user' }), names), 'Added for: AWB on every host');
  assert.equal(versionText(v({}), names), 'Edited');
  assert.equal(versionText(v({ action: 'moved', scope: 'shared' }), names), 'Renamed or moved — now: Every host and project');
  assert.equal(versionText(v({ action: 'older' }), names), 'Older text found on Ralf — not used');
  assert.equal(versionText(v({ action: 'deleted' }), names), 'Deleted');
  assert.equal(versionText(v({ action: 'deleted', replaced_by: 'x' }), names, 'deploy-flow'), 'Merged into deploy-flow');
  assert.equal(versionText(v({ action: 'deleted', replaced_by: 'x' }), names), 'Merged into another entry', 'the entry it went into is gone too');
  assert.equal(sourceText({ source: 'restore', source_host_id: '' }, names), 'restored here');
});

test('host state says what happens next', () => {
  const host = (over) => ({ host_id: 'h1', name: 'Rolf', online: true, support: 'ok', status: 'synced', error: '', synced_at: null, attempted_at: null, folders: [], other_dirs: [], ...over });
  assert.deepEqual(hostState(host({})), { text: 'In sync', tone: 'success' });
  assert.equal(hostState(host({ online: false, status: 'synced' })).text, 'Offline — catches up when it reconnects');
  assert.deepEqual(hostState(host({ support: 'unsupported' })), { text: 'Update its agent-manager to sync memory', tone: 'warning' });
  assert.deepEqual(hostState(host({ status: 'off' })), { text: 'Copying is off', tone: 'neutral' });
  assert.deepEqual(hostState(host({ status: 'paused' })), { text: 'Copying is paused', tone: 'neutral' });
  assert.deepEqual(hostState(host({ status: 'unsupported', support: 'unsupported' })).tone, 'warning');
  assert.deepEqual(hostsNeedingUpdate([host({}), host({ name: 'Ralf', support: 'unsupported' }), host({ name: 'Mac', online: false, support: 'offline', status: 'unsupported' })]), ['Ralf'], 'an offline host\'s version is not known');
  assert.deepEqual(hostState(host({ status: 'error', error: 'The Runtime Host did not respond in time.' })), { text: 'The Runtime Host did not respond in time.', tone: 'danger' });
  assert.equal(hostState(host({ status: 'pending' })).text, 'Waiting for the first sync');
  assert.equal(hostState(host({ status: 'pending', attempted_at: '2026-12-26T00:00:00Z' })).text, 'Syncing — changes are still being applied');
});

test('review items name both sides, and only discarding choices are marked dangerous', () => {
  const issue = (kind, over = {}) => ({ id: 'i', host_id: 'h1', folder: '/repo/awb', project_id: 'p1', name: 'deploy-flow', kind, path: '/x/deploy-flow.md', entry_id: 'e', host_side: { body: 'host text', description: '', type: '', scope: '', hash: 'h', mtime: null }, detail: '', status: 'open', resolution: '', updated_at: '', ...over });
  const both = issueText(issue('both_changed'), 'Rolf');
  assert.equal(both.title, 'Changed in AWB and on Rolf');
  assert.deepEqual(both.choices.map((c) => [c.resolution, !!c.danger]), [['awb', false], ['host', false], ['ignore', false]]);
  assert.equal(issueHasDiff(issue('both_changed')), true);
  assert.equal(issueHasDiff(issue('both_changed', { host_side: null })), false);
  assert.equal(issueHasDiff(issue('deleted_on_host')), false);

  const gone = issueText(issue('deleted_on_host', { host_side: null }), 'Rolf');
  assert.deepEqual(gone.choices.map((c) => [c.resolution, !!c.danger]), [['awb', false], ['host', true], ['ignore', false]], 'deleting the entry everywhere is the dangerous one');
  const kept = issueText(issue('kept_after_removal'), 'Ralf');
  assert.deepEqual(kept.choices.map((c) => [c.resolution, !!c.danger]), [['host', false], ['awb', true], ['ignore', false]], 'deleting the edited file is the dangerous one');

  const secret = issueText(issue('secret', { host_side: null, detail: 'password' }), 'Rolf');
  assert.match(secret.body, /password/);
  assert.match(secret.body, /never left the host/);
  assert.deepEqual(secret.choices.map((c) => c.resolution), ['ignore'], 'AWB cannot take either side of a file it never read');
  assert.deepEqual(issueText(issue('unreadable', { host_side: null }), 'Rolf').choices.map((c) => c.resolution), ['ignore']);
});

test('a response with missing or malformed fields still gives the page something to draw', () => {
  for (const raw of [[], null, 'oops', {}, { hosts: null, entries: 'x', limits: [] }]) {
    const o = normalizeOverview(raw);
    assert.deepEqual([o.entries, o.hosts, o.folders, o.copying, o.review], [[], [], [], { mode: 'off', project_ids: [], other_folders: [], paused_hosts: [], paused_folders: [] }, { issues: 0, proposals: 0 }], JSON.stringify(raw));
    assert.equal(o.limits.index_lines, 200);
    assert.equal(o.limits.index_bytes, 25000);
  }
  // 칸이 빠진 호스트 상태 — 상태를 저장한 서버가 옛 것이었다.
  const o = normalizeOverview({ hosts: [{ host_id: 'h1', name: 'Rolf', online: true, support: 'unsupported' }, { name: 'no id' }], entries: [{ id: 'e', name: 'x' }, { id: 1 }], copying: { mode: 'projects', project_ids: ['p1', 2], other_folders: [{ host_id: 'h1', path: '/ops' }, { path: '/x' }] }, other_folders: [{ host_id: 'h1', path: '/home/u/ops', label: '' }, null] });
  assert.deepEqual(o.hosts.map((h) => [h.name, h.folders, h.other_dirs, h.status]), [['Rolf', [], [], 'pending']]);
  assert.deepEqual(hostState(o.hosts[0]).tone, 'warning');
  assert.deepEqual([o.entries.length, o.entries[0].scope, o.entries[0].description, o.entries[0].hook], [1, 'shared', '', '']);
  assert.deepEqual(o.copying, { mode: 'projects', project_ids: ['p1'], other_folders: [{ host_id: 'h1', path: '/ops' }], paused_hosts: [], paused_folders: [] });
  assert.deepEqual(o.other_folders, [{ host_id: 'h1', path: '/home/u/ops', label: 'ops' }]);
  assert.equal(indexLevel(o.hosts[0].folders[0] ?? { index_lines: 0 }, o.limits), 'ok');
  assert.deepEqual(normalizeReview([]), { issues: [], proposals: [] });
  assert.deepEqual(normalizeReview({ issues: [{ id: 'i', kind: 'secret' }, { kind: 'x' }] }).issues.map((i) => [i.id, i.status, i.host_side]), [['i', 'open', null]]);
  assert.deepEqual(normalizeVersions({}), []);
  assert.deepEqual(normalizeVersions({ versions: [{ id: 'v', name: 'n', entry_id: 'e', action: 'deleted' }, { id: 'w', name: 'n' }] }).map((v) => [v.id, v.action, v.replaced_by]), [['v', 'deleted', '']]);
});
