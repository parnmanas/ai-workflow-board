import type { DataSource } from 'typeorm';
import { Like } from 'typeorm';
import { decrypt } from '../../services/encryption.service';
import { LIVE_DEFAULT_VOICES } from './live-voices';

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
/**
 * 실시간 대화의 기본 선택지. `engines` 는 공급자가 아니라 브라우저가 고른 STT → AWB operator → TTS 로 대화하는
 * 방식이다(docs/voice-operator.md "실시간 대화") — 서버 세션도, 전화도 없다.
 */
export const LIVE_ENGINE_PIPELINE = 'engines';
export type LiveChoice = LiveProvider | typeof LIVE_ENGINE_PIPELINE | 'none';
export const LIVE_CHOICES: readonly LiveChoice[] = ['none', ...LIVE_PROVIDERS, LIVE_ENGINE_PIPELINE];

/** GPT-Live 전화를 전화망에 잇는 길 — KAT Cloud 번호(음성은 AWB 가 중계) 또는 사용자의 SIP 회선. */
export const PHONE_ROUTES = ['kat', 'sip'] as const;
export type PhoneRoute = typeof PHONE_ROUTES[number];

const setting = (description: string, default_value = '', is_secret = false) => ({ description, default_value, is_secret });

/**
 * TTS 엔진마다 고른 목소리와 모델 — 엔진을 바꿔도 각자의 선택이 남는다(docs/voice-operator.md "목소리 고르기").
 * Realtime 은 처음부터 따로 두던 `voice.openai_realtime.*` 를 그대로 쓴다. 나머지는 `voice.tts.<engine>.*`.
 * 예전에는 모든 엔진이 `voice.tts.voice` · `voice.tts.model` 하나를 같이 썼다 — 부팅 때 그때의 활성 엔진 몫으로
 * 옮긴다(`migrateLegacyTtsSettings`).
 */
export function ttsEngineSettingKeys(provider: TtsProviderId): { voice: string; model: string } {
  const prefix = provider === 'openai-realtime' ? 'voice.openai_realtime' : `voice.tts.${provider}`;
  return { voice: `${prefix}.voice`, model: `${prefix}.model` };
}

/** 엔진별 설정의 설명. model 이 null 인 엔진(Azure · Google)은 목소리 이름이 곧 모델이라 모델 칸이 없다. */
const TTS_ENGINE_LABELS: Record<TtsProviderId, { voice: string; model: string | null }> = {
  elevenlabs: { voice: 'ElevenLabs voice_id', model: 'ElevenLabs TTS model. Blank uses eleven_v4_turbo.' },
  typecast: { voice: 'Typecast voice_id (tc_…/uc_…)', model: 'Typecast model. Blank uses ssfm-v30.' },
  azure: { voice: 'Azure voice short name, e.g. ko-KR-SunHiNeural', model: null },
  google: { voice: 'Google voice name, e.g. ko-KR-Chirp3-HD-Kore', model: null },
  openai: { voice: 'OpenAI Speech voice, or the compatible server\'s voice id. Blank uses marin', model: 'OpenAI Speech model. Blank uses gpt-4o-mini-tts.' },
  'openai-realtime': { voice: 'OpenAI Realtime voice. Blank uses marin', model: 'OpenAI Realtime TTS model. Blank uses gpt-realtime-2.1-mini.' },
  local: { voice: 'Self-hosted server voice id. Blank uses the server default', model: 'Self-hosted TTS model. Blank uses the server default.' },
};

/** 이 엔진에 고를 모델이 있는가(Azure · Google 은 목소리 이름이 모델을 정한다). */
export function ttsEngineHasModel(provider: TtsProviderId): boolean {
  return TTS_ENGINE_LABELS[provider].model !== null;
}

function ttsEngineSettingDefinitions(): Record<string, { description: string; is_secret: boolean; default_value: string }> {
  const out: Record<string, { description: string; is_secret: boolean; default_value: string }> = {};
  for (const provider of TTS_PROVIDERS) {
    const keys = ttsEngineSettingKeys(provider);
    const labels = TTS_ENGINE_LABELS[provider];
    out[keys.voice] = setting(`Text-to-speech voice for ${provider}: ${labels.voice}. Admin → Voice lists the voices.`);
    if (labels.model) out[keys.model] = setting(labels.model);
  }
  return out;
}

/** 키를 가진 공급자 — Voice lab 이 비교할 수 있는 대상. */
export const KEYED_PROVIDERS = ['soniox', 'elevenlabs', 'typecast', 'azure', 'google', 'openai', 'openai-realtime', 'local'] as const;
export type KeyedProviderId = typeof KEYED_PROVIDERS[number];

export const VOICE_SETTING_DEFINITIONS: Record<string, { description: string; is_secret: boolean; default_value: string }> = {
  'voice.live.provider': setting('Default live conversation model: openai, gemini, elevenlabs, engines (speech-to-text → AWB operator → speech) or none.', 'none'),
  'voice.live.openai.voice': setting('GPT-Live voice for new conversations.', LIVE_DEFAULT_VOICES.openai),
  'voice.live.gemini.voice': setting('Gemini Live prebuilt voice. Blank uses the model default.'),
  'voice.live.elevenlabs.voice': setting('Eleven Realtime conversation voice from the connected library.', LIVE_DEFAULT_VOICES.elevenlabs),
  'voice.live.openai.api_key': setting('OpenAI project API key for GPT-Live. Falls back to the OpenAI audio key only when its base URL is the official API.', '', true),
  'voice.live.gemini.api_key': setting('Gemini Developer API key for Live sessions.', '', true),
  'voice.live.elevenlabs.agent_id': setting('ElevenLabs phone agent configured for Korean and Eleven Realtime v1 Max.'),
  'voice.phone.enabled': setting('Allow authorized users to place outbound phone calls.', 'false'),
  'voice.phone.monthly_call_limit': setting('Maximum number of outbound calls per account per month.', '100'),
  'voice.phone.openai.route': setting('How GPT-Live calls reach the phone network: kat (KAT Cloud number, audio relayed by AWB) or sip (your SIP trunk). Blank uses the SIP trunk when one is saved, otherwise KAT Cloud.'),
  'voice.phone.openai.sip_url': setting('Provider SIP trunk URL for outgoing calls.'),
  'voice.phone.openai.sip_username': setting('SIP trunk authentication username.'),
  'voice.phone.openai.sip_password': setting('SIP trunk authentication password.', '', true),
  'voice.phone.openai.caller_number': setting('Registered outbound caller number in E.164 format.'),
  'voice.phone.openai.voice': setting('GPT-Live voice for phone calls. Blank uses the live conversation voice.'),
  'voice.phone.elevenlabs.voice': setting('ElevenLabs voice ID for phone calls, sent as a per-call override. Blank uses the agent voice. The agent must allow the voice override.'),
  'voice.phone.elevenlabs.phone_number_id': setting('ElevenLabs outbound phone number ID connected to your trunk.'),
  'voice.phone.kat.api_key': setting('KAT Cloud API key for outbound calls.', '', true),
  'voice.phone.kat.group_id': setting('KAT Cloud project (group) ID. GPT-Live calls find it from the API key when blank.'),
  'voice.phone.kat.caller_number': setting('KAT Cloud number GPT-Live calls are placed from. Blank uses the main number of the project.'),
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
  ...ttsEngineSettingDefinitions(),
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
    provider: LiveChoice;
    voices: Record<LiveProvider, string>;
    openaiKey: string; geminiKey: string; elevenlabsKey: string; elevenlabsAgentId: string;
  };
  phone: {
    enabled: boolean; monthlyCallLimit: number;
    /** '' 이면 저장된 SIP 회선이 있는지로 정한다(openAiPhoneRoute). */
    openaiRoute: '' | PhoneRoute;
    openaiSipUrl: string; openaiSipUsername: string; openaiSipPassword: string; openaiCallerNumber: string;
    openaiVoice: string; elevenlabsVoice: string;
    elevenlabsPhoneNumberId: string; katApiKey: string; katGroupId: string; katAgentId: string; katChannelId: string; katResultSecret: string;
    katCallerNumber: string;
  };
  stt: { provider: string; model: string; languages: string[]; terms: string[] };
  /** 활성 엔진의 선택(`engines[provider]`)과 엔진마다 저장된 목소리 · 모델(비어 있으면 엔진 기본값). */
  tts: { provider: string; model: string; voice: string; engines: Record<TtsProviderId, { voice: string; model: string }> };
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
  const engines = {} as Record<TtsProviderId, { voice: string; model: string }>;
  for (const provider of TTS_PROVIDERS) {
    const keys = ttsEngineSettingKeys(provider);
    // 옮기기 전의 공용 값은 그때의 활성 엔진 몫이다(부팅 때 migrateLegacyTtsSettings 가 옮긴다).
    const legacy = provider === ttsProvider && provider !== 'openai-realtime';
    const pick = (key: string, legacyKey: string) => (rows[key] ? get(key) : legacy ? rows[legacyKey] ?? '' : '').trim();
    engines[provider] = { voice: pick(keys.voice, LEGACY_TTS_VOICE_KEY), model: pick(keys.model, LEGACY_TTS_MODEL_KEY) };
  }
  const active = engines[ttsProvider as TtsProviderId] ?? { voice: '', model: '' };
  const elevenlabsKey = get('voice.elevenlabs.api_key');
  const liveProvider = LIVE_CHOICES.find((id) => id === get('voice.live.provider')) ?? 'none';
  const monthlyCallLimit = Number(get('voice.phone.monthly_call_limit'));
  return {
    live: {
      provider: liveProvider,
      voices: {
        openai: get('voice.live.openai.voice') || LIVE_DEFAULT_VOICES.openai,
        gemini: get('voice.live.gemini.voice'),
        elevenlabs: get('voice.live.elevenlabs.voice') || LIVE_DEFAULT_VOICES.elevenlabs,
      },
      openaiKey: get('voice.live.openai.api_key') || officialAudioKey,
      geminiKey: get('voice.live.gemini.api_key'),
      elevenlabsKey,
      elevenlabsAgentId: get('voice.live.elevenlabs.agent_id').trim(),
    },
    phone: {
      enabled: get('voice.phone.enabled') === 'true',
      monthlyCallLimit: Number.isSafeInteger(monthlyCallLimit) && monthlyCallLimit >= 0 ? monthlyCallLimit : 0,
      openaiRoute: PHONE_ROUTES.find((id) => id === get('voice.phone.openai.route')) ?? '',
      openaiSipUrl: get('voice.phone.openai.sip_url').trim(),
      openaiSipUsername: get('voice.phone.openai.sip_username').trim(),
      openaiSipPassword: get('voice.phone.openai.sip_password'),
      openaiCallerNumber: get('voice.phone.openai.caller_number').trim(),
      openaiVoice: get('voice.phone.openai.voice').trim(),
      elevenlabsVoice: get('voice.phone.elevenlabs.voice').trim(),
      elevenlabsPhoneNumberId: get('voice.phone.elevenlabs.phone_number_id').trim(),
      katApiKey: get('voice.phone.kat.api_key'),
      katGroupId: get('voice.phone.kat.group_id').trim(),
      katAgentId: get('voice.phone.kat.agent_id').trim(),
      katChannelId: get('voice.phone.kat.channel_id').trim(),
      katResultSecret: get('voice.phone.kat.result_secret'),
      katCallerNumber: get('voice.phone.kat.caller_number').trim(),
    },
    stt: {
      provider: get('voice.stt.provider').trim().toLowerCase() || 'none',
      model: get('voice.stt.model').trim(),
      languages: list(get('voice.stt.languages')),
      terms: list(get('voice.stt.terms')),
    },
    tts: { provider: ttsProvider, model: active.model, voice: active.voice, engines },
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

/** 엔진마다 나누기 전의 공용 설정 — 정의에서는 뺐고, 부팅 때 그때의 활성 엔진 몫으로 옮긴 뒤 지운다. */
export const LEGACY_TTS_VOICE_KEY = 'voice.tts.voice';
export const LEGACY_TTS_MODEL_KEY = 'voice.tts.model';

/**
 * `voice.tts.voice` · `voice.tts.model` → `voice.tts.<활성 엔진>.*`. 그 엔진에 이미 값이 있으면 덮지 않는다.
 * 활성 엔진이 없거나 Realtime 이면(공용 값은 HTTP 엔진만 썼다 — Realtime 은 처음부터 따로였다) 옛 값이 누구 것인지
 * 알 수 없다. 지금 아무 엔진도 쓰지 않는 값이니 지운다 — 남겨 두면 나중에 켠 엔진이 화면에 없는 값을 몰래 물려받는다.
 * 한 트랜잭션으로 옮긴다. 결과는 로그용이다(키만, 값은 싣지 않는다).
 */
export async function migrateLegacyTtsSettings(dataSource: DataSource): Promise<{ provider: string | null; moved: string[]; dropped: string[] } | null> {
  const result = await dataSource.transaction(async (manager) => {
    const repo = manager.getRepository('SystemSetting');
    const rows = await repo.find({ where: { key: Like('voice.tts.%') } }) as Array<{ key: string; value: string }>;
    const byKey = new Map(rows.map((row) => [row.key, row]));
    const legacy = [LEGACY_TTS_VOICE_KEY, LEGACY_TTS_MODEL_KEY].filter((key) => byKey.has(key));
    if (!legacy.length) return null;
    const active = String(byKey.get('voice.tts.provider')?.value || '').trim().toLowerCase();
    const provider = (TTS_PROVIDERS as readonly string[]).includes(active) && active !== 'openai-realtime' ? active as TtsProviderId : null;
    const keys = provider ? ttsEngineSettingKeys(provider) : null;
    const moved: string[] = [];
    const dropped: string[] = [];
    for (const [legacyKey, target] of [[LEGACY_TTS_VOICE_KEY, keys?.voice], [LEGACY_TTS_MODEL_KEY, keys?.model]] as const) {
      const row = byKey.get(legacyKey);
      if (!row) continue;
      const value = row.value?.trim() ?? '';
      if (target && value && !byKey.get(target)?.value?.trim() && VOICE_SETTING_DEFINITIONS[target]) {
        const existing = byKey.get(target);
        if (existing) { existing.value = value; await repo.save(existing); } else {
          await repo.save(repo.create({ key: target, value, description: VOICE_SETTING_DEFINITIONS[target].description, is_secret: 0 }));
        }
        moved.push(target);
      } else if (!target && value) {
        dropped.push(legacyKey);
      }
      await repo.remove(row);
    }
    return { provider, moved, dropped };
  });
  if (result) invalidateVoiceConfig();
  return result;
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
