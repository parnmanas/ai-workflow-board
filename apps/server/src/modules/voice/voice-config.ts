import type { DataSource } from 'typeorm';
import { Like } from 'typeorm';
import { decrypt } from '../../services/encryption.service';

/**
 * 음성 게이트웨이 설정 — SystemSettings `voice.*` (docs/voice-operator.md "공급자 인터페이스").
 *
 * 공급자마다 키를 따로 두고(`voice.<provider>.*`) 활성 공급자는 `voice.stt.provider` /
 * `voice.tts.provider` 로 고른다. 공급자를 바꿀 때 키를 다시 넣지 않아도 되고, Voice lab 이
 * 키가 있는 공급자를 나란히 비교할 수 있다.
 *
 * 정의는 여기 두고 Admin Settings(`settings.controller.ts`)가 펼쳐서 보여 준다 — 음성 설정의
 * 의미를 아는 곳은 이 모듈 하나다.
 */

export const STT_PROVIDERS = ['soniox', 'elevenlabs', 'openai', 'local'] as const;
export const TTS_PROVIDERS = ['elevenlabs', 'typecast', 'azure', 'google', 'openai', 'openai-realtime', 'local'] as const;
export type SttProviderId = typeof STT_PROVIDERS[number];
export type TtsProviderId = typeof TTS_PROVIDERS[number];
export type VoiceProviderId = SttProviderId | TtsProviderId;
export const LIVE_PROVIDERS = ['openai', 'gemini', 'elevenlabs'] as const;
export type LiveProvider = typeof LIVE_PROVIDERS[number];

const setting = (description: string, default_value = '', is_secret = false) => ({ description, default_value, is_secret });

/** 키를 가진 공급자 — Voice lab 이 비교할 수 있는 대상. */
export const KEYED_PROVIDERS = ['soniox', 'elevenlabs', 'typecast', 'azure', 'google', 'openai', 'openai-realtime', 'local'] as const;
export type KeyedProviderId = typeof KEYED_PROVIDERS[number];

export const VOICE_SETTING_DEFINITIONS: Record<string, { description: string; is_secret: boolean; default_value: string }> = {
  'voice.live.provider': setting('Default live conversation model provider.', 'none'),
  'voice.live.openai.api_key': setting('OpenAI project API key for GPT-Live. Falls back to the OpenAI audio key only when its base URL is the official API.', '', true),
  'voice.live.gemini.api_key': setting('Gemini Developer API key for Live sessions.', '', true),
  'voice.live.elevenlabs.agent_id': setting('ElevenLabs phone agent configured for Korean and Eleven Realtime v1 Max.'),
  'voice.phone.enabled': setting('Allow authorized users to place outbound phone calls.', 'false'),
  'voice.phone.monthly_call_limit': setting('Maximum number of outbound calls per account per month.', '100'),
  'voice.phone.openai.sip_url': setting('Provider SIP trunk URL for outgoing calls.'),
  'voice.phone.openai.sip_username': setting('SIP trunk authentication username.'),
  'voice.phone.openai.sip_password': setting('SIP trunk authentication password.', '', true),
  'voice.phone.openai.caller_number': setting('Registered outbound caller number in E.164 format.'),
  'voice.phone.elevenlabs.phone_number_id': setting('ElevenLabs outbound phone number ID connected to your trunk.'),
  'voice.phone.kat.api_key': setting('KAT Cloud API key for managed outbound calls.', '', true),
  'voice.phone.kat.group_id': setting('KAT Cloud group ID.'),
  'voice.phone.kat.agent_id': setting('KAT outbound agent configured with Gemini 3.8 Live.'),
  'voice.phone.kat.channel_id': setting('KAT caller channel ID for the registered outgoing number.'),
  'voice.phone.kat.result_secret': setting('Shared bearer secret for the KAT result tool. Use at least 32 random characters.', '', true),
  'voice.stt.provider': {
    description: `Speech-to-text provider for voice input: none | ${STT_PROVIDERS.join(' | ')}`,
    is_secret: false,
    default_value: 'none',
  },
  'voice.stt.model': {
    description: 'Speech-to-text model id. Blank = the provider default.',
    is_secret: false,
    default_value: '',
  },
  'voice.stt.languages': {
    description: 'Comma-separated language hints for speech-to-text (ISO 639-1), e.g. ko,en',
    is_secret: false,
    default_value: 'ko,en',
  },
  'voice.stt.terms': {
    description: 'Comma-separated vocabulary the recognizer should expect (product names, host names, jargon).',
    is_secret: false,
    default_value: 'AWB, agent-manager, orchestration, Claude, Codex, rolf, ralf, ragnar',
  },
  'voice.tts.provider': {
    description: `Text-to-speech provider for spoken replies and announcements: none | ${TTS_PROVIDERS.join(' | ')}`,
    is_secret: false,
    default_value: 'none',
  },
  'voice.tts.model': {
    description: 'Text-to-speech model id. Blank = the provider default.',
    is_secret: false,
    default_value: '',
  },
  'voice.tts.voice': {
    description: 'Voice for the TTS provider (ElevenLabs/Typecast voice_id, Azure/Google voice name, OpenAI voice). Admin → Voice lists the provider\'s voices.',
    is_secret: false,
    default_value: '',
  },
  'voice.soniox.api_key': {
    description: 'Soniox API key (speech-to-text). Stored encrypted.',
    is_secret: true,
    default_value: '',
  },
  'voice.elevenlabs.api_key': {
    description: 'ElevenLabs API key (text-to-speech and Scribe speech-to-text). Stored encrypted.',
    is_secret: true,
    default_value: '',
  },
  'voice.typecast.api_key': {
    description: 'Typecast API key (text-to-speech). Stored encrypted.',
    is_secret: true,
    default_value: '',
  },
  'voice.azure.api_key': {
    description: 'Azure Speech resource key (text-to-speech). Stored encrypted.',
    is_secret: true,
    default_value: '',
  },
  'voice.azure.region': {
    description: 'Azure Speech resource region, e.g. eastus. Korean HD (DragonHD) voices are not offered in koreacentral.',
    is_secret: false,
    default_value: '',
  },
  'voice.google.api_key': {
    description: 'Google Cloud API key with the Text-to-Speech API enabled. Stored encrypted.',
    is_secret: true,
    default_value: '',
  },
  'voice.openai.api_key': {
    description: 'OpenAI (or OpenAI-compatible server) API key for speech-to-text / text-to-speech. Stored encrypted.',
    is_secret: true,
    default_value: '',
  },
  'voice.openai.base_url': {
    description: 'Base URL of the OpenAI audio API (or another OpenAI-compatible server).',
    is_secret: false,
    default_value: 'https://api.openai.com/v1',
  },
  'voice.openai_realtime.api_key': setting('OpenAI Realtime TTS key. If blank, uses the OpenAI audio key only for the official API URL.', '', true),
  'voice.openai_realtime.model': setting('OpenAI Realtime TTS model. Blank uses gpt-realtime-2.1-mini.'),
  'voice.openai_realtime.voice': setting('OpenAI Realtime TTS voice. Blank uses marin.'),
  'voice.local.base_url': {
    description: 'Base URL of the self-hosted voice server (awb-voice-server on ragnar, OpenAI-compatible), e.g. http://192.168.0.6:8410/v1',
    is_secret: false,
    default_value: '',
  },
  'voice.local.api_key': {
    description: 'Bearer key of the self-hosted voice server. Stored encrypted. Leave blank if the server has none.',
    is_secret: true,
    default_value: '',
  },
};

export interface VoiceConfig {
  live: {
    provider: LiveProvider | 'none';
    openaiKey: string; geminiKey: string; elevenlabsKey: string; elevenlabsAgentId: string;
  };
  phone: {
    enabled: boolean; monthlyCallLimit: number;
    openaiSipUrl: string; openaiSipUsername: string; openaiSipPassword: string; openaiCallerNumber: string;
    elevenlabsPhoneNumberId: string; katApiKey: string; katGroupId: string; katAgentId: string; katChannelId: string; katResultSecret: string;
  };
  stt: { provider: string; model: string; languages: string[]; terms: string[] };
  tts: { provider: string; model: string; voice: string };
  keys: Record<KeyedProviderId, string>;
  azureRegion: string;
  openaiBaseUrl: string;
  /** 셀프호스팅 음성 서버 주소(끝 `/` 없이). 비어 있으면 그 공급자는 꺼진 것이다. */
  localBaseUrl: string;
}

function list(raw: string): string[] {
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

/** 설정 행(복호화 전) → 형식화된 설정. 저장 안 된 키는 정의의 기본값을 쓴다. */
export function parseVoiceConfig(rows: Record<string, string | null | undefined>): VoiceConfig {
  const get = (key: string): string => {
    const def = VOICE_SETTING_DEFINITIONS[key];
    const raw = rows[key];
    if (raw === undefined || raw === null) return def?.default_value ?? '';
    return def?.is_secret ? (raw ? decrypt(raw) : '') : raw;
  };
  const openaiBaseUrl = (get('voice.openai.base_url').trim() || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const openaiKey = get('voice.openai.api_key');
  const officialAudioKey = openaiBaseUrl === 'https://api.openai.com/v1' ? openaiKey : '';
  const ttsProvider = get('voice.tts.provider').trim().toLowerCase() || 'none';
  const ttsSettings = ttsProvider === 'openai-realtime' ? 'voice.openai_realtime' : 'voice.tts';
  const elevenlabsKey = get('voice.elevenlabs.api_key');
  const liveProvider = LIVE_PROVIDERS.find((id) => id === get('voice.live.provider')) ?? 'none';
  const monthlyCallLimit = Number(get('voice.phone.monthly_call_limit'));
  return {
    live: {
      provider: liveProvider,
      openaiKey: get('voice.live.openai.api_key') || officialAudioKey,
      geminiKey: get('voice.live.gemini.api_key'),
      elevenlabsKey,
      elevenlabsAgentId: get('voice.live.elevenlabs.agent_id').trim(),
    },
    phone: {
      enabled: get('voice.phone.enabled') === 'true',
      monthlyCallLimit: Number.isSafeInteger(monthlyCallLimit) && monthlyCallLimit >= 0 ? monthlyCallLimit : 0,
      openaiSipUrl: get('voice.phone.openai.sip_url').trim(),
      openaiSipUsername: get('voice.phone.openai.sip_username').trim(),
      openaiSipPassword: get('voice.phone.openai.sip_password'),
      openaiCallerNumber: get('voice.phone.openai.caller_number').trim(),
      elevenlabsPhoneNumberId: get('voice.phone.elevenlabs.phone_number_id').trim(),
      katApiKey: get('voice.phone.kat.api_key'),
      katGroupId: get('voice.phone.kat.group_id').trim(),
      katAgentId: get('voice.phone.kat.agent_id').trim(),
      katChannelId: get('voice.phone.kat.channel_id').trim(),
      katResultSecret: get('voice.phone.kat.result_secret'),
    },
    stt: {
      provider: get('voice.stt.provider').trim().toLowerCase() || 'none',
      model: get('voice.stt.model').trim(),
      languages: list(get('voice.stt.languages')),
      terms: list(get('voice.stt.terms')),
    },
    tts: {
      provider: ttsProvider,
      model: get(`${ttsSettings}.model`).trim(),
      voice: get(`${ttsSettings}.voice`).trim(),
    },
    keys: {
      soniox: get('voice.soniox.api_key'),
      elevenlabs: elevenlabsKey,
      typecast: get('voice.typecast.api_key'),
      azure: get('voice.azure.api_key'),
      google: get('voice.google.api_key'),
      openai: openaiKey,
      'openai-realtime': get('voice.openai_realtime.api_key') || officialAudioKey,
      local: get('voice.local.api_key'),
    },
    azureRegion: get('voice.azure.region').trim(),
    openaiBaseUrl,
    localBaseUrl: get('voice.local.base_url').trim().replace(/\/+$/, ''),
  };
}

// 응답 한 번에 문장 조각마다 설정을 읽으므로 짧게 캐시한다. Admin Settings 가 voice.* 를
// 저장하면 invalidateVoiceConfig() 로 즉시 버린다 — 바꾼 키가 10초 뒤에야 먹으면 "저장했는데
// 안 된다" 로 보인다.
const CACHE_TTL_MS = 10_000;
let cached: { at: number; generation: number; config: VoiceConfig } | null = null;
let generation = 0;

export function invalidateVoiceConfig(): void {
  generation += 1;
}

export async function loadVoiceConfig(dataSource: DataSource): Promise<VoiceConfig> {
  const now = Date.now();
  if (cached && cached.generation === generation && now - cached.at < CACHE_TTL_MS) return cached.config;
  const seenGeneration = generation;
  const rows = await dataSource.getRepository('SystemSetting').find({ where: { key: Like('voice.%') } });
  const byKey: Record<string, string> = {};
  for (const row of rows as Array<{ key: string; value: string }>) byKey[row.key] = row.value;
  const config = parseVoiceConfig(byKey);
  cached = { at: now, generation: seenGeneration, config };
  return config;
}
