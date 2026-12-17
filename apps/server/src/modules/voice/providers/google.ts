import type { TtsProvider, VoiceOption } from './types';
import { uniqueLanguages, upstreamFailure, genderOf } from './types';

/**
 * Google Cloud Text-to-Speech(REST, API 키). Chirp 3 HD 한국어 목소리는
 * `ko-KR-Chirp3-HD-<이름>` 꼴이다. REST 는 한 번에 전체를 돌려준다(스트리밍은 gRPC 전용).
 * https://docs.cloud.google.com/text-to-speech/docs/chirp3-hd
 */

const BASE = 'https://texttospeech.googleapis.com/v1';

/** 목소리 이름의 로캘(`ko-KR-Chirp3-HD-Kore` → `ko-KR`). */
export function googleVoiceLocale(voice: string): string {
  const m = /^([a-z]{2,3}-[A-Z]{2})-/.exec(voice);
  return m ? m[1] : 'en-US';
}

export const googleTts: TtsProvider = {
  id: 'google',
  defaultModel: '',
  defaultVoice: '',
  missing: (config) => (config.keys.google ? null : 'Google Cloud API key is not set (voice.google.api_key).'),

  async synthesize(input, ctx) {
    const res = await ctx.fetch(`${BASE}/text:synthesize`, {
      method: 'POST',
      headers: { 'x-goog-api-key': ctx.config.keys.google, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        input: { text: input.text },
        voice: { languageCode: googleVoiceLocale(input.voice), name: input.voice },
        audioConfig: { audioEncoding: 'MP3' },
      }),
      signal: ctx.signal,
    });
    if (!res.ok) throw await upstreamFailure('google', res);
    const body = await res.json();
    const b64 = typeof body?.audioContent === 'string' ? body.audioContent : '';
    return { audio: Buffer.from(b64, 'base64'), contentType: 'audio/mpeg' };
  },

  /**
   * 모든 언어의 목소리를 한 번에 받는다(GET /v1/voices, 필터 없이). 화면이 언어별로 묶는다.
   * https://cloud.google.com/text-to-speech/docs/reference/rest/v1/voices/list
   */
  async listVoices(_model, ctx) {
    const res = await ctx.fetch(`${BASE}/voices`, {
      headers: { 'x-goog-api-key': ctx.config.keys.google },
      signal: ctx.signal,
    });
    if (!res.ok) throw await upstreamFailure('google', res);
    const body = await res.json();
    const seen = new Set<string>();
    const voices = (Array.isArray(body?.voices) ? body.voices : [])
      .map(googleVoice)
      .filter((v: VoiceOption | null): v is VoiceOption => !!v && !seen.has(v.id) && !!seen.add(v.id))
      // 품질 순으로 보이게: Chirp3-HD → Chirp-HD → Neural2/Wavenet → 나머지.
      .sort((a: VoiceOption, b: VoiceOption) => googleVoiceRank(a.id) - googleVoiceRank(b.id) || a.id.localeCompare(b.id));
    return { voices, source: 'api', complete: true };
  },
};

function googleVoiceRank(id: string): number {
  return /Chirp3-HD/.test(id) ? 0 : /Chirp/.test(id) ? 1 : /Neural2|Wavenet|Studio/.test(id) ? 2 : 3;
}

/** `ko-KR-Chirp3-HD-Kore` → 이름 `Kore`, 설명 `Chirp3 HD`. 이름 규칙이 다르면 id 그대로. */
export function googleVoice(v: any): VoiceOption | null {
  const id = String(v?.name || '').trim();
  if (!id) return null;
  const rest = id.replace(/^[a-z]{2,3}-[A-Z]{2}-/, '');
  const parts = rest.split('-');
  const name = parts.length > 1 ? parts[parts.length - 1] : rest;
  const tier = parts.length > 1 ? parts.slice(0, -1).join(' ') : '';
  return {
    id,
    name: tier && /^[A-Z]$|^\d+$/.test(name) ? `${tier} ${name}` : name || id,
    languages: uniqueLanguages(Array.isArray(v?.languageCodes) ? v.languageCodes : []),
    ...genderOf(v?.ssmlGender),
    ...(tier && !/^[A-Z]$|^\d+$/.test(name) ? { description: tier } : {}),
  };
}
