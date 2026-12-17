import { createHash } from 'node:crypto';
import type { TtsProviderId, VoiceConfig } from './voice-config';
import type { VoiceListing, VoiceOption } from './providers/types';

/**
 * 엔진별 목소리 목록의 캐시와, 저장한 목소리가 목록에서 사라졌을 때의 대체 — docs/voice-operator.md "목소리 고르기".
 *
 * - 목록은 하루 캐시한다(목록 API 는 무료지만 Google · Azure 는 수백~천여 개라 매번 받을 것이 아니다). 키 · 주소 ·
 *   모델이 바뀌면 다른 목록이다(지문 `voiceListFingerprint`). 화면의 새로고침은 캐시를 건너뛴다.
 * - 합성은 목록을 기다리지 않는다. 캐시에 있는 목록에서 저장한 목소리가 사라졌으면 엔진 기본값으로 읽고, 캐시가 비어
 *   있으면 그대로 보낸 뒤 공급자가 4xx 로 거절할 때만 목록을 받아 확인한다(VoiceService). 어느 쪽이든 대체한 사실을
 *   남겨 화면이 표시한다 — 조용히 바꾸지 않는다.
 * - 미리듣기 소리는 같은 엔진 · 모델 · 목소리 · 문장이면 다시 합성하지 않는다(비용).
 */

export const VOICE_LIST_TTL_MS = 24 * 60 * 60 * 1000;
/**
 * 공급자가 저장한 목소리를 거절했을 때, 이보다 오래된 목록은 믿지 않고 다시 받는다. 거절이 이어져도(레포트의
 * 문단마다) 목록은 1분에 한 번만 묻는다.
 */
export const VOICE_LIST_RECHECK_MS = 60 * 1000;
export const VOICE_PREVIEW_TTL_MS = 24 * 60 * 60 * 1000;
export const VOICE_PREVIEW_CACHE_LIMIT = 120;

/** 미리듣기 예문 — 짧게(비용), 엔진이 숫자 · 영어 낱말도 읽게. */
export const VOICE_PREVIEW_SENTENCES = {
  ko: '안녕하세요. 오늘 작업 세 건을 마쳤고, 배포도 끝났어요.',
  en: 'Hi there. Three tasks are done today, and the deploy is finished.',
} as const;
export type VoicePreviewLanguage = keyof typeof VOICE_PREVIEW_SENTENCES;

export interface CachedListing extends VoiceListing {
  fetched_at: string;
}

export interface VoiceFallbackNote {
  /** 저장돼 있던(사라진) 목소리. */
  selected: string;
  /** 대신 읽은 목소리. */
  used: string;
  at: string;
}

/**
 * 같은 엔진이라도 키 · 주소 · 지역(· 모델)이 바뀌면 다른 목록이다. 키는 해시로만 섞는다(캐시 키에 원문을 두지 않는다).
 */
export function voiceListFingerprint(provider: TtsProviderId, config: VoiceConfig, model: string): string {
  // 목록이 모델에 따라 다른 엔진만 모델을 섞는다(Typecast 는 모델별 목록, OpenAI tts-1 은 9개).
  const parts: string[] = [provider, provider === 'typecast' || provider === 'openai' ? model : ''];
  if (provider === 'azure') parts.push(config.azureRegion);
  if (provider === 'openai') parts.push(config.openaiBaseUrl);
  if (provider === 'local') parts.push(config.localBaseUrl);
  parts.push(config.keys[provider] ?? '');
  return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 24);
}

/**
 * 공급자가 그 목소리를 더는 주지 않는다고 단정할 수 있는가. 목록이 잘렸거나(complete=false) 문서를 옮겨 적은 목록
 * (`docs` — 공급자가 새 목소리를 더했을 수 있다)이면 단정하지 않는다: 그때는 고른 id 그대로 보내고 공급자의 답을 따른다.
 */
export function listingLacks(listing: VoiceListing | null | undefined, voice: string): boolean {
  return !!listing && listing.complete && listing.source !== 'docs' && !!voice && !listing.voices.some((v) => v.id === voice);
}

function speaks(voice: VoiceOption, language: string): boolean {
  return voice.languages.some((code) => code.toLowerCase() === language || code.toLowerCase().startsWith(`${language}-`));
}

/**
 * 저장한 목소리가 없을 때 읽을 목소리: 서버가 정한 기본 → 엔진의 기본 목소리 → 원하는 언어(한국어 먼저)를 말하는
 * 첫 목소리 → 다국어 목소리 → 목록의 첫 목소리. 목록이 비었으면 엔진 기본값(없으면 '').
 */
export function defaultVoiceFor(listing: VoiceListing | null | undefined, engineDefault: string, languages: string[]): string {
  const voices = listing?.voices ?? [];
  const has = (id: string) => !!id && voices.some((v) => v.id === id);
  if (listing?.default && has(listing.default)) return listing.default;
  if (engineDefault && (has(engineDefault) || !voices.length)) return engineDefault;
  for (const language of preferredLanguages(languages)) {
    const match = voices.find((v) => speaks(v, language));
    if (match) return match.id;
  }
  return voices.find((v) => !v.languages.length)?.id ?? voices[0]?.id ?? engineDefault;
}

/** 한국어가 언제나 먼저, 그다음 설정한 언어 순(`voice.stt.languages`). */
export function preferredLanguages(languages: string[]): string[] {
  const out = ['ko'];
  for (const raw of languages) {
    const code = raw.trim().toLowerCase().split('-')[0];
    if (code && !out.includes(code)) out.push(code);
  }
  return out;
}

export class VoiceCatalog {
  private readonly lists = new Map<TtsProviderId, { fingerprint: string; at: number; listing: CachedListing }>();
  private readonly loading = new Map<string, Promise<CachedListing>>();
  private readonly fallbacks = new Map<TtsProviderId, VoiceFallbackNote>();
  private readonly previews = new Map<string, { at: number; audio: Buffer; contentType: string }>();

  constructor(private readonly now: () => number = Date.now) {}

  /** `maxAgeMs`(기본 하루)가 안 된 같은 지문의 목록, 없으면 null. */
  cached(provider: TtsProviderId, fingerprint: string, maxAgeMs = VOICE_LIST_TTL_MS): CachedListing | null {
    const entry = this.lists.get(provider);
    if (!entry || entry.fingerprint !== fingerprint || this.now() - entry.at >= maxAgeMs) return null;
    return entry.listing;
  }

  /**
   * `maxAgeMs` 안의 캐시가 있으면 그것을, 없으면 `fetch` 로 받는다(0 = 새로고침). 같은 목록을 동시에 여러 번 받지
   * 않는다. 실패하면 캐시를 그대로 두고 던진다(지난 목록을 새 목록인 척 돌려주지 않는다).
   */
  async load(provider: TtsProviderId, fingerprint: string, fetch: () => Promise<VoiceListing>, maxAgeMs = VOICE_LIST_TTL_MS): Promise<CachedListing> {
    const hit = maxAgeMs > 0 ? this.cached(provider, fingerprint, maxAgeMs) : null;
    if (hit) return hit;
    const flightKey = `${provider}:${fingerprint}`;
    const pending = this.loading.get(flightKey);
    if (pending) return pending;
    const run = (async () => {
      const listing = await fetch();
      const at = this.now();
      const cached: CachedListing = { ...listing, fetched_at: new Date(at).toISOString() };
      this.lists.set(provider, { fingerprint, at, listing: cached });
      return cached;
    })();
    this.loading.set(flightKey, run);
    try {
      return await run;
    } finally {
      this.loading.delete(flightKey);
    }
  }

  noteFallback(provider: TtsProviderId, selected: string, used: string): VoiceFallbackNote {
    const note = { selected, used, at: new Date(this.now()).toISOString() };
    this.fallbacks.set(provider, note);
    return note;
  }

  /** 지금 저장된 목소리에 대한 대체 기록(다른 목소리로 바꿔 저장했으면 옛 기록은 상관없다). */
  fallback(provider: TtsProviderId, selected: string): VoiceFallbackNote | null {
    const note = this.fallbacks.get(provider);
    return note && note.selected === selected ? note : null;
  }

  previewKey(provider: TtsProviderId, fingerprint: string, voice: string, language: VoicePreviewLanguage): string {
    return [provider, fingerprint, voice, language].join('\u0000');
  }

  preview(key: string): { audio: Buffer; contentType: string } | null {
    const hit = this.previews.get(key);
    if (!hit) return null;
    if (this.now() - hit.at >= VOICE_PREVIEW_TTL_MS) { this.previews.delete(key); return null; }
    // 최근에 쓴 것을 뒤로 — 넘치면 가장 오래 안 쓴 것부터 버린다.
    this.previews.delete(key);
    this.previews.set(key, hit);
    return hit;
  }

  storePreview(key: string, audio: Buffer, contentType: string): void {
    this.previews.delete(key);
    this.previews.set(key, { at: this.now(), audio, contentType });
    while (this.previews.size > VOICE_PREVIEW_CACHE_LIMIT) {
      const oldest = this.previews.keys().next().value;
      if (oldest === undefined) break;
      this.previews.delete(oldest);
    }
  }

  clearPreviews(provider: TtsProviderId): void {
    for (const key of this.previews.keys()) if (key.startsWith(`${provider}\u0000`)) this.previews.delete(key);
  }
}
