// Report read-aloud and the "리포터" conversation — docs/reports.md "읽어주기 · 리포터 대화".
// Run: node --import tsx --test apps/client/test/reports-read-aloud.test.mjs
//
// What this pins:
//   1. The reading units are the rendered blocks: unit N's Markdown is the block that carries data-read-unit="N".
//   2. The reader's states: play / pause / next / prev / seek / the last paragraph / conversation and back.
//   3. The controller plays chunk after chunk on one voice, pauses in place, jumps, gives the voice to the
//      conversation and comes back to the paragraph it left, and stops when another voice takes the speaker.
//   4. "리포터" while reading opens the conversation; "계속 읽어" / "그만" end it; operator names stay operator names.
import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { JSDOM } from 'jsdom';

import Markdown, { markdownReadingUnits } from '../src/components/common/Markdown.tsx';
import {
  INITIAL_READER, batchUnits, isReadingEcho, matchReporterCall, readerActive, readerCommand, readerReducer, readingItems,
  routeUtterance, splitAnswerMarker,
} from '../src/reports/readAloud.logic.ts';
import { ReadAloudController } from '../src/reports/readAloudController.ts';
import { matchWake } from '../src/voice/wake.logic.ts';

const REPORT = [
  '# 주간 매출',
  '',
  '이번 주 매출은 **12%** 늘었습니다. [대시보드](https://example.com/d)를 보세요.',
  '',
  '- 서울 매장: 4,200만 원',
  '- 부산 매장: 3,100만 원',
  '  - 신규 고객 포함',
  '',
  '| 지역 | 매출 |',
  '|---|---|',
  '| 서울 | 42 |',
  '',
  '```js',
  'console.log(1)',
  '```',
  '',
  '> 다음 주에는 재고를 다시 확인합니다.',
  '',
  '---',
  '',
  '수식 $a+b$ 도 남습니다.',
].join('\n');

// ─── 1. Units match the rendered blocks ─────────────────────────────────────

test('reading units are the top-level blocks, a list item by item, in document order', () => {
  const units = markdownReadingUnits(REPORT);
  assert.deepEqual(units.map((u) => u.kind), ['heading', 'paragraph', 'item', 'item', 'table', 'code', 'quote', 'paragraph']);
  assert.deepEqual(units.map((u) => u.index), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(units[0].markdown, '# 주간 매출');
  assert.match(units[1].markdown, /^이번 주 매출은 \*\*12%\*\*/);
  assert.match(units[3].markdown, /부산 매장[\s\S]*신규 고객 포함/, 'a nested list stays with its item');
  assert.equal(units[7].markdown, '수식 $a+b$ 도 남습니다.', 'math is restored in the unit text');
  assert.deepEqual(markdownReadingUnits(''), []);
});

test('each unit\'s block on screen carries its number (Markdown with readingUnits)', (t) => {
  const html = renderToStaticMarkup(React.createElement(Markdown, { text: REPORT, readingUnits: true }));
  const dom = new JSDOM(html);
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const marked = (n) => doc.querySelector(`[data-read-unit="${n}"]`);
  assert.equal(marked(0)?.tagName, 'H1');
  assert.match(marked(0).textContent, /주간 매출/);
  assert.equal(marked(1)?.tagName, 'P');
  assert.match(marked(1).textContent, /12%/);
  assert.equal(marked(2)?.tagName, 'LI');
  assert.match(marked(2).textContent, /서울 매장/);
  assert.equal(marked(3)?.tagName, 'LI');
  assert.match(marked(3).textContent, /부산 매장/);
  assert.equal(marked(6)?.tagName, 'BLOCKQUOTE');
  assert.equal(marked(7)?.tagName, 'P');
  assert.match(marked(7).textContent, /수식/);
  // Without the prop nothing is numbered (every other Markdown on the site).
  const plain = new JSDOM(renderToStaticMarkup(React.createElement(Markdown, { text: REPORT })));
  t.after(() => plain.window.close());
  assert.equal(plain.window.document.querySelectorAll('[data-read-unit]').length, 0);
});

test('units with nothing to hear drop out; long reports go to the server in bounded batches', () => {
  const items = readingItems([{ index: 0 }, { index: 4 }, { index: 7 }], [['제목'], [], [' 앞 ', '뒤']]);
  assert.deepEqual(items, [
    { unit: 0, chunks: ['제목'], text: '제목' },
    { unit: 7, chunks: ['앞', '뒤'], text: '앞 뒤' },
  ]);
  const units = Array.from({ length: 5 }, (_, i) => ({ markdown: 'x'.repeat(40), i }));
  assert.deepEqual(batchUnits(units, 100, 10).map((b) => b.length), [2, 2, 1]);
  assert.deepEqual(batchUnits(units, 10_000, 2).map((b) => b.length), [2, 2, 1]);
});

// ─── 2. Reader states ───────────────────────────────────────────────────────

test('reader states: load, play, pause, jumps, the end, and errors', () => {
  let s = readerReducer(INITIAL_READER, { type: 'load' });
  assert.equal(s.status, 'loading');
  assert.equal(readerActive(s), true);
  s = readerReducer(s, { type: 'loaded', total: 3 });
  assert.deepEqual(s, { status: 'playing', position: 0, total: 3, finished: false, error: null });
  assert.equal(readerReducer(s, { type: 'prev' }), s, 'no paragraph before the first');
  s = readerReducer(s, { type: 'next' });
  assert.equal(s.position, 1);
  s = readerReducer(s, { type: 'pause' });
  assert.equal(s.status, 'paused');
  assert.equal(readerReducer(s, { type: 'item-ended' }), s, 'a paused reader does not advance');
  s = readerReducer(s, { type: 'next' });
  assert.equal(s.position, 2);
  assert.equal(readerReducer(s, { type: 'next' }), s, 'no paragraph after the last');
  s = readerReducer(s, { type: 'play' });
  s = readerReducer(s, { type: 'item-ended' });
  assert.deepEqual(s, { status: 'idle', position: 0, total: 3, finished: true, error: null });
  assert.equal(readerActive(s), false);
  s = readerReducer(s, { type: 'play' });
  assert.equal(s.status, 'playing');
  assert.equal(s.position, 0, 'Play after the end reads from the top');
  s = readerReducer(s, { type: 'seek', position: 9 });
  assert.equal(s.position, 2, 'a seek is clamped');
  s = readerReducer(s, { type: 'failed', error: 'tts down' });
  assert.equal(s.status, 'paused');
  assert.equal(s.error, 'tts down');
  s = readerReducer(s, { type: 'stop' });
  assert.deepEqual([s.status, s.position, s.error], ['idle', 0, null]);
  s = readerReducer(s, { type: 'seek', position: 1 });
  assert.deepEqual([s.status, s.position], ['paused', 1], 'a click before Play picks the start');
  assert.equal(readerReducer(readerReducer(INITIAL_READER, { type: 'load' }), { type: 'loaded', total: 0 }).error, 'nothing-to-read');
  assert.equal(readerReducer(readerReducer(INITIAL_READER, { type: 'load' }), { type: 'failed', error: 'x' }).status, 'idle');
});

test('reader states: the conversation suspends the reading and keeps its place', () => {
  let s = { status: 'playing', position: 4, total: 9, finished: false, error: null };
  s = readerReducer(s, { type: 'call' });
  assert.deepEqual([s.status, s.position], ['conversation', 4]);
  assert.equal(readerReducer(s, { type: 'next' }), s, 'no jumping while talking');
  assert.equal(readerReducer(s, { type: 'item-ended' }), s);
  assert.equal(readerReducer(s, { type: 'interrupted' }), s);
  const back = readerReducer(s, { type: 'resume' });
  assert.deepEqual([back.status, back.position], ['playing', 4]);
  const quiet = readerReducer(s, { type: 'conversation-idle' });
  assert.deepEqual([quiet.status, quiet.position], ['paused', 4]);
  assert.equal(readerReducer({ ...s, status: 'idle' }, { type: 'call' }).status, 'idle', 'nothing to suspend');
  const lost = readerReducer({ ...s, status: 'playing' }, { type: 'interrupted' });
  assert.deepEqual([lost.status, lost.position], ['paused', 4]);
});

// ─── 3. The controller ──────────────────────────────────────────────────────

const flush = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

function harness({ failText = null } = {}) {
  const log = { speakable: 0, synth: [], voices: [] };
  const deps = {
    speakable: async (units) => {
      log.speakable += 1;
      return units.map((md) => {
        if (md.startsWith('|')) return []; // a table: nothing to hear
        if (md === 'Two chunks.') return ['Two', 'chunks.'];
        return [md.replace(/^#+\s*/, '')];
      });
    },
    synthesize: (text) => {
      log.synth.push(text);
      if (text === failText) return Promise.reject(new Error('tts down'));
      return Promise.resolve({ text });
    },
    beginReading: (_key, onLost) => {
      const voice = {
        lost: false, released: false, paused: false, heard: [], current: null,
        play(blob) {
          if (voice.lost) return Promise.resolve('cut');
          voice.heard.push(blob.text);
          return new Promise((resolve) => { voice.current = { text: blob.text, resolve }; });
        },
        pause() { voice.paused = true; },
        async resume() { voice.paused = false; return !voice.lost; },
        stopClip() { const c = voice.current; voice.current = null; c?.resolve('ended'); },
        release() { voice.released = true; voice.lost = true; const c = voice.current; voice.current = null; c?.resolve('cut'); },
        /** Another voice took the speaker. */
        takeOver() { voice.lost = true; const c = voice.current; voice.current = null; c?.resolve('cut'); onLost(); },
        /** The clip being heard plays to its end. */
        async finish() { const c = voice.current; voice.current = null; c?.resolve('ended'); await flush(); },
      };
      log.voices.push(voice);
      return voice;
    },
  };
  const controller = new ReadAloudController(deps, 'report:r1');
  controller.setUnits([
    { index: 0, markdown: '# Title' },
    { index: 1, markdown: '| a | b |' },
    { index: 2, markdown: 'Two chunks.' },
    { index: 3, markdown: 'Last one.' },
  ]);
  const voice = () => log.voices.at(-1);
  return { controller, log, voice };
}

test('controller: reads chunk after chunk, pauses in place, resumes without fetching again, and finishes', async () => {
  const { controller, log, voice } = harness();
  await controller.play();
  await flush();
  assert.equal(log.speakable, 1);
  assert.deepEqual(controller.items.map((i) => i.unit), [0, 2, 3], 'the table is skipped');
  assert.equal(controller.state.status, 'playing');
  assert.equal(controller.currentUnit, 0);
  assert.equal(voice().current.text, 'Title');
  assert.ok(log.synth.includes('Two'), 'the next chunk is fetched while one plays');

  await voice().finish();
  assert.equal(controller.currentUnit, 2, 'position 1 is unit 2 — the block on screen');
  assert.equal(voice().current.text, 'Two');

  controller.pause();
  assert.equal(controller.state.status, 'paused');
  assert.equal(voice().paused, true);
  await controller.play();
  await flush();
  assert.equal(voice().paused, false, 'the same clip goes on');
  assert.equal(log.voices.length, 1);
  await voice().finish();
  assert.equal(voice().current.text, 'chunks.');
  assert.equal(log.synth.filter((t) => t === 'Two').length, 1, 'nothing is synthesized twice');

  await voice().finish();
  assert.equal(voice().current.text, 'Last one.');
  await voice().finish();
  assert.deepEqual(controller.state, { status: 'idle', position: 0, total: 3, finished: true, error: null });
  assert.equal(voice().released, true, 'the voice is given back (queued voice notices play)');
  controller.dispose();
});

test('controller: next / prev / a clicked paragraph read from there; stop gives the voice back', async () => {
  const { controller, voice } = harness();
  await controller.play();
  await flush();
  controller.next();
  await flush();
  assert.equal(voice().current.text, 'Two');
  controller.seek(2);
  await flush();
  assert.equal(voice().current.text, 'Last one.');
  controller.prev();
  await flush();
  assert.equal(voice().current.text, 'Two');
  controller.stop();
  assert.equal(controller.state.status, 'idle');
  assert.equal(voice().released, true);
  controller.dispose();
});

test('controller: "리포터" suspends the reading, the conversation keeps its place, "계속 읽어" reads that paragraph again', async () => {
  const { controller, log, voice } = harness();
  await controller.play();
  await flush();
  await voice().finish();
  await voice().finish(); // into the second chunk of "Two chunks."
  assert.equal(voice().current.text, 'chunks.');

  // Heard while reading → a call.
  const route = routeUtterance('리포터, 이 숫자 어디서 나왔어?', {
    status: controller.state.status, reading: controller.currentItem.text, operators: [],
  });
  assert.deepEqual(route, { kind: 'call', question: '이 숫자 어디서 나왔어?' });
  controller.suspendForConversation();
  assert.deepEqual([controller.state.status, controller.state.position], ['conversation', 1]);
  assert.equal(voice().released, true, 'the answer gets the speaker');
  controller.next();
  assert.equal(controller.state.position, 1, 'no jumping while talking');

  // In the conversation "계속 읽어" is a command.
  const back = routeUtterance('계속 읽어', { status: 'conversation', reading: '', operators: [] });
  assert.deepEqual(back, { kind: 'command', command: 'resume' });
  controller.resumeFromConversation();
  await flush();
  assert.equal(controller.state.status, 'playing');
  assert.equal(log.voices.length, 2, 'a fresh voice for the reading');
  assert.equal(voice().current.text, 'Two', 'the interrupted paragraph is read again from its start');

  // "그만" ends it; a quiet conversation keeps the place paused.
  controller.suspendForConversation();
  controller.conversationIdle();
  assert.deepEqual([controller.state.status, controller.state.position], ['paused', 1]);
  controller.stop();
  assert.equal(controller.state.status, 'idle');
  controller.dispose();
});

test('controller: another voice taking the speaker pauses the reading; a failed chunk can be retried', async () => {
  const { controller, voice } = harness();
  await controller.play();
  await flush();
  voice().takeOver();
  await flush();
  assert.equal(controller.state.status, 'paused');
  await controller.play();
  await flush();
  assert.equal(controller.state.status, 'playing');
  assert.equal(voice().current.text, 'Title', 'a lost clip starts again on a new voice');
  controller.dispose();

  const failing = harness({ failText: 'Two' });
  await failing.controller.play();
  await flush();
  await failing.voice().finish();
  assert.equal(failing.controller.state.status, 'paused');
  assert.equal(failing.controller.state.error, 'tts down');
  assert.equal(failing.controller.state.position, 1);
  assert.equal(failing.log.synth.filter((t) => t === 'Two').length, 1);
  await failing.controller.play();
  await flush();
  assert.equal(failing.log.synth.filter((t) => t === 'Two').length, 2, 'Play asks for the failed chunk again');
  failing.controller.dispose();
});

test('controller: a report with nothing to hear says so', async () => {
  const { controller } = harness();
  controller.setUnits([{ index: 0, markdown: '| a |' }]);
  await controller.play();
  await flush();
  assert.deepEqual([controller.state.status, controller.state.error], ['idle', 'nothing-to-read']);
  controller.dispose();
});

// ─── 4. What was heard ──────────────────────────────────────────────────────

test('"리포터" is a call only at the start of an utterance, exactly as it sounds', () => {
  assert.deepEqual(matchReporterCall('리포터'), { rest: '' });
  assert.deepEqual(matchReporterCall('리포터!'), { rest: '' });
  assert.deepEqual(matchReporterCall('헤이 리포터'), { rest: '' });
  assert.deepEqual(matchReporterCall('리포터야 이거 무슨 뜻이야'), { rest: '이거 무슨 뜻이야' });
  assert.deepEqual(matchReporterCall('리포터, 이 숫자 어디서 나왔어?'), { rest: '이 숫자 어디서 나왔어?' });
  assert.deepEqual(matchReporterCall('레포터 잠깐'), { rest: '잠깐' });
  assert.deepEqual(matchReporterCall('Reporter, what does this mean?'), { rest: 'what does this mean?' });
  assert.equal(matchReporterCall('리포트'), null, 'the report itself is not the Reporter');
  assert.equal(matchReporterCall('리포트 다시 읽어 줘'), null);
  assert.equal(matchReporterCall('리포터들은 현장에 있었다'), null, 'a sentence about reporters');
  assert.equal(matchReporterCall('이 리포터가 쓴 기사'), null, 'not at the start');
  assert.equal(matchReporterCall(''), null);
});

test('conversation commands are whole utterances', () => {
  for (const said of ['계속 읽어', '계속 읽어줘', '계속', '이어서 읽어 주세요', '다시 읽어', '읽어줘', 'continue', 'keep reading']) {
    assert.equal(readerCommand(said), 'resume', said);
  }
  for (const said of ['그만', '그만해요', '그만 읽어', '멈춰', '끝내자', '됐어', 'stop', "that's enough"]) {
    assert.equal(readerCommand(said), 'stop', said);
  }
  assert.equal(readerCommand('다시'), null, '"again" alone asks nothing');
  assert.equal(readerCommand('계속 읽기 전에 하나만 물어볼게'), null, 'a question that mentions reading');
  assert.equal(readerCommand('그만큼 늘어난 이유가 뭐야'), null);
});

test('routing: reading hears only the call (and operators); the conversation hears everything but fillers', () => {
  const operators = [{ id: 'op-j', name: '자비스', aliases: [] }];
  const reading = '리포터 기능을 소개합니다. 이번 주 매출은 늘었습니다.';
  const playing = { status: 'playing', reading, operators };
  assert.deepEqual(routeUtterance('리포터', playing), { kind: 'call', question: '' });
  assert.deepEqual(routeUtterance('리포터 그만', playing), { kind: 'command', command: 'stop' });
  assert.deepEqual(routeUtterance('리포터 계속 읽어', playing), { kind: 'ignore' }, 'already reading');
  assert.deepEqual(routeUtterance('리포터 기능을 소개합니다', playing), { kind: 'ignore' }, 'its own voice through the microphone');
  assert.deepEqual(routeUtterance('오늘 점심 뭐 먹지', playing), { kind: 'ignore' }, 'talk in the room is not for the reader');
  assert.deepEqual(routeUtterance('음', playing), { kind: 'ignore' });
  const toOperator = routeUtterance('헤이 자비스 빌드 상태 알려 줘', playing);
  assert.equal(toOperator.kind, 'operator');
  assert.equal(toOperator.match.operator.id, 'op-j');

  const talking = { status: 'conversation', reading, operators };
  assert.deepEqual(routeUtterance('이 숫자는 어디서 나왔어?', talking), { kind: 'question', text: '이 숫자는 어디서 나왔어?' });
  assert.deepEqual(routeUtterance('리포터 이 숫자는 뭐야', talking), { kind: 'question', text: '이 숫자는 뭐야' });
  assert.deepEqual(routeUtterance('리포터', talking), { kind: 'ignore' }, 'already listening');
  assert.deepEqual(routeUtterance('계속 읽어', talking), { kind: 'command', command: 'resume' });
  assert.deepEqual(routeUtterance('그만', talking), { kind: 'command', command: 'stop' });
  assert.equal(routeUtterance('헤이 자비스', talking).kind, 'operator');
  assert.deepEqual(routeUtterance('어', talking), { kind: 'ignore' });

  for (const status of ['idle', 'paused', 'loading']) {
    assert.deepEqual(routeUtterance('리포터', { status, reading, operators }), { kind: 'ignore' }, `${status}: the microphone is not this screen's`);
  }
});

test('"리포터" never wakes an operator, and an operator name never calls the Reporter', () => {
  const operators = [
    { id: 'a', name: '자비스', aliases: [] },
    { id: 'b', name: '롤프', aliases: ['Rolf'] },
    { id: 'c', name: '리사', aliases: [] },
  ];
  for (const said of ['리포터', '헤이 리포터', '리포터야', '리포터 이거 뭐야']) {
    assert.equal(matchWake(said, operators), null, said);
  }
  for (const said of ['헤이 롤프', '자비스야', '헤이 리사']) {
    assert.equal(matchReporterCall(said), null, said);
  }
});

test('the reading echo is recognised only when it is long enough to be sure', () => {
  assert.equal(isReadingEcho('이번 주 매출은 늘었습니다', '이번 주 매출은 늘었습니다. 서울이 앞섰습니다.'), true);
  assert.equal(isReadingEcho('매출', '이번 주 매출은 늘었습니다.'), false, 'two syllables prove nothing');
  assert.equal(isReadingEcho('리포터 질문 있어', '이번 주 매출은 늘었습니다.'), false);
});

test('the Reporter ends its answer with [[resume]] or [[stop]] when asked to go on or to stop', () => {
  assert.deepEqual(splitAnswerMarker('네, 이어서 읽을게요. [[resume]]'), { text: '네, 이어서 읽을게요.', then: 'resume' });
  assert.deepEqual(splitAnswerMarker('알겠습니다.\n\n[[ stop ]]'), { text: '알겠습니다.', then: 'stop' });
  assert.deepEqual(splitAnswerMarker('레포트에 따르면 12% 늘었습니다.'), { text: '레포트에 따르면 12% 늘었습니다.', then: null });
  assert.deepEqual(splitAnswerMarker('[[resume]]'), { text: '', then: 'resume' });
  // Repeated calls do not carry regex state over.
  assert.equal(splitAnswerMarker('a [[stop]]').then, 'stop');
  assert.equal(splitAnswerMarker('b [[stop]]').then, 'stop');
});
