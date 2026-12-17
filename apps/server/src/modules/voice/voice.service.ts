import { Injectable, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { LogService } from '../../services/log.service';
import { splitSpeakable, toReadingChunks, toSpeakable, toSpokenSummary, stableSpeechPrefix } from './speakable';
import {
  LIVE_PROVIDERS,
  STT_PROVIDERS,
  TTS_PROVIDERS,
  loadVoiceConfig,
  migrateLegacyTtsSettings,
  ttsEngineHasModel,
  ttsEngineSettingKeys,
  type SttProviderId,
  type TtsProviderId,
  type VoiceConfig,
  type LiveChoice,
  type LiveProvider,
} from './voice-config';
import { STT_PROVIDER_IMPLS, TTS_PROVIDER_IMPLS } from './providers';
import { liveVoiceChoices } from './live-voices';
import { checkLiveProvider, type LiveCheckResult } from './live-check';
import { readPhoneAgentVoices, type PhoneAgentVoices } from './voice-phone-providers';
import { VoiceProviderError, type ProviderContext, type SttProvider, type TtsProvider, type VoiceListing } from './providers/types';
import {
  VOICE_LIST_RECHECK_MS,
  VOICE_PREVIEW_SENTENCES,
  VoiceCatalog,
  defaultVoiceFor,
  listingLacks,
  voiceListFingerprint,
  type VoiceFallbackNote,
  type VoicePreviewLanguage,
} from './voice-catalog';
import { operatorNameKey, operatorVocabulary } from './operator-config';
import { audioBlob, audioFileName } from './providers/audio-file';
import { upstreamFailure } from './providers/types';
import { readSpeakerProfile, saveSpeakerProfile, deleteSpeakerProfile, speakerProfileView, validSpeakerEmbedding, speakerSimilarity, type SpeakerProfileView } from './speaker-profile';

/** 한 번의 합성 요청에 싣는 글자 상한 — 화면은 220자 조각으로 보낸다. lab 의 긴 문장까지 받는다. */
export const MAX_SPEECH_TEXT_CHARS = 2000;
/** 읽을 문장으로 바꿀 원문 상한. 에이전트 답은 길 수 있지만 무한하지는 않다. */
export const MAX_SPEAKABLE_INPUT_CHARS = 200_000;
/** Report read-aloud sends a report's units in batches of at most this many. */
export const MAX_READING_UNITS = 2_000;
const TRANSCRIBE_TIMEOUT_MS = 60_000;
const SYNTHESIZE_TIMEOUT_MS = 30_000;

export class VoiceError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'VoiceError';
  }
}

export interface VoiceEngineStatus {
  provider: string;
  ready: boolean;
  error: string | null;
}

/** Admin → Voice 의 엔진 카드 하나(TTS). 목록 자체는 `voiceList` 로 따로 받는다(Google 은 천 개가 넘는다). */
export interface TtsEngineView {
  provider: TtsProviderId;
  /** 지금 낭독에 쓰는 엔진인가(`voice.tts.provider`). */
  active: boolean;
  /** 키 · 주소 · 모델이 갖춰졌는가. */
  ready: boolean;
  error: string | null;
  /** 저장한 목소리 · 모델 — 비어 있으면 엔진 기본값. */
  voice: string;
  model: string;
  default_voice: string;
  default_model: string;
  has_model: boolean;
  streaming: boolean;
  /** 저장한 목소리가 그 엔진의 목록에서 사라져 다른 목소리로 읽는다면. `used` 가 비면 대신할 목소리도 없다. */
  voice_fallback: VoiceFallbackNote | null;
}

export interface VoiceListView extends VoiceListing {
  provider: TtsProviderId;
  fetched_at: string;
  /** 목소리를 고르지 않았을 때(또는 저장한 목소리가 사라졌을 때) 읽을 목소리. */
  default_voice: string;
}

/** 이 합성에 쓸 목소리 · 모델. `saved` 는 엔진에 저장된 목소리 — 그것만 사라졌을 때 대체할 수 있다. */
interface TtsChoice {
  voice: string;
  model: string;
  saved: string;
}

export interface VoiceStatusView {
  live: {
    provider: LiveChoice;
    providers: Record<LiveProvider, boolean>;
    voices: ReturnType<typeof liveVoiceChoices>;
    /** 엔진 설정으로 대화(STT → AWB operator → TTS) — 음성 입력과 음성 출력이 둘 다 준비돼야 한다. */
    engines: { ready: boolean; error: string | null };
  };
  stt: VoiceEngineStatus;
  tts: VoiceEngineStatus & { voice: string; streaming: boolean; voice_fallback?: VoiceFallbackNote };
  /** operator 를 이름으로 부르는 상시 청취를 켤 수 있는가(자체 호스팅 STT 에서만). */
  wake: { ready: boolean; error: string | null };
  lab?: { stt: string[]; tts: string[] };
}

/** 발화를 왜 보내는가 — 대화 입력(`utterance`)이거나, 잠든 operator 를 부르는 말인지 확인(`wake`). */
export type TranscribePurpose = 'utterance' | 'wake';

/**
 * 상시 청취(웨이크워드 확인)를 받는 STT. 깨어 있지 않은 동안 마이크 근처의 **모든 말**이 엔진으로
 * 가므로, 비용이 들고 대화가 바깥으로 나가는 클라우드 엔진에서는 받지 않는다.
 */
export const WAKE_STT_PROVIDERS: readonly SttProviderId[] = ['local'];

export interface VoiceTranscriptView {
  text: string;
  provider: string;
  model: string;
  latency_ms: number;
  /** 엔진의 답을 버렸으면 그 이유 — `vocabulary_echo`(용어집을 읊었을 뿐이다). text 는 ''. */
  ignored?: 'vocabulary_echo' | 'speaker_mismatch' | 'no_speech' | 'insufficient_speech';
  speaker_score?: number;
}

/**
 * 짧은 잡음이나 말의 앞부분만 든 구간에 대해 엔진이 **문맥으로 준 용어집을 그대로 읊는** 경우가 있다
 * (실측: Qwen3-ASR 이 "헤이 자비스" 앞 1.5초에 "자비스, Jarvis." 를 냈다). 용어 둘 이상만으로 된 전사는 그
 * 메아리로 본다 — 잠든 동안의 상시 청취에서 메아리가 이름으로 읽혀 깨어나지 않게, 대화 중에는 메아리가
 * 요청으로 가지 않게. 용어 하나("롤프")는 대답일 수 있어 남긴다.
 */
export function isVocabularyEcho(text: string, terms: readonly string[]): boolean {
  const vocabulary = new Set<string>();
  for (const term of terms) {
    for (const part of [term, ...term.split(/\s+/)]) {
      const key = operatorNameKey(part);
      if (key) vocabulary.add(key);
    }
  }
  const tokens = text.split(/[\s,.!?;:·、。…]+/u).map(operatorNameKey).filter(Boolean);
  return tokens.length >= 2 && tokens.every((token) => vocabulary.has(token));
}

function isSttProvider(id: string): id is SttProviderId {
  return (STT_PROVIDERS as readonly string[]).includes(id);
}

function isTtsProvider(id: string): id is TtsProviderId {
  return (TTS_PROVIDERS as readonly string[]).includes(id);
}

/**
 * 음성 게이트웨이 — 키는 서버에만 있고, 화면은 바이트를 보내 글자를 받고 글자를 보내 소리를 받는다
 * (docs/voice-operator.md). agent-manager 는 이 경로에 없다.
 *
 * 설정이 비었거나 틀렸을 때 **조용히 다른 공급자로 넘어가지 않는다**. 어느 엔진이 왜 못 쓰이는지를
 * 상태(`status`)와 오류에 그대로 싣는다 — 대체 경로가 전체 실패를 "조금 이상함" 으로 가린 전례가 있다.
 */
@Injectable()
export class VoiceService implements OnModuleInit {
  /** 테스트가 실제 네트워크 대신 끼워 넣는다. */
  fetchImpl: typeof fetch = (input, init) => fetch(input, init);
  webSocketImpl: typeof WebSocket | undefined = undefined;
  realtimeSocket: ProviderContext['realtimeSocket'];
  /** 엔진별 목소리 목록 · 미리듣기 소리의 캐시(하루). 테스트가 시계를 바꿔 끼운다. */
  catalog = new VoiceCatalog();

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly logService: LogService,
  ) {}

  /** 엔진마다 나누기 전의 공용 목소리 · 모델을 그때의 활성 엔진 몫으로 옮긴다. 실패해도 부팅은 막지 않는다. */
  async onModuleInit(): Promise<void> {
    try {
      const moved = await migrateLegacyTtsSettings(this.dataSource);
      if (moved?.moved.length) this.logService.info('Voice', `Moved the shared TTS voice settings to ${moved.provider}`, { keys: moved.moved });
      if (moved?.dropped.length) {
        this.logService.warn('Voice', 'Removed the shared TTS voice settings — no speech engine that used them is active; pick a voice per engine in Admin → Voice', { keys: moved.dropped });
      }
    } catch (err: any) {
      this.logService.warn('Voice', 'Could not move the shared TTS voice settings', { error: err?.message || String(err) });
    }
  }

  private config(): Promise<VoiceConfig> {
    return loadVoiceConfig(this.dataSource);
  }

  private context(config: VoiceConfig, signal?: AbortSignal): ProviderContext {
    return { config, fetch: this.fetchImpl, WebSocket: this.webSocketImpl, realtimeSocket: this.realtimeSocket, signal };
  }

  private resolveStt(config: VoiceConfig, providerId: string): SttProvider {
    if (providerId === 'none' || !providerId) {
      throw new VoiceError(409, 'voice_stt_disabled', 'Speech-to-text is off — pick a provider in Admin → Voice.');
    }
    if (!isSttProvider(providerId)) {
      throw new VoiceError(409, 'voice_stt_unknown_provider', `Unknown speech-to-text provider "${providerId}" (expected one of: ${STT_PROVIDERS.join(', ')}).`);
    }
    const impl = STT_PROVIDER_IMPLS[providerId];
    const missing = impl.missing(config);
    if (missing) throw new VoiceError(409, 'voice_stt_not_configured', missing);
    return impl;
  }

  private resolveTts(config: VoiceConfig, providerId: string): TtsProvider {
    if (providerId === 'none' || !providerId) {
      throw new VoiceError(409, 'voice_tts_disabled', 'Text-to-speech is off — pick a provider in Admin → Voice.');
    }
    if (!isTtsProvider(providerId)) {
      throw new VoiceError(409, 'voice_tts_unknown_provider', `Unknown text-to-speech provider "${providerId}" (expected one of: ${TTS_PROVIDERS.join(', ')}).`);
    }
    const impl = TTS_PROVIDER_IMPLS[providerId];
    const missing = impl.missing(config);
    if (missing) throw new VoiceError(409, 'voice_tts_not_configured', missing);
    return impl;
  }

  private engineStatus(resolve: () => unknown, provider: string): VoiceEngineStatus {
    try {
      resolve();
      return { provider, ready: true, error: null };
    } catch (err) {
      return { provider, ready: false, error: err instanceof VoiceError && provider !== 'none' ? err.message : null };
    }
  }

  async status(includeLab: boolean): Promise<VoiceStatusView> {
    const config = await this.config();
    const view: VoiceStatusView = {
      live: {
        provider: config.live.provider,
        voices: liveVoiceChoices(config.live),
        providers: {
          openai: !!config.live.openaiKey,
          gemini: !!config.live.geminiKey,
          elevenlabs: !!config.live.elevenlabsKey,
        },
        engines: { ready: false, error: null },
      },
      stt: this.engineStatus(() => this.resolveStt(config, config.stt.provider), config.stt.provider),
      tts: {
        ...this.engineStatus(() => {
          const provider = this.resolveTts(config, config.tts.provider);
          const error = provider.modelError?.(config.tts.model || provider.defaultModel, config);
          if (error) throw new VoiceError(409, 'voice_tts_invalid_model', error);
          // 목소리가 없으면 첫 낭독에서야 실패한다 — 그 전에 "준비 안 됨" 으로 보인다.
          if (!config.tts.voice && !provider.defaultVoice) {
            throw new VoiceError(409, 'voice_tts_no_voice', `Pick a voice for ${provider.id} in Admin → Voice (${ttsEngineSettingKeys(provider.id).voice}).`);
          }
        }, config.tts.provider),
        voice: config.tts.voice,
        streaming: !!TTS_PROVIDER_IMPLS[config.tts.provider as TtsProviderId]?.stream,
      },
      wake: { ready: false, error: null },
    };
    view.live.engines = view.stt.ready && view.tts.ready
      ? { ready: true, error: null }
      : { ready: false, error: !view.stt.ready
        ? (view.stt.error || 'Speech input is off — choose a speech-to-text provider.')
        : (view.tts.error || 'Speech output is off — choose a speech engine.') };
    if (isTtsProvider(config.tts.provider)) {
      const fallback = this.fallbackView(TTS_PROVIDER_IMPLS[config.tts.provider], config);
      if (fallback) view.tts.voice_fallback = fallback;
    }
    try {
      this.assertWakeAllowed(config);
      view.wake.ready = view.stt.ready;
    } catch (err) {
      view.wake.error = err instanceof VoiceError ? err.message : null;
    }
    if (includeLab) {
      view.lab = {
        stt: STT_PROVIDERS.filter((id) => !STT_PROVIDER_IMPLS[id].missing(config)),
        tts: TTS_PROVIDERS.filter((id) => !TTS_PROVIDER_IMPLS[id].missing(config)),
      };
    }
    return view;
  }

  /** operator 이름은 인식을 돕는 덤이다 — 목록을 못 읽어도 전사는 한다(사유는 남긴다). */
  private async operatorTerms(): Promise<string[]> {
    try {
      return await operatorVocabulary(this.dataSource);
    } catch (err: any) {
      this.logService.warn('Voice', 'Could not read operator names for the speech vocabulary', { error: err?.message || String(err) });
      return [];
    }
  }

  private assertWakeAllowed(config: VoiceConfig): void {
    if (!WAKE_STT_PROVIDERS.includes(config.stt.provider as SttProviderId)) {
      throw new VoiceError(409, 'voice_wake_needs_self_hosted',
        'Calling an operator by name listens all the time, so it only runs on the self-hosted speech-to-text engine (Admin → Voice → Self-hosted).');
    }
  }

  /**
   * 발화 오디오 → 글자. `override` 는 Voice lab 이 공급자·모델을 골라 비교할 때만 쓴다.
   * operator 이름은 언제나 용어집에 더한다 — 부르는 이름을 엔진이 알아듣게.
   */
  async transcribe(
    audio: Buffer,
    mimeType: string,
    override?: { provider?: string; model?: string },
    purpose: TranscribePurpose = 'utterance',
    userId?: string,
  ): Promise<VoiceTranscriptView> {
    if (!audio?.length) throw new VoiceError(400, 'voice_audio_empty', 'The request carried no audio.');
    const config = await this.config();
    if (purpose === 'wake') this.assertWakeAllowed(config);
    const providerId = override?.provider || config.stt.provider;
    const provider = this.resolveStt(config, providerId);
    const model = override?.model || config.stt.model || provider.defaultModel;
    const terms = [...new Set([...config.stt.terms, ...(await this.operatorTerms())])];
    const startedAt = Date.now();
    let speakerScore: number | undefined;
    // All production input paths (wake, hands-free captions, push-to-talk), for any STT provider.
    // Lab is intentionally raw so engines can be compared on identical audio.
    if (!override && userId) {
      const profile = await readSpeakerProfile(this.dataSource, userId);
      if (profile?.enabled) {
        const filtered = await this.speakerRequest(config, 'filter', audio, mimeType, {
          profile: JSON.stringify({ model: profile.model, embeddings: profile.embeddings }),
          threshold: String(profile.threshold),
        });
        const score = filtered.headers.get('x-speaker-score');
        if (score !== null && Number.isFinite(Number(score))) speakerScore = Number(score);
        const ignored = filtered.headers.get('x-speaker-ignored');
        if (ignored) {
          return { text: '', provider: provider.id, model, latency_ms: Date.now() - startedAt,
            ignored: ignored === 'no_speech' ? 'no_speech' : ignored === 'insufficient_speech' ? 'insufficient_speech' : 'speaker_mismatch',
            speaker_score: speakerScore };
        }
        if (filtered.headers.get('x-speaker-accepted') !== 'true') {
          throw new VoiceError(502, 'voice_speaker_invalid', 'The speaker filter did not confirm a matching voice.');
        }
        audio = Buffer.from(await filtered.arrayBuffer());
        mimeType = 'audio/wav';
        if (!audio.length) throw new VoiceError(502, 'voice_speaker_empty', 'Speaker filter returned no audio.');
      }
    }
    const text = await this.callUpstream(provider.id, TRANSCRIBE_TIMEOUT_MS, (signal) => provider.transcribe(
      { audio, mimeType: mimeType || 'application/octet-stream', model, languages: config.stt.languages, terms },
      this.context(config, signal),
    ));
    const latency_ms = Date.now() - startedAt;
    // Voice lab 은 엔진의 날것을 비교하는 곳이라 거르지 않는다.
    if (!override && isVocabularyEcho(text, terms)) {
      return { text: '', provider: provider.id, model, latency_ms, ignored: 'vocabulary_echo' };
    }
    return { text: text.trim(), provider: provider.id, model, latency_ms, ...(speakerScore !== undefined ? { speaker_score: speakerScore } : {}) };
  }

  async speakerProfile(userId: string): Promise<SpeakerProfileView> {
    return speakerProfileView(await readSpeakerProfile(this.dataSource, userId));
  }

  async localModels(): Promise<{ models: Array<{ id: string; name: string }>; speaker: { ready: boolean } }> {
    const config = await this.config();
    if (!config.localBaseUrl) return { models: [], speaker: { ready: false } };
    return this.callUpstream('local models', 10_000, async (signal) => {
      const res = await this.fetchImpl(`${config.localBaseUrl}/audio/models`, {
        headers: config.keys.local ? { Authorization: `Bearer ${config.keys.local}` } : {}, signal,
      });
      if (!res.ok) throw await upstreamFailure('local', res);
      const body = await res.json();
      return { models: Array.isArray(body.models) ? body.models.filter((m: any) => typeof m.id === 'string' && typeof m.name === 'string') : [],
        speaker: { ready: body.speaker?.ready === true } };
    });
  }

  async enrollSpeaker(userId: string, audio: Buffer, mimeType: string): Promise<SpeakerProfileView> {
    if (!audio.length) throw new VoiceError(400, 'voice_audio_empty', 'Record your voice before enrolling.');
    const res = await this.speakerRequest(await this.config(), 'embedding', audio, mimeType);
    const body = await res.json();
    if (!validSpeakerEmbedding(body.embedding) || typeof body.model !== 'string' || !body.model) {
      throw new VoiceError(502, 'voice_speaker_invalid', 'The voice server returned an invalid speaker embedding.');
    }
    const previous = await readSpeakerProfile(this.dataSource, userId);
    if (previous && previous.model === body.model && Math.max(...previous.embeddings.map((e) => speakerSimilarity(e, body.embedding))) < 0.35) {
      throw new VoiceError(409, 'voice_speaker_mismatch', 'This sample does not match your registered voice. Record again, or delete your old samples to start over.');
    }
    // Model changes invalidate the old vector space; only this explicit enrollment replaces it.
    const embeddings = previous && previous.model === body.model ? [...previous.embeddings, body.embedding].slice(-5) : [body.embedding];
    const profile = { enabled: true, threshold: previous?.threshold ?? 0.6, model: body.model, embeddings, updated_at: new Date().toISOString() };
    await saveSpeakerProfile(this.dataSource, userId, profile);
    return speakerProfileView(profile);
  }

  async updateSpeaker(userId: string, input: { enabled?: unknown; threshold?: unknown }): Promise<SpeakerProfileView> {
    const profile = await readSpeakerProfile(this.dataSource, userId);
    if (!profile) throw new VoiceError(409, 'voice_speaker_not_enrolled', 'Sample your voice in Voice first.');
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new VoiceError(400, 'voice_speaker_invalid', 'enabled must be a boolean.');
    if (input.threshold !== undefined && (typeof input.threshold !== 'number' || !Number.isFinite(input.threshold) || input.threshold < 0.3 || input.threshold > 0.9)) {
      throw new VoiceError(400, 'voice_speaker_invalid', 'Sensitivity threshold must be between 0.3 and 0.9.');
    }
    if (typeof input.enabled === 'boolean') profile.enabled = input.enabled;
    if (typeof input.threshold === 'number') profile.threshold = input.threshold;
    profile.updated_at = new Date().toISOString();
    await saveSpeakerProfile(this.dataSource, userId, profile);
    return speakerProfileView(profile);
  }

  async removeSpeaker(userId: string): Promise<SpeakerProfileView> {
    await deleteSpeakerProfile(this.dataSource, userId);
    return speakerProfileView(null);
  }

  private async speakerRequest(config: VoiceConfig, route: 'embedding' | 'filter', audio: Buffer, mimeType: string, fields: Record<string, string> = {}): Promise<Response> {
    if (!config.localBaseUrl) throw new VoiceError(409, 'voice_speaker_not_configured', 'Configure the self-hosted voice server in Voice to use speaker filtering.');
    return this.callUpstream('local speaker', TRANSCRIBE_TIMEOUT_MS, async (signal) => {
      const form = new FormData();
      form.append('file', audioBlob(audio, mimeType), audioFileName(mimeType));
      for (const [key, value] of Object.entries(fields)) form.append(key, value);
      const res = await this.fetchImpl(`${config.localBaseUrl}/audio/speaker/${route}`, {
        method: 'POST', headers: config.keys.local ? { Authorization: `Bearer ${config.keys.local}` } : {}, body: form, signal,
      });
      if (!res.ok) {
        if (res.status === 400 || res.status === 409 || res.status === 422) {
          const body = await res.json().catch(() => ({}));
          throw new VoiceError(res.status === 422 ? 400 : res.status, 'voice_speaker_invalid', typeof body.detail === 'string' ? body.detail : 'The speaker sample could not be processed.');
        }
        throw await upstreamFailure('local speaker', res);
      }
      return res;
    });
  }

  /** 화면용 답 → 읽을 조각들. 읽을 것이 없으면 빈 배열(호출자는 말하지 않는다). */
  /** `summary` — operator 의 답: 첫 문단(귀로 들을 요약)만 읽는다(`toSpokenSummary`). */
  speakable(text: string, summary = false, partial = false): string[] {
    if (typeof text !== 'string') return [];
    if (text.length > MAX_SPEAKABLE_INPUT_CHARS) {
      throw new VoiceError(413, 'voice_text_too_long', `Text is longer than ${MAX_SPEAKABLE_INPUT_CHARS} characters.`);
    }
    const ready = partial ? stableSpeechPrefix(text) : text;
    return splitSpeakable(summary ? toSpokenSummary(ready) : toSpeakable(ready));
  }

  /** Report read-aloud: each unit (a paragraph, heading, list item …) → its speech chunks, in order (docs/reports.md). */
  speakableUnits(units: unknown): string[][] {
    if (!Array.isArray(units) || units.some((u) => typeof u !== 'string')) {
      throw new VoiceError(400, 'voice_units_invalid', 'units must be an array of strings.');
    }
    if (units.length > MAX_READING_UNITS) {
      throw new VoiceError(413, 'voice_text_too_long', `At most ${MAX_READING_UNITS} units per request.`);
    }
    const total = (units as string[]).reduce((n, u) => n + u.length, 0);
    if (total > MAX_SPEAKABLE_INPUT_CHARS) {
      throw new VoiceError(413, 'voice_text_too_long', `Text is longer than ${MAX_SPEAKABLE_INPUT_CHARS} characters.`);
    }
    return toReadingChunks(units as string[]);
  }

  /** Keep the timeout and caller cancellation alive through the last audio byte. */
  async streamSpeech(text: string, signal: AbortSignal, consume: (body: ReadableStream<Uint8Array>, provider: string, lifetime: AbortSignal) => Promise<void>): Promise<void> {
    const clean = (text || '').trim();
    if (!clean) throw new VoiceError(400, 'voice_text_empty', 'Nothing to say — the text is empty.');
    if (clean.length > MAX_SPEECH_TEXT_CHARS) throw new VoiceError(413, 'voice_text_too_long', 'Split speech into shorter chunks.');
    const config = await this.config();
    const provider = this.resolveTts(config, config.tts.provider);
    if (!provider.stream) throw new VoiceError(409, 'voice_stream_unsupported', `${provider.id} does not support streaming in AWB.`);
    const choice = this.ttsChoice(config, provider);
    if (!choice.voice) throw new VoiceError(409, 'voice_tts_no_voice', 'Pick a voice in Admin → Voice.');
    await this.callUpstream(provider.id, SYNTHESIZE_TIMEOUT_MS, async (timeout) => {
      const combined = AbortSignal.any([signal, timeout]);
      combined.throwIfAborted();
      const ctx = this.context(config, combined);
      const open = (voice: string) => provider.stream!({ text: clean, voice, model: choice.model, languages: config.stt.languages }, ctx);
      let body: ReadableStream<Uint8Array>;
      try {
        body = await open(choice.voice);
      } catch (err) {
        // 소리를 한 바이트도 보내기 전이다 — 저장한 목소리가 사라진 것이면 기본 목소리로 다시 연다.
        const retry = await this.voiceAfterRejection(provider, config, choice, err, ctx);
        if (!retry) throw err;
        body = await open(retry);
      }
      try { await consume(body, provider.id, combined); }
      finally { if (!body.locked) await body.cancel().catch(() => undefined); }
    });
  }

  /** 읽을 문장 → 소리. 입력은 이미 speakable 을 거친 조각이라고 본다(여기서 다시 다듬지 않는다). */
  async synthesize(text: string, override?: { provider?: string; voice?: string; model?: string }, signal?: AbortSignal) {
    const clean = (text || '').trim();
    if (!clean) throw new VoiceError(400, 'voice_text_empty', 'Nothing to say — the text is empty.');
    if (clean.length > MAX_SPEECH_TEXT_CHARS) {
      throw new VoiceError(413, 'voice_text_too_long', `One speech request takes at most ${MAX_SPEECH_TEXT_CHARS} characters — split it with /api/voice/speakable first.`);
    }
    const config = await this.config();
    const providerId = override?.provider || config.tts.provider;
    const provider = this.resolveTts(config, providerId);
    // 엔진마다 저장한 목소리 · 모델을 쓴다 — lab 이 다른 엔진을 부르면 그 엔진의 선택(없으면 기본값)이다.
    const choice = this.ttsChoice(config, provider, override);
    const error = provider.modelError?.(choice.model, config);
    if (error) throw new VoiceError(409, 'voice_tts_invalid_model', error);
    if (!choice.voice) {
      throw new VoiceError(409, 'voice_tts_no_voice', `Pick a voice for ${provider.id} in Admin → Voice.`);
    }
    const out = await this.callUpstream(provider.id, SYNTHESIZE_TIMEOUT_MS, async (timeout) => {
      const lifetime = signal ? AbortSignal.any([signal, timeout]) : timeout;
      lifetime.throwIfAborted();
      const ctx = this.context(config, lifetime);
      const speak = (voice: string) => provider.synthesize({ text: clean, model: choice.model, voice, languages: config.stt.languages }, ctx);
      try {
        return await speak(choice.voice);
      } catch (err) {
        const retry = await this.voiceAfterRejection(provider, config, choice, err, ctx);
        if (!retry) throw err;
        return speak(retry);
      }
    }, signal);
    if (!out.audio?.length) throw new VoiceError(502, 'voice_tts_empty', `${provider.id} returned no audio.`);
    return { ...out, provider: provider.id };
  }

  // ─── 목소리 고르기(docs/voice-operator.md "목소리 고르기") ─────────────────────────

  /**
   * 이 합성의 목소리 · 모델. 저장한 목소리가 캐시된 목록에서 사라졌으면 미리 기본 목소리로 바꾼다(공급자에 실패할
   * 요청을 보내지 않게). 캐시가 없으면 저장값 그대로 — 공급자가 거절할 때 `voiceAfterRejection` 이 확인한다.
   */
  private ttsChoice(config: VoiceConfig, provider: TtsProvider, override?: { voice?: string; model?: string }): TtsChoice {
    const engine = config.tts.engines[provider.id] ?? { voice: '', model: '' };
    const model = override?.model || engine.model || provider.defaultModel;
    if (override?.voice) return { voice: override.voice, model, saved: '' };
    const choice = { voice: engine.voice || provider.defaultVoice, model, saved: engine.voice };
    if (engine.voice) {
      const listing = this.catalog.cached(provider.id, voiceListFingerprint(provider.id, config, model));
      if (listingLacks(listing, engine.voice)) choice.voice = this.substituteVoice(provider, config, engine.voice, listing!) || choice.voice;
    }
    return choice;
  }

  /** 사라진 저장 목소리 대신 읽을 목소리를 정하고 그 사실을 남긴다(화면이 표시한다). 대신할 것이 없으면 ''. */
  private substituteVoice(provider: TtsProvider, config: VoiceConfig, selected: string, listing: VoiceListing): string {
    const used = defaultVoiceFor(listing, provider.defaultVoice, config.stt.languages);
    if (!used || used === selected) return '';
    const known = this.catalog.fallback(provider.id, selected);
    this.catalog.noteFallback(provider.id, selected, used);
    if (!known || known.used !== used) {
      this.logService.warn('Voice', `The saved ${provider.id} voice is no longer offered; reading with the default voice`, { provider: provider.id, selected, used });
    }
    return used;
  }

  /**
   * 공급자가 저장한 목소리를 4xx 로 거절했을 때: 목록을 받아 정말 사라졌으면 기본 목소리를 돌려준다. 다른 이유의
   * 거절이거나 목록을 받을 수 없으면 '' — 원래 오류를 그대로 낸다.
   */
  private async voiceAfterRejection(provider: TtsProvider, config: VoiceConfig, choice: TtsChoice, err: unknown, ctx: ProviderContext): Promise<string> {
    if (!choice.saved || choice.voice !== choice.saved) return '';
    if (!(err instanceof VoiceProviderError) || ![400, 404, 422].includes(err.upstreamStatus)) return '';
    const fingerprint = voiceListFingerprint(provider.id, config, choice.model);
    // 하루 캐시라도 1분이 지났으면 새로 받는다 — 그사이 지워진 목소리일 수 있다.
    const listing = await this.catalog.load(provider.id, fingerprint, () => provider.listVoices(choice.model, ctx), VOICE_LIST_RECHECK_MS).catch(() => null);
    if (!listing || !listingLacks(listing, choice.saved)) return '';
    return this.substituteVoice(provider, config, choice.saved, listing);
  }

  /** 엔진의 저장 목소리가 사라졌다는 표시 — 캐시된 목록이 있으면 그것으로, 없으면 합성 때 남긴 기록으로 판단한다. */
  private fallbackView(provider: TtsProvider, config: VoiceConfig): VoiceFallbackNote | null {
    const engine = config.tts.engines[provider.id];
    if (!engine?.voice) return null;
    const model = engine.model || provider.defaultModel;
    const listing = this.catalog.cached(provider.id, voiceListFingerprint(provider.id, config, model));
    if (listing && !listingLacks(listing, engine.voice)) return null;
    const note = this.catalog.fallback(provider.id, engine.voice);
    if (note) return note;
    if (!listing) return null;
    return { selected: engine.voice, used: defaultVoiceFor(listing, provider.defaultVoice, config.stt.languages), at: listing.fetched_at };
  }

  /** Admin → Voice 의 실시간 대화 "연결 확인" — 저장한 키로 무료 읽기 요청 하나(live-check.ts). */
  async checkLive(providerId: string): Promise<LiveCheckResult & { provider: LiveProvider; checked_at: string }> {
    const provider = LIVE_PROVIDERS.find((id) => id === providerId);
    if (!provider) throw new VoiceError(400, 'voice_live_provider', `Unknown live model "${providerId}" (expected one of: ${LIVE_PROVIDERS.join(', ')}).`);
    const config = await this.config();
    const result = await checkLiveProvider(config.live, provider, this.fetchImpl);
    if (!result.ok) this.logService.warn('Voice', `Live connection check failed for ${provider}`, { provider, status: result.status ?? null });
    return { ...result, provider, checked_at: new Date().toISOString() };
  }

  /** Admin → Voice 의 전화 목소리 — 에이전트에 설정된 목소리(읽기 전용, voice-phone-providers.ts). */
  async phoneAgentVoices(): Promise<PhoneAgentVoices> {
    return readPhoneAgentVoices(await this.config());
  }

  /** Admin → Voice 의 TTS 엔진 카드들 — 상태 · 저장한 선택 · 기본값. 목록은 받지 않는다(캐시만 본다). */
  async engines(): Promise<TtsEngineView[]> {
    const config = await this.config();
    return TTS_PROVIDERS.map((id) => {
      const provider = TTS_PROVIDER_IMPLS[id];
      const engine = config.tts.engines[id];
      let error = provider.missing(config);
      if (!error) error = provider.modelError?.(engine.model || provider.defaultModel, config) ?? null;
      return {
        provider: id,
        active: config.tts.provider === id,
        ready: !error,
        error,
        voice: engine.voice,
        model: engine.model,
        default_voice: provider.defaultVoice,
        default_model: provider.defaultModel,
        has_model: ttsEngineHasModel(id),
        streaming: !!provider.stream,
        voice_fallback: error ? null : this.fallbackView(provider, config),
      };
    });
  }

  /**
   * 엔진의 목소리 목록(하루 캐시, `refresh` 면 새로). `model` 은 화면에서 고르는 중인 모델 — 비면 저장값 · 기본값.
   * 키가 없으면 409(사유), 공급자 실패는 502.
   */
  async voiceList(providerId: string, refresh = false, modelInput?: string): Promise<VoiceListView> {
    const config = await this.config();
    const provider = this.resolveTts(config, providerId);
    const model = (modelInput || '').trim().slice(0, 120) || config.tts.engines[provider.id].model || provider.defaultModel;
    const fingerprint = voiceListFingerprint(provider.id, config, model);
    const listing = await this.callUpstream(provider.id, SYNTHESIZE_TIMEOUT_MS, (signal) =>
      this.catalog.load(provider.id, fingerprint, () => provider.listVoices(model, this.context(config, signal)), refresh ? 0 : undefined));
    // 새로고침은 "목소리가 바뀌었을 수 있다" 는 뜻이다 — 그 엔진의 미리듣기 소리도 다시 만든다.
    if (refresh) this.catalog.clearPreviews(provider.id);
    return { ...listing, provider: provider.id, default_voice: defaultVoiceFor(listing, provider.defaultVoice, config.stt.languages) };
  }

  /**
   * 미리듣기 — 고르는 중인 목소리 · 모델로 짧은 예문(한국어 · 영어)을 **실제 합성 경로**(`synthesize`)로 읽는다.
   * 같은 엔진 · 설정 · 목소리 · 문장이면 캐시한 소리를 준다(비용). 목소리를 비우면 그 엔진의 기본 목소리.
   */
  async previewVoice(providerId: string, input: { voice?: unknown; model?: unknown; language?: unknown }, signal?: AbortSignal) {
    if (input.language !== 'ko' && input.language !== 'en') {
      throw new VoiceError(400, 'voice_preview_language', 'language must be "ko" or "en".');
    }
    const language: VoicePreviewLanguage = input.language;
    const text = (value: unknown, max: number) => (typeof value === 'string' ? value.trim() : '').slice(0, max);
    const config = await this.config();
    const provider = this.resolveTts(config, providerId);
    const model = text(input.model, 120) || provider.defaultModel;
    const fingerprint = voiceListFingerprint(provider.id, config, model);
    // 비우면 엔진의 기본 목소리 — 합성이 실제로 쓸 값만(목록에서 고른 "첫 한국어 목소리" 를 들려주지 않는다).
    const voice = text(input.voice, 200) || provider.defaultVoice;
    if (!voice) throw new VoiceError(409, 'voice_tts_no_voice', `Pick a voice for ${provider.id} to preview.`);
    // 모델이 목록을 바꾸지 않는 엔진도 소리는 모델마다 다르다 — 미리듣기 캐시에는 모델을 넣는다.
    const key = this.catalog.previewKey(provider.id, fingerprint, `${model}\u0000${voice}`, language);
    const hit = this.catalog.preview(key);
    if (hit) return { ...hit, provider: provider.id, voice, cached: true };
    const out = await this.synthesize(VOICE_PREVIEW_SENTENCES[language], { provider: provider.id, voice, model }, signal);
    this.catalog.storePreview(key, out.audio, out.contentType);
    return { audio: out.audio, contentType: out.contentType, provider: provider.id, voice, cached: false };
  }

  private async callUpstream<T>(provider: string, timeoutMs: number, run: (signal: AbortSignal) => Promise<T>, caller?: AbortSignal): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await run(controller.signal);
    } catch (err: any) {
      caller?.throwIfAborted();
      if (err instanceof VoiceError) throw err;
      if (err instanceof VoiceProviderError) {
        this.logService.warn('Voice', err.message, { provider, upstream_status: err.upstreamStatus });
        // 키·권한 문제(401/403)는 운영자가 고칠 설정 문제라 409 로, 나머지는 게이트웨이 실패(502)로 낸다.
        const status = err.upstreamStatus === 401 || err.upstreamStatus === 403 ? 409 : 502;
        throw new VoiceError(status, 'voice_provider_failed', err.message);
      }
      if (controller.signal.aborted) {
        this.logService.warn('Voice', `${provider} timed out after ${timeoutMs}ms`);
        throw new VoiceError(504, 'voice_provider_timeout', `${provider} did not answer within ${Math.round(timeoutMs / 1000)}s.`);
      }
      this.logService.error('Voice', `${provider} request failed: ${err?.message ?? err}`);
      throw new VoiceError(502, 'voice_provider_failed', `${provider} request failed: ${err?.message ?? err}`);
    } finally {
      clearTimeout(timer);
    }
  }
}
