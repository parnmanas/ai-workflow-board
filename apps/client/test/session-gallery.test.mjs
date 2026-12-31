import { ui } from './helpers/i18n.mjs';
// 세션 이미지 뷰어의 이전/다음 (2026-12-31).
//
// 전사의 그림은 화면에 보이는 것부터 아무 순서로나 불려 온다. 뷰어가 "불려 온 순서"대로 목록을 만들어, 다음을 누르면
// 엉뚱한 그림이 나오고 아직 안 불러온 그림은 빠져 있었다. 순서는 전사에 보이는 자리가 정한다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setupDom, mount, click, React, act } from './helpers/jsdom.mjs';
import SessionTranscript from '../src/components/sessions/SessionTranscript.tsx';
import { buildTranscript } from '../src/components/sessions/sessionTranscript.logic.ts';

const at = new Date().toISOString();
const answer = (id, text) => ({ id, type: 'text', turn_id: `turn-${id}`, payload: { text }, created_at: at });
const picture = (id, ref) => ({ id, type: 'image', turn_id: `turn-${id}`, payload: { image_ref: ref, mime_type: 'image/png' }, created_at: at });

/** 다섯 장: 답 속의 로컬 그림 셋(한 답에 둘) + 이미지 이벤트 둘. */
const FIVE = [
  answer('a', 'first\n\n![one](/shots/1.png)\n\n![two](/shots/2.png)'),
  picture('b', '3.png'),
  answer('c', '![four](/shots/4.png)'),
  picture('d', '5.png'),
];

const settle = () => act(async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });

function setup(t, events = FIVE) {
  const dom = setupDom();
  const watched = new Map();
  const previous = globalThis.IntersectionObserver;
  globalThis.IntersectionObserver = class {
    constructor(callback) { this.callback = callback; }
    observe(target) { watched.set(target, this.callback); }
    unobserve() {}
    disconnect() {}
  };
  const reads = [];
  const broken = new Set();
  const live = new Set();
  const load = async (path) => {
    const file = path.split('/').pop();
    reads.push(file);
    if (broken.has(file)) throw new Error(`${file} is not there`);
    return Object.assign(new Blob([file], { type: 'image/png' }), { file });
  };
  t.mock.method(URL, 'createObjectURL', (blob) => { const url = `blob:${blob.file}#${reads.length}`; live.add(url); return url; });
  t.mock.method(URL, 'revokeObjectURL', (url) => { live.delete(url); });
  const element = (list) => React.createElement(SessionTranscript, {
    blocks: buildTranscript(list.map((event, i) => ({ ...event, seq: i + 1 }))),
    decidingRequestId: null, permissionsEnabled: true, onDecidePermission() {}, loadImage: load, loadLocalImage: load,
  });
  const view = mount(element(events));
  let mounted = true;
  const close = () => { if (mounted) view.unmount(); mounted = false; };
  t.after(() => {
    close();
    dom.cleanup();
    if (previous === undefined) delete globalThis.IntersectionObserver; else globalThis.IntersectionObserver = previous;
  });
  const dialog = () => view.container.querySelector('[data-testid="media-lightbox"]');
  return {
    view, reads, broken, live, dialog, close,
    /** 전사의 몇 번째 자리가 화면 가까이 온 것처럼 불러오게 한다. */
    async scrollTo(place) {
      const node = view.container.querySelectorAll('[data-session-media]')[place];
      await act(async () => { watched.get(node)?.([{ isIntersecting: true, target: node }]); });
      await settle();
    },
    async open(place) {
      click(view.container.querySelectorAll('[data-session-media]')[place].querySelector('button'));
      await settle();
    },
    async step(to) { click(dialog().querySelector(`[data-testid="media-lightbox-${to}"]`)); await settle(); },
    async press(key) { act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })); }); await settle(); },
    async show(list) { view.rerender(element(list)); await settle(); },
    /** "3.png 3 / 5" — 보이는 그림과 자리. */
    now() {
      const src = dialog()?.querySelector('[data-testid="zoom-stage"] img')?.getAttribute('src') ?? '';
      return `${/blob:(.+)#/.exec(src)?.[1] ?? '-'} ${dialog()?.querySelector('[data-testid="media-lightbox-counter"]')?.textContent}`;
    },
  };
}

test('뒤죽박죽 불려 와도 이전/다음은 전사에 보이는 순서이고, 아직 안 불러온 그림도 제자리에 있다', async (t) => {
  const s = setup(t);
  await s.scrollTo(3); // 넷째가 먼저, 그다음 첫째 — 나머지는 아직 화면에 온 적이 없다.
  await s.scrollTo(0);
  assert.deepEqual(s.reads, ['4.png', '1.png']);
  await s.open(3);
  assert.equal(s.now(), '4.png 4 / 5');
  await s.step('prev');
  assert.equal(s.now(), '3.png 3 / 5');
  await s.press('ArrowLeft');
  assert.equal(s.now(), '2.png 2 / 5');
  for (const place of ['3.png 3 / 5', '4.png 4 / 5', '5.png 5 / 5']) {
    await s.press('ArrowRight');
    assert.equal(s.now(), place);
  }
  assert.deepEqual([...s.reads].sort(), ['1.png', '2.png', '3.png', '4.png', '5.png'], '왔다 갔다 해도 한 파일은 한 번만 읽는다');
});

test('양 끝에서 멈춘다 — 마지막 다음에 첫 그림이 나오지 않고, 끝의 버튼을 눌러도 뷰어가 닫히지 않는다', async (t) => {
  const s = setup(t);
  await s.scrollTo(4);
  await s.open(4);
  const button = (to) => s.dialog().querySelector(`[data-testid="media-lightbox-${to}"]`);
  assert.equal(button('next').getAttribute('aria-disabled'), 'true');
  assert.equal(button('prev').getAttribute('aria-disabled'), 'false');
  await s.step('next');
  await s.press('ArrowRight');
  assert.equal(s.now(), '5.png 5 / 5');
  for (let i = 0; i < 5; i++) await s.step('prev');
  assert.equal(s.now(), '1.png 1 / 5');
  assert.equal(button('prev').getAttribute('aria-disabled'), 'true');
});

test('같은 그림이 두 번 나오면 누른 자리의 이웃으로 넘어간다', async (t) => {
  const s = setup(t, [answer('a', '![x](/shots/1.png)'), answer('b', '![x](/shots/same.png)'), answer('c', '![x](/shots/2.png)'), answer('d', '![x](/shots/same.png)'), answer('e', '![x](/shots/3.png)')]);
  await s.scrollTo(1);
  await s.scrollTo(3);
  await s.open(3);
  assert.equal(s.now(), 'same.png 4 / 5');
  await s.step('next');
  assert.equal(s.now(), '3.png 5 / 5');
  await s.press('Escape');
  await s.open(1);
  await s.step('prev');
  assert.equal(s.now(), '1.png 1 / 5');
});

test('보는 동안 앞뒤로 그림이 늘어도 보던 그림에 머물고, 늘어난 그림으로 이어진다', async (t) => {
  const s = setup(t);
  await s.scrollTo(0);
  await s.open(0);
  assert.equal(s.now(), '1.png 1 / 5');
  await s.show([picture('older', '0.png'), ...FIVE, picture('newer', '6.png')]);
  assert.equal(s.now(), '1.png 2 / 7');
  await s.step('prev');
  assert.equal(s.now(), '0.png 1 / 7');
});

test('재접속으로 전사가 새로 만들어져도 보던 그림은 그대로 있고, 넘기면 새 전사의 이웃이 나온다', async (t) => {
  const s = setup(t);
  await s.scrollTo(2);
  await s.open(2);
  const shown = s.dialog().querySelector('img');
  const rebuilt = FIVE.map((event) => ({ ...event, id: `history-${event.id}` }));
  await s.show(rebuilt);
  assert.ok(s.dialog().querySelector('img') === shown, '보던 그림(확대·위치 포함)을 건드리지 않는다');
  await s.step('next');
  assert.equal(s.now(), '4.png 4 / 5');
  // 다시 읽은 전사에 앞부분이 없으면 열어 둔 목록으로 계속 넘긴다.
  await s.show([rebuilt[3]].map((event) => ({ ...event, id: 'tail' })));
  await s.step('prev');
  assert.equal(s.now(), '3.png 3 / 5');
  await s.step('prev');
  assert.equal(s.now(), '2.png 2 / 5');
  await s.press('Escape');
  assert.equal(Boolean(s.dialog()), false);
});

test('못 읽은 그림은 사유를 보이고, 다시 시도하거나 다시 넘어오면 읽는다', async (t) => {
  const s = setup(t);
  await s.scrollTo(0);
  s.broken.add('2.png');
  await s.open(0);
  await s.step('next');
  const failed = () => s.dialog().querySelector('[data-testid="media-lightbox-broken"]');
  assert.match(failed().textContent, /2\.png is not there/);
  const tried = s.reads.filter((file) => file === '2.png').length;
  await settle();
  assert.equal(s.reads.filter((file) => file === '2.png').length, tried, '저절로 되풀이해 읽지 않는다');
  await s.step('next');
  assert.equal(s.now(), '3.png 3 / 5');
  s.broken.clear();
  await s.step('prev');
  assert.equal(s.now(), '2.png 2 / 5');

  s.broken.add('5.png');
  await s.step('next');
  await s.step('next');
  await s.step('next');
  s.broken.clear();
  click([...failed().querySelectorAll('button')].find((button) => button.textContent === ui('다시 시도')));
  await settle();
  assert.equal(s.now(), '5.png 5 / 5');
});

test('뷰어가 직접 읽은 파일은 닫거나 떠날 때 놓아 준다', async (t) => {
  const s = setup(t);
  await s.scrollTo(0);
  await s.open(0);
  await s.step('next');
  assert.ok(s.live.size > 1);
  await s.press('Escape');
  assert.deepEqual([...s.live].map((url) => /blob:(.+)#/.exec(url)[1]), ['1.png'], '전사가 보이고 있는 그림만 남는다');
  await s.open(0);
  await s.step('next');
  s.close();
  assert.equal(s.live.size, 0);
});
