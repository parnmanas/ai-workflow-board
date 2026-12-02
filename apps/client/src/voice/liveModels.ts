import type { LiveVoiceProvider } from '../types';

export const liveModelOptions: ReadonlyArray<{ value: LiveVoiceProvider; label: string }> = [
  { value: 'openai', label: 'OpenAI GPT-Live-1.1 · Noeul' },
  { value: 'gemini', label: 'Google Gemini 3.8 Live' },
  { value: 'elevenlabs', label: 'ElevenLabs Eleven Realtime v1 Max' },
];
