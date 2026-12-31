// 3D models that an answer names by their path (docs/agent-sessions.md "답에 적은 3D 모델"): what is loaded when, what is said about
// it, and how it opens large among the pictures of the session. jsdom has no WebGL; session-model.e2e.mjs looks at the drawing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setupDom, mount, click, React, act } from './helpers/jsdom.mjs';
import { ui, uiPattern } from './helpers/i18n.mjs';
import { api } from '../src/api.ts';
import { splitMarkdownImages } from '../src/components/sessions/markdownImages.ts';
import SessionTranscript from '../src/components/sessions/SessionTranscript.tsx';

const MB = 1024 * 1024;
const brick = (name, up) => `o ${name}\n${[[0, 0], [60, 0], [60, 40], [0, 40]].flatMap(([x, z]) => [[x, up, z], [x, up + 8, z]]).map((v) => `v ${v.join(' ')}`).join('\n')}\n`
  + `${[[1, 3, 5, 7], [2, 8, 6, 4], [1, 2, 4, 3], [3, 4, 6, 5], [5, 6, 8, 7], [7, 8, 2, 1]].map((f) => `f ${f.map((i) => i - 9).join(' ')}`).join('\n')}\n`;
const OBJ = `${brick('Base', 0)}${brick('Lid', 8)}`;

test('files of 3D models are taken out of the text, whether written as a picture or as a link', () => {
  const model = (alt, target) => ({ kind: 'model', alt, target, source: 'local' });
  assert.deepEqual(splitMarkdownImages('Here it is:\n![Pen tray](.awb/3d/pen tray (2).step)\nAlso [for printing](E:\\out\\tray.3MF).'), [
    { kind: 'text', text: 'Here it is:' }, model('Pen tray', '.awb/3d/pen tray (2).step'), { kind: 'text', text: 'Also ' }, model('for printing', 'E:\\out\\tray.3MF'), { kind: 'text', text: '.' },
  ]);
  for (const text of ['`![a](a.step)`', '```\n![a](a.stl)\n```', '[a](https://example.com/a.step)', '[a](a.stepped)', '![a](a.ste']) {
    assert.deepEqual(splitMarkdownImages(text).filter(({ kind }) => kind === 'model'), [], text);
  }
});

const settle = async (until = () => false) => { for (let i = 0; i < 60 && !until(); i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); }); };

/** `load` answers for a path; `null` for a transcript that has nothing to load from. */
function transcript(t, text, load) {
  const dom = setupDom();
  const asked = [];
  const urls = new Set();
  const { createObjectURL, revokeObjectURL } = URL;
  t.mock.method(URL, 'createObjectURL', (blob) => { const url = createObjectURL.call(URL, blob); urls.add(url); return url; });
  t.mock.method(URL, 'revokeObjectURL', (url) => { urls.delete(url); revokeObjectURL.call(URL, url); });
  const loadLocalModel = load && (async (path, options = {}) => { asked.push({ path, ...options }); return load(path, options, asked.length); });
  const element = (answer) => React.createElement(SessionTranscript, {
    blocks: [{ kind: 'assistant', key: 'answer', text: answer }], decidingRequestId: null, permissionsEnabled: true, onDecidePermission() {}, loadLocalModel: loadLocalModel ?? undefined,
    loadLocalImage: async () => new Blob(['picture'], { type: 'image/png' }),
  });
  const view = mount(element(text));
  let mounted = true;
  const leave = () => { if (mounted) view.unmount(); mounted = false; };
  t.after(() => { leave(); dom.cleanup(); });
  const $ = (selector) => view.container.querySelector(selector);
  return {
    asked, urls, leave, $,
    rerender: (answer) => view.rerender(element(answer)),
    block: () => $('[data-block="markdown-model"]'),
    button: (name) => [...view.container.querySelectorAll('button')].find((node) => (node.getAttribute('aria-label') ?? node.textContent) === ui(name)),
    press: (node) => { assert.ok(node, 'there is something to press'); act(() => { click(node); }); },
  };
}
const whole = (text) => ({ file: new Blob([text]), size: text.length });

test('a model is loaded from the host and says how large it is and how many parts it has', async (t) => {
  const page = transcript(t, 'Done.\n\n![Pen tray](.awb/3d/tray.obj)', () => whole(OBJ));
  await settle(() => page.block().textContent.includes('×'));
  assert.deepEqual(page.asked.map(({ path, upTo }) => [path, upTo]), [['.awb/3d/tray.obj', 8 * MB]]);
  assert.match(page.block().textContent, /Pen tray — \.awb\/3d\/tray\.obj/);
  assert.ok(page.block().textContent.includes(`60 × 40 × 16 · ${ui('{0} parts', { 0: 2 })}`), page.block().textContent);
  assert.equal(page.$('canvas').getAttribute('aria-label'), ui('{0}, 3D model', { 0: 'Pen tray' }));
  const download = page.$('a[download]');
  assert.equal(download.getAttribute('download'), 'tray.obj');
  assert.ok(page.urls.has(download.getAttribute('href')));
  page.leave();
  assert.equal(page.urls.size, 0, 'nothing of it stays in memory');
});

test('where nothing can be loaded, the path stays readable', (t) => {
  const page = transcript(t, '![Pen tray](out/tray.step)', null);
  assert.match(page.block().textContent, /Pen tray — out\/tray\.step/);
  assert.equal(Boolean(page.$('canvas')), false);
});

test('a large file waits for a press and then shows how far it is', async (t) => {
  let go;
  const page = transcript(t, '![Engine](engine.obj)', (path, { upTo, onProgress }) => {
    if (upTo) return { file: null, size: 23.3 * MB };
    onProgress(8 * MB, 23.3 * MB);
    return new Promise((resolve) => { go = () => resolve(whole(OBJ)); });
  });
  const press = () => [...page.block().querySelectorAll('button')].find((node) => node.textContent === ui('Load the 3D model ({0} MB)', { 0: '23.3' }));
  await settle(press);
  assert.equal(page.asked.length, 1);
  assert.equal(page.urls.size, 0);
  page.press(press());
  await settle(() => page.block().textContent.includes('8 / 23.3 MB'));
  assert.equal(page.$('[role="status"]').textContent, `${ui('Loading the 3D model…')} 8 / 23.3 MB`);
  assert.equal(page.asked[1].upTo, undefined);
  go();
  await settle(() => page.block().textContent.includes('×'));
  assert.match(page.block().textContent, /60 × 40 × 16/);
});

test('a file that is missing or is no model says so, can be tried again, and can still be downloaded', async (t) => {
  const page = transcript(t, '![Tray](tray.glb)', (path, options, time) => {
    if (time === 1) throw new Error('File not found on the host');
    return whole('this is not a model');
  });
  await settle(() => page.block().textContent.includes('not found'));
  assert.match(page.block().textContent, uiPattern('Could not show the 3D model —'));
  assert.match(page.block().textContent, /File not found on the host/);
  assert.equal(Boolean(page.$('a[download]')), false);
  page.press(page.button('다시 시도'));
  await settle(() => page.$('a[download]') && page.button('다시 시도'));
  assert.ok(page.block().textContent.includes(ui('This file could not be read as a 3D model.')), page.block().textContent);
  assert.equal(page.$('a[download]').getAttribute('download'), 'tray.glb');
});

test('what the host answers is said in the language of the page', async (t) => {
  const answers = [
    ['manager_outdated', 'Update the agent manager on this Runtime Host to show 3D models.', ui('Update the Agent Manager on this host first.')],
    ['not_found', 'No such file on the Runtime Host: /work/tray.step', ui('There is no such file on this host.')],
    ['too_large', 'The 3D model is 130MB — over the 100MB cap.', ui('The file is larger than {0} MB.', { 0: 100 })],
    ['timeout', 'The Runtime Host did not answer in time.', 'The Runtime Host did not answer in time.'],
  ];
  const page = transcript(t, '![Tray](tray.step)', (path, options, time) => {
    const [code, message] = answers[time - 1];
    throw Object.assign(new Error(message), { code });
  });
  for (const [code, message, said] of answers) {
    await settle(() => page.block().textContent.includes(said));
    if (said !== message) assert.ok(!page.block().textContent.includes(message), `${code}: ${page.block().textContent}`);
    if (code !== 'timeout') page.press(page.button('다시 시도'));
  }
  assert.equal(page.asked.length, answers.length);
});

test('another file in the same place leaves nothing of the one before', async (t) => {
  let slow;
  const page = transcript(t, '![A](a.obj)', (path) => (path === 'b.obj' ? new Promise((resolve) => { slow = () => resolve(whole(brick('Base', 0))); }) : whole(OBJ)));
  await settle(() => page.block().textContent.includes('×'));
  page.rerender('![B](b.obj)');
  await settle(() => slow);
  assert.equal(page.urls.size, 0);
  assert.equal(Boolean(page.$('canvas')), false);
  assert.ok(!page.block().textContent.includes('×'), page.block().textContent);
  const { signal } = page.asked[1];
  slow();
  await settle(() => page.block().textContent.includes('×'));
  assert.ok(page.block().textContent.includes('60 × 40 × 8') && !page.block().textContent.includes('·'), page.block().textContent);
  page.leave();
  assert.equal(signal.aborted, true);
});

test('it opens large between the pictures around it, with its parts, and can be taken apart and cut open', async (t) => {
  const page = transcript(t, '![before](a.png)\n\n![Tray](tray.obj)\n\n![after](b.png)', () => whole(OBJ));
  await settle(() => page.block()?.textContent.includes('×') && page.$('img'));
  page.press(page.button('Show the 3D model large'));
  const dialog = () => page.$('[data-testid="media-lightbox"]');
  await settle(() => page.$('.awb-model-panel'));
  assert.match(dialog().textContent, /2 \/ 3/);
  const [parts, apart, cut] = [...page.$('.awb-model-panel').querySelectorAll('button')];
  assert.deepEqual([parts, apart, cut].map((node) => node.textContent), [`${ui('Parts')} 2`, ui('Take apart'), ui('Cut open')]);
  page.press(parts);
  const boxes = [...dialog().querySelectorAll('input[type="checkbox"]')];
  assert.deepEqual(boxes.map((box) => [box.closest('label').textContent, box.checked]), [['Base', true], ['Lid', true]]);
  page.press(boxes[1]);
  assert.equal(boxes[1].checked, false);
  page.press(apart);
  page.press(cut);
  assert.deepEqual([parts, apart, cut].map((node) => node.getAttribute('aria-pressed')), ['true', 'true', 'true']);
  const sliders = [...dialog().querySelectorAll('input[type="range"]')];
  assert.deepEqual(sliders.map((node) => node.getAttribute('aria-label')), [ui('How deep the cut is'), ui('How far the parts are apart')]);

  // The arrow keys belong to a slider while it has the focus, and to the gallery otherwise.
  const key = (target, name) => act(() => { target.dispatchEvent(new window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })); });
  key(sliders[0], 'ArrowRight');
  assert.match(dialog().textContent, /2 \/ 3/);
  key(document.body, 'ArrowRight');
  assert.match(dialog().textContent, /3 \/ 3/);
  key(document.body, 'ArrowLeft');
  key(document.body, 'Escape');
  assert.equal(Boolean(dialog()), false);
});

test('getHostSessionLocalModel stops at the first piece when the file is larger than wanted', async (t) => {
  const dom = setupDom();
  t.after(() => dom.cleanup());
  const previous = globalThis.localStorage;
  globalThis.localStorage = dom.window.localStorage;
  t.after(() => { if (previous === undefined) delete globalThis.localStorage; else globalThis.localStorage = previous; });
  const bytes = Buffer.from('0123456789');
  const asked = [];
  let tag = '"1"';
  t.mock.method(globalThis, 'fetch', async (url, { headers }) => {
    asked.push(headers.Range);
    const start = Number(/^bytes=(\d+)-$/.exec(headers.Range)[1]);
    const end = Math.min(start + 3, 9);
    if (start) tag = asked.length > 5 ? '"2"' : tag;
    return new Response(bytes.subarray(start, end + 1), { status: 206, headers: { 'Content-Range': `bytes ${start}-${end}/10`, ETag: tag } });
  });
  const read = (options) => api.getHostSessionLocalModel('host', 'claude', 'sess', '.awb/3d/tray.step', '/repo', options);
  assert.deepEqual(await read({ upTo: 9 }), { file: null, size: 10 });
  assert.deepEqual(asked, ['bytes=0-']);
  const { file, size } = await read({ upTo: 10 });
  assert.deepEqual([await file.text(), size, asked.length], ['0123456789', 10, 4]);
  assert.match(String(globalThis.fetch.mock.calls[0].arguments[0]), /\/hosts\/host\/claude\/sessions\/sess\/local-model\?path=\.awb%2F3d%2Ftray\.step&cwd=%2Frepo$/);
  await assert.rejects(read(), { message: ui('The file changed while it was loading. Please try again.') });
});
