import type { LiveProvider, VoiceConfig } from './voice-config';

// Live sessions have their own voice sets. They do not use the Speech or Realtime TTS catalog.
// https://developers.openai.com/api/reference/resources/live/methods/create/ (2026-12-14)
const OPENAI: readonly string[] = [
  'noeul', 'marin', 'cedar', 'alloy', 'ash', 'ballad', 'beacon', 'bossa', 'brise', 'calandria',
  'cinder', 'compas', 'coral', 'delta', 'destello', 'echo', 'flitz', 'gleam', 'halo', 'harema',
  'hornero', 'juni', 'luciernaga', 'meridian', 'nira', 'nuri', 'pearl', 'quartz', 'ripple', 'sage',
  'shida', 'shimmer', 'sillage', 'stone', 'tempo', 'verse', 'vesper', 'willow',
];

// https://ai.google.dev/gemini-api/docs/live-guide#change-voice-and-language
const GEMINI: readonly string[] = [
  'Achernar', 'Achird', 'Algenib', 'Algieba', 'Alnilam', 'Aoede', 'Autonoe', 'Callirrhoe',
  'Charon', 'Despina', 'Enceladus', 'Erinome', 'Fenrir', 'Gacrux', 'Iapetus', 'Kore', 'Laomedeia',
  'Leda', 'Orus', 'Pulcherrima', 'Puck', 'Rasalgethi', 'Sadachbia', 'Sadaltager', 'Schedar',
  'Sulafat', 'Umbriel', 'Vindemiatrix', 'Zephyr', 'Zubenelgenubi',
];

// Preserve the previous behavior of installations with no live voice settings.
export const LIVE_DEFAULT_VOICES = { openai: 'noeul', gemini: '', elevenlabs: 'brian' };

export function builtInVoice(provider: LiveProvider, value: unknown): value is string {
  if (typeof value !== 'string' || provider === 'elevenlabs') return false;
  return (provider === 'openai' ? OPENAI : GEMINI).includes(value);
}

export function validLiveVoiceSetting(provider: LiveProvider, value: string) {
  // Only admins may choose from the connected ElevenLabs library.
  return !value || (provider === 'elevenlabs' ? /^[a-zA-Z0-9_-]{1,128}$/.test(value) : builtInVoice(provider, value));
}

export function liveVoiceChoices(live: VoiceConfig['live']) {
  // Do not expose private library IDs or any provider credentials in /voice/config.
  return {
    openai: { selected: live.voices.openai, options: OPENAI },
    gemini: { selected: live.voices.gemini, options: GEMINI },
  };
}
