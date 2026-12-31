// 3D models in an answer: what the view, the edges and the readers calculate. Drawing itself is checked in a browser (session-model.e2e.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { JSDOM } from 'jsdom';
import { strToU8, zipSync } from 'three/examples/jsm/libs/fflate.module.js';
import { withoutEval } from '../scripts/occt-without-eval.mjs';
import { modelFormatOf, sizeLabel } from '../src/components/model3d/modelFormat.ts';
import { axes, FIELD_OF_VIEW, fitDistance, focus, nearness, pan, START, turn, zoomAt } from '../src/components/model3d/orbit.logic.ts';
import { readModel } from '../src/components/model3d/readModel.ts';
import { sharpEdges } from '../src/components/model3d/sharpEdges.logic.ts';
import { waysOut } from '../src/components/model3d/waysOut.logic.ts';

const dot = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0);
const near = (actual, expected, by, what) => actual.forEach((value, i) => assert.ok(Math.abs(value - expected[i]) <= by, `${what}: ${actual} is not ${expected}`));

/** Where a point of the model shows: pixels from the middle of the view, right and down; and how far it is from the camera. */
function seen(point, orbit, { height, distance }) {
  const { right, up, back } = axes(orbit);
  const from = point.map((value, i) => value - orbit.target[i]);
  const away = distance - nearness(orbit) - dot(from, back);
  const scale = (orbit.zoom * height) / (2 * Math.tan(FIELD_OF_VIEW / 2) * away);
  return [dot(from, right) * scale, -dot(from, up) * scale, away];
}

const FRAME = { height: 480, distance: 460 };
const POINTS = [[60, 20, 45], [-70, 10, 30], [0, 0, 0], [15, -30, -50]];

test('the model follows the finger and never tips over', () => {
  const front = axes(START).back.map((value) => value * 50);
  near(seen(front, START, FRAME).slice(0, 2), [0, 0], 1e-9, 'the nearest point is in the middle');
  assert.ok(seen(front, turn(START, 40, 0, FRAME), FRAME)[0] > 5, 'to the right');
  assert.ok(seen(front, turn(START, 0, 40, FRAME), FRAME)[1] > 5, 'down');
  for (const dy of [1e4, -1e4]) assert.ok(Math.abs(turn(START, 0, dy, FRAME).pitch) < Math.PI / 2);
});

test('what the pointer holds stays under it, however large it is shown, and the camera stays outside of the model', () => {
  const [held] = POINTS;
  const spot = seen(held, START, FRAME);
  let orbit = focus(START, dot(held, axes(START).back));
  for (const point of POINTS) near(seen(point, orbit, FRAME), seen(point, START, FRAME), 1e-6, 'taking hold changes nothing on the screen');
  for (let i = 0; i < 25; i++) orbit = zoomAt(orbit, 1.2, spot[0], spot[1], FRAME);
  assert.equal(orbit.zoom, 30, 'up to thirty times');
  near(seen(held, orbit, FRAME).slice(0, 2), spot, 1e-6, 'under the pointer');
  for (const point of POINTS) assert.ok(seen(point, orbit, FRAME)[2] > 300, 'nothing is behind the camera');
  near(seen(held, pan(orbit, 33, -12, FRAME), FRAME).slice(0, 2), [spot[0] + 33, spot[1] - 12], 1e-6, 'and goes where the pointer goes');
  for (let i = 0; i < 40; i++) orbit = zoomAt(orbit, 1 / 1.2, spot[0], spot[1], FRAME);
  assert.equal(orbit.zoom, 0.4);
});

test('a model cannot be pushed out of reach', () => {
  let orbit = START;
  for (let i = 0; i < 50; i++) orbit = pan(orbit, 900, 700, FRAME);
  assert.ok(Math.hypot(...orbit.target) <= FRAME.distance / 2 + 1e-6);
  for (let yaw = 0; yaw < 7; yaw += 0.5) assert.ok(FRAME.distance - nearness({ ...orbit, yaw }) > 0, 'the camera stays in front of it');
});

test('the whole model fits at every turn and fills the view', () => {
  for (const size of [[180, 40, 70], [66, 162, 87], [100, 100, 100], [200, 2, 150], [5, 300, 5]]) {
    for (const aspect of [4 / 3, 0.5, 2.2]) {
      const frame = { height: 400, distance: fitDistance(size, aspect) };
      let most = 0;
      for (let yaw = 0; yaw < 2 * Math.PI; yaw += 0.1) {
        for (const x of [-1, 1]) for (const y of [-1, 1]) for (const z of [-1, 1]) {
          const [right, down] = seen([(x * size[0]) / 2, (y * size[1]) / 2, (z * size[2]) / 2], { ...START, yaw }, frame);
          most = Math.max(most, Math.abs(right) / (200 * aspect), Math.abs(down) / 200);
        }
      }
      assert.ok(most <= 1, `${size} fits into ${aspect}: ${most}`);
      assert.ok(most > 0.8, `${size} is not small in ${aspect}: ${most}`);
    }
  }
});

test('parts leave by the way that frees them: a lid up, a wheel to its side, a bolt lengthwise', () => {
  const box = (min, max) => ({ min, max });
  const parts = [
    box([0, 0, 0], [100, 60, 40]), // The body.
    box([0, 0, 38], [100, 60, 44]), // Its lid.
    box([-8, 20, 5], [2, 40, 25]), // A wheel on the left.
    box([80, 25, 10], [90, 35, 52]), // A bolt through the lid into the body.
  ];
  const ways = waysOut(parts, 2);
  assert.deepEqual(ways[0], [0, 0, 0], 'the largest stays');
  assert.ok(ways[1][2] > 6 && !ways[1][0] && !ways[1][1], `the lid: ${ways[1]}`);
  assert.ok(ways[2][0] < -2 && !ways[2][1] && !ways[2][2], `the wheel: ${ways[2]}`);
  assert.ok(ways[3][2] > 40 && !ways[3][0] && !ways[3][1], `the bolt: ${ways[3]}`);
  const gone = parts.map(({ min, max }, i) => box(min.map((v, k) => v + ways[i][k]), max.map((v, k) => v + ways[i][k])));
  gone.forEach((a, i) => gone.slice(i + 1).forEach((b, j) => {
    assert.ok([0, 1, 2].some((k) => a.max[k] <= b.min[k] || b.max[k] <= a.min[k]), `${i} and ${i + 1 + j} are free of each other`);
  }));
  // The same model from a file in which y points up.
  const turned = parts.map(({ min, max }) => box([min[0], min[2], -max[1]], [max[0], max[2], -min[1]]));
  assert.ok(waysOut(turned, 1)[1][1] > 6, 'up is y there');
  assert.deepEqual(waysOut([parts[0]], 2), [[0, 0, 0]], 'a single part has nowhere to go');
});

/** A block as bare triangles that look outwards, one side after the other: right, left, back, front, top, bottom. */
function block([w, d, h], sides = [0, 1, 2, 3, 4, 5]) {
  const corners = [[1, 0, 0], [1, 1, 0], [1, 1, 1], [1, 0, 1], [0, 1, 0], [0, 0, 0], [0, 0, 1], [0, 1, 1], [1, 1, 0], [0, 1, 0], [0, 1, 1], [1, 1, 1],
    [0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1], [0, 1, 0], [1, 1, 0], [1, 0, 0], [0, 0, 0]];
  return sides.flatMap((side) => [0, 1, 2, 0, 2, 3].flatMap((k) => { const [x, y, z] = corners[side * 4 + k]; return [x * w, y * d, z * h]; }));
}
const edges = (lines) => lines.points.length / 6;

test('lines are drawn along sharp edges and rims only, and a closed body is known', () => {
  const whole = sharpEdges(block([30, 20, 10]), null, 32);
  assert.equal(edges(whole), 12, 'not the diagonals of its sides');
  assert.equal(whole.solid, true);
  const open = sharpEdges(block([30, 20, 10], [0, 1, 2, 3, 5]), null, 32);
  assert.equal(edges(open), 12, 'the rim of the hole as well');
  assert.equal(open.solid, false);
  const inwards = block([30, 20, 10]);
  for (let i = 0; i < inwards.length; i += 9) inwards.splice(i, 9, ...inwards.slice(i + 6, i + 9), ...inwards.slice(i + 3, i + 6), ...inwards.slice(i, i + 3));
  assert.equal(sharpEdges(inwards, null, 32).solid, false, 'turned inside out it would vanish without its back sides');
  // A line says where the two sides look to that meet there: that is how it knows that it is on the far side.
  for (let i = 0; i < whole.points.length; i += 3) assert.ok(Math.abs(dot([...whole.one.slice(i, i + 3)], [...whole.other.slice(i, i + 3)])) < 1e-6);

  // A bolt of 12 sides: rough, but round, and the file knows that. Only its two ends have an edge.
  const position = [], index = [], faceOf = [];
  for (let i = 0; i < 12; i++) for (const z of [0, 50]) position.push(5 * Math.cos((i * Math.PI) / 6), 5 * Math.sin((i * Math.PI) / 6), z);
  for (let i = 0; i < 12; i++) { const [a, b, c, d] = [2 * i, (2 * i + 2) % 24, 2 * i + 1, (2 * i + 3) % 24]; index.push(a, b, d, a, d, c); faceOf.push(0, 0); }
  for (let i = 1; i < 11; i++) { index.push(0, 2 * i + 2, 2 * i, 1, 2 * i + 1, 2 * i + 3); faceOf.push(1, 2); }
  assert.equal(edges(sharpEdges(position, index, 20)), 36);
  const known = sharpEdges(position, index, 20, faceOf);
  assert.equal(edges(known), 24);
  assert.equal(known.solid, true);
});

test('triangles that are only a line, as CAD programs leave them between larger ones, neither add lines nor open a body', () => {
  const plain = block([30, 20, 10]);
  const lengthOf = ({ points }) => { let sum = 0; for (let i = 0; i < points.length; i += 6) sum += Math.hypot(...[0, 1, 2].map((k) => points[i + k] - points[i + 3 + k])); return sum; };
  assert.equal(Math.round(lengthOf(sharpEdges(plain, null, 32))), 240);
  for (const beside of [0, 1e-6, -1e-6]) { // On the line, and as far beside it as the numbers of a file are exact.
    for (let corner = 0; corner < plain.length; corner += 3) {
      const first = corner - (corner % 9);
      const [a, b, c] = [0, 3, 6].map((ahead) => plain.slice(first + ((corner - first + ahead) % 9)).slice(0, 3));
      const between = a.map((value, k) => value + (b[k] - value) * 0.4 + beside * (k + 1));
      const mesh = plain.toSpliced(first, 9, ...a, ...between, ...c, ...between, ...b, ...c, ...a, ...b, ...between);
      const edges = sharpEdges(mesh, null, 32);
      assert.equal(edges.solid, true);
      assert.equal(Math.round(lengthOf(edges)), 240);
    }
  }
  const tip = [0, 0, 0], end = [30, 0, 0];
  const collapsed = sharpEdges([...plain, ...tip, ...end, ...end, ...tip, ...tip, ...end], null, 32);
  assert.deepEqual([collapsed.solid, edges(collapsed)], [true, 12]);
});

test('kinds of files, and sizes as somebody would measure them', () => {
  assert.deepEqual(['a.step', './Out/B.STP', 'C:\\x\\c.stl', 'd.3mf', 'e.glb?v=1', 'f.obj#top', 'g.gltf', 'step', 'h.step.txt', ''].map(modelFormatOf),
    ['step', 'step', 'stl', '3mf', 'glb', 'obj', null, null, null, null]);
  assert.equal(sizeLabel([179.982, 90, 45.04], 'mm', 'en-US'), '180 × 90 × 45 mm');
  assert.equal(sizeLabel([1200.5, 90, 45.04], '', 'en-US'), '1,200.5 × 90 × 45');
  assert.equal(sizeLabel([0.4, 0.318, 0.2], 'm', 'en-US'), '0.4 × 0.32 × 0.2 m');
});

/** Something browsers have and Node has not. */
function borrow(t, name, value = new JSDOM('').window[name]) {
  const previous = globalThis[name];
  globalThis[name] = value;
  t.after(() => { if (previous === undefined) delete globalThis[name]; else globalThis[name] = previous; });
}
const never = new AbortController().signal;
const colors = (model) => model.parts.map(({ color }) => color);

function glb(change = (json) => json) {
  const position = Buffer.from(new Float32Array(block([1, 1, 1])).buffer);
  const json = change({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0, 1] }],
    nodes: [{ name: 'Case', mesh: 0, scale: [0.4, 0.2, 0.3] }, { name: 'Knob', mesh: 1, scale: [0.1, 0.1, 0.1], translation: [0.1, 0.2, 0.1] }],
    meshes: [0, 1].map((material) => ({ primitives: [{ attributes: { POSITION: 0 }, material }] })),
    materials: [[1, 0, 0, 1], [0, 0, 1, 1]].map((baseColorFactor) => ({ pbrMetallicRoughness: { baseColorFactor } })),
    accessors: [{ bufferView: 0, componentType: 5126, count: 36, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 1] }],
    bufferViews: [{ buffer: 0, byteLength: position.length }], buffers: [{ byteLength: position.length }],
  });
  const text = Buffer.from(JSON.stringify(json));
  const parts = [[0x4e4f534a, Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, 32)])], [0x004e4942, position]]
    .flatMap(([type, data]) => [Buffer.from(new Uint32Array([data.length, type]).buffer), data]);
  const body = Buffer.concat(parts);
  return new Blob([new Uint32Array([0x46546c67, 2, body.length + 12]), body]);
}

test('GLB: named parts where they stand, in metres', async () => {
  const model = await readModel(glb(), 'glb', never);
  assert.deepEqual(model.parts.map(({ name }) => name), ['Case', 'Knob']);
  assert.deepEqual(colors(model), ['#ff0000', '#0000ff']);
  assert.equal(sizeLabel(model.size, model.unit, 'en-US'), '0.4 × 0.3 × 0.3 m');
  near(model.parts[1].box.min.toArray(), [-0.1, 0.05, -0.05], 1e-6, 'measured from the middle, y up');
});

test('a file that points at others on the net reads none of them', async (t) => {
  borrow(t, 'ProgressEvent');
  const asked = [];
  t.mock.method(globalThis, 'fetch', async (request) => { asked.push(String(request.url ?? request)); return new Response(new Uint8Array(4)); });
  await assert.rejects(readModel(glb((json) => ({ ...json, buffers: [{ ...json.buffers[0], uri: 'https://example.com/track.bin' }] })), 'glb', never));
  assert.deepEqual(asked.filter((url) => !url.startsWith('data:')), []);
});

test('STL and OBJ: bare triangles, all of one stuff', async () => {
  const triangles = block([30, 20, 10]);
  const stl = Buffer.alloc(84 + (triangles.length / 9) * 50);
  stl.write('Exported in mm');
  stl.writeUInt32LE(triangles.length / 9, 80);
  triangles.forEach((value, i) => stl.writeFloatLE(value, 84 + Math.floor(i / 9) * 50 + 12 + (i % 9) * 4));
  const model = await readModel(new Blob([stl]), 'stl', never);
  assert.deepEqual([model.parts.length, model.triangles, sizeLabel(model.size, model.unit, 'en-US')], [1, 12, '30 × 20 × 10 mm']);
  near(model.parts[0].box.max.toArray(), [15, 5, 10], 1e-5, 'it stands upright: what was z in the file is up');

  const side = (name, [w, h, d], up, first) => `o ${name}\n${[[0, 0, 0], [w, 0, 0], [w, h, 0], [0, h, 0], [0, 0, d], [w, 0, d], [w, h, d], [0, h, d]].map(([x, y, z]) => `v ${x} ${y + up} ${z}`).join('\n')}\n`
    + `${[[4, 3, 2, 1], [5, 6, 7, 8], [1, 2, 6, 5], [2, 3, 7, 6], [3, 4, 8, 7], [4, 1, 5, 8]].map((f) => `f ${f.map((i) => i + first).join(' ')}`).join('\n')}\n`;
  const obj = await readModel(new Blob([`mtllib https://example.com/a.mtl\n${side('Base', [60, 12, 40], 0, 0)}${side('Lid', [60, 4, 40], 12, 8)}`]), 'obj', never);
  assert.deepEqual([obj.parts.map(({ name }) => name), sizeLabel(obj.size, obj.unit, 'en-US')], [['Base', 'Lid'], '60 × 40 × 16'], 'an OBJ does not say its unit');
  assert.equal(new Set([...colors(obj), ...colors(model)]).size, 1);
});

test('3MF: its unit, its colours, and what stands on the plate', async (t) => {
  borrow(t, 'DOMParser');
  const mesh = (size) => { const p = block(size); return `<mesh><vertices>${Array.from({ length: p.length / 3 }, (_, i) => `<vertex x="${p[3 * i]}" y="${p[3 * i + 1]}" z="${p[3 * i + 2]}"/>`).join('')}</vertices><triangles>${Array.from({ length: p.length / 9 }, (_, i) => `<triangle v1="${3 * i}" v2="${3 * i + 1}" v3="${3 * i + 2}"/>`).join('')}</triangles></mesh>`; };
  const file = zipSync({
    '_rels/.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r" Target="/3D/3dmodel.model" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>'),
    '3D/3dmodel.model': strToU8(`<model unit="inch" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><basematerials id="9"><base name="PLA" displaycolor="#00FF00"/></basematerials>`
      + `<object id="1" name="Tray" type="model" pid="9" pindex="0">${mesh([4, 2, 1])}</object><object id="2" name="Clip" type="model">${mesh([1, 1, 1])}</object></resources>`
      + '<build><item objectid="1"/><item objectid="2" transform="1 0 0 0 1 0 0 0 1 5 0 0"/></build></model>'),
  });
  const model = await readModel(new Blob([file]), '3mf', never);
  assert.deepEqual(model.parts.map(({ name }) => name), ['Tray', 'Clip']);
  assert.equal(sizeLabel(model.size, model.unit, 'en-US'), '6 × 2 × 1 in');
  assert.equal(colors(model)[0], '#00ff00');
  assert.notEqual(colors(model)[1], '#00ff00');
});

test('STEP: a worker reads it, faces keep their own colours, and leaving stops it', async (t) => {
  const triangles = block([30, 20, 10]);
  const answer = { meshes: [{
    name: 'Body', color: [0, 0, 1], position: new Float32Array(triangles), normal: undefined, index: Uint32Array.from({ length: 36 }, (_, i) => i),
    faces: Array.from({ length: 6 }, (_, i) => ({ first: 2 * i, last: 2 * i + 1, color: i === 4 ? [1, 0, 0] : null })),
  }] };
  const workers = [];
  borrow(t, 'Worker', class {
    constructor(url) { this.url = String(url); workers.push(this); }
    postMessage(file) { this.bytes = file.byteLength; if (this.bytes !== 3) queueMicrotask(() => this.onmessage({ data: this.bytes === 1 ? { error: 'not a STEP file' } : answer })); }
    terminate() { this.ended = true; }
  });
  const model = await readModel(new Blob(['ab']), 'step', never);
  assert.match(workers[0].url, /step\.worker\.js$/);
  assert.equal(workers[0].ended, true, 'its memory is given back');
  assert.deepEqual([sizeLabel(model.size, model.unit, 'en-US'), model.surfaces.length, colors(model)], ['30 × 20 × 10 mm', 2, ['#0000ff']]);
  await assert.rejects(readModel(new Blob(['a']), 'step', never), /not a STEP file/);
  const leave = new AbortController();
  const waiting = readModel(new Blob(['abc']), 'step', leave.signal);
  await new Promise((resolve) => setTimeout(resolve, 5));
  leave.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.deepEqual(workers.map(({ ended }) => ended), [true, true, true]);
});

const library = createRequire(import.meta.url).resolve('occt-import-js');

test('the STEP library runs where a page may not build functions from text', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'awb-occt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const changed = join(dir, 'changed.cjs');
  writeFileSync(changed, withoutEval(readFileSync(library, 'utf8')));
  const out = execFileSync(process.execPath, ['--disallow-code-generation-from-strings', '-e', `
    const [changed, wasm, cube] = process.argv.slice(1);
    let text = 'runs';
    try { new Function('return 1'); } catch { text = 'is refused'; }
    require(changed)({ locateFile: () => wasm }).then((occt) => {
      const read = (bytes) => occt.ReadStepFile(new Uint8Array(bytes), { linearUnit: 'millimeter' });
      const { success, meshes: [{ index, attributes: { position } }] } = read(require('node:fs').readFileSync(cube));
      const size = Math.round(Math.max(...position.array) - Math.min(...position.array));
      console.log(JSON.stringify({ text, success, triangles: index.array.length / 3, size, nonsense: read(Buffer.from('nonsense')).success }));
    });`, changed, library.replace(/\.js$/, '.wasm'), join(dirname(library), '../test/testfiles/cube-units/cube-in.step')], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(out.trim().split('\n').pop()), { text: 'is refused', success: true, triangles: 12, size: 1000, nonsense: false }, out);
});

test('another version of the STEP library stops the build instead of the page', () => {
  const source = readFileSync(library, 'utf8');
  assert.throws(() => withoutEval(source.replaceAll('newFunc(Function,params)', 'newFunc(Function,list)')), /has changed/);
  assert.throws(() => withoutEval(`${source}\nnew Function('return 1')`), /still builds functions/);
});
