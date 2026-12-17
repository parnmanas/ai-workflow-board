import type { VoiceListing, VoiceOption } from './types';

/**
 * 목록 API 가 없는 엔진의 목소리 — 공식 문서를 옮겨 적은 것이다. 문서가 바뀌면 여기를 고치고 확인 날짜를 올린다.
 * 이 목록은 "고르기 도움" 일 뿐이다: 합성은 언제나 고른 id 그대로 공급자에 보내고, 공급자가 거절하면 그 사유를
 * 그대로 낸다(목록에 없는 id 를 조용히 바꾸지 않는다 — 바꾸는 것은 목록에서 사라진 저장값뿐이고, 그때도 표시한다).
 *
 * OpenAI 목소리는 언어를 가리지 않는다(문서에 언어·성별 표기가 없다) — 다국어로 묶는다.
 */

const CHECKED = '2026-12-14';

function voices(ids: readonly string[], recommended: readonly string[]): VoiceOption[] {
  return ids.map((id) => ({
    id,
    name: id.charAt(0).toUpperCase() + id.slice(1),
    languages: [],
    ...(recommended.includes(id) ? { description: 'Recommended for best quality (OpenAI docs)' } : {}),
  }));
}

/**
 * `/v1/audio/speech` — gpt-4o-mini-tts 의 13개. tts-1 · tts-1-hd 는 그중 9개만 받는다.
 * 출처: https://developers.openai.com/api/docs/guides/text-to-speech ("Voice options")
 */
export const OPENAI_SPEECH_VOICES = ['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer', 'verse', 'marin', 'cedar'] as const;
export const OPENAI_TTS1_VOICES = ['alloy', 'ash', 'coral', 'echo', 'fable', 'onyx', 'nova', 'sage', 'shimmer'] as const;
const OPENAI_SPEECH_SOURCE = 'https://developers.openai.com/api/docs/guides/text-to-speech';

export function openAiSpeechListing(model: string): VoiceListing {
  const ids = /^tts-1(-hd)?$/.test(model) ? OPENAI_TTS1_VOICES : OPENAI_SPEECH_VOICES;
  return { voices: voices(ids, ['marin', 'cedar']), source: 'docs', reference: `${OPENAI_SPEECH_SOURCE} (checked ${CHECKED})`, complete: true };
}

/**
 * Realtime API 의 `audio.output.voice` — 10개.
 * 출처: https://developers.openai.com/api/docs/guides/realtime-conversations ("Voice options")
 */
export const OPENAI_REALTIME_VOICES = ['alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse', 'marin', 'cedar'] as const;
const OPENAI_REALTIME_SOURCE = 'https://developers.openai.com/api/docs/guides/realtime-conversations';

export function openAiRealtimeListing(): VoiceListing {
  return { voices: voices(OPENAI_REALTIME_VOICES, ['marin', 'cedar']), source: 'docs', reference: `${OPENAI_REALTIME_SOURCE} (checked ${CHECKED})`, complete: true };
}
