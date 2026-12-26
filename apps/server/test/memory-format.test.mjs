// AWB 메모리의 순수 함수 — docs/memory.md.
//
//   1. 항목 ↔ 파일: 같은 항목은 같은 바이트, 다시 읽으면 같은 내용 해시. Claude Code 가 frontmatter 를
//      다시 써도(따옴표 · 키 순서 · 덧붙인 키) 내용이 같으면 해시가 같다. 범위는 해시에 들지 않는다.
//   2. MEMORY.md: AWB 구역을 맨 위에 둔다. AWB 가 맡은 파일을 가리키던 줄은 구역이 이어받고 나머지 줄은 한 글자도
//      바뀌지 않는다. 한도를 넘지 않게 긴 줄부터 줄인다. CRLF 파일은 CRLF 로 남는다.
//   3. 범위: 한 폴더에 같은 이름이 여럿 해당하면 좁은 범위가 이긴다. CLI 가 새로 쓴 파일은 표시대로, 없으면 쓴
//      자리로 정한다. 경로나 호스트 이름이 나온다고 좁히지 않는다. 다른 호스트로 가는 글은 어느 호스트 이야기인지
//      적는다.
//   4. 비밀값: 값으로 보이는 것만 걸고, 경로 · 자리표시 · 설명은 걸지 않는다.
//   5. 지시문의 Knowledge 구역에 메모리 목차가 들어간다.
//
// 실행: node --test test/memory-format.test.mjs (dist 필요)

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const fmt = await import('file://' + path.join(dist, 'modules', 'memory', 'memory-format.js'));
const { secretKinds } = await import('file://' + path.join(dist, 'modules', 'memory', 'memory-secrets.js'));
const { renderKnowledgeSection } = await import('file://' + path.join(dist, 'common', 'ticket-work-order.js'));

const entry = (over = {}) => ({
  id: 'e1', name: 'deploy-flow', description: 'How a push reaches production: CI first, then the poll timer',
  type: 'project', scope: 'project', body: '# Deploy\n\nPush to main, wait for CI.\n', ...over,
});

test('an entry renders to the same bytes every time and parses back to the same digest', () => {
  for (const description of [
    'plain words',
    'colon: inside, "quotes" and a # hash',
    '- starts with a dash',
    '한글 설명 — 대시와 [brackets]',
    'yes',
    '',
  ]) {
    const e = entry({ description });
    const text = fmt.renderMemoryFile(e);
    assert.equal(text, fmt.renderMemoryFile(e), 'deterministic');
    const parsed = fmt.parseMemoryFile(text, 'deploy-flow.md');
    assert.equal(parsed.frontmatter, true);
    assert.equal(parsed.name, 'deploy-flow');
    assert.equal(parsed.description, description, `description survives: ${description}`);
    assert.equal(parsed.type, 'project');
    assert.equal(parsed.scope, 'project');
    assert.equal(parsed.entryId, 'e1');
    assert.equal(parsed.baseDigest, fmt.fieldsDigest(e));
    assert.equal(parsed.modified, '');
    assert.equal(fmt.fieldsDigest({ name: parsed.name, description: parsed.description, type: parsed.type, body: parsed.body }), fmt.fieldsDigest(e));
  }
});

test('a copy says when its text was written, not when it was copied', () => {
  const text = fmt.renderMemoryFile({ ...entry(), content_at: new Date('2026-11-02T03:04:05.678Z') });
  assert.ok(text.includes('  modified: 2026-11-02T03:04:05.678Z\n'));
  assert.equal(fmt.parseMemoryFile(text, 'deploy-flow.md').modified, '2026-11-02T03:04:05.678Z');
});

test('the digest ignores how the frontmatter is written, line endings and the scope', () => {
  const e = entry();
  const rewritten = [
    '---',
    'name: deploy-flow',
    "description: 'How a push reaches production: CI first, then the poll timer'",
    'metadata:',
    '  node_type: memory',
    '  type: project',
    '  awb_entry: e1',
    `  awb_digest: ${fmt.fieldsDigest(e)}`,
    '  scope: project',
    '  originSessionId: 1234',
    'modified: 2026-12-26T01:02:03Z',
    '---',
    '',
    '# Deploy',
    '',
    'Push to main, wait for CI.   ',
    '',
    '',
  ].join('\r\n');
  const parsed = fmt.parseMemoryFile(rewritten, 'deploy-flow.md');
  assert.equal(parsed.entryId, 'e1', 'unknown metadata keys do not hide ours');
  assert.equal(fmt.digestOf({ name: parsed.name, description: parsed.description, type: parsed.type, body_digest: fmt.bodyDigest(parsed.body) }), fmt.fieldsDigest(e));
  assert.equal(fmt.fieldsDigest(entry({ scope: 'shared' })), fmt.fieldsDigest(e), 'moving an entry is not a content change');
  assert.notEqual(fmt.fieldsDigest(entry({ body: '# Deploy\n\nPush to main.' })), fmt.fieldsDigest(e));
  assert.notEqual(fmt.fieldsDigest(entry({ description: 'other' })), fmt.fieldsDigest(e));

  const bare = fmt.parseMemoryFile('Just a note the CLI wrote.\nSecond line.\n', 'plain-note.md');
  assert.equal(bare.frontmatter, false);
  assert.equal(bare.entryId, '');
  assert.equal(bare.body, 'Just a note the CLI wrote.\nSecond line.');
  assert.equal(fmt.firstBodyLine('# Title here\n\ntext'), 'Title here');
  const folded = fmt.parseMemoryFile('---\nname: x\ndescription: >-\n  first part\n  second part\nmetadata:\n  type: feedback\n  scope: SHARED\n---\nbody\n', 'x.md');
  assert.equal(folded.description, 'first part second part');
  assert.equal(folded.type, 'feedback');
  assert.equal(folded.scope, 'shared');
});

test('memory names are file names: no spaces, no path parts, not the index', () => {
  for (const ok of ['deploy-flow', 'awb_fleet.v2', '한글-메모', 'A1']) assert.equal(fmt.isMemoryName(ok), true, ok);
  for (const bad of ['', 'MEMORY', 'memory', 'has space', '../up', 'a/b', '.hidden', 'x'.repeat(101)]) assert.equal(fmt.isMemoryName(bad), false, bad);
});

test('the index zone goes on top; it takes over the lines for files AWB keeps and leaves the rest alone', () => {
  const cli = [
    '# Memory index',
    '',
    '## Deploy',
    '- [Deploy](deploy-flow.md) — the CLI indexed this one itself',
    '',
    '## Machines',
    '- [Fleet](awb-fleet.md) — ssh aliases',
    '   trailing spaces stay   ',
    '- see [Deploy](deploy-flow.md) and [Fleet](awb-fleet.md) together',
    '',
    'free text line',
  ].join('\n') + '\n';
  const parts = fmt.splitIndex(cli);
  assert.equal(parts.zone, '');
  assert.deepEqual([...fmt.pointerLines(parts.outside.join('\n'))], [['deploy-flow', 'the CLI indexed this one itself'], ['awb-fleet', 'ssh aliases']], 'only lines that point at one file');

  const kept = fmt.dropPointers(parts.outside, new Set(['deploy-flow']));
  assert.equal(kept.dropped, 1);
  assert.ok(!kept.outside.includes('## Deploy'), 'a heading left with nothing under it goes too');
  assert.ok(kept.outside.includes('# Memory index') && kept.outside.includes('## Machines') && kept.outside.includes('   trailing spaces stay   '));
  assert.ok(kept.outside.some((l) => l.startsWith('- see [Deploy]')), 'a sentence with links is not a pointer line');
  assert.deepEqual(fmt.dropPointers(parts.outside, new Set(['nothing'])).outside, parts.outside, 'no change, not one character');

  const lines = [{ name: 'deploy-flow', text: 'the CLI indexed this one itself' }, { name: 'reply-in-korean', text: 'Answer in Korean' }];
  const zone = fmt.renderIndexZone(lines, { project: true, total: 2, host: 'Rolf' });
  const composed = fmt.composeIndex({ outside: kept.outside, eol: parts.eol }, zone);
  assert.ok(composed.content.startsWith('<!-- awb-memory:begin index -->\n'), 'zone first — Claude reads only the head');
  assert.ok(composed.content.includes('- [reply-in-korean](reply-in-korean.md) — Answer in Korean'));
  assert.ok(zone.includes('This computer is **Rolf**') && zone.includes('scope: shared') && zone.includes('scope: host'), 'the CLI is told how to say who a new memory is for');
  assert.equal(composed.managed_lines, 6);
  assert.equal(composed.total_lines, composed.content.replace(/\n$/, '').split('\n').length);
  assert.equal(composed.bytes, Buffer.byteLength(composed.content));

  // 다시 나누면 같은 구역과 같은 바깥이 나온다 — 구역이 같으면 파일을 다시 쓸 이유가 없다.
  const again = fmt.splitIndex(composed.content);
  assert.equal(again.zone, zone);
  assert.deepEqual(again.outside, kept.outside);
  assert.equal(fmt.composeIndex(again, '').content, `${kept.outside.join('\n')}\n`, 'without a zone only what the CLI wrote is left');
  // 끝 표시가 지워져도 우리 줄만 걷어 낸다.
  assert.deepEqual(fmt.splitIndex(composed.content.replace('<!-- awb-memory:end index -->\n', '')).outside, kept.outside);

  // Windows 에서 쓴 색인은 CRLF 로 남는다.
  const crlf = fmt.splitIndex('- [A](a.md) — one\r\n- [B](b.md) — two\r\n');
  assert.equal(crlf.eol, '\r\n');
  const win = fmt.composeIndex(crlf, zone).content;
  assert.ok(win.endsWith('- [A](a.md) — one\r\n- [B](b.md) — two\r\n'));
  assert.ok(!/[^\r]\n/.test(win), 'no bare LF');
  assert.equal(fmt.indexLineCount('a\nb\n\n'), 2);
});

test('a crowded index is shortened line by line so Claude still loads all of it', () => {
  const lines = Array.from({ length: 110 }, (_, i) => ({ name: `entry-${i}`, text: i === 0 ? 'short' : '긴 설명을 담은 줄이다 '.repeat(20).trim() }));
  const zone = fmt.renderIndexZone(lines, { project: true, total: 110, host: 'Rolf', otherBytes: 2000 });
  assert.ok(Buffer.byteLength(zone) + 2000 < fmt.MEMORY_INDEX_WARN_BYTES, `${Buffer.byteLength(zone)}`);
  assert.ok(zone.includes('- [entry-0](entry-0.md) — short'), 'short lines stay whole');
  assert.ok(zone.includes('…') && fmt.pointerLines(zone).size === 110, 'every file is still listed');
});

test('links follow a renamed or merged entry', () => {
  assert.equal(fmt.rewriteLinks('See [[old-name]], [[old-name.md]], [[old-name|the rule]], [x](old-name.md), [[old-name-2]].', 'old-name', 'new.name'),
    'See [[new.name]], [[new.name.md]], [[new.name|the rule]], [x](new.name.md), [[old-name-2]].');
});

test('text that leaves its computer says which computer it is about', () => {
  const note = (body, previous = null, host = 'Rolf') => fmt.withOriginNote(body, previous, host);
  const here = 'The root disk of this machine fills up.';
  assert.equal(note(here), `> Written on Rolf — paths and "this computer" below mean Rolf.\n\n${here}`);
  assert.ok(note('이 컴퓨터의 GPU는 하나다.').startsWith('> Written on Rolf'));
  assert.ok(note('Logs are in /mnt/data/awb-data/deploy.log').startsWith('> Written on Rolf'));
  assert.ok(note('Open D:\\Repository\\awb', null, 'Ralf').startsWith('> Written on Ralf'));
  for (const plain of ['On Rolf the logs are in /mnt/data/awb-data/deploy.log', 'Call /api/tickets/list before editing.', 'Answer in Korean.']) assert.equal(note(plain), plain);
  assert.equal(note(note(here)), note(here), 'said once');
  // 다른 호스트에서 고치며 더한 줄은 그 호스트의 것이다.
  const edited = note(`${note(here)}\nThe other checkout is /home/parn/repo.`, note(here), 'Ragnar');
  assert.ok(edited.startsWith('> Written on Rolf') && edited.endsWith('> Edited on Ragnar — paths and "this computer" in the lines it added mean Ragnar.'));
  assert.equal(note(`${note(here)}\nOn Ragnar it is /home/parn/repo.`, note(here), 'Ragnar').includes('Edited on'), false, 'a line that names the computer needs no note');
  assert.equal(fmt.firstBodyLine(note(here)), here, 'the note is not mistaken for the summary');
});

test('the narrowest scope wins in a folder', () => {
  const target = { host_id: 'h1', folder: '/repo/awb', project_id: 'p1', label: 'awb' };
  const rows = [
    { id: 's', scope: 'shared', project_id: '', host_id: '', folder: '', name: 'style' },
    { id: 'p', scope: 'project', project_id: 'p1', host_id: '', folder: '', name: 'style' },
    { id: 'h', scope: 'host', project_id: '', host_id: 'h1', folder: '', name: 'gpu' },
    { id: 'h2', scope: 'host', project_id: '', host_id: 'h2', folder: '', name: 'other-host' },
    { id: 'l', scope: 'local', project_id: 'p1', host_id: 'h1', folder: '', name: 'style' },
    { id: 'lf', scope: 'local', project_id: '', host_id: 'h1', folder: '/home/u/ops', name: 'ops-only' },
    { id: 'p2', scope: 'project', project_id: 'p2', host_id: '', folder: '', name: 'elsewhere', origin_host_id: 'h1', origin_folder: '/home/u/ops' },
  ];
  assert.deepEqual(fmt.applicableEntries(rows, target).map((e) => e.id), ['h', 'l']);
  assert.deepEqual(fmt.applicableEntries(rows, { ...target, host_id: 'h2' }).map((e) => e.id), ['h2', 'p']);
  assert.deepEqual(fmt.applicableEntries(rows, { host_id: 'h1', folder: '/home/u/ops/', project_id: null, label: '' }).map((e) => e.id), ['p2', 'h', 'lf', 's'], 'the folder that wrote it keeps a copy');
  // Windows 폴더는 대소문자 · 구분자가 달라도 같은 폴더다.
  assert.equal(fmt.folderKey('C:\\Work\\AWB\\'), fmt.folderKey('c:/work/awb'));
  assert.notEqual(fmt.folderKey('/Repo/awb'), fmt.folderKey('/repo/awb'));
});

test('a new memory is filed by its mark, else by where it was written — never by a path or a host name in it', () => {
  const projects = [{ id: 'p1', name: 'AWB' }, { id: 'p2', name: 'TXIV.GameWorld' }, { id: 'p3', name: 'TXIV.GameServer' }, { id: 'p4', name: 'Dashboard' }, { id: 'p5', name: 'Hull & Sail' }, { id: 'p6', name: 'www.example.com' }];
  const inProject = { host_id: 'h1', folder: '/repo/awb', project_id: 'p1', label: 'awb' };
  const ops = { host_id: 'h1', folder: '/home/u/ops', project_id: null, label: '' };
  const file = (over) => ({ name: 'note', description: '', type: '', scope: '', project: '', ...over });
  const at = (over, target = inProject) => {
    const c = fmt.classifyMemory(file(over), target, projects);
    return [c.target.scope, c.target.project_id, c.target.host_id, c.target.folder, c.reason];
  };
  assert.deepEqual(at({}), ['project', 'p1', '', '', 'project_folder']);
  assert.deepEqual(at({ name: 'gpu-hosts-for-samguk', description: 'Rolf /mnt/data, Ralf D:\\, Ragnar /home — which host renders' }), ['project', 'p1', '', '', 'project_folder'], 'host names and paths do not narrow it');
  assert.deepEqual(at({ type: 'feedback' }), ['project', 'p1', '', '', 'project_folder'], 'unsure means the project');
  assert.deepEqual(at({ scope: 'shared' }), ['shared', '', '', '', 'marked']);
  assert.deepEqual(at({ scope: 'host' }), ['host', '', 'h1', '', 'marked']);
  assert.deepEqual(at({ scope: 'local' }), ['local', 'p1', 'h1', '', 'marked']);
  assert.deepEqual(at({ scope: 'project', project: 'txiv.gameworld' }), ['project', 'p2', '', '', 'marked']);
  // 프로젝트가 아닌 폴더.
  assert.deepEqual(at({ name: 'gameworld-visualizer' }, ops), ['project', 'p2', '', '', 'names_project']);
  assert.deepEqual(at({ description: 'Checkout of Hull & Sail is behind' }, ops), ['project', 'p5', '', '', 'names_project']);
  assert.deepEqual(at({ description: 'the dashboard of the router', type: 'project' }, ops), ['local', '', 'h1', '/home/u/ops', 'folder_only'], 'an everyday word is not a project name');
  assert.deepEqual(at({ description: 'served at art.example.com', type: 'reference' }, ops), ['local', '', 'h1', '/home/u/ops', 'folder_only']);
  assert.deepEqual(at({ description: 'GameWorld and GameServer share one host', type: 'project' }, ops), ['local', '', 'h1', '/home/u/ops', 'folder_only'], 'two projects — not one of them');
  assert.deepEqual(at({ description: 'Report in three lines', type: 'feedback' }, ops), ['shared', '', '', '', 'work_habit']);
  assert.deepEqual(at({ scope: 'project' }, ops), ['local', '', 'h1', '/home/u/ops', 'folder_only'], 'marked as a project\'s but naming none');
});

test('secret check flags values, not paths, placeholders or prose', () => {
  const token = ['gh', 'p_', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('');
  assert.deepEqual(secretKinds(`the token is ${token}`), ['github_token']);
  assert.deepEqual(secretKinds(['pass', 'word: ', 'hunter2-Zq9!'].join('')), ['password']);
  assert.deepEqual(secretKinds(['postgres://awb:', 'S3cretPw9', '@db.example.com/awb'].join('')), ['url_credentials']);
  assert.deepEqual(secretKinds(['-----BEGIN OPENSSH ', 'PRIVATE KEY-----'].join('')), ['private_key']);
  for (const safe of [
    'The password is stored in the vault entry 547fde9c.',
    'password: <ask the owner>',
    'token: $AWB_TOKEN',
    'api_key: ~/.config/awb/key.json',
    'The API key lives in /mnt/data/awb-data/play-ingest.key',
    'password: changeme',
    'Use `Authorization: Bearer <token>` in the header.',
    'commit f032ef84c0ffee1234567890abcdef1234567890 fixed it',
  ]) assert.deepEqual(secretKinds(safe), [], safe);
});

test('the Knowledge section of a work order lists the memory index', () => {
  const text = renderKnowledgeSection({
    shared_memory: '', skills: [],
    memory: [{ name: 'deploy-flow', description: 'CI first', scope: 'project' }, { name: 'gpu', description: '', scope: 'host' }],
    memory_total: 5,
  }, { ticketId: 't-1' });
  assert.ok(text.includes('### Memory'));
  assert.ok(text.includes('- **deploy-flow** (project) — CI first'));
  assert.ok(text.includes('- **gpu** (this host)'));
  assert.ok(text.includes('ticket_id: "t-1"'));
  assert.ok(text.includes('…and 3 more'));
  assert.equal(renderKnowledgeSection({ shared_memory: '', skills: [], memory: [] }), '');
});
