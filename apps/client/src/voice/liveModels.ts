import type { LiveVoiceProvider } from '../types';
import { t } from '../i18n/core';

export const liveModelOptions: ReadonlyArray<{ value: LiveVoiceProvider; label: string }> = [
  { value: 'openai', label: 'OpenAI GPT-Live-1.1' },
  { value: 'gemini', label: 'Google Gemini 3.8 Live' },
  { value: 'elevenlabs', label: 'ElevenLabs Eleven Realtime v1 Max' },
];

export function liveVoiceName(id: string) {
  if (!id) return t('Model default');
  if (id === 'noeul') return t('Noeul (Korean)');
  return id.charAt(0).toUpperCase() + id.slice(1);
}

export function liveVoiceOptions(ids: string[]) {
  return ids.map(value => ({ value, label: liveVoiceName(value) }));
}

/** 엔진 설정으로 대화(STT → AWB operator → TTS) — 공급자가 아니라 Voice settings 의 엔진을 엮는 방식. */
export const LIVE_ENGINES = 'engines' as const;
export function liveEnginesLabel() {
  return t('Engine settings (STT → AI → TTS)');
}

/** 실시간 대화 모델 고르기의 선택지 — 실시간 모델들과 엔진 설정. */
export function liveChoiceOptions(): Array<{ value: LiveVoiceProvider | typeof LIVE_ENGINES; label: string }> {
  return [...liveModelOptions, { value: LIVE_ENGINES, label: liveEnginesLabel() }];
}
