// 목소리 고르기 회귀 테스트(docs/voice-operator.md "목소리 고르기") — 실제 네트워크 없이 모양을 고정한다.
//
// 고정하는 것:
//   1. 엔진마다 목록을 받는 방법과 정규화: ElevenLabs(페이지 넘김) · Typecast(v3, 모델별) · Azure · Google(전 언어) ·
//      셀프호스팅(서버 목록과 기본값) · OpenAI(목록 API 가 없어 문서 목록 — 호환 서버는 그 서버의 목록) · Realtime(문서).
//   2. 목록은 하루 캐시하고, 새로고침 · 키/주소/모델이 바뀌면 다시 받는다. 동시에 같은 목록을 두 번 받지 않는다.
//   3. 고른 목소리 · 모델은 엔진마다 저장되고 합성(일반 · 스트리밍 · lab)이 그 엔진의 선택을 쓴다. 옛 공용 값은
//      그때의 활성 엔진 몫이다(부팅 때 옮긴다).
//   4. 저장한 목소리가 공급자 목록에서 사라졌으면 기본 목소리로 읽고 그 사실을 상태에 싣는다. 문서 목록 · 다른 이유의
//      거절은 대체하지 않는다.
//   5. 미리듣기는 실제 합성 경로로 예문을 읽고, 같은 목소리 · 문장은 다시 합성하지 않는다.

import assert from 'node:assert/strict';
import test from 'node:test';
import { encrypt } from '../dist/services/encryption.service.js';
import { invalidateVoiceConfig, migrateLegacyTtsSettings, parseVoiceConfig } from '../dist/modules/voice/voice-config.js';
import { VoiceService } from '../dist/modules/voice/voice.service.js';
import { VoiceCatalog, VOICE_LIST_TTL_MS, VOICE_PREVIEW_SENTENCES, defaultVoiceFor, preferredLanguages } from '../dist/modules/voice/voice-catalog.js';

process.env.ENCRYPTION_KEY ??= 'voice-voices-test-key';

function makeService(settings, { now } = {}) {
  const rows = Object.entries(settings).map(([key, value]) => ({ key, value: key.endsWith('.api_key') && value ? encrypt(value) : value }));
  const dataSource = { getRepository: () => ({ find: async () => rows, findOne: async () => null }) };
  const logs = [];
  const log = { warn: (...a) => logs.push(['warn', ...a]), error: (...a) => logs.push(['error', ...a]), info() {}, debug() {} };
  invalidateVoiceConfig();
  const service = new VoiceService(dataSource, log);
  if (now) service.catalog = new VoiceCatalog(now);
  return { service, logs };
}

/** url → 응답 함수 표. 받은 요청을 순서대로 남긴다. */
function routes(table) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init, body: init.body && typeof init.body === 'string' ? JSON.parse(init.body) : init.body });
    for (const [match, respond] of table) if (String(url).includes(match)) return respond(String(url), init);
    return new Response('not found', { status: 404 });
  };
  return { calls, fetchImpl };
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const mp3 = (tag = 'ID3') => new Response(Buffer.from(tag), { status: 200, headers: { 'content-type': 'audio/mpeg' } });

// ─── 1. 엔진별 목록과 정규화 ─────────────────────────────────────────────────────

test('elevenlabs: every library page, verified locales, labels as a description, preview url kept', async () => {
  const { calls, fetchImpl } = routes([['/v2/voices', (url) => {
    const token = new URL(url).searchParams.get('next_page_token');
    if (!token) {
      return json({ has_more: true, next_page_token: 'p2', voices: [{
        voice_id: 'v-ko', name: 'Jiyoung', preview_url: 'https://cdn/x.mp3', category: 'professional',
        labels: { language: 'ko', gender: 'female', accent: 'seoul', age: 'young_adult', use_case: 'narrative_story' },
        verified_languages: [{ language: 'ko', locale: 'ko-KR', model_id: 'eleven_v4_turbo' }, { language: 'en', model_id: 'eleven_v4_turbo' }],
      }] });
    }
    return json({ has_more: false, next_page_token: null, voices: [{ voice_id: 'v-en', name: 'Brian', labels: { gender: 'male' } }, { name: 'no id' }] });
  }]]);
  const { service } = makeService({ 'voice.elevenlabs.api_key': 'xi' });
  service.fetchImpl = fetchImpl;
  const list = await service.voiceList('elevenlabs');
  assert.equal(calls.length, 2, 'follows next_page_token until has_more is false');
  assert.match(calls[0].url, /page_size=100/);
  assert.match(calls[1].url, /next_page_token=p2/);
  assert.equal(calls[0].init.headers['xi-api-key'], 'xi');
  assert.deepEqual(list.voices, [
    { id: 'v-ko', name: 'Jiyoung', languages: ['ko', 'ko-KR', 'en'], gender: 'female', description: 'seoul · young adult · narrative story', preview_url: 'https://cdn/x.mp3' },
    { id: 'v-en', name: 'Brian', languages: [], gender: 'male' },
  ]);
  assert.equal(list.source, 'api');
  assert.equal(list.complete, true);
  assert.equal(list.default_voice, 'v-ko', 'no engine default: the first Korean voice');
  assert.ok(!JSON.stringify(list).includes('"xi"'), 'the key never rides the listing');
});

test('elevenlabs: a library larger than the page cap is marked incomplete', async () => {
  let page = 0;
  const { fetchImpl } = routes([['/v2/voices', () => json({ has_more: true, next_page_token: `t${++page}`, voices: [{ voice_id: `v${page}`, name: 'x' }] })]]);
  const { service } = makeService({ 'voice.elevenlabs.api_key': 'xi' });
  service.fetchImpl = fetchImpl;
  const list = await service.voiceList('elevenlabs');
  assert.equal(list.voices.length, 10);
  assert.equal(list.complete, false);
});

test('typecast: v3 list for the engine model, Korean/English names, multilingual voices', async () => {
  const { calls, fetchImpl } = routes([['/v3/voices', () => json([
    { voice_id: 'uc_mine', voice_name: { kor: '내 목소리', eng: 'My voice' }, voice_type: 'custom', gender: null, age: null, preview_url: null, use_cases: [] },
    { voice_id: 'tc_1', voice_name: { kor: '지훈', eng: 'Jihoon' }, gender: 'male', age: 'young_adult', use_cases: ['Audiobook', 'News'], preview_url: 'https://cdn/tc.mp3', models: [{ version: 'ssfm-v31', emotions: ['normal'] }] },
  ])]]);
  const { service } = makeService({ 'voice.typecast.api_key': 'tc', 'voice.tts.typecast.model': 'ssfm-v31' });
  service.fetchImpl = fetchImpl;
  const list = await service.voiceList('typecast');
  assert.equal(calls[0].url, 'https://api.typecast.ai/v3/voices?model=ssfm-v31', 'lists voices for the saved model');
  assert.equal(calls[0].init.headers['X-API-KEY'], 'tc');
  assert.deepEqual(list.voices, [
    { id: 'uc_mine', name: '내 목소리 (My voice)', languages: [], description: 'custom' },
    { id: 'tc_1', name: '지훈 (Jihoon)', languages: [], gender: 'male', description: 'young adult · Audiobook, News', preview_url: 'https://cdn/tc.mp3' },
  ]);
  // 화면에서 다른 모델을 고르는 중이면 그 모델의 목록.
  await service.voiceList('typecast', false, 'ssfm-v21');
  assert.equal(calls.at(-1).url, 'https://api.typecast.ai/v3/voices?model=ssfm-v21');
});

test('azure: every locale of the region, secondary locales of multilingual voices, styles summarized', async () => {
  const { calls, fetchImpl } = routes([['voices/list', () => json([
    { ShortName: 'ko-KR-SunHiNeural', DisplayName: 'SunHi', LocalName: '선히', Gender: 'Female', Locale: 'ko-KR', VoiceType: 'Neural', Status: 'GA' },
    { ShortName: 'en-US-AvaMultilingualNeural', DisplayName: 'Ava Multilingual', LocalName: 'Ava Multilingual', Gender: 'Female', Locale: 'en-US',
      SecondaryLocaleList: ['ko-KR', 'ja-JP'], StyleList: ['cheerful', 'sad', 'angry', 'calm', 'excited'], VoiceType: 'Neural', Status: 'Preview' },
  ])]]);
  const { service } = makeService({ 'voice.azure.api_key': 'az', 'voice.azure.region': 'eastus', 'voice.stt.languages': 'ko' });
  service.fetchImpl = fetchImpl;
  const list = await service.voiceList('azure');
  assert.equal(calls[0].url, 'https://eastus.tts.speech.microsoft.com/cognitiveservices/voices/list');
  assert.deepEqual(list.voices, [
    { id: 'ko-KR-SunHiNeural', name: 'SunHi (선히)', languages: ['ko-KR'], gender: 'female', description: 'Neural' },
    { id: 'en-US-AvaMultilingualNeural', name: 'Ava Multilingual', languages: ['en-US', 'ko-KR', 'ja-JP'], gender: 'female',
      description: 'Neural · Preview · styles: cheerful, sad, angry, calm +1' },
  ], 'English voices are not filtered out: the screen groups by language');
});

test('google: one unfiltered request, readable names, best tiers first', async () => {
  const { calls, fetchImpl } = routes([['texttospeech.googleapis.com/v1/voices', () => json({ voices: [
    { name: 'ko-KR-Standard-A', languageCodes: ['ko-KR'], ssmlGender: 'FEMALE' },
    { name: 'ko-KR-Chirp3-HD-Kore', languageCodes: ['ko-KR'], ssmlGender: 'FEMALE' },
    { name: 'en-US-Neural2-D', languageCodes: ['en-US'], ssmlGender: 'MALE' },
    { name: 'ko-KR-Chirp3-HD-Kore', languageCodes: ['ko-KR'], ssmlGender: 'FEMALE' },
  ] })]]);
  const { service } = makeService({ 'voice.google.api_key': 'g', 'voice.stt.languages': 'ko,en' });
  service.fetchImpl = fetchImpl;
  const list = await service.voiceList('google');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://texttospeech.googleapis.com/v1/voices', 'no languageCode filter');
  assert.deepEqual(list.voices, [
    { id: 'ko-KR-Chirp3-HD-Kore', name: 'Kore', languages: ['ko-KR'], gender: 'female', description: 'Chirp3 HD' },
    { id: 'en-US-Neural2-D', name: 'Neural2 D', languages: ['en-US'], gender: 'male' },
    { id: 'ko-KR-Standard-A', name: 'Standard A', languages: ['ko-KR'], gender: 'female' },
  ]);
  assert.equal(list.default_voice, 'ko-KR-Chirp3-HD-Kore');
});

test('openai: documented lists with their source (13 voices, 9 for tts-1); a compatible server lists its own or says it cannot', async () => {
  const { service } = makeService({ 'voice.openai.api_key': 'sk' });
  service.fetchImpl = async () => assert.fail('the official API has no voice list endpoint');
  const speech = await service.voiceList('openai');
  assert.equal(speech.source, 'docs');
  assert.match(speech.reference, /developers\.openai\.com\/api\/docs\/guides\/text-to-speech \(checked \d{4}-\d{2}-\d{2}\)/);
  assert.deepEqual(speech.voices.map((v) => v.id), ['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer', 'verse', 'marin', 'cedar']);
  assert.deepEqual(speech.voices.find((v) => v.id === 'marin'), { id: 'marin', name: 'Marin', languages: [], description: 'Recommended for best quality (OpenAI docs)' });
  assert.equal(speech.default_voice, 'marin');
  assert.equal((await service.voiceList('openai', false, 'tts-1')).voices.length, 9);

  const realtime = await makeService({ 'voice.openai.api_key': 'sk' }).service.voiceList('openai-realtime');
  assert.equal(realtime.source, 'docs');
  assert.match(realtime.reference, /realtime-conversations/);
  assert.deepEqual(realtime.voices.map((v) => v.id), ['alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse', 'marin', 'cedar']);

  const compatible = { 'voice.openai.base_url': 'http://speaches.lan/v1', 'voice.openai.api_key': 'lan-key' };
  const { calls, fetchImpl } = routes([['/audio/voices', () => json({ voices: [{ id: 'af_sky', name: 'Sky', language: 'en-US', gender: 'female' }] })]]);
  const lan = makeService(compatible).service;
  lan.fetchImpl = fetchImpl;
  const own = await lan.voiceList('openai');
  assert.equal(calls[0].url, 'http://speaches.lan/v1/audio/voices');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer lan-key');
  assert.deepEqual([own.source, own.voices], ['server', [{ id: 'af_sky', name: 'Sky', languages: ['en-US'], gender: 'female' }]]);

  const silent = makeService(compatible).service;
  silent.fetchImpl = async () => new Response('nope', { status: 404 });
  await assert.rejects(silent.voiceList('openai'), (e) => e.status === 502 && /does not list its voices/.test(e.message));
});

test('self-hosted: the server catalog and its default; a missing URL is a reason, not an empty list', async () => {
  const { fetchImpl } = routes([['/audio/voices', () => json({ default: 'sohee', voices: [
    { id: 'ryan', name: 'Ryan — 영어 남성', language: 'en', gender: 'male', request: { voice: 'ryan' } },
    { id: 'sohee', name: 'Sohee — 한국어 여성(기본)', language: 'ko', gender: 'female', request: { voice: 'sohee', instructions: 'x' } },
  ] })]]);
  const { service } = makeService({ 'voice.local.base_url': 'http://ragnar:8410/v1' });
  service.fetchImpl = fetchImpl;
  const list = await service.voiceList('local');
  assert.deepEqual([list.source, list.default, list.default_voice], ['server', 'sohee', 'sohee']);
  assert.ok(!JSON.stringify(list).includes('instructions'), 'backend request details stay on the server');

  const unset = makeService({}).service;
  await assert.rejects(unset.voiceList('local'), (e) => e.status === 409 && /Self-hosted voice server URL is not set/.test(e.message));
  await assert.rejects(unset.voiceList('azure'), (e) => e.status === 409 && /Azure Speech key is not set/.test(e.message));
});

// ─── 2. 캐시 ─────────────────────────────────────────────────────────────────

test('lists are cached for a day; refresh, a new key or another model fetch again; concurrent loads share one request', async () => {
  let clock = 1_000_000;
  let served = 0;
  const { calls, fetchImpl } = routes([['voices/list', () => json([{ ShortName: `ko-KR-V${++served}Neural`, Locale: 'ko-KR' }])]]);
  const settings = { 'voice.azure.api_key': 'az', 'voice.azure.region': 'eastus' };
  const { service } = makeService(settings, { now: () => clock });
  service.fetchImpl = fetchImpl;
  const [a, b] = await Promise.all([service.voiceList('azure'), service.voiceList('azure')]);
  assert.equal(calls.length, 1, 'one request for two concurrent loads');
  assert.equal(a.voices[0].id, b.voices[0].id);
  clock += VOICE_LIST_TTL_MS - 1;
  await service.voiceList('azure');
  assert.equal(calls.length, 1, 'still fresh just before a day');
  await service.voiceList('azure', true);
  assert.equal(calls.length, 2, 'refresh skips the cache');
  clock += VOICE_LIST_TTL_MS;
  await service.voiceList('azure');
  assert.equal(calls.length, 3, 'a day later it fetches again');

  // 키가 바뀌면 다른 목록이다(같은 서비스 인스턴스, 설정만 바뀜).
  const other = makeService({ ...settings, 'voice.azure.api_key': 'az-2' }, { now: () => clock });
  other.service.catalog = service.catalog;
  other.service.fetchImpl = fetchImpl;
  await other.service.voiceList('azure');
  assert.equal(calls.length, 4, 'another key is another list');

  // 실패해도 이전 목록은 그대로 — 새 목록인 척하지 않는다.
  const failing = makeService(settings, { now: () => clock });
  failing.service.catalog = service.catalog;
  failing.service.fetchImpl = async () => new Response('down', { status: 503 });
  await assert.rejects(failing.service.voiceList('azure', true), (e) => e.status === 502);
});

test('catalog helpers: Korean first, server default, engine default, then the first voice that speaks a wanted language', () => {
  assert.deepEqual(preferredLanguages(['en', 'ja-JP', 'ko']), ['ko', 'en', 'ja']);
  const voices = [
    { id: 'en1', name: 'e', languages: ['en-US'] },
    { id: 'multi', name: 'm', languages: [] },
    { id: 'ko1', name: 'k', languages: ['ko-KR'] },
  ];
  const listing = { voices, source: 'api', complete: true };
  assert.equal(defaultVoiceFor(listing, '', ['en']), 'ko1');
  assert.equal(defaultVoiceFor({ ...listing, default: 'en1' }, '', ['ko']), 'en1');
  assert.equal(defaultVoiceFor(listing, 'multi', ['ko']), 'multi');
  assert.equal(defaultVoiceFor({ voices: [voices[0]], source: 'api', complete: true }, '', ['ja']), 'en1');
  assert.equal(defaultVoiceFor(null, 'marin', ['ko']), 'marin');
  assert.equal(defaultVoiceFor(null, '', ['ko']), '');
});

// ─── 3. 엔진마다 저장한 선택이 합성에 쓰인다 ─────────────────────────────────────

test('each engine keeps its own voice and model; every synthesis path uses the active engine\'s choice', async () => {
  const settings = {
    'voice.tts.provider': 'elevenlabs',
    'voice.elevenlabs.api_key': 'xi', 'voice.tts.elevenlabs.voice': 'el-voice', 'voice.tts.elevenlabs.model': 'eleven_flash',
    'voice.google.api_key': 'g', 'voice.tts.google.voice': 'ko-KR-Chirp3-HD-Kore',
    'voice.local.base_url': 'http://ragnar/v1', 'voice.tts.local.voice': 'sohee-calm',
  };
  const { calls, fetchImpl } = routes([
    ['texttospeech.googleapis.com', () => json({ audioContent: Buffer.from('G').toString('base64') })],
    ['/audio/speech', () => new Response(new Uint8Array([1, 0]), { status: 200, headers: { 'content-type': 'audio/pcm' } })],
    ['api.elevenlabs.io', () => mp3()],
  ]);
  let { service } = makeService(settings);
  service.fetchImpl = fetchImpl;
  await service.synthesize('배포가 끝났어요.');
  assert.equal(calls.at(-1).url, 'https://api.elevenlabs.io/v1/text-to-speech/el-voice?output_format=mp3_44100_128');
  assert.equal(calls.at(-1).body.model_id, 'eleven_flash');
  assert.equal((await service.status(false)).tts.voice, 'el-voice');

  // 다른 엔진을 부르면(lab) 그 엔진의 선택 — 활성 엔진의 목소리를 물려받지 않는다.
  await service.synthesize('안녕', { provider: 'google' });
  assert.equal(calls.at(-1).body.voice.name, 'ko-KR-Chirp3-HD-Kore');

  // 활성 엔진을 바꾸면 그 엔진이 저장해 둔 목소리로 — 스트리밍(셀프호스팅)도 같다.
  ({ service } = makeService({ ...settings, 'voice.tts.provider': 'local' }));
  service.fetchImpl = fetchImpl;
  await service.streamSpeech('안녕하세요', new AbortController().signal, async (body) => { await body.cancel(); });
  assert.equal(calls.at(-1).body.voice, 'sohee-calm');
  assert.equal(calls.at(-1).body.stream, true);

  const engines = await service.engines();
  const byId = Object.fromEntries(engines.map((e) => [e.provider, e]));
  assert.deepEqual(engines.map((e) => e.provider), ['elevenlabs', 'typecast', 'azure', 'google', 'openai', 'openai-realtime', 'local']);
  assert.deepEqual([byId.local.active, byId.local.ready, byId.local.voice, byId.local.streaming], [true, true, 'sohee-calm', true]);
  assert.deepEqual([byId.elevenlabs.active, byId.elevenlabs.voice, byId.elevenlabs.model, byId.elevenlabs.default_model], [false, 'el-voice', 'eleven_flash', 'eleven_v4_turbo']);
  assert.deepEqual([byId.typecast.ready, byId.typecast.error], [false, 'Typecast API key is not set (voice.typecast.api_key).']);
  assert.deepEqual([byId.azure.has_model, byId.google.has_model, byId.openai.has_model], [false, false, true]);
  assert.equal(byId['openai-realtime'].default_voice, 'marin');
});

test('the old shared voice/model belong to the engine that was active, and boot moves them there once', async () => {
  // 옮기기 전: 공용 값은 활성 엔진만 쓴다(다른 엔진이 물려받지 않는다).
  const config = parseVoiceConfig({ 'voice.tts.provider': 'typecast', 'voice.tts.voice': 'tc_old', 'voice.tts.model': 'ssfm-v21' });
  assert.deepEqual(config.tts.engines.typecast, { voice: 'tc_old', model: 'ssfm-v21' });
  assert.deepEqual(config.tts.engines.elevenlabs, { voice: '', model: '' });
  assert.deepEqual([config.tts.voice, config.tts.model], ['tc_old', 'ssfm-v21']);
  // 엔진에 저장한 값이 있으면 그것이 이긴다.
  assert.equal(parseVoiceConfig({ 'voice.tts.provider': 'typecast', 'voice.tts.voice': 'tc_old', 'voice.tts.typecast.voice': 'tc_new' }).tts.voice, 'tc_new');
  // Realtime 은 원래 따로였다.
  assert.equal(parseVoiceConfig({ 'voice.tts.provider': 'openai-realtime', 'voice.tts.voice': 'x', 'voice.openai_realtime.voice': 'cedar' }).tts.voice, 'cedar');

  const store = new Map(Object.entries({ 'voice.tts.provider': 'typecast', 'voice.tts.voice': 'tc_old', 'voice.tts.model': ' ssfm-v21 ', 'voice.stt.provider': 'local' })
    .map(([key, value]) => [key, { key, value }]));
  const repo = {
    find: async ({ where }) => [...store.values()].filter((row) => row.key.startsWith(String(where.key.value).replace('%', ''))),
    create: (row) => ({ ...row }),
    save: async (row) => { store.set(row.key, row); return row; },
    remove: async (row) => { store.delete(row.key); },
  };
  // 한 트랜잭션 안에서 옮긴다 — 콜백이 받은 manager 로만 쓴다.
  let transactions = 0;
  const dataSource = (r) => ({ transaction: async (fn) => { transactions++; return fn({ getRepository: () => r }); }, getRepository: () => assert.fail('write outside the transaction') });
  const moved = await migrateLegacyTtsSettings(dataSource(repo));
  assert.deepEqual(moved, { provider: 'typecast', moved: ['voice.tts.typecast.voice', 'voice.tts.typecast.model'], dropped: [] });
  assert.equal(transactions, 1);
  assert.equal(store.get('voice.tts.typecast.voice').value, 'tc_old');
  assert.equal(store.get('voice.tts.typecast.model').value, 'ssfm-v21');
  assert.ok(!store.has('voice.tts.voice') && !store.has('voice.tts.model'), 'the shared rows are gone');
  assert.equal(await migrateLegacyTtsSettings(dataSource(repo)), null, 'runs once');

  // 이미 엔진에 값이 있으면 덮지 않고 옛 값만 지운다.
  store.set('voice.tts.voice', { key: 'voice.tts.voice', value: 'older' });
  assert.deepEqual(await migrateLegacyTtsSettings(dataSource(repo)), { provider: 'typecast', moved: [], dropped: [] });
  assert.equal(store.get('voice.tts.typecast.voice').value, 'tc_old');
  assert.ok(!store.has('voice.tts.voice'));

  // 꺼져 있거나 Realtime 이면 누구 것인지 모른다 — 지금 아무도 안 쓰는 값이니 지운다(나중에 켠 엔진이 몰래 물려받지 않게).
  for (const active of [null, 'none', 'openai-realtime']) {
    const orphan = new Map([['voice.tts.voice', { key: 'voice.tts.voice', value: 'v' }], ['voice.tts.model', { key: 'voice.tts.model', value: '' }]]);
    if (active) orphan.set('voice.tts.provider', { key: 'voice.tts.provider', value: active });
    const orphanRepo = { ...repo, find: async () => [...orphan.values()], save: async () => assert.fail('nothing to move'), remove: async (row) => { orphan.delete(row.key); } };
    assert.deepEqual(await migrateLegacyTtsSettings(dataSource(orphanRepo)), { provider: null, moved: [], dropped: ['voice.tts.voice'] }, String(active));
    assert.deepEqual([...orphan.keys()], active ? ['voice.tts.provider'] : []);
  }
});

// ─── 4. 사라진 목소리 ───────────────────────────────────────────────────────────

test('a saved voice that left the provider list falls back to the default voice and says so', async () => {
  let library = [{ voice_id: 'kept', name: 'Kept', labels: { language: 'ko' } }];
  const { calls, fetchImpl } = routes([
    ['/v2/voices', () => json({ has_more: false, voices: library })],
    ['/v1/text-to-speech/', () => mp3()],
  ]);
  const settings = { 'voice.tts.provider': 'elevenlabs', 'voice.elevenlabs.api_key': 'xi', 'voice.tts.elevenlabs.voice': 'gone' };
  const { service, logs } = makeService(settings);
  service.fetchImpl = fetchImpl;
  await service.voiceList('elevenlabs'); // 설정 화면이 목록을 받아 둔 상태
  await service.synthesize('안녕');
  assert.match(calls.at(-1).url, /\/text-to-speech\/kept\?/, 'reads with the default voice instead of a doomed request');
  assert.ok(!calls.some((c) => c.url.includes('/text-to-speech/gone')));
  const status = await service.status(false);
  assert.deepEqual([status.tts.voice, status.tts.voice_fallback.selected, status.tts.voice_fallback.used], ['gone', 'gone', 'kept']);
  const engine = (await service.engines()).find((e) => e.provider === 'elevenlabs');
  assert.deepEqual([engine.voice_fallback.selected, engine.voice_fallback.used], ['gone', 'kept']);
  assert.equal(logs.filter((l) => l[0] === 'warn').length, 1, 'logged once, not per chunk');
  await service.synthesize('또');
  assert.equal(logs.filter((l) => l[0] === 'warn').length, 1);

  // 목소리가 돌아오면(새로고침) 대체 표시도 사라진다.
  library = [...library, { voice_id: 'gone', name: 'Back' }];
  await service.voiceList('elevenlabs', true);
  assert.equal((await service.status(false)).tts.voice_fallback, undefined);
  await service.synthesize('다시');
  assert.match(calls.at(-1).url, /\/text-to-speech\/gone\?/);
});

test('with no list cached, a 4xx for the saved voice checks the list and retries once with the default', async () => {
  const { calls, fetchImpl } = routes([
    ['/audio/voices', () => json({ default: 'sohee', voices: [{ id: 'sohee', name: 'Sohee', language: 'ko' }] })],
    ['/audio/speech', (_url, init) => (JSON.parse(init.body).voice === 'retired'
      ? json({ detail: "unknown voice 'retired'" }, 400) : mp3('ID3ok'))],
  ]);
  const { service } = makeService({ 'voice.tts.provider': 'local', 'voice.local.base_url': 'http://ragnar/v1', 'voice.tts.local.voice': 'retired' });
  service.fetchImpl = fetchImpl;
  const out = await service.synthesize('안녕하세요');
  assert.equal(out.audio.toString(), 'ID3ok');
  assert.deepEqual(calls.map((c) => c.body?.voice ?? c.url.split('/').pop()), ['retired', 'voices', 'sohee']);
  assert.equal((await service.status(false)).tts.voice_fallback.used, 'sohee');

  // 스트리밍도 소리를 보내기 전이라 같은 규칙이다.
  const streamed = makeService({ 'voice.tts.provider': 'local', 'voice.local.base_url': 'http://ragnar/v1', 'voice.tts.local.voice': 'retired' }).service;
  const pcm = routes([
    ['/audio/voices', () => json({ default: 'sohee', voices: [{ id: 'sohee', name: 'Sohee' }] })],
    ['/audio/speech', (_url, init) => (JSON.parse(init.body).voice === 'retired'
      ? json({ detail: 'unknown voice' }, 400) : new Response(new Uint8Array([1, 0]), { headers: { 'content-type': 'audio/pcm' } }))],
  ]);
  streamed.fetchImpl = pcm.fetchImpl;
  await streamed.streamSpeech('안녕', new AbortController().signal, async (body) => { await body.cancel(); });
  assert.equal(pcm.calls.at(-1).body.voice, 'sohee');
});

test('a cached list that still has the voice is re-asked once a minute has passed, not on every rejection', async () => {
  let clock = 5_000_000;
  let library = [{ voice_id: 'v1', name: 'One', labels: { language: 'ko' } }, { voice_id: 'v2', name: 'Two', labels: { language: 'ko' } }];
  const { calls, fetchImpl } = routes([
    ['/v2/voices', () => json({ has_more: false, voices: library })],
    ['/v1/text-to-speech/', (url) => (url.includes('/v2?') || url.includes('/text-to-speech/v2')
      ? mp3() : json({ detail: { message: 'voice_not_found' } }, 404))],
  ]);
  const { service } = makeService({ 'voice.tts.provider': 'elevenlabs', 'voice.elevenlabs.api_key': 'xi', 'voice.tts.elevenlabs.voice': 'v1' }, { now: () => clock });
  service.fetchImpl = fetchImpl;
  await service.voiceList('elevenlabs');
  library = library.filter((v) => v.voice_id !== 'v1'); // 공급자에서 지워졌지만 캐시는 아직 모른다
  await assert.rejects(service.synthesize('안녕'), (e) => e.status === 502);
  assert.equal(calls.filter((c) => c.url.includes('/v2/voices')).length, 1, 'a list fetched seconds ago is trusted');
  clock += 61_000;
  const out = await service.synthesize('안녕');
  assert.equal(out.audio.toString(), 'ID3');
  assert.equal(calls.filter((c) => c.url.includes('/v2/voices')).length, 2);
  assert.match(calls.at(-1).url, /\/text-to-speech\/v2\?/);
});

test('no substitution when the voice is still listed, the list is documentation, or nothing can stand in', async () => {
  // 목록에 있는데 거절 — 다른 이유다. 원래 오류를 그대로 낸다.
  const listed = routes([
    ['/v2/voices', () => json({ has_more: false, voices: [{ voice_id: 'v1', name: 'One' }] })],
    ['/v1/text-to-speech/', () => json({ detail: { message: 'quota exceeded' } }, 400)],
  ]);
  let { service } = makeService({ 'voice.tts.provider': 'elevenlabs', 'voice.elevenlabs.api_key': 'xi', 'voice.tts.elevenlabs.voice': 'v1' });
  service.fetchImpl = listed.fetchImpl;
  await assert.rejects(service.synthesize('안녕'), (e) => e.status === 502 && /quota exceeded/.test(e.message));
  assert.equal(listed.calls.filter((c) => c.url.includes('/text-to-speech/')).length, 1, 'no retry');

  // 문서 목록(OpenAI)에 없는 id 는 공급자가 새로 더한 목소리일 수 있다 — 바꾸지 않고 그대로 보낸다.
  const docs = routes([['/audio/speech', () => mp3()]]);
  ({ service } = makeService({ 'voice.tts.provider': 'openai', 'voice.openai.api_key': 'sk', 'voice.tts.openai.voice': 'juniper' }));
  service.fetchImpl = docs.fetchImpl;
  await service.voiceList('openai');
  await service.synthesize('hi');
  assert.equal(docs.calls.at(-1).body.voice, 'juniper');
  assert.equal((await service.engines()).find((e) => e.provider === 'openai').voice_fallback, null);

  // 대신할 목소리가 없으면(빈 목록) 원래 오류.
  const empty = routes([
    ['/v2/voices', () => json({ has_more: false, voices: [] })],
    ['/v1/text-to-speech/', () => json({ detail: { message: 'voice_not_found' } }, 404)],
  ]);
  ({ service } = makeService({ 'voice.tts.provider': 'elevenlabs', 'voice.elevenlabs.api_key': 'xi', 'voice.tts.elevenlabs.voice': 'gone' }));
  service.fetchImpl = empty.fetchImpl;
  await assert.rejects(service.synthesize('안녕'), (e) => e.status === 502 && /voice_not_found/.test(e.message));

  // lab 이 직접 고른 목소리는 대체하지 않는다(무엇이 실패했는지 보여야 한다).
  const lab = routes([
    ['/v2/voices', () => json({ has_more: false, voices: [{ voice_id: 'v1', name: 'One' }] })],
    ['/v1/text-to-speech/', () => json({ detail: { message: 'voice_not_found' } }, 404)],
  ]);
  ({ service } = makeService({ 'voice.tts.provider': 'elevenlabs', 'voice.elevenlabs.api_key': 'xi' }));
  service.fetchImpl = lab.fetchImpl;
  await assert.rejects(service.synthesize('안녕', { voice: 'typo' }), (e) => e.status === 502);
  assert.ok(!lab.calls.some((c) => c.url.includes('/v2/voices')));
});

// ─── 5. 미리듣기 ───────────────────────────────────────────────────────────────

test('preview reads a short Korean or English sentence through the real synthesis path and caches the clip', async () => {
  const { calls, fetchImpl } = routes([['/v1/text-to-speech/', () => mp3('ID3preview')]]);
  const { service } = makeService({ 'voice.tts.provider': 'local', 'voice.local.base_url': 'http://ragnar/v1', 'voice.elevenlabs.api_key': 'xi', 'voice.tts.elevenlabs.model': 'saved-model' });
  service.fetchImpl = fetchImpl;
  const first = await service.previewVoice('elevenlabs', { voice: 'v-ko', model: 'eleven_multilingual', language: 'ko' });
  assert.deepEqual([first.cached, first.voice, first.audio.toString(), first.contentType], [false, 'v-ko', 'ID3preview', 'audio/mpeg']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.elevenlabs.io/v1/text-to-speech/v-ko?output_format=mp3_44100_128');
  assert.deepEqual(calls[0].body, { text: VOICE_PREVIEW_SENTENCES.ko, model_id: 'eleven_multilingual' }, 'the model being picked, not the saved one');
  const again = await service.previewVoice('elevenlabs', { voice: 'v-ko', model: 'eleven_multilingual', language: 'ko' });
  assert.deepEqual([again.cached, again.audio.toString()], [true, 'ID3preview']);
  assert.equal(calls.length, 1, 'the same sentence is not synthesized twice');
  await service.previewVoice('elevenlabs', { voice: 'v-ko', model: 'eleven_multilingual', language: 'en' });
  assert.equal(calls.at(-1).body.text, VOICE_PREVIEW_SENTENCES.en);
  await service.previewVoice('elevenlabs', { voice: 'v-other', model: 'eleven_multilingual', language: 'ko' });
  assert.equal(calls.length, 3);

  // 목소리를 비우면 엔진 기본값. 기본값이 없는 엔진은 사유를 낸다.
  const openai = routes([['/audio/speech', () => mp3()]]);
  const official = makeService({ 'voice.openai.api_key': 'sk' }).service;
  official.fetchImpl = openai.fetchImpl;
  assert.equal((await official.previewVoice('openai', { language: 'en' })).voice, 'marin');
  await assert.rejects(service.previewVoice('typecast', { language: 'ko' }), (e) => e.status === 409);
  await assert.rejects(service.previewVoice('elevenlabs', { voice: 'v-ko', language: 'ja' }), (e) => e.status === 400);
});

test('refreshing a list drops that engine\'s cached previews', async () => {
  const { calls, fetchImpl } = routes([
    ['/audio/voices', () => json({ voices: [{ id: 'sohee', name: 'Sohee' }] })],
    ['/audio/speech', () => mp3()],
  ]);
  const { service } = makeService({ 'voice.local.base_url': 'http://ragnar/v1' });
  service.fetchImpl = fetchImpl;
  await service.previewVoice('local', { voice: 'sohee', language: 'ko' });
  await service.previewVoice('local', { voice: 'sohee', language: 'ko' });
  assert.equal(calls.filter((c) => c.url.endsWith('/audio/speech')).length, 1);
  await service.voiceList('local', true);
  await service.previewVoice('local', { voice: 'sohee', language: 'ko' });
  assert.equal(calls.filter((c) => c.url.endsWith('/audio/speech')).length, 2);
});
