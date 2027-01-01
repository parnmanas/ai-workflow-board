import { ui, uiPattern } from './helpers/i18n.mjs';
// Agent Session 의 상호작용 UI — jsdom 실렌더 단언.
//   1. 컴포저: `/` 를 치면 어댑터가 준 slash command 목록이 뜨고, Enter/Tab 은 전송이 아니라 선택이다.
//      이름 뒤에 인자를 치면 팝업이 닫히고 Enter 가 그대로 전송한다. Esc 는 팝업만 닫는다.
//   2. 트랜스크립트: 에이전트의 질문(ACP elicitation 폼)이 schema 대로 그려지고, 필수 필드를 채워야
//      Submit 이 열리며, 답이 요청 schema 의 타입으로 onAnswerElicitation 에 전달된다. Decline 도 된다.
// 실행: node --import tsx --test apps/client/test/session-interactive-ui.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { setupDom, mount, click, keydown, typeInto, run, React, act, assertFocused } from './helpers/jsdom.mjs';
import SessionComposer from '../src/components/sessions/SessionComposer.tsx';
import { MentionTextarea } from '../src/components/common/MentionTextarea.tsx';
import SessionTranscript from '../src/components/sessions/SessionTranscript.tsx';
import { buildTranscript } from '../src/components/sessions/sessionTranscript.logic.ts';
import { codexAsyncQuestion } from '../../agent-manager/src/lib/clis/codex/async-questions.ts';
import { MemoryRouter } from 'react-router-dom';
import { AuthProvider } from '../src/contexts/AuthContext.tsx';
import { BoardStreamProvider } from '../src/contexts/BoardStreamContext.tsx';
import { installFakeEventSource } from './helpers/boardStream.mjs';
import { SessionView } from '../src/components/sessions/SessionsPage.tsx';
import { api } from '../src/api.ts';

const h = React.createElement;
// The composer keeps attach / camera / workspace files / slash commands behind one "+" menu.
const addMenu = () => document.querySelector('button[aria-label="Add to prompt"]');
const menuItem = (label) => [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].find((b) => b.textContent.includes(label));
function openAddMenu() { if (addMenu().getAttribute('aria-expanded') !== 'true') click(addMenu()); }

for (const timing of ['ready history', 'choose after turn end', 'choose before turn end']) {
  test(`session page keeps an unanswered async question usable: ${timing}`, async (t) => {
    const dom = setupDom();
    const previousStorage = globalThis.localStorage;
    globalThis.localStorage = window.localStorage;
    localStorage.setItem('auth_token', 'question-test');
    const { FakeEventSource, uninstall } = installFakeEventSource();
    const settle = async () => {
      for (let i = 0; i < 5; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    };
    const stamp = Date.now();
    const live = { manager_id: 'host', manager_name: 'Host', cli: 'codex', session_id: 'question-session',
      cwd: '/repo', title: 'Question session', status: timing === 'ready history' ? 'ready' : 'busy',
      config_options: [], available_modes: [], available_commands: [], current_mode: null,
      updated_at: new Date(stamp).toISOString() };
    const question = codexAsyncQuestion({ type: 'event_msg', payload: { type: 'item_completed', item: {
      type: 'AgentMessage', id: 'call-question', delivery: 'async', questions: [{ title: '요약 방식?', options: ['짧게', '자세히'] }],
    } } });
    const event = { id: 'question', seq: 1, turn_id: 'asking-turn', type: 'elicitation_request', created_at: live.updated_at,
      payload: { elicitation_id: question.id, tool_call_id: question.toolCallId, async: true, mode: 'form', message: question.message, schema: question.schema } };
    t.mock.method(api, 'getMe', async () => ({ id: 'u', status: 'active', role: 'admin', resolved_permissions: [], accounts: [{ id: 'account', name: 'Account' }] }));
    t.mock.method(api, 'getVoiceConfig', async () => null);
    t.mock.method(api, 'listSessionProposals', async () => ({ proposals: [] }));
    t.mock.method(api, 'getHostSessionUsageLimits', async () => ({ events: [] }));
    t.mock.method(api, 'getHostSession', async () => ({ session: live, live, events: [event] }));
    let resolveAnswer;
    const answer = t.mock.method(api, 'answerHostSessionElicitation', () => new Promise(resolve => { resolveAnswer = resolve; }));
    const view = mount(h(MemoryRouter, null, h(AuthProvider, null, h(BoardStreamProvider, null,
      h(SessionView, { accountId: 'account', managerId: 'host', cli: 'codex', sessionId: live.session_id, host: null, onNew() {} })))));
    t.after(() => { view.unmount(); uninstall(); dom.cleanup(); globalThis.localStorage = previousStorage; });
    await settle();
    const card = view.container.querySelector('[data-block="elicitation"]');
    const select = card.querySelector('select');
    const submit = card.querySelector('button[type="submit"]');
    const choose = () => {
      assert.equal(select.disabled, false, 'a live ready session must allow choosing an answer');
      change(select, '짧게');
      assert.equal(submit.disabled, false);
    };
    if (timing === 'choose before turn end') choose();
    if (timing !== 'ready history') {
      act(() => FakeEventSource.instances.at(-1).emit('agent_session_update', { session: { ...live, status: 'ready', updated_at: new Date(stamp + 1000).toISOString() } }));
      await settle();
    }
    if (timing !== 'choose before turn end') choose();
    assert.equal(select.disabled, false, 'finishing a turn does not disconnect the session');
    assert.equal(select.value, '짧게', 'a state update must preserve an answer already selected');
    assert.equal(submit.disabled, false);
    click(submit);
    assert.equal(answer.mock.callCount(), 1);
    assert.deepEqual(answer.mock.calls[0].arguments, ['host', 'codex', live.session_id, question.id, 'accept', { q_1: '짧게' }]);
    assert.equal(select.disabled, true, 'lock only while the answer request is in flight');
    assert.equal(submit.disabled, true);
    click(submit);
    assert.equal(answer.mock.callCount(), 1, 'double-clicking cannot send the answer twice');
    await act(async () => resolveAnswer({ ...live, status: 'busy', updated_at: new Date(stamp + 2000).toISOString() }));
    act(() => FakeEventSource.instances.at(-1).emit('agent_session_event', {
      manager_id: 'host', cli: 'codex', session_id: live.session_id,
      event: { ...event, id: 'decision', seq: 2, type: 'elicitation_decision', payload: { elicitation_id: question.id, action: 'accept', content: { q_1: '짧게' }, decided_by: 'user' } },
    }));
    await settle();
    assert.equal(view.container.querySelectorAll('[data-block="elicitation"]').length, 1);
    assert.equal(Boolean(card.querySelector('form')), false, 'the decision replaces the form with the submitted answer');
    assert.match(card.textContent, /짧게/);
  });
}

// 로그인은 프로세스의 env 라, 로그인 없이 뜬 세션은 다시 시작해야 받는다 — 까닭과 그 버튼을 함께 보인다.
for (const talked of [true, false]) test(`a session that started without its logins says why and offers the way to get them (${talked ? 'after a conversation' : 'nothing said yet'})`, async (t) => {
  const dom = setupDom();
  const previousStorage = globalThis.localStorage;
  globalThis.localStorage = window.localStorage;
  localStorage.setItem('auth_token', 'logins-test');
  const { FakeEventSource, uninstall } = installFakeEventSource();
  const settle = async () => {
    for (let i = 0; i < 5; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  };
  const stamp = Date.now();
  let live = { manager_id: 'host', manager_name: 'Host', cli: 'claude', session_id: 'logins-session', cwd: '/repo', title: 'Logins',
    status: 'ready', config_options: [], available_modes: [], available_commands: [], current_mode: null, logins_missing: 'HTTP 503, 3 tries',
    updated_at: new Date(stamp).toISOString() };
  t.mock.method(api, 'getMe', async () => ({ id: 'u', status: 'active', role: 'admin', resolved_permissions: [], accounts: [{ id: 'account', name: 'Account' }] }));
  t.mock.method(api, 'getVoiceConfig', async () => null);
  t.mock.method(api, 'listSessionProposals', async () => ({ proposals: [] }));
  t.mock.method(api, 'getHostSessionUsageLimits', async () => ({ events: [] }));
  const said = { id: 'said', seq: 1, turn_id: 't', type: 'user_prompt', payload: { text: 'Hello' }, created_at: live.updated_at };
  const opened = { id: 'opened', seq: 0, type: 'system', payload: { text: 'Session opened.' }, created_at: live.updated_at };
  t.mock.method(api, 'getHostSession', async () => ({ session: live, live, events: talked ? [opened, said] : [opened] }));
  const calls = [];
  t.mock.method(api, 'restartHostSession', async () => { calls.push('restart'); return { ...live, status: 'starting' }; });
  t.mock.method(api, 'newHostConversation', async (...args) => { calls.push(['new', ...args]); return { ...live, session_id: 'opened-again' }; });
  t.mock.method(api, 'closeHostSession', async (...args) => { calls.push(['close', ...args]); return live; });
  const view = mount(h(MemoryRouter, null, h(AuthProvider, null, h(BoardStreamProvider, null,
    h(SessionView, { accountId: 'account', managerId: 'host', cli: 'claude', sessionId: live.session_id, host: null, onNew() {} })))));
  t.after(() => { view.unmount(); uninstall(); dom.cleanup(); globalThis.localStorage = previousStorage; });
  const update = async (patch) => {
    live = { ...live, ...patch, updated_at: new Date(new Date(live.updated_at).getTime() + 1000).toISOString() };
    act(() => FakeEventSource.instances.at(-1).emit('agent_session_update', { session: live }));
    await settle();
  };
  const banner = () => view.container.querySelector('[data-logins-missing]');
  await settle();
  assert.match(banner().textContent, /HTTP 503, 3 tries/);
  const restart = banner().querySelector('button');
  // 대화가 없던 세션은 기록이 없어 CLI 가 다시 열지 못한다 — 재시작이 아니라 같은 폴더에 새로 연다.
  assert.equal(restart.textContent, ui(talked ? 'Restart' : 'Open again'));
  assert.equal(restart.disabled, false);
  await update({ status: 'busy' });
  assert.equal(banner().querySelector('button').disabled, true, 'a restart would cut the turn that runs');
  await update({ status: 'idle' });
  assert.equal(Boolean(banner()), false, 'no process, nothing to warn about: the next one asks for the logins again');
  await update({ status: 'ready' });
  // The fake stream needs Node's Event, the page's own window event needs jsdom's.
  const streamEvent = globalThis.Event;
  globalThis.Event = window.Event;
  click(banner().querySelector('button'));
  await settle();
  globalThis.Event = streamEvent;
  assert.deepEqual(calls, talked ? ['restart'] : [['new', 'host', 'claude', 'logins-session', 'Logins'], ['close', 'host', 'claude', 'logins-session']]);
  await update({ status: 'ready', logins_missing: null });
  assert.equal(Boolean(banner()), false);
});

// 멈추면 매니저가 열린 카드를 닫는다 — 화면은 누가 닫았는지 말하고 버튼을 치운다.
test('a request closed by Stop or taken back by the agent is shown as cancelled, not as waiting or denied', () => {
  const dom = setupDom();
  const event = (id, type, payload) => ({ id, seq: Number(id), turn_id: 't', type, payload, created_at: '2026-09-17T00:00:00.000Z' });
  const ask = (id) => event(String(id), 'permission_request', { request_id: `p${id}`, tool_call_id: `c${id}`, title: 'Run', options: [{ option_id: 'a', name: 'Allow', kind: 'allow_once' }] });
  const blocks = buildTranscript([
    ask(1), event('2', 'permission_decision', { request_id: 'p1', outcome: 'cancelled', decided_by: 'stop' }),
    ask(3), event('4', 'permission_decision', { request_id: 'p3', outcome: 'cancelled', decided_by: 'agent' }),
    event('5', 'elicitation_request', { elicitation_id: 'e1', mode: 'form', message: 'Where?', schema: { type: 'object', properties: { env: { type: 'string' } } } }),
    event('6', 'elicitation_decision', { elicitation_id: 'e1', action: 'cancel', content: null, decided_by: 'stop' }),
  ]);
  const view = mount(h(MemoryRouter, null, h(SessionTranscript, { blocks, decidingRequestId: null, permissionsEnabled: true, onDecidePermission() {}, onAnswerElicitation() {} })));
  try {
    const text = view.container.textContent;
    assert.equal(text.split(`${ui('Cancelled')} · ${ui('turn stopped')}`).length - 1, 2, text);
    assert.ok(text.includes(`${ui('Cancelled')} · ${ui('by the agent')}`), text);
    assert.equal(text.includes(ui('Denied')), false);
    assert.equal(view.container.querySelectorAll('button[type="submit"], form').length, 0);
    assert.equal([...view.container.querySelectorAll('button')].some((button) => button.textContent.includes('Allow')), false);
  } finally {
    view.unmount();
    dom.cleanup();
  }
});

test('Cancel and Send stay adjacent; Cancel stops a running turn without clearing the draft', async () => {
  const dom = setupDom({ width: 390 });
  let cancelled = 0;
  const sent = [];
  const props = { disabled: false, busy: false, placeholder: 'Prompt…', commands: [], onSend: prompt => sent.push(prompt), onCancel: () => { cancelled++; } };
  const view = mount(h(SessionComposer, props));
  try {
    const actions = () => [...view.container.querySelectorAll('.awb-composer-actions button')];
    assert.deepEqual(actions().map(button => button.textContent.trim()), ['Cancel', 'Send']);
    assert.equal(actions()[0].disabled, true);
    typeInto(view.container.querySelector('textarea'), 'Keep this draft');
    view.rerender(h(SessionComposer, { ...props, busy: true }));
    assert.equal(actions()[0].disabled, false);
    click(actions()[0]);
    assert.equal(cancelled, 1);
    assert.equal(view.container.querySelector('textarea').value, 'Keep this draft');
    await act(async () => actions()[1].click());
    assert.equal(sent[0].text, 'Keep this draft');
  } finally { view.unmount(); dom.cleanup(); }
});

function change(element, value) {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')?.set;
    assert.ok(setter, 'change: 네이티브 value setter 를 찾지 못했습니다.');
    setter.call(element, value);
    element.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
}

const commands = [
  { name: 'review', description: 'Review the working tree', input_hint: 'optional focus' },
  { name: 'compact', description: 'Compact the context' },
  { name: 'review-branch', description: 'Review a branch' },
];

for (const device of [{ name: 'phone', width: 390 }, { name: 'landscape/tablet', width: 1024, coarse: true }]) {
  test(`${device.name}: Enter leaves session and chat drafts intact for native newline insertion`, async () => {
    const dom = setupDom({ width: device.width });
    if (device.coarse) {
      const matchMedia = window.matchMedia;
      window.matchMedia = (query) => ({ ...matchMedia(query), matches: query.includes('(pointer: coarse)') });
    }
    try {
      const sent = [];
      const view = mount(h(SessionComposer, {
        disabled: false, busy: false, placeholder: 'Prompt…', commands,
        onSend: (prompt) => sent.push(prompt), onCancel() {},
      }));
      const textarea = document.querySelector('textarea');
      assert.equal(textarea.getAttribute('enterkeyhint'), 'enter');
      for (const draft of ['first line', '/co', '/compact']) {
        typeInto(textarea, draft);
        const event = new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
        act(() => textarea.dispatchEvent(event));
        assert.equal(event.defaultPrevented, false, 'browser must be allowed to insert a newline, including with slash suggestions');
        assert.equal(textarea.value, draft, 'Enter must not pick a suggestion or clear the draft');
        assert.equal(sent.length, 0);
      }
      // jsdom does not perform the native textarea edit; simulate that input separately.
      typeInto(textarea, 'first line\nsecond line');
      click(document.querySelector('button.awb-composer-send'));
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      assert.deepEqual(sent, [{ text: 'first line\nsecond line', images: [] }]);
      view.unmount();

      let submitted = 0;
      function ChatDraft() {
        const [value, setValue] = React.useState('');
        return h(MentionTextarea, {
          value, onChange: setValue, onSubmit: () => submitted++,
          candidates: [{ type: 'user', id: 'alice', name: 'Alice' }],
        });
      }
      const chat = mount(h(ChatDraft));
      const message = document.querySelector('textarea');
      assert.equal(message.getAttribute('enterkeyhint'), 'enter');
      for (const draft of ['hello', '@Al']) {
        typeInto(message, draft);
        const event = new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
        act(() => message.dispatchEvent(event));
        assert.equal(event.defaultPrevented, false);
        assert.equal(message.value, draft);
        assert.equal(submitted, 0);
      }
      chat.unmount();
    } finally { dom.cleanup(); }
  });
}

test('composer: slash popup lists matching commands; Enter picks instead of sending; arguments close it; Esc dismisses', async () => {
  const dom = setupDom();
  try {
    const sent = [];
    const view = mount(h(SessionComposer, { disabled: false, busy: false, placeholder: 'Prompt…', commands, onSend: (t) => { sent.push(t); }, onCancel() {} }));
    const textarea = document.querySelector('textarea[aria-label="Prompt"]');
    assert.ok(textarea);
    assert.equal(Boolean(document.querySelector('[role="listbox"]')), false, 'no popup before typing');

    typeInto(textarea, '/re');
    const items = () => [...document.querySelectorAll('[role="option"]')].map((el) => el.getAttribute('data-command'));
    assert.deepEqual(items(), ['review', 'review-branch'], 'prefix-filtered popup');
    assert.equal(String(document.querySelector('[role="option"][aria-selected="true"]')?.getAttribute('data-command')), 'review', 'first match is selected');

    keydown('ArrowDown', { target: textarea });
    assert.equal(String(document.querySelector('[role="option"][aria-selected="true"]')?.getAttribute('data-command')), 'review-branch', 'ArrowDown moves the selection');
    keydown('ArrowUp', { target: textarea });
    keydown('Enter', { target: textarea });
    assert.equal(sent.length, 0, 'Enter with the popup open does not send');
    assert.equal(textarea.value, '/review ', 'the command is filled in with a trailing space for its argument');
    assert.equal(Boolean(document.querySelector('[role="listbox"]')), false, 'popup closes after picking');

    typeInto(textarea, '/review focus on auth');
    assert.equal(Boolean(document.querySelector('[role="listbox"]')), false, 'typing arguments keeps the popup closed');
    keydown('Enter', { target: textarea });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    assert.deepEqual(sent, [{ text: '/review focus on auth', images: [] }], 'Enter now sends the slash command verbatim');

    typeInto(textarea, '/co');
    assert.deepEqual(items(), ['compact']);
    keydown('Escape', { target: textarea });
    assert.equal(Boolean(document.querySelector('[role="listbox"]')), false, 'Esc closes the popup');
    assert.equal(textarea.value, '/co', 'text is untouched');
    keydown('Tab', { target: textarea });
    assert.equal(textarea.value, '/co', 'after Esc the popup stays closed for the same text');
    view.unmount();
  } finally {
    dom.cleanup();
  }
});

test('composer without commands never shows a popup and Enter sends', async () => {
  const dom = setupDom();
  try {
    const sent = [];
    const view = mount(h(SessionComposer, { disabled: false, busy: false, placeholder: 'Prompt…', commands: [], onSend: (t) => { sent.push(t); }, onCancel() {} }));
    const textarea = document.querySelector('textarea[aria-label="Prompt"]');
    typeInto(textarea, '/status');
    assert.equal(Boolean(document.querySelector('[role="listbox"]')), false, 'no popup without commands');
    keydown('Enter', { target: textarea });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    assert.deepEqual(sent, [{ text: '/status', images: [] }]);
    view.unmount();
  } finally {
    dom.cleanup();
  }
});

// 새로고침·서버 재시작으로 컴포저가 다시 떠도 쓰던 글이 돌아온다(sessionDraft.ts). 보내면 지워진다.
test('composer: unsent text survives a remount per session and is cleared once sent', async () => {
  const dom = setupDom();
  const previousStorage = globalThis.localStorage;
  globalThis.localStorage = window.localStorage;
  try {
    const sent = [];
    const props = (draftKey) => ({ disabled: false, busy: false, placeholder: 'Prompt…', commands: [], onSend: (t) => { sent.push(t); }, onCancel() {}, draftKey });
    const textarea = () => document.querySelector('textarea[aria-label="Prompt"]');

    let view = mount(h(SessionComposer, props('acct/host/codex/s1')));
    typeInto(textarea(), '쓰다 만 프롬프트');
    view.unmount(); // 페이지를 떠날 때 기다리지 않고 남긴다
    view = mount(h(SessionComposer, props('acct/host/codex/s1')));
    assert.equal(textarea().value, '쓰다 만 프롬프트', 'restored after the composer came back');
    view.unmount();

    view = mount(h(SessionComposer, props('acct/host/codex/s2')));
    assert.equal(textarea().value, '', 'another session has its own draft');
    view.unmount();

    view = mount(h(SessionComposer, props('acct/host/codex/s1')));
    keydown('Enter', { target: textarea() });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    assert.deepEqual(sent, [{ text: '쓰다 만 프롬프트', images: [] }]);
    view.unmount();
    view = mount(h(SessionComposer, props('acct/host/codex/s1')));
    assert.equal(textarea().value, '', 'a sent prompt does not come back');
    view.unmount();

    // 입력이 멈추면 화면을 떠나지 않아도 잠시 뒤 저장된다.
    view = mount(h(SessionComposer, props('acct/host/codex/s3')));
    typeInto(textarea(), 'debounced');
    await act(async () => { await new Promise((r) => setTimeout(r, 700)); });
    assert.match(window.localStorage.getItem('awb.sessionDraft:acct/host/codex/s3') ?? '', /"text":"debounced"/);
    view.unmount();
  } finally {
    window.localStorage.clear();
    globalThis.localStorage = previousStorage;
    dom.cleanup();
  }
});

test('composer: busy Enter sends straight away — the manager hands it to the running turn, nothing is held on screen', async () => {
  const dom = setupDom();
  try {
    const sent = [];
    const view = mount(h(SessionComposer, {
      disabled: false, busy: true, placeholder: 'Prompt…', commands: [],
      onSend: (t) => { sent.push(t); },
      onCancel() {},
    }));
    const textarea = document.querySelector('textarea[aria-label="Prompt"]');
    assert.equal(textarea.disabled, false, 'typing is not blocked while busy');
    const send = document.querySelector('button.awb-composer-send');
    assert.equal(send.textContent, 'Send', 'busy: the button still sends — there is no Queue mode');

    typeInto(textarea, 'first question');
    keydown('Enter', { target: textarea });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    assert.deepEqual(sent, [{ text: 'first question', images: [] }], 'busy: Enter sends immediately');
    assert.equal(textarea.value, '', 'the composer clears once sent');

    typeInto(textarea, 'second question');
    keydown('Enter', { target: textarea });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    assert.deepEqual(sent, [{ text: 'first question', images: [] }, { text: 'second question', images: [] }], 'a second message also goes out right away');
    assert.equal(Boolean(document.querySelector('[aria-label="Queued prompts"]')), false, 'no on-screen queue');

    // 턴이 끝나도(busy → false) 다시 보내지 않는다 — 화면에는 붙잡아 둔 것이 없다.
    act(() => { view.rerender(h(SessionComposer, {
      disabled: false, busy: false, placeholder: 'Prompt…', commands: [],
      onSend: (t) => { sent.push(t); },
      onCancel() {},
    })); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    assert.equal(sent.length, 2, 'the busy→idle edge does not flush anything');
    view.unmount();
  } finally {
    dom.cleanup();
  }
});

test('composer: attach button takes images; text-empty image-only prompt still sends', async () => {
  const dom = setupDom();
  // jsdom 의 File 은 Node Blob 이 아니라 URL.createObjectURL 이 던진다 — 썸네일용으로만 스텁한다.
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  URL.createObjectURL = () => `blob:mock-${Math.random().toString(16).slice(2)}`;
  URL.revokeObjectURL = () => {};
  try {
    const sent = [];
    const view = mount(h(SessionComposer, { disabled: false, busy: false, placeholder: 'Prompt…', commands: [], onSend: (p) => { sent.push(p); }, onCancel() {} }));
    openAddMenu();
    assert.ok(menuItem('Attach images'), 'the + menu offers image attachments');
    keydown('Escape', { target: document.activeElement });
    const input = document.querySelector('input[aria-label="Attach images"]');
    assert.ok(input);
    assert.match(input.getAttribute('accept') || '', /image\/png/);
    assert.match(input.getAttribute('accept') || '', /^(?!.*svg).*$/, 'SVG 는 받지 않는다');

    const sendBtn0 = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Send');
    assert.equal(sendBtn0.disabled, true, '빈 텍스트 + 첨부 없음에는 전송이 막힌다');

    // PNG 선택 흉내 — input.files 는 읽기전용이라 defineProperty 로 꽂는다.
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    const file = new window.File([pngBytes], 'shot.png', { type: 'image/png' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new window.Event('change', { bubbles: true }));
    const started = Date.now();
    const sendBtnNow = () => [...document.querySelectorAll('button')].find((b) => b.textContent === 'Send');
    // Files stay binary all the way to fetch.
    while (!document.querySelector('[aria-label="Attached images"] img') || sendBtnNow().disabled) {
      if (Date.now() - started > 5000) throw new Error('attachment never became sendable');
      await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    }
    // 보내기 전에 썸네일을 누르면 같은 라이트박스로 크게 본다.
    const thumbSrc = document.querySelector('[aria-label="Attached images"] img').getAttribute('src');
    click(document.querySelector('button[aria-label="Preview image shot.png"]'));
    const lightbox = document.querySelector('[data-testid="media-lightbox"]');
    assert.ok(lightbox, '첨부 썸네일이 라이트박스를 연다');
    assert.equal(lightbox.querySelector('[data-testid="zoom-stage"] img').getAttribute('src'), thumbSrc);
    click([...lightbox.querySelectorAll('button')].find((b) => /Close/.test(b.textContent)));
    assert.equal(Boolean(document.querySelector('[data-testid="media-lightbox"]')), false);

    const sendBtn = sendBtnNow();
    assert.equal(sendBtn.disabled, false, '그림만 있어도 전송이 열린다');
    click(sendBtn);
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].text, '');
    assert.equal(sent[0].images.length, 1);
    assert.equal(sent[0].images[0].file, file);
    assert.equal(sent[0].images[0].base64, undefined);
    assert.equal(Boolean(document.querySelector('[aria-label="Attached images"]')), false, '전송되면 스트립이 비워진다');
    view.unmount();
  } finally {
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
    dom.cleanup();
  }
});

test('composer: 100 MiB is shared across selections and paste, freeing space on removal', t => {
  const dom = setupDom();
  t.after(() => dom.cleanup());
  t.mock.method(URL, 'createObjectURL', file => 'blob:' + file.name);
  t.mock.method(URL, 'revokeObjectURL', () => {});
  const view = mount(h(SessionComposer, { disabled: false, busy: false, commands: [], onSend() {}, onCancel() {} }));
  const input = document.querySelector('input[aria-label="Attach images"]');
  const file = (name, size) => ({ name, size, type: 'image/jpeg' });
  function pick(...files) {
    Object.defineProperty(input, 'files', { value: files, configurable: true });
    act(() => { input.dispatchEvent(new window.Event('change', { bubbles: true })); });
  }
  const mb = 1024 * 1024;
  pick(file('big', 80 * mb));
  pick(file('fits', 20 * mb), file('over', 1));
  const count = () => document.querySelectorAll('[aria-label="Attached images"] img').length;
  assert.equal(count(), 2);
  assert.match(document.body.textContent, /100 MB.*over/);
  click(document.querySelector('[aria-label="Remove image fits"]'));
  const paste = new window.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(paste, 'clipboardData', { value: { items: [
    { kind: 'file', getAsFile: () => file('pasted', 20 * mb) },
    { kind: 'file', getAsFile: () => file('overflow', 1) },
  ] } });
  act(() => { document.querySelector('textarea').dispatchEvent(paste); });
  assert.equal(count(), 2);
  assert.match(document.body.textContent, /100 MB.*overflow/);
  view.unmount();
});

test('composer: SVG 는 첨부 단계에서 거절된다', async () => {
  const dom = setupDom();
  try {
    const sent = [];
    const view = mount(h(SessionComposer, { disabled: false, busy: false, placeholder: 'Prompt…', commands: [], onSend: (p) => { sent.push(p); }, onCancel() {} }));
    const input = document.querySelector('input[aria-label="Attach images"]');
    const file = new window.File(['<svg/>'], 'v.svg', { type: 'image/svg+xml' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new window.Event('change', { bubbles: true }));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    assert.equal(Boolean(document.querySelector('[aria-label="Attached images"]')), false, 'SVG 는 첨부되지 않아 스트립이 생기지 않는다');
    const sendBtn = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Send');
    assert.equal(sendBtn.disabled, true);
    view.unmount();
  } finally {
    dom.cleanup();
  }
});

test('transcript: an elicitation form renders from its schema, gates Submit on required fields, and reports typed answers', () => {
  const dom = setupDom();
  try {
    const answers = [];
    const blocks = buildTranscript([{
      id: 'e1', seq: 1, turn_id: 't1', type: 'elicitation_request', created_at: '2026-09-19T00:00:00.000Z',
      payload: {
        elicitation_id: 'elic-1', mode: 'form', message: 'Which environment should I deploy to?',
        schema: {
          type: 'object', title: 'Deployment target',
          properties: {
            env: { type: 'string', title: 'Environment', enum: ['dev', 'prod'] },
            replicas: { type: 'integer', title: 'Replicas', minimum: 1, maximum: 5, default: 2 },
            notes: { type: 'string', title: 'Notes', maxLength: 120 },
            dry_run: { type: 'boolean', title: 'Dry run' },
          },
          required: ['env'],
        },
      },
    }]);
    const view = mount(h(SessionTranscript, {
      blocks, decidingRequestId: null, permissionsEnabled: true,
      onDecidePermission() {},
      onAnswerElicitation: (id, action, content) => { answers.push({ id, action, content }); },
    }));
    const card = document.querySelector('[data-block="elicitation"]');
    assert.ok(card, 'question card rendered');
    assert.match(card.textContent, /Which environment should I deploy to\?/);
    const submit = [...card.querySelectorAll('button')].find((b) => b.textContent === 'Submit');
    assert.ok(submit);
    assert.equal(submit.disabled, true, 'required field empty → Submit disabled');
    assert.match(card.textContent, uiPattern('Complete the required fields.'));

    change(card.querySelector('select[aria-label="Environment"]'), 'prod');
    assert.equal(submit.disabled, false, 'required field filled → Submit enabled');
    typeInto(card.querySelector('input[aria-label="Notes"]'), 'careful');
    click(card.querySelector('input[type="checkbox"]'));
    click(submit);
    assert.deepEqual(answers, [{ id: 'elic-1', action: 'accept', content: { env: 'prod', replicas: 2, notes: 'careful', dry_run: true } }], 'answer carries schema-typed values (integer default kept, boolean toggled)');

    // 답한 카드는 요약으로 바뀐다
    const answered = buildTranscript([
      ...[{ id: 'e1', seq: 1, turn_id: 't1', type: 'elicitation_request', created_at: '2026-09-19T00:00:00.000Z', payload: { elicitation_id: 'elic-1', mode: 'form', message: 'Q', schema: { type: 'object', properties: { env: { type: 'string', title: 'Environment', enum: ['dev', 'prod'] } }, required: ['env'] } } }],
      { id: 'e2', seq: 2, turn_id: 't1', type: 'elicitation_decision', created_at: '2026-09-19T00:00:01.000Z', payload: { elicitation_id: 'elic-1', action: 'accept', content: { env: 'prod' }, decided_by: 'user' } },
    ]);
    view.rerender(h(SessionTranscript, { blocks: answered, decidingRequestId: null, permissionsEnabled: true, onDecidePermission() {}, onAnswerElicitation() {} }));
    const done = document.querySelector('[data-block="elicitation"]');
    assert.equal(Boolean(done.querySelector('form')), false, 'no form once answered');
    assert.match(done.textContent, /Environment: prod/);
    assert.match(done.textContent, /by you/);
    view.unmount();
  } finally {
    dom.cleanup();
  }
});

for (const toolFirst of [true, false]) {
  test(`transcript: a question and its tool share one card (tool first: ${toolFirst})`, () => {
    const dom = setupDom();
    const event = (id, type, payload) => ({ id, seq: 1, turn_id: 't1', type, payload, created_at: '2026-11-11T00:00:00.000Z' });
    const question = event('question', 'elicitation_request', {
      elicitation_id: 'ask-1', mode: 'form', tool_call_id: 'tool-1', message: 'Which environment?',
      schema: { type: 'object', properties: { env: { type: 'string', title: 'Environment', enum: ['dev', 'prod'] } }, required: ['env'] },
    });
    const tool = event('tool', 'tool_call', { tool_call_id: 'tool-1', title: 'Which environment?', input: { questions: ['Which environment?'] } });
    const events = toolFirst ? [tool, question] : [question, tool];
    // Re-delivery has a different transport id but the same request id.
    events.push({ ...question, id: 'question-replay' });
    const answers = [];
    const props = { decidingRequestId: null, permissionsEnabled: true, onAnswerElicitation: (...args) => answers.push(args) };
    const view = mount(h(SessionTranscript, { ...props, blocks: buildTranscript(events) }));
    try {
      const cards = view.container.querySelectorAll('[data-block="elicitation"]');
      assert.equal(cards.length, 1, 'only one answer form');
      const card = cards[0];
      const details = card.querySelector('[data-block="tool"]');
      assert.ok(details, 'tool input and results remain accessible inside the question');
      assert.equal(details.open, false);
      assert.match(details.querySelector('summary').textContent, uiPattern('Tool details'));
      assert.equal(view.container.querySelectorAll('[data-block="tool"]').length, 1, 'no second top-level tool card');
      change(card.querySelector('select'), 'prod');
      // Streaming updates and another replay must not discard the selected answer.
      events.push(event('update', 'tool_update', { tool_call_id: 'tool-1', status: 'completed', output: 'answer delivered' }));
      events.push({ ...question, id: 'question-replay-again' });
      view.rerender(h(SessionTranscript, { ...props, blocks: buildTranscript(events) }));
      assert.equal(card.querySelector('select').value, 'prod');
      assert.match(details.textContent, /answer delivered/);
      click(card.querySelector('button[type="submit"]'));
      assert.deepEqual(answers, [['ask-1', 'accept', { env: 'prod' }]]);
      events.push(event('decision', 'elicitation_decision', { elicitation_id: 'ask-1', action: 'accept', content: { env: 'prod' } }));
      events.push({ ...question, id: 'late-replay' });
      view.rerender(h(SessionTranscript, { ...props, blocks: buildTranscript(events) }));
      assert.equal(view.container.querySelectorAll('form').length, 0, 'replay does not ask again after submission');
      assert.match(card.textContent, /Environment: prod/);

      view.rerender(h(SessionTranscript, { ...props, blocks: buildTranscript([tool]) }));
      assert.ok(view.container.querySelector('[data-block="tool"]'), 'history without the live question still shows the tool');
    } finally { view.unmount(); dom.cleanup(); }
  });
}

test('transcript: async questions explain continued work and do not repeat their field labels as a separate prompt', () => {
  const dom = setupDom();
  const question = {
    id: 'async-question', seq: 1, turn_id: 't1', type: 'elicitation_request', created_at: '2026-11-11T00:00:00.000Z',
    payload: {
      elicitation_id: 'async-1', mode: 'form', async: true, message: 'Which environment?',
      schema: { type: 'object', properties: { env: { type: 'string', title: 'Which environment?', enum: ['dev', 'prod'] } }, required: ['env'] },
    },
  };
  const props = { decidingRequestId: null, permissionsEnabled: true, onAnswerElicitation() {} };
  const view = mount(h(SessionTranscript, { ...props, blocks: buildTranscript([question]) }));
  try {
    const card = view.container.querySelector('[data-block="elicitation"]');
    assert.match(card.textContent, uiPattern('The agent has a question'));
    assert.match(card.textContent, uiPattern('Work can continue while you answer. If the agent is busy, your answer will be delivered after its current response.'));
    assert.equal([...card.children].some((el) => el.textContent === 'Which environment?'), false, 'question is already the field label');
    assert.ok(card.querySelector('select[aria-label="Which environment?"]'), 'async question remains answerable');
    view.rerender(h(SessionTranscript, { ...props, blocks: buildTranscript([
      { ...question, payload: { ...question.payload, async: false, message: 'Choose the deployment target before I proceed.' } },
    ]) }));
    assert.match(card.textContent, /Choose the deployment target before I proceed\./, 'distinct context is preserved');
    assert.match(card.textContent, uiPattern('The agent needs your input'));
    assert.doesNotMatch(card.textContent, uiPattern('The agent has a question'));
  } finally { view.unmount(); dom.cleanup(); }
});

for (const legacy of [false, true]) {
  test(`native async question has one visible prompt before and after answering (older manager: ${legacy})`, () => {
    const dom = setupDom();
    const title = '어느 팀원에게 전달할까요?';
    const echo = `${title}\n- 구현자\n- 검토자`;
    const question = codexAsyncQuestion({ type: 'event_msg', payload: { type: 'item_completed', item: {
      type: 'AgentMessage', id: 'call_native_question', delivery: 'async',
      content: [{ type: 'Text', text: echo }], questions: [{ title, options: ['구현자', '검토자'] }],
    } } });
    if (legacy) question.schema.properties.q_1_note.title = `${title} — additional answer / 직접 입력`;
    const event = (id, type, payload) => ({ id, type, payload, turn_id: 'turn', seq: 1, created_at: '2026-11-11T00:00:00Z' });
    const events = [
      event('tool', 'tool_call', { tool_call_id: question.toolCallId, title: 'request_user_input_async', input: { questions: [{ title }] } }),
      ...(!legacy ? [event('mirror', 'text', { text: echo })] : []),
      event('question', 'elicitation_request', { elicitation_id: question.id, mode: 'form', async: true,
        message: question.message, schema: question.schema, ...(!legacy ? { tool_call_id: question.toolCallId, echo_text: question.echoText } : {}) }),
    ];
    const answers = [];
    const props = { permissionsEnabled: true, decidingRequestId: null, onAnswerElicitation: (...args) => answers.push(args) };
    const view = mount(h(SessionTranscript, { ...props, blocks: buildTranscript(events) }));
    const visibleText = () => {
      const copy = view.container.cloneNode(true);
      copy.querySelectorAll('details').forEach(el => el.remove());
      return copy.textContent;
    };
    try {
      assert.equal(view.container.querySelectorAll('[data-block="elicitation"]').length, 1);
      assert.equal(visibleText().split(title).length - 1, 1, 'question, note label, validation hint and text mirror must not repeat the question');
      assert.equal(view.container.querySelectorAll('[data-block="assistant"]').length, 0);
      const card = view.container.querySelector('[data-block="elicitation"]');
      assert.ok(card.querySelector('[data-block="tool"]'), 'native tool details are inside the question');
      change(card.querySelector('select'), '__other__');
      typeInto(card.querySelector('textarea'), '오케스트레이터');
      act(() => card.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })));
      assert.deepEqual(answers, [[question.id, 'accept', { q_1: '__other__', q_1_note: '오케스트레이터' }]]);
      events.push(event('answer', 'elicitation_decision', { elicitation_id: question.id, action: 'accept', decided_by: 'user', content: { q_1: '검토자' } }));
      view.rerender(h(SessionTranscript, { ...props, blocks: buildTranscript(events) }));
      assert.equal(visibleText().split(title).length - 1, 1, 'an answered question also displays its wording once');
    } finally { view.unmount(); dom.cleanup(); }
  });
}

test('transcript: Decline sends a decline without content, and a dead session locks the form', () => {
  const dom = setupDom();
  try {
    const answers = [];
    const blocks = buildTranscript([{ id: 'e1', seq: 1, turn_id: 't1', type: 'elicitation_request', created_at: '2026-09-19T00:00:00.000Z', payload: { elicitation_id: 'elic-2', mode: 'form', message: 'Proceed?', schema: { type: 'object', properties: { why: { type: 'string', title: 'Why' } } } } }]);
    const view = mount(h(SessionTranscript, { blocks, decidingRequestId: null, permissionsEnabled: true, onDecidePermission() {}, onAnswerElicitation: (id, action, content) => { answers.push({ id, action, content }); } }));
    const card = document.querySelector('[data-block="elicitation"]');
    click([...card.querySelectorAll('button')].find((b) => b.textContent === 'Decline'));
    assert.deepEqual(answers, [{ id: 'elic-2', action: 'decline', content: null }]);
    view.rerender(h(SessionTranscript, { blocks, decidingRequestId: null, permissionsEnabled: false, onDecidePermission() {}, onAnswerElicitation() {} }));
    const locked = document.querySelector('[data-block="elicitation"]');
    assert.ok([...locked.querySelectorAll('button')].every((b) => b.disabled), 'buttons locked when the session is not live');
    assert.match(locked.textContent, /Session is not live/);
    view.unmount();
  } finally {
    dom.cleanup();
  }
});

test('transcript: 토큰 줄 끝에 응답을 받은 시각이 붙는다', () => {
  const dom = setupDom();
  try {
    const now = new Date();
    const at = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 5, 7);
    const blocks = buildTranscript([
      { id: 'p1', seq: 1, turn_id: 't1', type: 'user_prompt', created_at: at.toISOString(), payload: { text: 'q' } },
      { id: 'u1', seq: 2, turn_id: 't1', type: 'usage', created_at: at.toISOString(), payload: { input_tokens: 4, output_tokens: 493, cached_read_tokens: 159000, total_tokens: 159497 } },
    ]);
    const view = mount(h(SessionTranscript, { blocks, decidingRequestId: null, permissionsEnabled: true, onDecidePermission() {} }));
    const line = document.querySelector('[data-block="usage"]');
    assert.ok(line, 'usage 줄이 그려진다');
    assert.match(line.textContent, /159k tokens/);
    assert.match(line.textContent, / · 09:05:07$/, '같은 날이면 시각만 붙는다');
    assert.match(line.getAttribute('title'), /received /, '툴팁에는 전체 날짜·시각');
    view.unmount();
  } finally {
    dom.cleanup();
  }
});

test('composer: one + menu holds attach, camera, workspace files and slash commands', async () => {
  const dom = setupDom();
  try {
    const props = { disabled: false, busy: false, placeholder: 'Prompt…', commands: [{ name: 'review', description: 'Review' }], onSend() {}, onCancel() {} };
    const view = mount(h(SessionComposer, props));
    const row = document.querySelector('.awb-composer-row');
    const leftOfInput = [];
    for (const node of row.children) { if (node.tagName === 'TEXTAREA') break; if (node.tagName === 'BUTTON') leftOfInput.push(node); }
    assert.deepEqual(leftOfInput.map((b) => b.getAttribute('aria-label')), ['Add to prompt'], 'only the + sits left of the prompt (no voice here)');
    const trigger = addMenu();
    assert.equal(trigger.getAttribute('aria-haspopup'), 'menu');
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');

    click(trigger);
    assert.equal(trigger.getAttribute('aria-expanded'), 'true');
    const items = [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map((b) => b.textContent);
    assert.deepEqual(items, ['📎Attach images', '📷Take a photo', '📁Workspace files', '/Slash commands']);
    // Keyboard: focus starts on the first item, arrows move and wrap.
    assertFocused(menuItem('Attach images'), 'focus starts on the first item');
    keydown('ArrowDown', { target: document.activeElement });
    assertFocused(menuItem('Take a photo'), 'ArrowDown moves to the next item');
    keydown('ArrowUp', { target: document.activeElement });
    keydown('ArrowUp', { target: document.activeElement });
    assertFocused(menuItem('Slash commands'), 'ArrowUp wraps to the last item');
    // Esc closes and returns focus to the trigger.
    keydown('Escape', { target: document.activeElement });
    assert.equal(Boolean(document.querySelector('[role="menu"]')), false, 'Escape closes the menu');
    assertFocused(trigger, 'Escape returns focus to the trigger');
    // A press outside closes it too.
    click(trigger);
    run(() => document.body.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true })));
    assert.equal(Boolean(document.querySelector('[role="menu"]')), false, 'a press outside closes the menu');

    // No slash commands: no slash item. Locked: the trigger is disabled.
    view.rerender(h(SessionComposer, { ...props, commands: [] }));
    click(addMenu());
    assert.equal(menuItem('Slash commands'), undefined);
    keydown('Escape', { target: document.activeElement });
    view.rerender(h(SessionComposer, { ...props, disabled: true }));
    assert.equal(addMenu().disabled, true);
    view.unmount();
  } finally { dom.cleanup(); }
});

test('composer: command browser exposes all CLI commands and never replaces a draft', async () => {
  const dom = setupDom();
  try {
    const many = Array.from({ length: 25 }, (_, i) => ({ name: `skill-${String(i).padStart(2, '0')}`, description: `Skill ${i}` }));
    const view = mount(h(SessionComposer, { disabled: false, busy: false, placeholder: 'Prompt…', commands: many, onSend() {}, onCancel() {} }));
    const textarea = document.querySelector('textarea[aria-label="Prompt"]');
    openAddMenu();
    click(menuItem('Slash commands'));
    assert.equal(textarea.value, '/');
    assert.equal(Boolean(document.querySelector('[role="menu"]')), false, 'choosing an item closes the menu');
    assert.equal(document.querySelectorAll('[role="option"]').length, 25, 'commands past the old 12-item cap are selectable');
    for (let i = 0; i < 24; i++) keydown('ArrowDown', { target: textarea });
    keydown('Tab', { target: textarea });
    assert.equal(textarea.value, '/skill-24');
    typeInto(textarea, 'keep this draft');
    openAddMenu();
    assert.equal(menuItem('Slash commands').disabled, true);
    click(menuItem('Slash commands'));
    assert.equal(textarea.value, 'keep this draft');
    view.unmount();
  } finally { dom.cleanup(); }
});

test('composer routes terminal navigation locally and gives advertised CLI commands priority', async () => {
  const dom = setupDom();
  try {
    const actions = [], prompts = [];
    const props = { cli: 'codex', disabled: false, busy: false, placeholder: '', commands: [{ name: 'review', description: 'Review' }],
      onSend: value => prompts.push(value.text), onCancel() {}, onSessionCommand: async (...args) => actions.push(args) };
    const view = mount(h(SessionComposer, props));
    const area = document.querySelector('textarea');
    const enter = async text => {
      typeInto(area, text);
      await act(async () => { keydown('Enter', { target: area }); });
    };
    await enter('/help');
    assert.equal(area.value, '/');
    assert.ok(document.querySelector('[data-command="clear"]'));
    await enter('/clear');
    await enter('/new Release prep');
    await enter('/resume');
    await enter('/review changes');
    await enter('/tmp/image.png');
    assert.deepEqual(actions, [['new_conversation', ''], ['new_conversation', 'Release prep'], ['sessions', '']]);
    assert.deepEqual(prompts, ['/review changes', '/tmp/image.png']);
    view.unmount();
    const busy = mount(h(SessionComposer, { ...props, busy: true }));
    const busyArea = document.querySelector('textarea');
    typeInto(busyArea, '/clear');
    await act(async () => { keydown('Enter', { target: busyArea }); });
    assert.ok(document.querySelector('[role="alert"]'));
    assert.equal(busyArea.value, '/clear');
    assert.equal(actions.length, 3);
    busy.unmount();
    const native = mount(h(SessionComposer, { ...props, commands: [{ name: 'clear', description: 'Native clear' }] }));
    const nativeArea = document.querySelector('textarea');
    typeInto(nativeArea, '/clear');
    await act(async () => { keydown('Enter', { target: nativeArea }); });
    assert.equal(prompts.at(-1), '/clear');
    assert.equal(actions.length, 3);
    native.unmount();
    const aliases = ['clear', 'new', 'reset'];
    const claude = mount(h(SessionComposer, { ...props, cli: 'claude',
      commands: aliases.map(name => ({ name, description: 'Native reset', input_hint: '[args]' })) }));
    const claudeArea = document.querySelector('textarea');
    for (const alias of aliases) {
      typeInto(claudeArea, '/' + alias);
      await act(async () => { keydown('Enter', { target: claudeArea }); });
    }
    assert.deepEqual(actions.slice(3), aliases.map(() => ['new_conversation', '']));
    typeInto(claudeArea, '/clear\nkeep this draft');
    await act(async () => { keydown('Enter', { target: claudeArea }); });
    assert.ok(document.querySelector('[role="alert"]'));
    assert.equal(claudeArea.value, '/clear\nkeep this draft');
    assert.equal(prompts.at(-1), '/clear', 'only the earlier Codex command went to the adapter');
    assert.equal(prompts.length, 3);
    claude.unmount();
  } finally { dom.cleanup(); }
});

test('composer: exact slash commands send on Enter; Shift+Enter does not pick or send', async () => {
  const dom = setupDom();
  try {
    const sent = [];
    const view = mount(h(SessionComposer, { disabled: false, busy: false, placeholder: 'Prompt…', commands, onSend: (p) => sent.push(p), onCancel() {} }));
    const textarea = document.querySelector('textarea[aria-label="Prompt"]');
    typeInto(textarea, '/compact');
    keydown('Enter', { target: textarea, shiftKey: true });
    assert.equal(sent.length, 0);
    assert.equal(Boolean(document.querySelector('[role="listbox"]')), true);
    keydown('Enter', { target: textarea });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    assert.deepEqual(sent, [{ text: '/compact', images: [] }]);
    view.unmount();
  } finally { dom.cleanup(); }
});


test('automatic continuation is a labelled note with a distinct appearance and expandable original text', () => {
  const dom = setupDom();
  try {
    const notice = '[Your previous response had no visible output. Please continue and produce a user-visible response.]';
    const blocks = buildTranscript([
      { id: 'history:1', seq: 1, turn_id: 't1', type: 'user_prompt', created_at: '', payload: { text: 'Continue my task' } },
      { id: 'history:2', seq: 2, turn_id: 't2', type: 'user_prompt', created_at: '', payload: { text: notice } },
    ]);
    const view = mount(h(SessionTranscript, { blocks, decidingRequestId: null, permissionsEnabled: true, onDecidePermission() {} }));
    const user = document.querySelector('[data-block="prompt"]');
    const automatic = document.querySelector('[data-block="automatic-prompt"]');
    assert.equal(document.querySelectorAll('[data-block="prompt"]').length, 1);
    assert.match(user.textContent, /Continue my task/);
    assert.equal(automatic.getAttribute('role'), 'note');
    assert.equal(automatic.getAttribute('aria-label'), ui("자동 이어쓰기"));
    assert.match(automatic.textContent, uiPattern("표시된 응답이 없어 자동으로 이어쓰기를 요청했습니다."));
    assert.notEqual(automatic.style.background, user.style.background);
    const details = automatic.querySelector('details');
    assert.equal(details.open, false);
    assert.equal(details.querySelector('summary').textContent, ui("전송된 원문 보기"));
    click(details.querySelector('summary'));
    assert.equal(details.open, true);
    assert.ok(details.textContent.includes(notice), 'the sent prompt remains inspectable');
    view.unmount();
  } finally { dom.cleanup(); }
});

test('transcript: 직접 입력과 시스템·다른 세션·이미지 발신자가 눈에 띄게 구분된다', () => {
  const dom = setupDom();
  try {
    const blocks = buildTranscript([
      { id: 'p1', seq: 1, turn_id: 't1', type: 'user_prompt', created_at: '2026-10-11T12:00:00.000Z', payload: { text: 'hello' } },
      { id: 'p2', seq: 2, turn_id: 't2', type: 'user_prompt', created_at: '2026-10-11T12:01:00.000Z', payload: { text: '[AWB 작업 보고] 다른 세션 소식 1건입니다.\n\n1. 완료' } },
      { id: 'p3', seq: 3, turn_id: 't3', type: 'user_prompt', created_at: '2026-10-11T12:02:00.000Z', payload: { text: '[AWB 오퍼레이터 작업] Jarvis — 사용자 승인\n테스트 돌려줘' } },
      { id: 'p4', seq: 4, turn_id: 't4', type: 'user_prompt', created_at: '2026-10-11T12:03:00.000Z', payload: { text: 'User answer to your asynchronous question (x):\nQ' } },
      { id: 'p5', seq: 8, turn_id: 't5', type: 'user_prompt', created_at: '2026-10-11T12:04:00.000Z', payload: { text: '[AWB 재개] 직전 턴이 끊겼습니다. 이어서 진행하세요.' } },
      { id: 'i1', seq: 5, turn_id: 't1', type: 'image', created_at: '2026-10-11T12:00:01.000Z', payload: { image_ref: '', mime_type: 'image/png', size: 10, uri: 'https://example.com/a.png' } },
      { id: 'a1', seq: 6, turn_id: 't1', type: 'text', created_at: '2026-10-11T12:00:02.000Z', payload: { text: 'reply' } },
      { id: 'i2', seq: 7, turn_id: 't1', type: 'image', created_at: '2026-10-11T12:00:03.000Z', payload: { image_ref: '', mime_type: 'image/png', size: 10, uri: 'https://example.com/b.png' } },
    ]);
    const view = mount(h(SessionTranscript, { blocks, decidingRequestId: null, permissionsEnabled: true, onDecidePermission() {} }));
    const user = document.querySelector('[data-block="prompt"][data-origin="user"]');
    assert.ok(user, '직접 입력은 data-origin=user 파란 말풍선이다');
    assert.match(user.parentElement.parentElement.textContent, uiPattern("👤 직접 입력"));

    const report = document.querySelector('[data-block="operator-report"]');
    assert.ok(report, '다른 세션 보고는 별도 블록이다');
    assert.match(report.parentElement.textContent, uiPattern("📋 다른 세션 소식 · AWB 자동"));
    assert.notEqual(report.style.background, user.style.background, '직접 입력과 배경이 다르다');

    const task = document.querySelector('[data-block="operator-task"]');
    assert.ok(task, 'operator 작업은 별도 블록이다');
    assert.match(task.parentElement.textContent, uiPattern("제안 · 사용자 승인 — 내가 쓴 말이 아닙니다"));

    const async = document.querySelector('[data-block="async-answer"]');
    assert.ok(async, '비동기 답변 전달은 별도 블록이다');
    assert.match(async.parentElement.textContent, uiPattern("💬 질문 답변 자동 전달 · 시스템"));

    const resume = document.querySelector('[data-block="restart-resume"]');
    assert.ok(resume, '재시작으로 끊긴 턴의 재개는 사용자 말풍선이 아니라 시스템 블록이다');
    assert.match(resume.parentElement.textContent, uiPattern("🔄 재시작으로 끊긴 턴 이어서 · AWB"));
    assert.match(resume.textContent, /^\[AWB 재개\]/, '재개 문구는 그대로 보인다');

    // 직접 입력 말풍선은 오른쪽, 시스템·다른 세션은 왼쪽이다
    const userCol = user.closest('div[style]').parentElement;
    const reportCol = report.closest('div[style]').parentElement;
    assert.notEqual(userCol?.outerHTML, reportCol?.outerHTML);

    const images = [...document.querySelectorAll('[data-block="image"]')];
    assert.deepEqual(images.map((el) => el.getAttribute('data-from')), ['user', 'agent'], '보낸 그림과 받은 그림을 구분한다');
    assert.match(images[0].parentElement.textContent, uiPattern("🖼 보낸 이미지 · 내가 첨부"));
    assert.match(images[1].parentElement.textContent, uiPattern("🖼 에이전트 이미지"));
    view.unmount();
  } finally { dom.cleanup(); }
});
