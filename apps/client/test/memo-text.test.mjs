import test from 'node:test';
import assert from 'node:assert/strict';
import { cardRows, checkName, isPlain, mergeTexts, movedPlace, needsSplit, newCheck, newFile, readMemo, readTyped, setCheckLine, sourceOffset, writeMemo } from '../src/components/memo/memoText.ts';

const ID = '0b8f6c1e-2f0a-4c55-9a53-6f2f6f9d8c11';

test('a memo is read into text, check rows and files, and written back exactly as it was', () => {
  const body = ['Shopping', '', '- [ ] milk', '* [X] bread', '\t- [x]\teggs', '- [ ]', `![a photo](memo-file:${ID})`, '- a list, not a check', '- [x](https://example.com) is a link', '[ ] neither', `text ![x](memo-file:${ID})`, ''].join('\n');
  const parts = readMemo(body);
  assert.deepEqual(parts.map(part => part.kind), ['text', 'check', 'check', 'check', 'check', 'file', 'text']);
  assert.deepEqual(parts.slice(1, 5).map(row => [row.mark, row.text]), [[' ', 'milk'], ['X', 'bread'], ['x', 'eggs'], [' ', '']]);
  assert.deepEqual([parts[5].id, parts[5].name], [ID, 'a photo']);
  for (const text of [body, '', '\n', '- [ ] ', '- [x]', '  - [ ] a\n\n\n- [ ] b\n']) assert.equal(writeMemo(readMemo(text)), text, JSON.stringify(text));
  assert.equal(writeMemo([{ ...readMemo('- [x]')[0], text: 'typed later' }]), '- [x] typed later');
  assert.equal(writeMemo([newCheck('tea'), newFile(ID, 'a [draft]\n.pdf')]), `- [ ] tea\n![a  draft  .pdf](memo-file:${ID})`);
});

test('what a person types begins a check row; words that only look similar do not', () => {
  for (const text of ['[] milk', '[ ] milk', '[x] milk', '- [ ] milk', 'first\n  [] milk']) assert.ok(needsSplit(text), text);
  for (const text of ['[]milk', 'a [] b', '- milk', '[y] milk', '[link](https://example.com)']) assert.ok(!needsSplit(text), text);
  assert.deepEqual(readTyped('a\n  [] b\n[x] c').map(part => [part.kind, part.text, part.mark]), [['text', 'a', undefined], ['check', 'b', ' '], ['check', 'c', 'x']]);
});

test('a card names its check rows by their line, and ticking one changes only its mark', () => {
  const excerpt = `intro\n\n- [ ] milk\n![photo](memo-file:${ID})\n  - [x] bread\n\n\nend\n`;
  assert.deepEqual(cardRows(excerpt), [{ kind: 'text', text: 'intro' }, { kind: 'check', line: 2, done: false, text: 'milk' }, { kind: 'check', line: 4, done: true, text: 'bread' }, { kind: 'text', text: 'end' }]);
  assert.equal(setCheckLine(excerpt, 2, true), excerpt.replace('- [ ] milk', '- [x] milk'));
  assert.equal(setCheckLine(excerpt, 4, false), excerpt.replace('  - [x] bread', '  - [ ] bread'));
  assert.equal(setCheckLine(excerpt, 0, true), excerpt, 'not a check row');
  assert.equal(checkName('x'.repeat(500)).length, 200);
});

test('text without Markdown is shown as it was typed', () => {
  for (const text of ['Room 3, 9~10 o’clock', '5 + 3 = 8', '우유 (두 개)\n\n\n빵', 'a - b', '10) wait'.slice(4), '#tag']) assert.ok(isPlain(text), text);
  for (const text of ['# Title', '**bold**', '- item', '1. first', '> quote', '`code`', 'https://example.com', 'www.example.com', '~~gone~~', '    code', 'a\n---', '| a | b |', '&amp;', '$x$']) assert.ok(!isPlain(text), text);
});

test('a tap on the drawn text puts the caret at the same place in the Markdown', () => {
  const at = (source, before) => { const place = sourceOffset(source, before); return `${source.slice(0, place)}|${source.slice(place)}`; };
  assert.equal(at('plain words', 'plain '), 'plain |words');
  assert.equal(at('some **bold** words', 'some bo'), 'some **bo|ld** words');
  assert.equal(at('## 결정\n- **메모**는', '결정\n메'), '## 결정\n- **메|모**는');
  assert.equal(at('see [the page](https://example.com) now', 'see the page n'), 'see [the page](https://example.com) n|ow');
  assert.equal(at('words', ''), '|words');
});

test('the caret stays at its words when somebody else changes the text around it', () => {
  const at = (before, after) => { const place = before.indexOf('|'); const moved = movedPlace(before.replace('|', ''), after, place); return `${after.slice(0, moved)}|${after.slice(moved)}`; };
  assert.equal(at('one|\ntwo', 'one\ntwo\nthree'), 'one|\ntwo\nthree');
  assert.equal(at('one\ntwo|', 'zero\none\ntwo'), 'zero\none\ntwo|');
  assert.equal(at('one\ntw|o\nthree', 'one\nthree'), 'one\nt|hree');
  assert.equal(at('|', 'new'), '|new');
});

test('two changes of a text are joined when they touch different lines', () => {
  const base = 'one\ntwo\nthree\nfour';
  assert.equal(mergeTexts(base, 'ONE\ntwo\nthree\nfour', 'one\ntwo\nthree\nfour\nfive'), 'ONE\ntwo\nthree\nfour\nfive');
  assert.equal(mergeTexts(base, 'one\ntwo\nthree', 'zero\none\ntwo\nthree\nfour'), 'zero\none\ntwo\nthree');
  assert.equal(mergeTexts(base, 'one\nthree\nfour', 'one\ntwo\nthree\nFOUR'), 'one\nthree\nFOUR');
  assert.equal(mergeTexts(base, `${base}\nmine`, `${base}\ntheirs`), `${base}\nmine\ntheirs`, 'both added at the end');
  assert.equal(mergeTexts('', 'mine', 'theirs'), null, 'an empty memo has one line, and both wrote into it');
  assert.equal(mergeTexts(base, 'one\nTWO\nthree\nfour', 'one\nZWEI\nthree\nfour'), null, 'the same line');
  assert.equal(mergeTexts(base, 'one\nfour', 'one\ntwo\nTHREE\nfour'), null, 'a line that is gone here was changed there');
  assert.equal(mergeTexts(base, base, 'new'), 'new');
  assert.equal(mergeTexts(base, 'new', base), 'new');
  assert.equal(mergeTexts(base, 'same', 'same'), 'same');
});
