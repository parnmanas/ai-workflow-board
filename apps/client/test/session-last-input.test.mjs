import test from 'node:test';
import assert from 'node:assert/strict';
import { act, mount, React, setupDom } from './helpers/jsdom.mjs';
import SessionLastInput from '../src/components/sessions/SessionLastInput.tsx';

test('the button for the last message goes by the newest answer about where the message is', t => {
  const dom = setupDom();
  const before = globalThis.IntersectionObserver;
  let tell;
  globalThis.IntersectionObserver = class {
    constructor(answer) { tell = (...ratios) => act(() => answer(ratios.map(intersectionRatio => ({ intersectionRatio })))); }
    observe() {}
    disconnect() {}
  };
  const box = () => ({ current: document.createElement('div') });
  const view = mount(React.createElement(SessionLastInput, {
    input: { kind: 'prompt', key: 'prompt-1', text: 'Latest request' }, inputRef: box(), scrollRef: box(), follow: true,
    hasOlder: false, loadingOlder: false, error: null, loadOlder: async () => {},
  }));
  t.after(() => { view.unmount(); dom.cleanup(); globalThis.IntersectionObserver = before; });
  const shown = () => view.container.querySelectorAll('.awb-session-last-input').length === 1;
  tell(0.03);
  assert.equal(shown(), true);
  tell(1);
  assert.equal(shown(), false);
  // A busy browser hands over several answers at once, the oldest first.
  tell(0.03, 1);
  assert.equal(shown(), false, 'the message came into view');
  tell(1, 0.03);
  assert.equal(shown(), true, 'the message left the view');
});
