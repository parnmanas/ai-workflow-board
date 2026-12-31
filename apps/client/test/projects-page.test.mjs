import { ui, uiPattern } from './helpers/i18n.mjs';
// Projects 화면 렌더링 회귀 (docs/tickets.md → Project). jsdom 으로 실제 페이지를
// 띄워 클릭·입력을 태우고, 나가는 REST 호출과 화면 상태를 단언한다.
//
// 고정하는 계약:
//   1. 새 프로젝트: 연결 테스트가 원격 기본 브랜치를 채우고, 생성 payload 가
//      docs 의 POST body 키 그대로 나간다. "맡긴 작업의 완료 기준" 은 서버가 받는
//      세 값만 고를 수 있고, 고른 값이 payload 에 실린다.
//   2. Host 폴더: Runtime Host 마다 한 행, 상대 경로는 저장을 막고, 절대 경로는
//      PUT /projects/:id/host-folders/:hostId 로 저장된다. 목록에 없는 Host 의 폴더도
//      지울 수 있다.
//   3. 삭제: 409 project_in_use 면 참조 수를 보여주고 "강제 삭제" 로 ?force=1 재시도.
import test from 'node:test';
import assert from 'node:assert/strict';
// helpers/jsdom.mjs 를 react-router-dom(→ react-dom) 보다 먼저 import 해야 한다 —
// react-dom 이 전역 window 없이 먼저 평가되면 controlled input 의 onChange 가 영구히
// 죽는다(helpers/jsdom.mjs 상단 주석).
import { setupDom, mount, click, typeInto, React, act } from './helpers/jsdom.mjs';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { api, getActiveAccountId } from '../src/api.ts';
import { AuthProvider } from '../src/contexts/AuthContext.tsx';
import ProjectsPage from '../src/components/projects/ProjectsPage.tsx';

const flush = async () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

function project(overrides = {}) {
  return {
    id: 'p-1', account_id: 'WS', name: 'AWB', description: '', repo_url: 'https://github.com/o/awb.git',
    default_branch: 'main', credential_id: null, clone_policy: null, use_pr: false, instructions: '',
    default_assignee: null, host_folders: [], created_at: '2026-10-01T00:00:00.000Z', updated_at: '2026-10-01T00:00:00.000Z',
    ...overrides,
  };
}

function buttonByText(container, label) {
  const found = [...container.ownerDocument.querySelectorAll('button')].find((b) => b.textContent?.trim() === ui(label));
  assert.ok(found, `"${label}" 버튼이 없습니다.`);
  return found;
}

function fieldByLabel(container, labelText, tag = 'input') {
  const label = [...container.querySelectorAll('label')].find((l) => l.textContent?.trim() === ui(labelText));
  assert.ok(label, `"${labelText}" 라벨이 없습니다.`);
  const field = label.parentElement?.querySelector(tag);
  assert.ok(field, `"${labelText}" 의 <${tag}> 가 없습니다.`);
  return field;
}

async function renderPage(t, { accountId, projects, stubs = {} }) {
  const dom = setupDom();
  globalThis.localStorage = dom.window.localStorage;
  localStorage.setItem('auth_token', 'test-token');
  const calls = [];
  let rows = projects;
  const originals = {};
  const all = {
    getMe: async () => ({ id: 'u1', name: 'Tester', status: 'active', accounts: [{ id: accountId, name: 'Owner', slug: null, relations: ['owner'] }] }),
    listProjects: async () => rows,
    listCredentials: async () => [],
    listTemplateHosts: async () => [{ id: 'host-rolf', name: 'rolf' }],
    ...stubs,
  };
  for (const [key, fn] of Object.entries(all)) {
    originals[key] = api[key];
    api[key] = async (...args) => { calls.push([key, ...args]); return fn(...args); };
  }
  const view = mount(
    React.createElement(MemoryRouter, { initialEntries: [`/projects`] },
      React.createElement(Routes, null,
        React.createElement(Route, { path: '/projects', element: React.createElement(AuthProvider, null, React.createElement(ProjectsPage)) }))),
  );
  await flush();
  await flush();
  t.after(() => { view.unmount(); Object.assign(api, originals); dom.cleanup(); });
  return { container: view.container, calls, setRows: (next) => { rows = next; } };
}

test('새 프로젝트 — 연결 테스트가 기본 브랜치를 채우고, 생성 payload 가 문서의 키로 나간다', async (t) => {
  const created = project({ id: 'p-new', name: 'Game', repo_url: 'https://github.com/o/game.git', default_branch: 'develop' });
  const { container, calls, setRows } = await renderPage(t, {
    accountId: 'ws-create',
    projects: [],
    stubs: {
      testProjectConnection: async () => ({ ok: true, branches: [{ name: 'develop', sha: 'a' }, { name: 'main', sha: 'b' }], default_branch: 'develop' }),
      createProject: async () => { setRows([created]); return created; },
    },
  });

  assert.match(container.textContent, uiPattern("아직 프로젝트가 없습니다. \"+ 새 프로젝트\" 로 저장소를 등록하세요."));
  click(buttonByText(container, ui("+ 새 프로젝트")));
  await flush();

  typeInto(fieldByLabel(container, ui("이름")), 'Game');
  typeInto(fieldByLabel(container, ui("저장소 URL")), 'https://github.com/o/game.git');
  click(buttonByText(container, ui("연결 테스트")));
  await flush();

  const testCall = calls.find((c) => c[0] === 'testProjectConnection');
  assert.deepEqual(testCall[1], { repo_url: 'https://github.com/o/game.git', credential_id: null, account_id: 'ws-create' });
  assert.match(container.querySelector('[data-testid="project-test-success"]').textContent, uiPattern('연결 성공 — 브랜치 {0}개{1}', {0: 2, 1: ui(' (기본: {0})', {0: 'develop'})}));
  assert.equal(container.querySelector(`input[aria-label="${ui("기본 브랜치")}"]`).value, 'develop', '비어 있던 기본 브랜치를 원격 기본으로 채운다');

  // 맡긴 작업의 완료 기준 — 기본은 커밋까지이고, 선택지는 서버가 받는 세 값뿐이다.
  const completion = fieldByLabel(container, "Delegated work goes up to", 'select');
  assert.equal(completion.value, 'commit');
  assert.deepEqual([...completion.options].map((o) => o.value), ['commit', 'push', 'deploy']);
  act(() => { completion.value = 'deploy'; completion.dispatchEvent(new window.Event('change', { bubbles: true })); });
  assert.equal(completion.value, 'deploy');

  click(buttonByText(container, ui("프로젝트 만들기")));
  await flush();
  await flush();

  const createCall = calls.find((c) => c[0] === 'createProject');
  assert.ok(createCall, '생성 요청이 나간다');
  assert.equal(createCall[1], 'ws-create');
  assert.deepEqual(Object.keys(createCall[2]).sort(), [
    'clone_policy', 'completion_default', 'credential_id', 'default_assignee', 'default_branch', 'description',
    'instructions', 'name', 'repo_url', 'use_pr',
  ]);
  assert.equal(createCall[2].completion_default, 'deploy');
  assert.equal(createCall[2].default_branch, 'develop');
  assert.equal(createCall[2].default_assignee, null);
  // 만든 프로젝트가 선택되어 Host 폴더 탭이 열린다.
  assert.ok([...container.querySelectorAll('[role="tab"]')].some((b) => b.textContent === ui("Host 폴더")));
});

test('Host 폴더 — 상대 경로는 막고, 절대 경로는 PUT 으로 저장, 목록에 없는 Host 폴더도 지운다', async (t) => {
  const p = project({ host_folders: [{ host_id: 'host-gone', path: '/old/awb', host_name: 'ralf' }] });
  const { container, calls } = await renderPage(t, {
    accountId: 'ws-folders',
    projects: [p],
    stubs: {
      setProjectHostFolder: async (id, hostId, path) => project({ host_folders: [...p.host_folders, { host_id: hostId, path }], updated_at: '2026-10-02T00:00:00.000Z' }),
      clearProjectHostFolder: async () => project({ host_folders: [], updated_at: '2026-10-03T00:00:00.000Z' }),
    },
  });

  click(container.querySelector('[data-testid="project-row-p-1"]'));
  await flush();
  click([...container.querySelectorAll('[role="tab"]')].find((b) => b.textContent === ui("Host 폴더")));
  await flush();

  const rolf = container.querySelector('[data-testid="project-host-folder-host-rolf"]');
  const gone = container.querySelector('[data-testid="project-host-folder-host-gone"]');
  assert.ok(rolf, '연결된 Host 행');
  assert.ok(gone, '목록에 없는 Host 의 폴더도 행으로 남는다');
  assert.match(gone.textContent, uiPattern("알 수 없는 Host"));

  const input = rolf.querySelector('input');
  typeInto(input, 'repos/awb');
  assert.match(rolf.textContent, uiPattern('Host 절대 경로여야 합니다 (예: /home/user/repo, C:\\repo).'));
  const rowSave = () => [...rolf.querySelectorAll('button')].find((b) => b.textContent.trim() === ui("저장"));
  assert.equal(rowSave().disabled, false, '저장을 누르면 이유를 보여줄 수 있게 버튼은 살아 있다');
  click(rowSave());
  await flush();
  assert.equal(calls.some((c) => c[0] === 'setProjectHostFolder'), false, '상대 경로는 저장 요청을 보내지 않는다');

  typeInto(input, '/srv/awb');
  click(rowSave());
  await flush();
  assert.deepEqual(calls.find((c) => c[0] === 'setProjectHostFolder').slice(1), ['p-1', 'host-rolf', '/srv/awb']);

  const goneRow = container.querySelector('[data-testid="project-host-folder-host-gone"]');
  click([...goneRow.querySelectorAll('button')].find((b) => b.textContent.trim() === ui("지우기")));
  await flush();
  assert.deepEqual(calls.find((c) => c[0] === 'clearProjectHostFolder').slice(1), ['p-1', 'host-gone']);
});

test('삭제 — 409 project_in_use 면 참조 수를 보여주고 "강제 삭제" 로 force 재시도한다', async (t) => {
  const deletes = [];
  const { container } = await renderPage(t, {
    accountId: 'ws-delete',
    projects: [project()],
    stubs: {
      deleteProject: async (id, opts) => {
        deletes.push([id, opts]);
        if (!opts?.force) {
          const err = new Error('Project is in use');
          err.code = 'project_in_use';
          err.status = 409;
          err.body = { error: 'project_in_use', counts: { tickets: 4, actions: 1 } };
          throw err;
        }
        return { ok: true };
      },
    },
  });

  click(container.querySelector('[data-testid="project-row-p-1"]'));
  await flush();
  click(buttonByText(container, ui("삭제")));
  await flush();
  click([...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent.trim() === ui("삭제")));
  await flush();

  const inUse = document.querySelector('[data-testid="project-in-use"]');
  assert.ok(inUse, '참조 수 안내가 뜬다');
  assert.match(inUse.textContent, new RegExp(ui('티켓') + ' 4'));
  assert.match(inUse.textContent, /Action 1/);

  click([...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent.trim() === ui("강제 삭제")));
  await flush();
  assert.deepEqual(deletes, [['p-1', undefined], ['p-1', { force: true }]]);
});


test('opening another account project uses its credentials without changing the creation default', async (t) => {
  const p = project({ account_id: 'organization' });
  const { container, calls } = await renderPage(t, {
    accountId: 'personal', projects: [p],
    stubs: {
      getMe: async () => ({ id: 'u1', name: 'Tester', status: 'active', accounts: [
        { id: 'personal', name: 'Personal', slug: null, relations: ['owner'] },
        { id: 'organization', name: 'Organization', slug: null, relations: ['member'] },
      ] }),
      testProjectConnection: async () => ({ ok: true, branches: [], default_branch: 'main' }),
    },
  });
  assert.equal(getActiveAccountId(), 'personal');
  click(container.querySelector('[data-testid="project-row-p-1"]'));
  await flush();
  assert.equal(calls.filter((call) => call[0] === 'listCredentials').at(-1)[1], 'organization');
  click(buttonByText(container, ui("연결 테스트")));
  await flush();
  assert.equal(calls.find((call) => call[0] === 'testProjectConnection')[1].account_id, 'organization');
  assert.equal(getActiveAccountId(), 'personal');
});

test('태그 — 목록을 거르고, 새 프로젝트는 고른 태그로 시작하고, 열린 프로젝트의 태그는 태그만 저장한다', async (t) => {
  const game = project({ id: 'p-game', name: 'Harbor', repo_url: '', tags: ['game', 'steam'] });
  const { container, calls, setRows } = await renderPage(t, {
    accountId: 'ws-tags',
    projects: [project({ tags: ['web'] }), game, project({ id: 'p-plain', name: 'Plain', repo_url: '' })],
    stubs: {
      listTags: async () => ({ tags: [{ tag: 'web', count: 1, kinds: { project: 1 } }] }),
      createProject: async (_account, body) => project({ id: 'p-new', name: body.name, tags: body.tags }),
      updateProject: async (_id, body) => { setRows([{ ...game, ...body }]); return { ...game, ...body }; },
    },
  });
  const names = () => [...container.querySelectorAll('[data-testid^="project-row-"]')].map((row) => row.dataset.testid.slice(12));
  const chip = (text) => [...container.querySelectorAll('.awb-tag-filter button')].find((b) => b.textContent === text);
  const search = container.querySelector('input[type="search"]');
  assert.deepEqual(names(), ['p-1', 'p-game', 'p-plain']);
  typeInto(search, '#STEAM');
  assert.deepEqual(names(), ['p-game'], '검색창에서도 태그를 찾는다');
  typeInto(search, '');
  click(chip('#game'));
  assert.deepEqual(names(), ['p-game']);

  click(buttonByText(container, '+ 새 프로젝트'));
  await flush();
  typeInto(fieldByLabel(container, '이름'), 'Second');
  typeInto(fieldByLabel(container, '저장소 URL'), 'https://github.com/o/second.git');
  click(buttonByText(container, '프로젝트 만들기'));
  await flush();
  assert.deepEqual(calls.find((c) => c[0] === 'createProject')[2].tags, ['game']);

  click(container.querySelector('[data-testid="project-row-p-game"]'));
  await flush();
  click(container.querySelector('.awb-tag--add'));
  await flush();
  click([...container.querySelectorAll('[role="option"]')].find((b) => b.textContent === '#web'));
  await flush();
  assert.deepEqual(calls.filter((c) => c[0] === 'updateProject'), [['updateProject', 'p-game', { tags: ['game', 'steam', 'web'] }]]);
});
