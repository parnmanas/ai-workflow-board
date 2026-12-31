// 티켓 댓글의 그림도 화면에 보이는 순서로 넘어간다 (2026-12-31).
// 답글은 원글 아래에 오래된 것부터 놓이는데, 뷰어는 서버가 준 순서(새것부터)를 따라 이웃이 뒤바뀌어 있었다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setupDom, click, React, act } from './helpers/jsdom.mjs';
import { mountWithBoardStream } from './helpers/boardStream.mjs';
import { MemoryRouter } from 'react-router-dom';
import { NotificationProvider } from '../src/contexts/NotificationContext.tsx';
import CommentList from '../src/components/CommentList.tsx';
import { api } from '../src/api.ts';

const h = React.createElement;

function comment(id, minute, parent = null) {
  return {
    id, ticket_id: 'ticket', author: 'Someone', author_type: 'user', type: 'note', content: id, parent_id: parent,
    created_at: `2026-12-31T01:${String(minute).padStart(2, '0')}:00.000Z`,
    attachments: [{ id: `file-${id}`, file_name: `${id}.png`, file_mimetype: 'image/png', file_size: 10 }],
  };
}

test('댓글 그림의 이전/다음은 화면에 놓인 순서다', async (t) => {
  const dom = setupDom();
  t.mock.method(api, 'getSetupStatus', async () => ({ needs_setup: false }));
  const previousStorage = globalThis.localStorage;
  globalThis.localStorage = dom.window.localStorage;
  // 가상 목록은 스크롤 칸의 크기로 그릴 줄을 정한다 — jsdom 은 크기가 없다.
  for (const [name, value] of [['offsetWidth', 800], ['offsetHeight', 2000]]) {
    Object.defineProperty(dom.window.HTMLElement.prototype, name, { configurable: true, get() { return value; } });
  }
  // 서버는 새것부터 준다.
  const comments = [
    comment('newest', 9), comment('reply-late', 8, 'question'), comment('reply-early', 5, 'question'),
    comment('question', 3), comment('oldest', 1),
  ];
  const view = mountWithBoardStream(h(NotificationProvider, null, h(CommentList, { comments })), {
    wrap: (tree) => h(MemoryRouter, null, tree),
  });
  t.after(() => {
    view.unmount();
    dom.cleanup();
    if (previousStorage === undefined) delete globalThis.localStorage; else globalThis.localStorage = previousStorage;
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

  const pictures = [...view.container.querySelectorAll('[data-comment-id] img[alt$=".png"]')];
  const onScreen = pictures.map((img) => img.getAttribute('alt'));
  assert.deepEqual(onScreen, ['newest.png', 'question.png', 'reply-early.png', 'reply-late.png', 'oldest.png']);

  click(pictures[0]);
  const viewer = () => view.container.querySelector('[data-testid="media-lightbox"]');
  const seen = [viewer().getAttribute('aria-label')];
  for (let i = 1; i < onScreen.length; i++) {
    click(viewer().querySelector('[data-testid="media-lightbox-next"]'));
    seen.push(viewer().getAttribute('aria-label'));
  }
  assert.deepEqual(seen, onScreen);
});
