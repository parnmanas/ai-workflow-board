import type { TtsProvider, VoiceOption } from './types';
import { upstreamFailure, genderOf, voiceLabel } from './types';

/**
 * Typecast TTS — 한국어 특화 후보. 동기 응답(본문이 곧 오디오)이다.
 * https://typecast.ai/docs/api-reference/text-to-speech/text-to-speech
 */

const BASE = 'https://api.typecast.ai';

/** Typecast 는 언어를 ISO 639-3 로 받는다. 모르는 것은 보내지 않는다(자동 판정). */
const ISO_639_3: Record<string, string> = { ko: 'kor', en: 'eng', ja: 'jpn', zh: 'zho' };

export const typecastTts: TtsProvider = {
  id: 'typecast',
  defaultModel: 'ssfm-v30',
  defaultVoice: '',
  missing: (config) => (config.keys.typecast ? null : 'Typecast API key is not set (voice.typecast.api_key).'),

  async synthesize(input, ctx) {
    const body: Record<string, unknown> = {
      voice_id: input.voice,
      text: input.text,
      model: input.model,
      output: { audio_format: 'mp3' },
    };
    // 섞어 쓴 문장에서 한 언어로 강제하면 다른 언어 단어 발음이 무너진다 — 언어가 하나일 때만 준다.
    const language = input.languages.length === 1 ? ISO_639_3[input.languages[0]] : undefined;
    if (language) body.language = language;
    const res = await ctx.fetch(`${BASE}/v1/text-to-speech`, {
      method: 'POST',
      headers: { 'X-API-KEY': ctx.config.keys.typecast, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctx.signal,
    });
    if (!res.ok) throw await upstreamFailure('typecast', res);
    return { audio: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get('content-type') || 'audio/mpeg' };
  },

  /**
   * GET /v3/voices?model= — 그 모델로 쓸 수 있는 목소리(배열, 사용자 목소리가 먼저). 언어 필드가 없다: Typecast
   * 목소리는 모델이 지원하는 언어를 모두 말한다(다국어).
   * https://typecast.ai/docs/api-reference/voices/list-voices
   */
  async listVoices(model, ctx) {
    const query = new URLSearchParams({ model: model || typecastTts.defaultModel });
    const res = await ctx.fetch(`${BASE}/v3/voices?${query.toString()}`, {
      headers: { 'X-API-KEY': ctx.config.keys.typecast },
      signal: ctx.signal,
    });
    if (!res.ok) throw await upstreamFailure('typecast', res);
    const body = await res.json();
    const list = Array.isArray(body) ? body : Array.isArray(body?.voices) ? body.voices : [];
    return { voices: list.map(typecastVoice).filter((v: VoiceOption | null): v is VoiceOption => !!v), source: 'api', complete: true };
  },
};

export function typecastVoice(v: any): VoiceOption | null {
  const id = String(v?.voice_id || '').trim();
  if (!id) return null;
  const kor = String(v?.voice_name?.kor || '').trim();
  const eng = String(v?.voice_name?.eng || '').trim();
  const name = kor && eng && kor !== eng ? `${kor} (${eng})` : kor || eng || id;
  const useCases = Array.isArray(v?.use_cases) ? v.use_cases.map(voiceLabel).filter(Boolean).slice(0, 3) : [];
  const description = [voiceLabel(v?.age), useCases.join(', '), v?.voice_type === 'custom' ? 'custom' : '']
    .filter(Boolean).join(' · ');
  return {
    id,
    name,
    languages: [],
    ...genderOf(v?.gender),
    ...(description ? { description } : {}),
    ...(v?.preview_url ? { preview_url: String(v.preview_url) } : {}),
  };
}
