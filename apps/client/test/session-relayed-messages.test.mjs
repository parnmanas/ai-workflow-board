// 사용자가 쓰지 않은 글이 세션 화면에서 사용자의 말풍선으로 보이지 않는지 — 다른 세션 · 연결된 앱이 보낸 메시지,
// AWB 의 자동 지시. 기록에는 글만 남으므로 서버가 실제로 쓰는 글머리로 만든 글을 넣어 본다.
// 실행: node --import tsx --test apps/client/test/session-relayed-messages.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MemoryRouter } from 'react-router-dom';
import { ui } from './helpers/i18n.mjs';
import { setupDom, mount, React, act } from './helpers/jsdom.mjs';
import { api } from '../src/api.ts';
import SessionTranscript from '../src/components/sessions/SessionTranscript.tsx';
import { buildTranscript, lastUserInput } from '../src/components/sessions/sessionTranscript.logic.ts';
import { composeAppMessage, composeSessionMessage } from '../../server/src/modules/agent-sessions/session-message-text.ts';

const h = React.createElement;
const HOST = '9a5c9625-e17f-4980-9c18-df32288eeaf6';
const from = { manager_id: HOST, cli: 'claude', session_id: '782fd878-8f26-4be7-a7d5-1c8b8d9f6b11' };
const prompt = (text, id = 'history:1') => ({ id, seq: 1, turn_id: 't1', type: 'user_prompt', payload: { text }, created_at: '2026-12-30T00:24:00.000Z' });
const block = (text, id) => buildTranscript([prompt(text, id)])[0];
const server = (path) => readFileSync(new URL(`../../server/src/modules/${path}`, import.meta.url), 'utf8');

test('a message from another session carries its sender and only its own words', () => {
  const content = '빌드 결과를 봐 줘.\n\n- 실패 1건\n- 나머지는 통과';
  const message = composeSessionMessage(from, '빌드 담당 "야간"', content);
  const expected = { kind: 'session', managerId: HOST, cli: 'claude', sessionId: from.session_id, title: '빌드 담당 "야간"' };
  for (const text of [message, message.replaceAll('\n', '\r\n')]) {
    const got = block(text);
    assert.equal(got.origin, 'message');
    assert.deepEqual(got.sender, expected);
    assert.equal(got.text.replaceAll('\r', ''), content);
  }
  // 제목을 모르고 보낸 것(예전 기록 포함)과, 첫 메시지를 제목으로 삼은 CLI.
  assert.equal(block(composeSessionMessage(from, '', content)).sender.title, '');
  assert.equal(block(composeSessionMessage(from, '[AWB session message] From: {"manager_id"', content)).sender.title, '');
});

test('a message from a connected app names the app', () => {
  const got = block(composeAppMessage('ChatGPT', '첫 줄\n\n둘째 줄'));
  assert.equal(got.origin, 'message');
  assert.deepEqual(got.sender, { kind: 'app', name: 'ChatGPT' });
  assert.equal(got.text, '첫 줄\n\n둘째 줄');
});

test('AWB\'s own instructions are recognised by the text the server writes', () => {
  const resume = /SESSION_CHECK_CONTINUATION = '([^']+)'/.exec(server('voice/operator-session-continuation.service.ts'))[1];
  assert.equal(block(resume).origin, 'check-resume');
  const check = /`(\[AWB host session check · )\$\{trigger\}\]\\n`\s*\+ `([^`]+)`/.exec(server('voice/operator-host-check.service.ts'));
  assert.equal(block(`${check[1]}hourly check]\n${check[2]}`).origin, 'host-check');
  const event = /`(\[AWB event trigger\])\\n(Subscription: )\$\{sub\.id\}/.exec(server('event-subscriptions/event-subscriptions.service.ts'));
  assert.equal(block(`${event[1]}\n${event[2]}s1\nDelivery: d1`).origin, 'event-trigger');
});

test('what the user wrote stays the user\'s, also when it quotes one of those first lines', () => {
  const typed = [
    '[AWB session message]\n는 세션간에 주고받는 메세지인데, 다르게 보여 줘.',
    '[AWB session message]\n\n이 글머리는 뭐야?',
    '[AWB session message]\nFrom: {"manager_id":"../../x","cli":"claude","session_id":"s"}\n\n주소가 아니다',
    '[AWB session message]\nFrom: not json\n\n주소가 아니다',
    '[AWB connected app: ChatGPT]\n\n이건 어디서 온 거야?',
    '[AWB 세션 점검 재개] 이 문구를 바꿔 줘',
    '[AWB host session check · hourly check]\n이게 너무 자주 와',
    '[AWB event trigger]\n이건 뭐야?',
  ];
  for (const text of typed) {
    const got = block(text);
    assert.equal(got.origin, 'user', text);
    assert.equal(got.sender, undefined, text);
    assert.equal(got.text, text);
    assert.equal(lastUserInput([got]), got, text);
  }
  // 이 화면에서 방금 친 글은 통째로 붙여 넣은 메시지여도 사용자가 보낸 것이다.
  const pasted = composeSessionMessage(from, '', '이 메시지 봐 줘');
  assert.deepEqual([block(pasted, 'local:t1').origin, block(pasted, 'local:t1').text], ['user', pasted]);
});

test('the card sits with the other side, opens the sending session and leaves the header lines out', async () => {
  const dom = setupDom();
  const listHosts = api.listTemplateHosts;
  api.listTemplateHosts = async () => [{ id: HOST, name: 'Rolf' }];
  try {
    const events = [
      composeSessionMessage(from, '예제 웹사이트', '**배포**가 끝났어.\n\n- 주소 확인'),
      composeSessionMessage(from, '', '제목을 모르는 메시지'),
      composeAppMessage('ChatGPT', '앱에서 보낸 말'),
      '내가 친 말',
    ].map((text, i) => ({ ...prompt(text, `history:${i}`), seq: i + 1, turn_id: `t${i}` }));
    const view = mount(h(MemoryRouter, null, h(SessionTranscript, { blocks: buildTranscript(events), decidingRequestId: null, permissionsEnabled: true, onDecidePermission() {} })));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

    const [first, untitled, app] = document.querySelectorAll('[data-block="message"]');
    const label = (card) => card.parentElement.querySelector('[data-sender-label]');
    assert.equal(label(first).dataset.senderLabel, 'left');
    assert.ok(label(first).textContent.startsWith(ui('✉️ Message from another session — not written by me')));
    const link = first.querySelector('[data-message-sender] a');
    assert.equal(link.textContent, 'Rolf · Claude Code · 예제 웹사이트');
    assert.equal(link.getAttribute('href'), `/sessions/${HOST}/claude/${from.session_id}`);
    assert.equal(first.querySelector('strong').textContent, '배포', 'an agent wrote it, so its Markdown is drawn');
    assert.equal(first.querySelector('li').textContent, '주소 확인');
    for (const hidden of ['AWB session message', 'manager_id', 'send_session_message']) assert.ok(!first.textContent.includes(hidden), hidden);

    assert.ok(untitled.querySelector('a').textContent.endsWith(ui('session {id}', { id: from.session_id.slice(0, 8) })));
    assert.ok(label(app).textContent.startsWith(ui('🔌 Message from a connected app — not written by me')));
    assert.equal(app.querySelector('[data-message-sender]').textContent, 'ChatGPT');
    assert.equal(app.querySelectorAll('a').length, 0);

    const mine = document.querySelectorAll('[data-block="prompt"]');
    assert.deepEqual([...mine].map((el) => el.textContent), ['내가 친 말'], 'only what the user typed is a user bubble');
    view.unmount();
  } finally { api.listTemplateHosts = listHosts; dom.cleanup(); }
});
