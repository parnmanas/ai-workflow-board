import { ui } from './helpers/i18n.mjs';
// 사이드바 작업 공간 메뉴의 계층(Teams / Missions) 실렌더 회귀 테스트
// (티켓 03ca8b5b → board-less, docs/tickets.md → 작업 공간, docs/app-modes.md).
//
// 작업 공간이 생긴 뒤: Teams / Missions 는 '자동화·AI' 작업 공간 메뉴에, Tickets 는 '개발'
// 메뉴에 있다. 메뉴는 <section aria-labelledby="sidebar-workspace"> 하나이고 URL 이 고른다.
//
// 소스 정규식이나 모델 단위 테스트(work-navigation.test.mjs)만으로는 "실제로 그려지고
// 클릭하면 이동하는가"를 고정하지 못한다 — 목록은 훅이 fetch 로 가져오고, 접기/펼치기와
// active 표시는 렌더 시점에 결정되기 때문이다. 그래서 진짜 Sidebar 를 프로덕션과 같은
// provider 스택(Router > Toast > Auth > BoardStream > Notification) 위에 마운트한다.
//
// 여기서 고정하는 계약:
//   1. 자동화·AI 메뉴에 Teams / Missions 가 그 순서로, 단수 'Orchestration' 도 Boards 도
//      없이 보이고, Tickets(평평한 한 줄)는 개발 메뉴에 있다
//   2. Teams / Missions 아래 실제 팀/미션이 서브메뉴로 뜨고, 클릭하면 기존 상세 경로로 이동한다
//   3. Teams 화면에서 Missions 가 같이 active 로 보이지 않는다
//   4. 접기/펼치기가 두 계층 메뉴 모두에서 같게 동작한다
//   5. 목록이 비면 메뉴별 empty state 가 뜬다
//   6. 이름이 길면 잘려도 title 툴팁으로 전체 이름을 볼 수 있다
//   7. 축소(드로어/overlay) 사이드바에서도 같은 탐색이 가능하고 이동 후 드로어가 닫힌다
//   8. 페이지가 쏘는 목록 변경 이벤트로 서브메뉴가 갱신된다
//   9. 접어둔 그룹이라도 그 영역으로 이동해 오면 다시 펴진다
//  10. 서버가 보낸 미션 삭제 SSE 프레임으로 서브메뉴에서 그 항목이 사라진다
//  11. 예전 /teams 딥링크가 새 /teams 로 리다이렉트된다(딥링크 보존)
//
// 실행: node --import tsx --test --test-force-exit test/sidebar-work-hierarchy.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

import { setupDom, mount, click, React, act } from './helpers/jsdom.mjs';
import { installFakeEventSource } from './helpers/boardStream.mjs';
import { MemoryRouter, Routes, Route, useLocation, useNavigate } from 'react-router-dom';
import { AuthProvider } from '../src/contexts/AuthContext.tsx';
import { ToastProvider } from '../src/contexts/ToastContext.tsx';
import { BoardStreamProvider } from '../src/contexts/BoardStreamContext.tsx';
import { NotificationProvider } from '../src/contexts/NotificationContext.tsx';
import { ArtifactPanelProvider } from '../src/contexts/ArtifactPanelContext.tsx';
import Sidebar from '../src/components/Sidebar.tsx';
import { MISSIONS_CHANGED_EVENT, TEAMS_CHANGED_EVENT } from '../src/components/workNavigation.ts';
import { LegacyOrchestrationTeamsRedirect } from '../src/App.tsx';
import { popupPlacement } from '../src/components/common/NotificationSettingsPanel.tsx';

const h = React.createElement;

const WS_ID = 'ws-1';
const BASE = ``;

const DEFAULT_TEAMS = [
  { id: 't1', name: 'Platform squad' },
  { id: 't2', name: 'Ops squad' },
];
const DEFAULT_MISSIONS = [
  { id: 'm1', title: 'Ship the nav' },
  { id: 'm2', title: 'Backfill telemetry' },
];

function team(overrides) {
  return {
    account_id: WS_ID,
    is_global: false,
    owner_account_id: WS_ID,
    allowed_account_ids: [],
    description: '',
    orchestrator_agent_id: 'agent-1',
    orchestrator_name: 'Orchestrator',
    orchestrator_online: true,
    orchestrator_prompt: '',
    max_parallel_steps: 3,
    max_open_missions: 1,
    enabled: true,
    members: [],
    active_mission_count: 0,
    created_at: new Date(0).toISOString(),
    updated_at: new Date(0).toISOString(),
    ...overrides,
  };
}

function mission(overrides) {
  return {
    account_id: WS_ID,
    team_id: 't1',
    team_name: 'Platform squad',
    status: 'running',
    orchestrator_agent_id: 'agent-1',
    orchestrator_name: 'Orchestrator',
    plan_version: 1,
    counts: { total: 0, done: 0, failed: 0, inFlight: 0, pending: 0 },
    started_at: null,
    finished_at: null,
    created_at: new Date(0).toISOString(),
    updated_at: new Date(0).toISOString(),
    ...overrides,
  };
}

/** URL 로 라우팅하는 fetch 스텁. 목록 응답은 호출 시점의 state 를 읽어 갱신을 재현한다. */
function installFetchStub(state) {
  const previous = globalThis.fetch;
  const json = (body) => Promise.resolve({ ok: true, status: 200, json: async () => body });
  globalThis.fetch = (url) => {
    const path = String(url);
    if (path.includes('/teams')) return json(state.teams.map((t) => team(t)));
    if (path.includes('/orchestration/missions')) return json(state.missions.map((m) => mission(m)));
    if (path.includes('/auth/me')) {
      return json({
        id: 'u1',
        name: 'Tester',
        email: 't@example.com',
        role: 'member',
        status: 'active',
        permissions: [],
        accounts: [{ id: WS_ID, name: 'Account', slug: null, relations: [] }],
      });
    }
    if (path.includes('/tickets/unread-counts')) {
      return json({ total: state.ticketUnread || 0, perTicket: state.ticketUnread ? { tx: state.ticketUnread } : {} });
    }
    if (path.includes('/chat/unread-counts')) return json({ total: 0, perRoom: {} });
    if (path.includes('/mentions/unread')) return json({ count: 0, items: [] });
    return json({ count: 0, items: [] });
  };
  return () => {
    globalThis.fetch = previous;
  };
}

const probe = { pathname: null, search: null, navigate: null };

function LocationProbe() {
  const location = useLocation();
  probe.navigate = useNavigate();
  probe.pathname = location.pathname;
  probe.search = location.search;
  return null;
}

async function flush(times = 8) {
  for (let i = 0; i < times; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function mountSidebar(t, options = {}) {
  const {
    entry = `${BASE}/automation`,
    teams = DEFAULT_TEAMS,
    missions = DEFAULT_MISSIONS,
    ticketUnread = 0,
    overlay = false,
  } = options;

  const dom = setupDom({ width: overlay ? 600 : 1280 });
  // ToastProvider 는 마운트 즉시 알림음 <audio> 를 만든다 — jsdom 에는 Audio 가
  // 없으므로 최소 스텁을 심는다(사이드바 계약과 무관한 부수 의존).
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
  const { FakeEventSource, uninstall } = installFakeEventSource();
  globalThis.localStorage = dom.window.localStorage;
  localStorage.setItem('auth_token', 'test-token');
  const state = { teams, missions, ticketUnread };
  const restoreFetch = installFetchStub(state);
  const closed = { count: 0 };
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
                  overlay,
                  isOpen: overlay,
                  onClose: () => {
                    closed.count += 1;
                  },
                  accountId: WS_ID,
                  rooms: [],
                  roomsLoading: false,
                }),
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

  return { view, state, closed, FakeEventSource };
}

/**
 * 서버가 실제로 보내는 `orchestration_update` wire payload.
 *
 * 필드 구성은 producer 쪽 테스트
 * (apps/server/test/orchestration-mission-delete-sse.test.mjs)가 실제
 * event-registry map()+flatten()+JSON.stringify 를 통과시켜 고정한 것과 같다 —
 * 여기서 임의로 shape 를 지어내면 소비자만 통과하고 실제 배선은 깨진 채로 남는다.
 */
function orchestrationUpdateWire(overrides = {}) {
  return {
    event_type: 'orchestration_update',
    mission_id: 'm1',
    account_id: WS_ID,
    team_id: 't1',
    title: 'Ship the nav',
    status: 'completed',
    plan_version: 1,
    counts: { total: 0, done: 0, failed: 0, inFlight: 0, pending: 0 },
    last_event: null,
    deleted: false,
    timestamp: new Date(0).toISOString(),
    ...overrides,
  };
}

/** 지금 작업 공간 메뉴(<section aria-labelledby="sidebar-workspace">) 안의 요소만 본다. */
function workSection(view) {
  const section = view.container.querySelector('section[aria-labelledby="sidebar-workspace"]');
  assert.ok(section, '작업 공간 메뉴가 렌더되지 않았다');
  return section;
}

function buttonsIn(root) {
  return [...root.querySelectorAll('button')];
}

/**
 * 버튼의 사람이 읽는 라벨. 아이콘 span 은 aria-hidden 이라 스크린리더가 읽지 않으므로
 * 여기서도 제외한다(제외하지 않으면 'TPlatform squad' 처럼 아이콘이 섞인다).
 */
function labelOf(button) {
  const span = [...button.querySelectorAll('span')].find((s) => s.getAttribute('aria-hidden') !== 'true');
  return (span ? span.textContent : button.textContent).trim();
}

function findByText(root, text) {
  return buttonsIn(root).find((b) => labelOf(b) === text) || null;
}

function groupRow(view, label) {
  const button = findByText(workSection(view), label);
  assert.ok(button, `작업 공간 메뉴에 '${label}' 이 없다`);
  return button;
}

function subList(view, label) {
  const list = workSection(view).querySelector(`div[aria-label="${ui(label)} list"]`);
  return list;
}

function subItemLabels(view, label) {
  const list = subList(view, label);
  if (!list) return null;
  return buttonsIn(list)
    .map(labelOf)
    .filter((text) => !text.startsWith(ui("더보기")) && text !== ui('접기'));
}

test('① 자동화·AI 메뉴에 Teams / Missions 가 그 순서로 보이고 단수 표기도 Boards 도 없다', async (t) => {
  const { view } = await mountSidebar(t);
  const section = workSection(view);
  assert.equal(section.getAttribute('data-workspace'), 'automation');
  const labels = buttonsIn(section)
    .map(labelOf)
    .filter((text) => ['Tickets', 'Teams', 'Missions', 'Boards', 'Orchestration'].includes(text));

  assert.deepEqual(labels, ['Teams', 'Missions']);
  assert.equal(Boolean(subList(view, 'Boards')), false, 'Boards 서브메뉴는 없어졌다');
  assert.ok(!section.textContent.includes('Orchestration '), '단수 Orchestration 표기가 남아 있다');
  assert.doesNotMatch(section.textContent, /Orchestration(?!s)/);
});

test('①-b Tickets 는 개발 메뉴의 평평한 한 줄이고 Teams / Missions 는 거기 없다', async (t) => {
  const { view } = await mountSidebar(t, { entry: `${BASE}/tickets` });
  const section = workSection(view);
  assert.equal(section.getAttribute('data-workspace'), 'dev');
  const labels = buttonsIn(section)
    .map(labelOf)
    .filter((text) => ['Tickets', 'Teams', 'Missions', 'Boards', 'Orchestration'].includes(text));
  assert.deepEqual(labels, ['Tickets']);
  assert.equal(Boolean(subList(view, 'Teams')), false, 'Teams 서브메뉴는 개발 메뉴에 없다');
});

test('② 계층 메뉴 아래 실제 팀/미션이 서브메뉴로 뜬다', async (t) => {
  const { view } = await mountSidebar(t);

  assert.deepEqual(subItemLabels(view, 'Teams'), ['Platform squad', 'Ops squad']);
  assert.deepEqual(subItemLabels(view, 'Missions'), ['Ship the nav', 'Backfill telemetry']);
});

test('②-b Tickets 줄은 계정 전체 읽지 않은 티켓 코멘트 수를 배지로 보인다', async (t) => {
  const { view } = await mountSidebar(t, { ticketUnread: 4, entry: `${BASE}/tickets` });
  const row = groupRow(view, 'Tickets');
  assert.match(row.textContent, /4/);
  assert.ok(row.querySelector(`[aria-label="${ui('읽지 않은 티켓 코멘트 {0}건', {0: 4})}"]`), '배지 라벨에 건수가 실린다');
});

test('③ 서브 항목을 누르면 기존 상세 화면 경로로 이동한다', async (t) => {
  const { view } = await mountSidebar(t);

  click(findByText(subList(view, 'Missions'), 'Ship the nav'));
  assert.equal(probe.pathname, `${BASE}/missions/m1`);

  click(findByText(subList(view, 'Teams'), 'Ops squad'));
  assert.equal(probe.pathname, `${BASE}/teams`);
  assert.equal(probe.search, '?team=t2');
});

test('④ 묶음 줄은 누르면 접고 펴기만 하고, 목록 화면은 그 아래 첫 줄(모든 팀·모든 미션)이 연다', async (t) => {
  const { view } = await mountSidebar(t);
  const start = probe.pathname;

  click(groupRow(view, 'Teams'));
  assert.equal(probe.pathname, start, '묶음 줄은 이동하지 않는다');
  assert.equal(groupRow(view, 'Teams').getAttribute('aria-expanded'), 'false');
  click(groupRow(view, 'Teams'));
  assert.equal(groupRow(view, 'Teams').getAttribute('aria-expanded'), 'true');

  click(groupRow(view, 'All teams'));
  assert.equal(probe.pathname, `${BASE}/teams`);

  click(groupRow(view, 'All missions'));
  assert.equal(probe.pathname, `${BASE}/missions`);

  click(groupRow(view, 'Runs'));
  assert.equal(probe.pathname, `${BASE}/automation`);
});

test('⑤ Teams 화면에서 Missions 가 같이 active 로 보이지 않는다', async (t) => {
  const { view } = await mountSidebar(t, { entry: `${BASE}/teams?team=t1` });

  // 묶음 줄은 위치가 아니라 접기 토글이다 — 현재 위치는 그 아래 줄이 표시한다.
  assert.equal(groupRow(view, 'Teams').getAttribute('aria-current'), null);
  assert.equal(groupRow(view, 'All teams').getAttribute('aria-current'), null, '팀을 골랐으면 모든 팀 줄은 현재 위치가 아니다');
  assert.equal(groupRow(view, 'Missions').getAttribute('aria-current'), null);
  assert.equal(groupRow(view, 'All missions').getAttribute('aria-current'), null);
  assert.equal(groupRow(view, 'Runs').getAttribute('aria-current'), null);

  // 선택된 팀 서브 항목만 active.
  const teamButtons = buttonsIn(subList(view, 'Teams'));
  assert.deepEqual(
    teamButtons.map((b) => [labelOf(b), b.getAttribute('aria-current')]),
    [
      ['Platform squad', 'page'],
      ['Ops squad', null],
    ],
  );
});

test('⑥ 미션 상세 딥링크에서 Missions 와 해당 미션만 active 다', async (t) => {
  const { view } = await mountSidebar(t, { entry: `${BASE}/missions/m2` });

  assert.equal(groupRow(view, 'All missions').getAttribute('aria-current'), null);
  assert.equal(groupRow(view, 'Teams').getAttribute('aria-current'), null);
  assert.deepEqual(
    buttonsIn(subList(view, 'Missions')).map((b) => b.getAttribute('aria-current')),
    [null, 'page'],
  );
});

test('⑦ 접기/펼치기가 두 계층 메뉴 모두에서 같게 동작한다', async (t) => {
  const { view } = await mountSidebar(t);

  for (const label of ['Teams', 'Missions']) {
    const toggle = groupRow(view, label);
    assert.equal(toggle.getAttribute('aria-expanded'), 'true');
    assert.ok(subList(view, label), `${label} 서브메뉴가 처음부터 접혀 있다`);

    click(toggle);
    assert.equal(Boolean(subList(view, label)), false, `${label} 서브메뉴가 접히지 않았다`);
    assert.equal(groupRow(view, label).getAttribute('aria-expanded'), 'false');

    // 오른쪽 ▼/▶ 도 같은 토글이다(포인터용 거울 — 탭 순서에는 없다).
    const arrow = groupRow(view, label).nextElementSibling;
    assert.equal(arrow.getAttribute('aria-hidden'), 'true');
    click(arrow);
    assert.ok(subList(view, label), `${label} 서브메뉴가 다시 펼쳐지지 않았다`);
  }
});

test('⑧ 목록이 비면 메뉴별 empty state 가 뜬다', async (t) => {
  const { view } = await mountSidebar(t, { teams: [], missions: [] });

  assert.match(subList(view, 'Teams').textContent, /No teams yet/);
  assert.match(subList(view, 'Missions').textContent, /No missions yet/);
});

test('⑨ 이름이 길어도 전체 이름을 title 툴팁으로 볼 수 있다', async (t) => {
  const longName = 'Extremely long orchestration mission title that will certainly be truncated';
  const { view } = await mountSidebar(t, { missions: [{ id: 'm9', title: longName }] });

  const item = buttonsIn(subList(view, 'Missions'))[0];
  assert.equal(item.getAttribute('title'), longName);
  // 잘림 처리 자체도 유지돼야 한다 — 라벨 span 이 ellipsis 를 갖는다.
  const labelSpan = [...item.querySelectorAll('span')].find((sp) => sp.textContent.trim() === longName);
  assert.ok(labelSpan, '라벨 span 을 찾지 못했다');
  assert.equal(labelSpan.style.textOverflow, 'ellipsis');
  assert.equal(labelSpan.style.whiteSpace, 'nowrap');
});

test('⑩ 목록이 길면 더보기/접기로 점진 노출한다', async (t) => {
  const many = Array.from({ length: 9 }, (_, i) => ({ id: `m${i}`, title: `Mission ${i}` }));
  const { view } = await mountSidebar(t, { missions: many });

  assert.equal(subItemLabels(view, 'Missions').length, 5);
  const more = findByText(subList(view, 'Missions'), ui('더보기 ({0})', {0: 4}));
  assert.ok(more, '더보기 버튼이 없다');

  click(more);
  assert.equal(subItemLabels(view, 'Missions').length, 9);
  assert.ok(findByText(subList(view, 'Missions'), ui("접기")), '접기 버튼이 없다');
});

test('⑪ 축소(드로어) 사이드바에서도 같은 탐색이 되고 이동 후 드로어가 닫힌다', async (t) => {
  const { view, closed } = await mountSidebar(t, { overlay: true });

  assert.deepEqual(subItemLabels(view, 'Teams'), ['Platform squad', 'Ops squad']);

  click(findByText(subList(view, 'Teams'), 'Platform squad'));
  assert.equal(probe.pathname, `${BASE}/teams`);
  assert.equal(probe.search, '?team=t1');
  assert.equal(closed.count, 1, '드로어에서 이동했는데 onClose 가 호출되지 않았다');

  click(groupRow(view, 'Missions'));
  assert.equal(closed.count, 1, '접고 펴기는 드로어를 닫지 않는다');
  click(groupRow(view, 'Missions'));
  click(groupRow(view, 'All missions'));
  assert.equal(probe.pathname, `${BASE}/missions`);
  assert.equal(closed.count, 2);
});

test('⑫ 페이지가 쏘는 목록 변경 이벤트로 서브메뉴가 갱신된다', async (t) => {
  const { view, state } = await mountSidebar(t);

  state.teams = [...DEFAULT_TEAMS, { id: 't3', name: 'New squad' }];
  await act(async () => {
    window.dispatchEvent(new window.CustomEvent(TEAMS_CHANGED_EVENT));
  });
  await flush();
  assert.deepEqual(subItemLabels(view, 'Teams'), ['Platform squad', 'Ops squad', 'New squad']);

  state.missions = [...DEFAULT_MISSIONS, { id: 'm3', title: 'Fresh mission' }];
  await act(async () => {
    window.dispatchEvent(new window.CustomEvent(MISSIONS_CHANGED_EVENT));
  });
  await flush();
  assert.deepEqual(subItemLabels(view, 'Missions'), [
    'Ship the nav',
    'Backfill telemetry',
    'Fresh mission',
  ]);
});

test('⑬ 접어둔 그룹이라도 그 영역으로 이동하면 다시 펴져 현재 위치가 보인다', async (t) => {
  const { view } = await mountSidebar(t);

  // Missions 를 접어 둔다.
  click(groupRow(view, 'Missions'));
  assert.equal(Boolean(subList(view, 'Missions')), false, 'Missions 를 접었는데 서브메뉴가 남아 있다');

  // 그 상태에서 (다른 화면의 링크로) 미션 목록으로 이동하면 접힘이 풀려 활성 항목이 드러나야 한다.
  click(groupRow(view, 'Schedules'));
  assert.equal(probe.pathname, `${BASE}/schedules`);
  await act(async () => { probe.navigate(`${BASE}/missions`); });
  await flush();
  assert.equal(probe.pathname, `${BASE}/missions`);

  const reopened = subList(view, 'Missions');
  assert.ok(reopened, '이동해 왔는데도 Missions 가 접힌 채로 남았다');
  assert.deepEqual(subItemLabels(view, 'Missions'), ['Ship the nav', 'Backfill telemetry']);

  // 다른 그룹의 사용자 접힘은 그대로 유지된다.
  click(groupRow(view, 'Teams'));
  assert.equal(Boolean(subList(view, 'Teams')), false, 'Teams 를 접었는데 서브메뉴가 남아 있다');
  click(groupRow(view, 'Schedules'));
  assert.equal(Boolean(subList(view, 'Teams')), false, 'Teams 접힘이 임의로 풀렸다');
});

test('⑭ 미션이 외부에서 삭제되면 실제 SSE 경로를 타고 서브메뉴에서 사라진다', async (t) => {
  // 리뷰 라운드 1 차단 사항: 삭제는 REST 로만 일어나 페이지 커스텀 이벤트로는
  // 알 수 없었고, 사이드바에 유령 항목이 남아 클릭 시 사라진 상세로 갔다.
  // 여기서는 FakeEventSource → BoardStreamProvider → useWorkNavLists → Sidebar
  // 라는 프로덕션 SSE 경로를 그대로 태운다(훅을 직접 호출하지 않는다).
  const { view, state, FakeEventSource } = await mountSidebar(t);
  assert.deepEqual(subItemLabels(view, 'Missions'), ['Ship the nav', 'Backfill telemetry']);

  // 서버는 삭제된 행을 더 이상 돌려주지 않는다 — 재조회가 일어나도 결과가 같도록.
  state.missions = state.missions.filter((m) => m.id !== 'm1');

  const es = FakeEventSource.instances[0];
  assert.ok(es, 'BoardStreamProvider 가 EventSource 를 열지 않았다');
  await act(async () => {
    es.emit('orchestration_update', orchestrationUpdateWire({ mission_id: 'm1', deleted: true }));
  });
  await flush();

  assert.deepEqual(
    subItemLabels(view, 'Missions'),
    ['Backfill telemetry'],
    '삭제된 미션이 서브메뉴에 유령으로 남았다',
  );
});

test('⑮ 삭제가 아닌 상태 변화 프레임은 미션을 목록에서 지우지 않는다', async (t) => {
  // deleted 를 잘못 읽어 살아있는 미션까지 지우는 반대 방향 회귀를 막는다.
  const { view, FakeEventSource } = await mountSidebar(t);

  const es = FakeEventSource.instances[0];
  await act(async () => {
    es.emit(
      'orchestration_update',
      orchestrationUpdateWire({ mission_id: 'm1', status: 'running', deleted: false }),
    );
  });
  await flush();

  assert.deepEqual(subItemLabels(view, 'Missions'), ['Ship the nav', 'Backfill telemetry']);

  // 같은 리소스 id에 다른 실제 소유자를 주장하는 삭제 프레임은 무시한다.
  await act(async () => {
    es.emit(
      'orchestration_update',
      orchestrationUpdateWire({ mission_id: 'm1', account_id: 'other-ws', deleted: true }),
    );
  });
  await flush();

  assert.deepEqual(
    subItemLabels(view, 'Missions'),
    ['Ship the nav', 'Backfill telemetry'],
    '잘못된 리소스 소유자가 이 목록을 건드렸다',
  );
});

test('⑯ 예전 /orchestration/teams 딥링크는 새 /teams 로 리다이렉트된다', () => {
  // Teams 를 WORK 최상위로 승격하면서 정식 경로가 바뀌었다 — 북마크나 기존
  // 코멘트에 남은 예전 링크가 죽지 않아야 한다(App.tsx 에 등록된 실제 컴포넌트).
  const dom = setupDom({ width: 1280 });
  probe.pathname = null;
  try {
    const view = mount(
      h(
        MemoryRouter,
        { initialEntries: ['/orchestration/teams'] },
        h(
          Routes,
          null,
          h(Route, {
            path: '/orchestration/teams',
            element: h(LegacyOrchestrationTeamsRedirect),
          }),
          h(Route, { path: '/teams', element: h(LocationProbe) }),
        ),
      ),
    );
    assert.equal(probe.pathname, '/teams');
    view.unmount();
  } finally {
    dom.cleanup();
  }
});


test('missions owned by another accessible account stay live in the global sidebar', async (t) => {
  const { view, FakeEventSource } = await mountSidebar(t, {
    missions: [{ id: 'm1', title: 'Organization task', account_id: 'organization' }],
  });
  await act(async () => {
    FakeEventSource.instances[0].emit('orchestration_update', orchestrationUpdateWire({
      mission_id: 'm1', account_id: 'organization', title: 'Organization result', status: 'completed',
    }));
  });
  await flush();
  assert.deepEqual(subItemLabels(view, 'Missions'), ['Organization result']);
  await act(async () => {
    FakeEventSource.instances[0].emit('orchestration_update', orchestrationUpdateWire({
      mission_id: 'm1', account_id: 'organization', deleted: true,
    }));
  });
  await flush();
  assert.deepEqual(subItemLabels(view, 'Missions'), []);
});

// 2026-10-17: 모바일 드로어 머리에 종이 두 개 나란히 있었다. 작업 공간 이후(docs/app-modes.md) 알림 · 소리 ·
// Artifact · 계정은 모든 화면의 고정 머리줄(shell/AppHeader)에 한 번만 있고, 사이드바는 메뉴만 갖는다.
function sidebarButtons(view) {
  const aside = view.container.querySelector('[data-testid="app-sidebar"]');
  return [...aside.querySelectorAll('button')].map((b) => ({
    label: b.getAttribute('aria-label') || '',
    glyph: (b.textContent || '').trim(),
  }));
}

test('데스크톱 사이드바에는 종 · 소리 끄기 · Artifact 버튼이 없다 — 고정 머리줄에 한 번만 있다', async (t) => {
  const desktop = await mountSidebar(t);
  const buttons = sidebarButtons(desktop.view);
  assert.equal(buttons.some((b) => b.label === 'Notification settings'), false, JSON.stringify(buttons));
  assert.equal(buttons.some((b) => /notification sound/.test(b.label)), false, JSON.stringify(buttons));
  assert.equal(buttons.some((b) => /Artifact/.test(b.label)), false, JSON.stringify(buttons));
});

test('드로어 머리는 지금 작업 공간과 닫기 버튼(44px)만 갖는다', async (t) => {
  const drawer = await mountSidebar(t, { overlay: true });
  const aside = drawer.view.container.querySelector('[data-testid="app-sidebar"]');
  const header = aside.firstElementChild;
  assert.match(header.textContent, new RegExp(ui('Automation & AI').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const buttons = [...header.querySelectorAll('button')];
  assert.deepEqual(buttons.map((b) => b.getAttribute('aria-label')), [ui('Close navigation')]);
  assert.equal(buttons[0].style.width, '44px');
  assert.equal(buttons[0].style.height, '44px');
  click(buttons[0]);
  assert.equal(drawer.closed.count, 1);
});

test('알림 설정 팝업은 화면 안에 놓인다 — 오른쪽 정렬을 하되 넘치면 안쪽으로 민다', () => {
  // 드로어(260px) 가운데의 종: 오른쪽 정렬이면 x=-112 에서 시작했다.
  const drawer = popupPlacement({ left: 120, right: 148, bottom: 50 }, { width: 390, height: 844 });
  assert.equal(120 + drawer.left, 8, '왼쪽 여백 8px 에서 시작');
  assert.equal(drawer.width, 260);
  // 화면 오른쪽 끝의 종: 오른쪽 정렬 그대로.
  const right = popupPlacement({ left: 1380, right: 1410, bottom: 40 }, { width: 1440, height: 900 });
  assert.equal(1380 + right.left + right.width, 1410);
  // 아주 좁은 화면: 폭을 줄여서라도 양쪽 여백을 지킨다.
  const narrow = popupPlacement({ left: 200, right: 228, bottom: 40 }, { width: 240, height: 500 });
  assert.equal(narrow.width, 224);
  assert.equal(200 + narrow.left, 8);
  // 낮은 화면(가로 폰): 남은 높이만큼만, 나머지는 스크롤.
  assert.equal(popupPlacement({ left: 0, right: 30, bottom: 50 }, { width: 667, height: 375 }).maxHeight, 375 - 50 - 6 - 8);
});
