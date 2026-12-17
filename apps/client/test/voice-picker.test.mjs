// 목소리 고르기 순수 로직 회귀 테스트(docs/voice-operator.md "목소리 고르기").
// 실행: node --import tsx --test apps/client/test/voice-picker.test.mjs
//
// 고정하는 것:
//   1. 한국어 묶음이 언제나 맨 앞이고, 설정한 인식 언어 → 다국어 → 나머지 언어 순이다.
//   2. 여러 언어를 말하는 목소리는 원하는 언어 묶음에 들어가고, 묶음 안에서는 그 언어가 주 언어인 목소리가 먼저다.
//   3. 검색은 낱말마다 이름·id·설명·언어(코드와 이름) 중 하나에 들어 있어야 맞는다.
//   4. 문서 출처 문자열에서 주소와 확인 날짜를 나눈다.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MULTILINGUAL,
  groupVoices,
  languageName,
  matchesVoice,
  preferredLanguages,
  splitReference,
  voiceGroupKey,
} from '../src/components/admin/voicePicker.logic.ts';

const voice = (id, languages, extra = {}) => ({ id, name: id, languages, ...extra });

test('Korean always comes first, then the configured recognition languages', () => {
  assert.deepEqual(preferredLanguages([]), ['ko']);
  assert.deepEqual(preferredLanguages(['en-US', 'ko-KR', 'ja']), ['ko', 'en', 'ja']);
  assert.deepEqual(preferredLanguages([' EN ', '', 'en-GB']), ['ko', 'en']);
});

test('voices are grouped Korean → configured → multilingual → others', () => {
  const voices = [
    voice('fr-1', ['fr-FR']),
    voice('en-1', ['en-US']),
    voice('multi-1', []),
    voice('ko-1', ['ko-KR']),
    voice('de-1', ['de-DE']),
    voice('ko-2', ['ko-KR']),
  ];
  const groups = groupVoices(voices, preferredLanguages(['en-US']));
  assert.deepEqual(groups.map((g) => g.key), ['ko', 'en', MULTILINGUAL, 'de', 'fr']);
  assert.deepEqual(groups.map((g) => g.preferred), [true, true, true, false, false]);
  assert.deepEqual(groups[0].voices.map((v) => v.id), ['ko-1', 'ko-2'], 'server order is kept inside a group');
});

test('a voice that also speaks a wanted language joins that group, after native speakers', () => {
  const preferred = preferredLanguages(['en']);
  const bilingual = voice('en-ko', ['en-US', 'ko-KR']);
  assert.equal(voiceGroupKey(bilingual, preferred), 'ko');
  assert.equal(voiceGroupKey(voice('ja-1', ['ja-JP']), preferred), 'ja');
  assert.equal(voiceGroupKey(voice('none', []), preferred), MULTILINGUAL);

  const groups = groupVoices([bilingual, voice('ko-native', ['ko-KR'])], preferred);
  assert.deepEqual(groups.map((g) => g.key), ['ko']);
  assert.deepEqual(groups[0].voices.map((v) => v.id), ['ko-native', 'en-ko']);
});

test('search matches every word against name, id, description and languages', () => {
  const kore = voice('ko-KR-Chirp3-HD-Kore', ['ko-KR'], { name: 'Kore', description: 'Chirp3 HD', gender: 'female' });
  const names = (code) => (code.startsWith('ko') ? '한국어' : '');
  assert.ok(matchesVoice(kore, ''));
  assert.ok(matchesVoice(kore, 'kore'));
  assert.ok(matchesVoice(kore, 'chirp3 ko-kr'));
  assert.ok(matchesVoice(kore, 'female'));
  assert.ok(matchesVoice(kore, '한국어', names));
  assert.ok(!matchesVoice(kore, '한국어'), 'language names only count when a resolver is given');
  assert.ok(!matchesVoice(kore, 'kore male'), '"male" must not match a female voice');
  assert.ok(matchesVoice(kore, '여성', names, (g) => (g === 'female' ? '여성' : '남성')), 'the shown gender label is searchable');
  assert.ok(!matchesVoice(kore, '남성', names, (g) => (g === 'female' ? '여성' : '남성')));
});

test('language names follow the display locale and unknown codes stay as they are', () => {
  assert.equal(languageName('ko', 'ko-KR'), '한국어');
  assert.equal(languageName('en', 'en-US'), 'English');
  assert.equal(languageName('not a code!', 'en-US'), 'not a code!');
});

test('a documented list reference splits into its URL and checked date', () => {
  assert.deepEqual(
    splitReference('https://platform.openai.com/docs/guides/text-to-speech (checked 2026-12-14)'),
    { url: 'https://platform.openai.com/docs/guides/text-to-speech', checked: '2026-12-14' },
  );
  assert.deepEqual(splitReference('https://example.com/voices'), { url: 'https://example.com/voices', checked: '' });
  assert.equal(splitReference('not a url'), null);
  assert.equal(splitReference(undefined), null);
});
