import { ui } from './helpers/i18n.mjs';
// 사이드바 Sessions 트리 실렌더 회귀 테스트 (티켓 7957aedb).
//
// 이 계약은 원래 sessions-navigation.test.mjs 가 Sidebar.tsx 의 *소스 텍스트*를 정규식으로
// 뒤져서 지켰다 — `sidebar.indexOf('group.sessions.map((s)')` 처럼 특정 표현식이 파일에
// 남아 있는지를 봤다. 그래서 렌더 결과가 하나도 달라지지 않은 순수 리팩터에 두 번 깨졌다:
//   · 티켓 b421e5ba — 폴딩 리팩터가 'host×CLI' 행 표현식을 없앰
//   · 티켓 7957aedb — d4b34c2c 가 세션 행을 `displayed.map((s)` 로 바꿈(3일 지난 세션 접기)
// 두 번 다 제품은 멀쩡했고 테스트만 틀렸다. 그래서 계약을 표현식이 아니라 **그려진 트리**로
// 옮긴다: 소스에 어떤 식이 있든, 사용자가 보는 것이 호스트 > working directory > 세션의
// 3단이고 그 링크가 CLI 를 담고 있으면 통과한다. 실렌더 하네스는 프로덕션과 같은 provider
// 스택(Router > Toast > Auth > BoardStream > Notification)이며 sidebar-work-hierarchy.test.mjs
// 와 같은 관례를 쓴다.
//
// 여기서 고정하는 계약:
//   ① Sessions 섹션이 Chat 섹션보다 위에 그려지고, 자체 New session 액션을 갖는다
//   ② 호스트 > cwd > 세션 3단이 실제로 그려지고, CLI 는 트리 레벨이 아니라 세션의 속성이다
//   ③ 접기가 중첩을 증명한다 — 호스트를 접으면 cwd·세션이, cwd 를 접으면 세션만 사라진다
//   ④ 세션 행을 누르면 CLI 를 담은 세션 경로로 이동한다
//   ⑤ agent_sessions.use 권한이 없으면 섹션 자체가 없다
//   ⑥ 3일 넘은 세션은 "+N개 더 보기" 뒤로 접히고 눌러 펴면 드러난다 (d4b34c2c 의 동작)
//   ⑦ 전부 3일을 넘겨도 가장 최근 1개는 항상 보인다
//   ⑬ 목록 요청이 실패해도(서버 재시작 직후 매니저가 아직 덜 붙음) 보이던 세션을 지우지 않는다
//   ⑭ 매니저가 다시 붙으면 — 그 순간 호스트가 아직 목록에 없었어도 — 나타날 때 세션을 다시 묻는다
//
// 실행: node --import tsx --test --test-force-exit --test-concurrency=1 test/sidebar-sessions-tree.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

import { setupDom, mount, click, React, act } from './helpers/jsdom.mjs';
import { installFakeEventSource } from './helpers/boardStream.mjs';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { AuthProvider } from '../src/contexts/AuthContext.tsx';
import { ToastProvider } from '../src/contexts/ToastContext.tsx';
import { BoardStreamProvider } from '../src/contexts/BoardStreamContext.tsx';
import { NotificationProvider } from '../src/contexts/NotificationContext.tsx';
import { ArtifactPanelProvider } from '../src/contexts/ArtifactPanelContext.tsx';
import Sidebar from '../src/components/Sidebar.tsx';
import SessionsPage from '../src/components/sessions/SessionsPage.tsx';
import { wakeStore } from '../src/voice/wakeState.ts';

const h = React.createElement;

const WS_ID = 'ws-1';
const BASE = ``;
const MANAGER_ID = 'mgr-1';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const ago = (ms) => new Date(Date.now() - ms).toISOString();

const HOST = {
  manager_id: MANAGER_ID,
  instance_id: 'inst-1',
  hostname: 'rolf-box',
  name: 'Rolf',
  clis: ['claude', 'codex'],
  plugin_version: '1.0.0',
  last_seen_at: ago(0),
};
// 호스트 행의 title 은 name 과 hostname 이 다를 때 둘을 합쳐 보여준다.
const HOST_ROW_TITLE = `${HOST.name} (${HOST.hostname})`;

const AWB_CWD = '/srv/awb';
const LEGACY_CWD = '/srv/legacy';

function session(overrides) {
  return {
    cli: 'claude',
    session_id: 's-x',
    cwd: AWB_CWD,
    title: '세션',
    created_at: ago(DAY),
    updated_at: ago(DAY),
    source: 'cli',
    ...overrides,
  };
}

// 기본 픽스처. 한 cwd 에 CLI 두 개가 섞여 들어가고(= CLI 는 레벨이 아니다),
// 다른 cwd 에는 최근 1 + 3일 초과 2 가 들어간다(= 더보기 접기 대상).
const DEFAULT_SESSIONS_BY_CLI = {
  claude: [
    session({ session_id: 's-awb-claude', cli: 'claude', cwd: AWB_CWD, title: 'awb 리뷰', updated_at: ago(HOUR) }),
    session({ session_id: 's-legacy-recent', cli: 'claude', cwd: LEGACY_CWD, title: '최근 정리', updated_at: ago(DAY) }),
    session({ session_id: 's-legacy-old1', cli: 'claude', cwd: LEGACY_CWD, title: '묵은 세션 하나', updated_at: ago(5 * DAY) }),
  ],
  codex: [
    session({ session_id: 's-awb-codex', cli: 'codex', cwd: AWB_CWD, title: 'codex 실험', updated_at: ago(2 * HOUR) }),
    session({ session_id: 's-legacy-old2', cli: 'codex', cwd: LEGACY_CWD, title: '묵은 세션 둘', updated_at: ago(9 * DAY) }),
  ],
};

/** URL 로 라우팅하는 fetch 스텁. 세션 목록은 (호스트, CLI) 별 경로로 들어온다. */
function installFetchStub({ hosts, sessionsByCli, permissions, control = {} }) {
  const previous = globalThis.fetch;
  const json = (body) => Promise.resolve({ ok: true, status: 200, json: async () => body });
  globalThis.fetch = (url, options) => {
    const path = String(url);
    control.requests?.push(path);
    const override = control.respond?.(path, options);
    if (override !== undefined) return override;
    const sessionList = /\/agent-sessions\/hosts\/([^/]+)\/([^/]+)\/sessions$/.exec(path);
    if (sessionList && control.failSessionList) {
      return Promise.resolve({ ok: false, status: 504, json: async () => ({ error: 'The Runtime Host did not respond in time.' }) });
    }
    if (sessionList) {
      const rows = sessionsByCli[decodeURIComponent(sessionList[2])] ?? [];
      if (control.listGate) return control.listGate.then(() => json(rows));
      return json(rows);
    }
    if (path.endsWith('/agent-sessions/hosts')) return json([...hosts]);
    if (path.endsWith('/voice/operators')) return json({ operators: control.operators ?? [] });
    if (path.endsWith('/voice/config')) return json({ stt: { ready: false }, tts: { ready: false }, wake: { ready: false } });
    if (path.includes('/auth/me')) {
      return json({
        id: 'u1',
        name: 'Tester',
        email: 't@example.com',
        role: 'member',
        status: 'active',
        permissions,
        resolved_permissions: permissions,
        accounts: control.accounts ?? [{ id: WS_ID, name: 'Account', slug: null, relations: [] }],
      });
    }
    if (path.includes('/teams') || path.includes('/orchestration/missions')) return json([]);
    if (path.includes('/tickets/unread-counts')) {
      return json({ total: 0, perTicket: {} });
    }
    if (path.includes('/chat/unread-counts')) return json({ total: 0, perRoom: {} });
    if (path.includes('/mentions/unread')) return json({ count: 0, items: [] });
    return json({ count: 0, items: [] });
  };
  return () => {
    globalThis.fetch = previous;
  };
}

const probe = { pathname: null, search: null };

function LocationProbe() {
  const location = useLocation();
  probe.pathname = location.pathname;
  probe.search = location.search;
  return null;
}

async function flush(times = 12) {
  for (let i = 0; i < times; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function mountSidebar(t, options = {}) {
  const {
    entry = `${BASE}/tickets`,
    hosts = [HOST],
    sessionsByCli = DEFAULT_SESSIONS_BY_CLI,
    permissions = ['agent_sessions.use'],
    control = {},
    withSessionPage = false,
  } = options;

  const dom = setupDom({ width: 1280 });
  // ToastProvider 는 마운트 즉시 알림음 <audio> 를 만든다 — jsdom 에 Audio 가 없어 최소 스텁.
  const previousAudio = globalThis.Audio;
  globalThis.Audio = class {
    constructor() {
      this.volume = 0;
      this.currentTime = 0;
    }
    play() {
      return Promise.resolve();
    }
    pause() {}
  };
  const { uninstall, FakeEventSource } = installFakeEventSource();
  globalThis.localStorage = dom.window.localStorage;
  localStorage.setItem('auth_token', 'test-token');
  if (options.fold) localStorage.setItem('awb_sidebar_fold', JSON.stringify(options.fold));
  const restoreFetch = installFetchStub({ hosts, sessionsByCli, permissions, control });
  probe.pathname = null;
  probe.search = null;

  const view = mount(
    h(
      MemoryRouter,
      { initialEntries: [entry] },
      h(
        ToastProvider,
        null,
        h(
          AuthProvider,
          null,
          h(
            BoardStreamProvider,
            null,
            h(
              NotificationProvider,
              null,
              h(LocationProbe),
              h(
                ArtifactPanelProvider,
                null,
                h(Sidebar, {
                  overlay: false,
                  isOpen: false,
                  onClose: () => {},
                  accountId: WS_ID,
                  rooms: [],
                  roomsLoading: false,
                }),
                withSessionPage ? h(Routes, null, h(Route, { path: '/sessions/:managerId', element: h('main', null, h(SessionsPage)) })) : null,
              ),
            ),
          ),
        ),
      ),
    ),
  );

  await flush();

  t.after(() => {
    view.unmount();
    restoreFetch();
    uninstall();
    globalThis.Audio = previousAudio;
    dom.cleanup();
  });

  /** 서버가 driver 에게 보내는 세션 SSE 를 그대로 흘려 넣는다. */
  const emitSessionUpdate = async (session, reason = 'opened') => {
    await act(async () => {
      for (const es of FakeEventSource.instances) {
        es.emit('agent_session_update', { event_type: 'agent_session_update', session, reason, timestamp: session.updated_at });
      }
    });
    await flush();
  };

  /** 매니저 인스턴스 등록/제거 SSE(하트비트가 처음 들어오거나 TTL 로 빠질 때). */
  const emitInstanceUpdate = async (action, agentId = MANAGER_ID, fields = {}) => {
    for (const es of FakeEventSource.instances) {
      es.emit('agent_instance_update', { action, instance: { agent_id: agentId, mode: 'manager', ...fields }, timestamp: ago(0) });
    }
    await flush();
  };

  return { view, emitSessionUpdate, emitInstanceUpdate };
}

const sessionsSection = (view) => view.container.querySelector('section[aria-labelledby="sidebar-sessions-heading"]');
const chatSection = (view) => view.container.querySelector('section[aria-labelledby="sidebar-chat-heading"]');
const hostsTree = (view) => view.container.querySelector('div[aria-label="Runtime Hosts"]');

/** 행을 title 툴팁(= 사용자가 보는 것)으로 찾는다. 소스 표현식이 아니라 렌더 결과다. */
const rowByTitle = (root, title) => root.querySelector(`button[title="${title}"]`);

/**
 * "그 행이 있는가" 는 반드시 boolean 으로 단언한다 — jsdom 노드를 assert 의 actual 로 넘기면
 * 실패했을 때 node:assert 가 그 노드를 util.inspect 로 펼치다가(element → document → window →
 * 전역 순환 그래프) 수십 초를 태우고 러너가 SIGKILL 로 죽는다. 회귀가 났을 때 읽을 수 있는
 * 한 줄 실패 대신 타임아웃이 나오면 이 테스트는 제 역할을 못 한다.
 */
const hasRow = (root, title) => Boolean(rowByTitle(root, title));

/** 세션 행 앞에 붙는 CLI 배지(CL/CO). CLI 가 트리 레벨이 아니라 행의 속성임을 보여준다. */
const cliBadgeOf = (row) => row.querySelector('span')?.textContent?.trim() ?? '';

const buttonByText = (root, text) =>
  [...root.querySelectorAll('button')].find((b) => b.textContent.trim() === ui(text)) || null;

test('operator dots follow their own sessions with the host tree folded and voice off', async (t) => {
  const op = { id: 'rolf', name: 'Rolf', manager_id: MANAGER_ID, cli: 'claude', session_id: 'same', account_id: WS_ID };
  const second = { ...op, id: 'kira', name: 'Kira', cli: 'codex' };
  const remote = { ...op, id: 'ragnar', name: 'Ragnar', manager_id: 'second-host', account_id: 'second-account' };
  let remoteAccount;
  let releaseList;
  const control = { operators: [op, second, remote], requests: [], accounts: [{ id: WS_ID }, { id: remote.account_id }],
    listGate: new Promise(resolve => { releaseList = resolve; }),
    respond: (path, options) => {
      if (!path.endsWith('/second-host/claude/sessions')) return;
      remoteAccount = options.headers['X-Account-Id'];
      return Promise.resolve({ ok: true, status: 200, json: async () => [session({ session_id: 'same', live_status: 'ready' })] });
    },
  };
  const { view, emitSessionUpdate } = await mountSidebar(t, {
    control, permissions: ['agent_sessions.use', 'voice.use'], fold: { sessions: true },
    hosts: [{ ...HOST, clis: [...HOST.clis, 'opencode'] }, { ...HOST, manager_id: 'unrelated-host' }],
    sessionsByCli: { claude: [session({ session_id: 'same', live_status: 'busy' })], codex: [] },
  });
  const list = () => view.container.querySelector('#sidebar-operators-list');
  const group = () => view.container.querySelector('button[aria-controls="sidebar-operators-list"]');
  const dot = (row) => row?.querySelector('[data-activity-tone]')?.title;
  const row = (op) => list()?.querySelector(`button[title^="${op.name} —"]`);
  const update = (op, status) => emitSessionUpdate({ ...op, cwd: AWB_CWD, title: '', status, updated_at: ago(0) }, 'status');

  await update(second, 'busy');
  assert.equal(dot(row(second)), ui('Working'), 'live status arrives while the host list is still loading');
  releaseList(); await flush();
  assert.equal(dot(row(op)), ui('Working'));
  assert.equal(dot(row(second)), ui('Working'), 'the slow list preserves the new status');
  await update(second, 'idle');
  assert.equal(dot(row(second)), undefined);
  assert.equal(dot(row(remote)), ui('Ready'));
  assert.equal(remoteAccount, remote.account_id);
  assert.equal(control.requests.some(path => path.includes('/unrelated-host/')), false);
  assert.equal(control.requests.some(path => path.endsWith('/opencode/sessions')), false);
  await update({ ...op, manager_id: 'unrelated-host' }, 'error');
  assert.equal(dot(row(op)), ui('Working'));
  click(group());
  assert.equal(dot(group()), `Rolf · ${ui('Working')}`);
  await update(second, 'awaiting_input');
  assert.equal(dot(group()), `Kira · ${ui('Needs your input')}`);
  click(group());
  assert.equal(dot(row(second)), ui('Needs your input'));
  await update(op, 'ready');
  assert.equal(dot(row(op)), ui('Ready'));
  await update(second, 'closed');
  assert.equal(dot(row(second)), undefined);
  await act(async () => wakeStore.wake(second.id, null, 'notification'));
  t.after(() => wakeStore.sleep(second.id));
  assert.equal(dot(row(second)), ui('깨어 있음'));
  await update(second, 'busy');
  assert.equal(dot(row(second)), ui('Working'));
  await update(second, 'awaiting_permission');
  assert.equal(dot(row(second)), ui('Needs your approval'));
  click(sessionsSection(view).querySelector('button[aria-expanded="false"]')); await flush();
  assert.equal(control.requests.some(path => path.endsWith('/opencode/sessions')), true, 'opening the tree loads the rest of the host');
});

test('① Sessions 섹션이 Chat 섹션보다 위에 그려지고 자체 New session 액션을 갖는다', async (t) => {
  const { view } = await mountSidebar(t);

  const sessions = sessionsSection(view);
  const chat = chatSection(view);
  assert.ok(sessions, 'Sessions 섹션이 그려지지 않았다');
  assert.ok(chat, 'Chat 섹션이 그려지지 않았다');
  assert.ok(
    sessions.compareDocumentPosition(chat) & Node.DOCUMENT_POSITION_FOLLOWING,
    'Sessions 가 Chat 보다 먼저 와야 한다(주 작업 표면)',
  );

  const newSession = sessions.querySelector('button[aria-label="New session"]');
  assert.ok(newSession, 'Sessions 섹션에 New session 액션이 없다');
  click(newSession);
  assert.equal(probe.pathname, `${BASE}/sessions`);
  assert.equal(probe.search, '?new=1');
});

test('② 호스트 > cwd > 세션 3단이 그려지고, CLI 는 레벨이 아니라 세션의 속성이다', async (t) => {
  const { view } = await mountSidebar(t);
  const tree = hostsTree(view);
  assert.ok(tree, 'Runtime Hosts 트리가 없다');

  const hostRow = rowByTitle(tree, HOST_ROW_TITLE);
  const cwdRow = rowByTitle(tree, AWB_CWD);
  const claudeRow = rowByTitle(tree, 'awb 리뷰');
  const codexRow = rowByTitle(tree, 'codex 실험');
  assert.ok(hostRow, '호스트 행이 없다');
  assert.ok(cwdRow, 'cwd 그룹 행이 없다');
  assert.ok(claudeRow && codexRow, '세션 행이 없다');

  // 문서 순서가 곧 트리 순서다: 호스트 → cwd → 세션.
  assert.ok(hostRow.compareDocumentPosition(cwdRow) & Node.DOCUMENT_POSITION_FOLLOWING, 'cwd 는 호스트 아래에 온다');
  assert.ok(cwdRow.compareDocumentPosition(claudeRow) & Node.DOCUMENT_POSITION_FOLLOWING, '세션은 cwd 아래에 온다');

  // CLI 가 두 개인데 cwd 행은 cwd 당 하나다 — host×CLI 로 갈라지지 않는다.
  const cwdRows = [...tree.querySelectorAll('button[title^="/srv/"]')];
  assert.deepEqual(
    cwdRows.map((b) => b.getAttribute('title')).sort(),
    [AWB_CWD, LEGACY_CWD],
    'cwd 행은 working directory 당 하나여야 한다(CLI 당 하나가 아니다)',
  );
  assert.match(cwdRow.textContent, /2$/, 'cwd 행은 그 그룹의 세션 수를 보여준다');
  assert.equal(cliBadgeOf(claudeRow), 'CL');
  assert.equal(cliBadgeOf(codexRow), 'CO');
});

test('③ 호스트를 접으면 cwd·세션이, cwd 를 접으면 세션만 사라진다', async (t) => {
  const { view } = await mountSidebar(t);
  const tree = () => hostsTree(view);

  click(rowByTitle(tree(), AWB_CWD));
  assert.ok(rowByTitle(tree(), AWB_CWD), 'cwd 를 접어도 cwd 행 자체는 남는다');
  assert.equal(hasRow(tree(), 'awb 리뷰'), false, 'cwd 를 접으면 그 그룹의 세션이 사라진다');
  assert.ok(rowByTitle(tree(), '최근 정리'), '다른 cwd 그룹의 세션은 영향받지 않는다');
  click(rowByTitle(tree(), AWB_CWD));
  assert.ok(rowByTitle(tree(), 'awb 리뷰'), '다시 펴면 세션이 돌아온다');

  // 호스트 줄은 누르면 접고 편다(다른 묶음 줄과 같다) — 호스트 화면은 그 아래 "모든 세션" 줄이다.
  const hostRow = () => rowByTitle(tree(), HOST_ROW_TITLE);
  assert.equal(hostRow().getAttribute('aria-expanded'), 'true');
  const start = probe.pathname;
  click(hostRow());
  assert.equal(probe.pathname, start, '호스트 줄은 이동하지 않는다');
  assert.equal(hostRow().getAttribute('aria-expanded'), 'false');
  assert.ok(rowByTitle(tree(), HOST_ROW_TITLE), '호스트를 접어도 호스트 행은 남는다');
  assert.equal(hasRow(tree(), AWB_CWD), false, '호스트를 접으면 cwd 행이 사라진다');
  assert.equal(hasRow(tree(), 'awb 리뷰'), false, '호스트를 접으면 세션 행도 사라진다');

  click(hostRow());
  assert.ok(rowByTitle(tree(), AWB_CWD) && rowByTitle(tree(), 'awb 리뷰'), '호스트를 다시 펴면 트리가 돌아온다');
  const all = [...tree().querySelectorAll('button')].find((b) => b.textContent.trim().endsWith(ui('All sessions')));
  assert.ok(all, '호스트 아래 첫 줄이 모든 세션이다');
  click(all);
  assert.equal(probe.pathname, `${BASE}/sessions/${MANAGER_ID}`);
});

test('④ 세션 행을 누르면 CLI 를 담은 세션 경로로 이동한다', async (t) => {
  const { view } = await mountSidebar(t);

  click(rowByTitle(hostsTree(view), 'codex 실험'));
  assert.equal(probe.pathname, `${BASE}/sessions/${MANAGER_ID}/codex/s-awb-codex`);

  click(rowByTitle(hostsTree(view), 'awb 리뷰'));
  assert.equal(probe.pathname, `${BASE}/sessions/${MANAGER_ID}/claude/s-awb-claude`);
});

test('⑤ agent_sessions.use 권한이 없으면 Sessions 섹션 자체가 없다', async (t) => {
  const { view } = await mountSidebar(t, { permissions: [] });

  assert.equal(Boolean(sessionsSection(view)), false, '권한 없는 사용자에게 Sessions 섹션이 보인다');
  assert.equal(Boolean(hostsTree(view)), false, 'Runtime Hosts 트리가 남아 있다');
  assert.ok(chatSection(view), 'Chat 섹션은 그대로 있어야 한다');
});

test('⑥ 3일 넘은 세션은 더보기 뒤로 접히고, 눌러 펴면 드러난다', async (t) => {
  const { view } = await mountSidebar(t);
  const tree = () => hostsTree(view);

  assert.ok(rowByTitle(tree(), '최근 정리'), '최근 세션은 바로 보인다');
  assert.equal(hasRow(tree(), '묵은 세션 하나'), false, '3일 넘은 세션은 기본 표시에서 빠진다');
  assert.equal(hasRow(tree(), '묵은 세션 둘'), false, '3일 넘은 세션은 기본 표시에서 빠진다');

  const more = buttonByText(tree(), '+2개 더 보기');
  assert.ok(more, '접힌 세션 수를 알려주는 더보기 버튼이 없다');
  click(more);
  assert.ok(rowByTitle(tree(), '묵은 세션 하나') && rowByTitle(tree(), '묵은 세션 둘'), '펴면 묵은 세션이 드러난다');

  const fold = buttonByText(tree(), ui("접기 ↑"));
  assert.ok(fold, '펼친 뒤에는 접기 버튼이 나와야 한다');
  click(fold);
  assert.equal(hasRow(tree(), '묵은 세션 하나'), false, '다시 접으면 묵은 세션이 숨는다');
});

test('⑦ 세션이 전부 3일을 넘겨도 가장 최근 1개는 항상 보인다', async (t) => {
  const { view } = await mountSidebar(t, {
    sessionsByCli: {
      claude: [
        session({ session_id: 's-old-new', cli: 'claude', cwd: AWB_CWD, title: '덜 묵은 세션', updated_at: ago(10 * DAY) }),
        session({ session_id: 's-old-older', cli: 'claude', cwd: AWB_CWD, title: '제일 묵은 세션', updated_at: ago(20 * DAY) }),
      ],
      codex: [],
    },
  });
  const tree = hostsTree(view);

  assert.ok(rowByTitle(tree, '덜 묵은 세션'), '전부 오래돼도 가장 최근 1개는 보인다');
  assert.equal(hasRow(tree, '제일 묵은 세션'), false, '나머지는 더보기 뒤로 접힌다');
  assert.ok(buttonByText(tree, '+1개 더 보기'), '접힌 개수를 알려주는 더보기 버튼이 없다');
});

test('⑧ 최근 세션이 없는 작업 폴더는 더보기 뒤로 접히고, 눌러 펴면 드러난다', async (t) => {
  const { view } = await mountSidebar(t, {
    sessionsByCli: {
      claude: [
        session({ session_id: 's-live', cli: 'claude', cwd: AWB_CWD, title: '살아 있는 작업', updated_at: ago(2 * HOUR) }),
        session({ session_id: 's-dormant', cli: 'claude', cwd: LEGACY_CWD, title: '잠든 폴더의 세션', updated_at: ago(9 * DAY) }),
      ],
      codex: [
        session({ session_id: 's-ancient', cli: 'codex', cwd: '/srv/ancient', title: '아주 오래된 폴더', updated_at: ago(40 * DAY) }),
      ],
    },
  });
  const tree = () => hostsTree(view);

  assert.ok(rowByTitle(tree(), AWB_CWD), '최근 세션이 있는 폴더는 바로 보인다');
  assert.equal(hasRow(tree(), LEGACY_CWD), false, '3일 안에 세션이 없는 폴더는 기본 표시에서 빠진다');
  assert.equal(hasRow(tree(), '/srv/ancient'), false, '오래된 폴더도 마찬가지');
  assert.equal(hasRow(tree(), '잠든 폴더의 세션'), false, '접힌 폴더의 세션도 함께 사라진다');

  const more = buttonByText(tree(), '+2개 폴더 더 보기');
  assert.ok(more, '접힌 폴더 수를 알려주는 더보기 버튼이 없다');
  click(more);
  assert.ok(rowByTitle(tree(), LEGACY_CWD) && rowByTitle(tree(), '/srv/ancient'), '펴면 잠든 폴더가 드러난다');

  const fold = buttonByText(tree(), ui("접기 ↑"));
  assert.ok(fold, '펼친 뒤에는 접기 버튼이 나와야 한다');
  click(fold);
  assert.equal(hasRow(tree(), LEGACY_CWD), false, '다시 접으면 잠든 폴더가 숨는다');
});

test('⑨ 폴더가 전부 3일을 넘겨도 가장 최근 폴더 1개는 항상 보인다', async (t) => {
  const { view } = await mountSidebar(t, {
    sessionsByCli: {
      claude: [
        session({ session_id: 's-a', cli: 'claude', cwd: AWB_CWD, title: '덜 잠든 폴더의 세션', updated_at: ago(6 * DAY) }),
        session({ session_id: 's-b', cli: 'claude', cwd: LEGACY_CWD, title: '더 잠든 폴더의 세션', updated_at: ago(20 * DAY) }),
      ],
      codex: [],
    },
  });
  const tree = hostsTree(view);

  assert.ok(rowByTitle(tree, AWB_CWD), '전부 오래돼도 가장 최근 폴더는 보인다');
  assert.ok(rowByTitle(tree, '덜 잠든 폴더의 세션'), '그 폴더의 세션도 하나는 보인다(세션 규칙과 같은 창)');
  assert.equal(hasRow(tree, LEGACY_CWD), false, '나머지 폴더는 더보기 뒤로 접힌다');
  assert.ok(buttonByText(tree, '+1개 폴더 더 보기'), '접힌 폴더 수를 알려주는 더보기 버튼이 없다');
});

// ⑩ 세션을 만들면 사이드바에 **즉시** 뜬다.
//
// 서버는 세션이 열리는 즉시 driver 에게 `agent_session_update{reason:'opened'}` 를 보낸다.
// 그런데 사이드바 핸들러는 **이미 목록에 있는 행만** 고쳤기 때문에, 처음 보는 세션은 조용히
// 버려졌다 — 새로고침하거나 그 호스트 목록을 다시 부를 때까지 보이지 않았다.
test('⑩ 새 세션 SSE 가 오면 목록을 다시 묻지 않고 바로 트리에 나타난다', async (t) => {
  const { view, emitSessionUpdate } = await mountSidebar(t);
  const tree = () => hostsTree(view);

  assert.equal(hasRow(tree(), '방금 만든 세션'), false, '아직 없어야 한다');

  await emitSessionUpdate({
    manager_id: MANAGER_ID,
    manager_name: HOST.name,
    cli: 'claude',
    session_id: 's-brand-new',
    cwd: AWB_CWD,
    title: '방금 만든 세션',
    status: 'running',
    updated_at: ago(0),
  });

  assert.equal(hasRow(tree(), '방금 만든 세션'), true, '새 세션이 바로 보여야 한다');
  // 기존 세션들은 그대로다 — 새 행 하나가 목록을 갈아치우면 안 된다.
  assert.equal(hasRow(tree(), 'awb 리뷰'), true);
  assert.equal(hasRow(tree(), 'codex 실험'), true);
});

test('⑪ 아직 없던 working folder 의 세션이면 폴더 그룹째 새로 생긴다', async (t) => {
  const { view, emitSessionUpdate } = await mountSidebar(t);
  const tree = () => hostsTree(view);
  const NEW_CWD = '/srv/brand-new-repo';

  assert.equal(hasRow(tree(), NEW_CWD), false, '아직 없어야 한다');

  await emitSessionUpdate({
    manager_id: MANAGER_ID,
    manager_name: HOST.name,
    cli: 'codex',
    session_id: 's-new-folder',
    cwd: NEW_CWD,
    title: '새 폴더 세션',
    status: 'running',
    updated_at: ago(0),
  });

  assert.equal(hasRow(tree(), NEW_CWD), true, 'cwd 그룹이 새로 생겨야 한다');
  assert.equal(hasRow(tree(), '새 폴더 세션'), true);
});

test('⑫ 이미 있는 세션의 갱신은 행을 갈아끼우지 않고 아는 필드만 고친다', async (t) => {
  const { view, emitSessionUpdate } = await mountSidebar(t);
  const tree = () => hostsTree(view);

  // 제목이 빈 갱신(어댑터가 아직 제목을 못 정한 시점)이 목록의 제목을 지우면 안 된다.
  await emitSessionUpdate({
    manager_id: MANAGER_ID,
    manager_name: HOST.name,
    cli: 'claude',
    session_id: 's-awb-claude',
    cwd: AWB_CWD,
    title: '',
    status: 'running',
    updated_at: ago(0),
  }, 'prompt');

  assert.equal(hasRow(tree(), 'awb 리뷰'), true, '빈 제목이 기존 제목을 덮으면 안 된다');
  // 중복 행이 생기지 않았는지 — 같은 세션이 두 번 그려지면 upsert 가 아니라 append 다.
  const rows = [...tree().querySelectorAll('button[title="awb 리뷰"]')];
  assert.equal(rows.length, 1, `같은 세션이 한 행이어야 한다 (실제 ${rows.length})`);
});

test('⑬ 목록 요청이 실패해도 보이던 세션을 지우지 않는다 — 실패는 "세션 없음" 이 아니다', async (t) => {
  const control = { failSessionList: false };
  const { view, emitInstanceUpdate } = await mountSidebar(t, { control });
  const tree = () => hostsTree(view);
  assert.equal(hasRow(tree(), 'awb 리뷰'), true, '전제: 처음엔 목록이 보인다');

  // 서버 재시작 직후: 매니저 하트비트는 들어왔지만 SSE 가 아직 없어 목록 요청이 timeout 난다.
  control.failSessionList = true;
  await emitInstanceUpdate('registered');

  assert.equal(hasRow(tree(), 'awb 리뷰'), true, '실패한 재조회가 목록을 비우면 그 호스트 세션이 사라진 채 남는다');
  assert.equal(hasRow(tree(), 'codex 실험'), true);
});

test('⑭ 매니저가 다시 붙으면 — 호스트가 아직 목록에 없었어도 — 나타날 때 세션을 다시 묻는다', async (t) => {
  const hosts = [HOST];
  const sessionsByCli = { claude: [...DEFAULT_SESSIONS_BY_CLI.claude], codex: [...DEFAULT_SESSIONS_BY_CLI.codex] };
  const { view, emitInstanceUpdate } = await mountSidebar(t, { hosts, sessionsByCli });
  const tree = () => hostsTree(view);
  assert.equal(hasRow(tree(), 'awb 리뷰'), true, '전제: 처음엔 목록이 보인다');

  // 재시작으로 매니저가 빠진다 — 호스트 목록에서 사라진다.
  hosts.length = 0;
  await emitInstanceUpdate('removed');
  assert.equal(hasRow(tree(), HOST_ROW_TITLE), false, '전제: 빠진 호스트는 목록에 없다');

  // 그동안 장비에서 세션이 하나 생겼다. 매니저가 다시 붙는다 — 이벤트가 오는 순간 사이드바의 호스트
  // 목록은 아직 옛 것(호스트 없음)이다. 예전에는 여기서 조용히 건너뛰어 다시 묻지 않았다.
  sessionsByCli.claude = [
    session({ session_id: 's-after-reboot', cli: 'claude', cwd: AWB_CWD, title: '재시작 뒤 세션', updated_at: ago(0) }),
    ...sessionsByCli.claude,
  ];
  hosts.push(HOST);
  await emitInstanceUpdate('registered');

  assert.equal(hasRow(tree(), HOST_ROW_TITLE), true, '호스트가 돌아온다');
  assert.equal(hasRow(tree(), '재시작 뒤 세션'), true, '돌아온 호스트의 세션을 다시 물어 새 세션이 보여야 한다');
});

for (const [old, current, tone] of [['ready', 'busy', 'live'], ['busy', 'ready', 'queued']]) {
  test(`a slow ${old} list cannot rewind the ${current} dot, including after a failed refresh`, async (t) => {
    const control = {};
    const { view, emitSessionUpdate, emitInstanceUpdate } = await mountSidebar(t, {
      control, withSessionPage: true, entry: `/sessions/${MANAGER_ID}`,
      sessionsByCli: { claude: [session({ session_id: 's-race', title: 'Status race', live_status: old })], codex: [] },
    });
    let release;
    control.listGate = new Promise((resolve) => { release = resolve; });
    t.after(() => release());
    await emitInstanceUpdate('registered');
    await emitSessionUpdate({
      manager_id: MANAGER_ID, manager_name: HOST.name, cli: 'claude', session_id: 's-race',
      cwd: AWB_CWD, title: 'Status race', status: current, updated_at: ago(0),
    });
    const dotTone = () => rowByTitle(hostsTree(view), 'Status race')?.querySelector('[data-activity-tone]')?.getAttribute('data-activity-tone');
    assert.equal(dotTone(), tone, 'live update changes the actual rendered dot');
    release();
    await flush();
    assert.equal(dotTone(), tone, 'old list response cannot undo the live dot');
    assert.equal(view.container.querySelector('[data-session-status]')?.getAttribute('data-session-status'), current,
      'the host session list agrees with the sidebar after the same delayed read');
    control.listGate = null;
    control.failSessionList = true;
    await emitInstanceUpdate('registered');
    assert.equal(dotTone(), tone, 'the fallback cache includes the latest live status');
  });
}

test('ordinary heartbeats do not reload the host catalog or the selected host sessions', async (t) => {
  const control = { requests: [] };
  const { view, emitInstanceUpdate } = await mountSidebar(t, { control, withSessionPage: true, entry: `/sessions/${MANAGER_ID}` });
  const reads = () => control.requests.filter((path) => path.includes('/agent-sessions/'));
  const initial = reads().length;
  assert.ok(initial > 0);
  for (let i = 0; i < 12; i++) {
    await emitInstanceUpdate('updated', MANAGER_ID, {
      instance_id: HOST.instance_id, hostname: HOST.hostname, plugin_version: HOST.plugin_version,
      account_id: WS_ID, acp_session_clis: HOST.clis, last_seen_at: new Date(Date.now() + i * 30_000).toISOString(),
    });
  }
  assert.equal(reads().length, initial, 'a minute of presence must not become repeated full scans');
  assert.ok(hasRow(hostsTree(view), 'awb 리뷰'));
});

test('one slow CLI does not hold the other CLI session list behind its timeout', async (t) => {
  let finish;
  const gate = new Promise((resolve) => { finish = resolve; });
  const control = {
    respond: (path) => path.endsWith('/codex/sessions') ? gate.then(() => ({ ok: true, status: 200, json: async () => [] })) : undefined,
  };
  const { view } = await mountSidebar(t, { control, withSessionPage: true, entry: `/sessions/${MANAGER_ID}` });
  try {
    assert.ok(view.container.querySelector('main').textContent.includes('awb 리뷰'), 'Claude sessions are usable while Codex is still pending');
  } finally {
    finish();
    await flush();
  }
});

test('a capability change removes sessions for a CLI the host no longer offers', async (t) => {
  const hosts = [{ ...HOST }];
  const { view, emitInstanceUpdate } = await mountSidebar(t, { hosts, withSessionPage: true, entry: `/sessions/${MANAGER_ID}` });
  const page = view.container.querySelector('main');
  assert.ok(page.textContent.includes('codex 실험'));
  hosts[0] = { ...HOST, clis: ['claude'] };
  await emitInstanceUpdate('updated', MANAGER_ID, {
    instance_id: HOST.instance_id, hostname: HOST.hostname, plugin_version: HOST.plugin_version,
    account_id: WS_ID, acp_session_clis: ['claude'],
  });
  assert.ok(page.textContent.includes('awb 리뷰'));
  assert.ok(!page.textContent.includes('codex 실험'));
});
