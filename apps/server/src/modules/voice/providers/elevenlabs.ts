import { audioBlob, audioFileName, singleLanguage } from './audio-file';
import type { SttProvider, TtsProvider, VoiceOption } from './types';
import { uniqueLanguages, upstreamFailure, genderOf, voiceLabel } from './types';

/**
 * ElevenLabs — Scribe(전사)와 TTS.
 * https://elevenlabs.io/docs/api-reference/speech-to-text/convert
 * https://elevenlabs.io/docs/api-reference/text-to-speech/convert
 */

const BASE = 'https://api.elevenlabs.io';
const missingKey = (config: { keys: { elevenlabs: string } }) =>
  (config.keys.elevenlabs ? null : 'ElevenLabs API key is not set (voice.elevenlabs.api_key).');

// keyterms 규칙: 50자 미만, 5단어 이하, 금지 문자 없음. 100개를 넘으면 최소 과금이 20초로 뛴다.
const KEYTERM_FORBIDDEN = /[<>{}[\]\\]/;
const MAX_KEYTERMS = 100;

export function elevenLabsKeyterms(terms: string[]): string[] {
  return terms
    .filter((t) => t.length < 50 && t.split(/\s+/).length <= 5 && !KEYTERM_FORBIDDEN.test(t))
    .slice(0, MAX_KEYTERMS);
}

export const elevenLabsStt: SttProvider = {
  id: 'elevenlabs',
  defaultModel: 'scribe_v2',
  missing: missingKey,

  async transcribe(input, ctx) {
    const form = new FormData();
    form.append('model_id', input.model);
    form.append('file', audioBlob(input.audio, input.mimeType), audioFileName(input.mimeType));
    // 웃음·박수 같은 소리 태그는 프롬프트에 섞이면 안 된다.
    form.append('tag_audio_events', 'false');
    const language = singleLanguage(input.languages);
    if (language) form.append('language_code', language);
    for (const term of elevenLabsKeyterms(input.terms)) form.append('keyterms', term);
    const res = await ctx.fetch(`${BASE}/v1/speech-to-text`, {
      method: 'POST',
      headers: { 'xi-api-key': ctx.config.keys.elevenlabs },
      body: form,
      signal: ctx.signal,
    });
    if (!res.ok) throw await upstreamFailure('elevenlabs', res);
    const body = await res.json();
    return typeof body?.text === 'string' ? body.text : '';
  },
};

export const elevenLabsTts: TtsProvider = {
  id: 'elevenlabs',
  defaultModel: 'eleven_v4_turbo',
  defaultVoice: '',
  missing: missingKey,

  async synthesize(input, ctx) {
    const res = await ctx.fetch(
      `${BASE}/v1/text-to-speech/${encodeURIComponent(input.voice)}?output_format=mp3_44100_128`,
      {
        method: 'POST',
        headers: { 'xi-api-key': ctx.config.keys.elevenlabs, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
        body: JSON.stringify({ text: input.text, model_id: input.model }),
        signal: ctx.signal,
      },
    );
    if (!res.ok) throw await upstreamFailure('elevenlabs', res);
    return { audio: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get('content-type') || 'audio/mpeg' };
  },

  /**
   * 계정 라이브러리의 목소리(GET /v2/voices, 한 페이지 최대 100 — `next_page_token` 으로 넘긴다).
   * 한국어 목소리는 ElevenLabs Voice Library 에서 라이브러리로 추가해 둔다.
   * https://elevenlabs.io/docs/api-reference/voices/search
   */
  async listVoices(_model, ctx) {
    const voices: VoiceOption[] = [];
    let token = '';
    let complete = false;
    for (let page = 0; page < ELEVENLABS_MAX_VOICE_PAGES; page++) {
      const query = new URLSearchParams({ page_size: '100', include_total_count: 'false' });
      if (token) query.set('next_page_token', token);
      const res = await ctx.fetch(`${BASE}/v2/voices?${query.toString()}`, {
        headers: { 'xi-api-key': ctx.config.keys.elevenlabs },
        signal: ctx.signal,
      });
      if (!res.ok) throw await upstreamFailure('elevenlabs', res);
      const body = await res.json();
      for (const v of Array.isArray(body?.voices) ? body.voices : []) {
        const option = elevenLabsVoice(v);
        if (option) voices.push(option);
      }
      token = typeof body?.next_page_token === 'string' ? body.next_page_token : '';
      if (body?.has_more !== true || !token) { complete = true; break; }
    }
    return { voices, source: 'api', complete };
  },
};

/** 한 번에 읽을 페이지 상한 — 1,000개 넘는 라이브러리는 complete=false 로 표시한다. */
export const ELEVENLABS_MAX_VOICE_PAGES = 10;

export function elevenLabsVoice(v: any): VoiceOption | null {
  const id = String(v?.voice_id || '').trim();
  if (!id) return null;
  const labels = v?.labels && typeof v.labels === 'object' ? v.labels : {};
  const verified = Array.isArray(v?.verified_languages) ? v.verified_languages : [];
  const description = [labels.descriptive || labels.description, labels.accent, labels.age, labels.use_case]
    .map(voiceLabel).filter(Boolean).join(' · ') || String(v?.description || '').trim().slice(0, 160);
  return {
    id,
    name: String(v?.name || id).trim(),
    // 라벨의 언어가 주 언어, 확인받은(verified) 언어는 로캘이 있으면 로캘로.
    languages: uniqueLanguages([labels.language, ...verified.map((l: any) => l?.locale || l?.language)]),
    ...genderOf(labels.gender),
    ...(description ? { description } : {}),
    ...(v?.preview_url ? { preview_url: String(v.preview_url) } : {}),
  };
}
