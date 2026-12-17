import type { SttProviderId, TtsProviderId, VoiceConfig } from '../voice-config';

/**
 * 음성 공급자 계약(docs/voice-operator.md "공급자 인터페이스").
 *
 * 각 공급자가 HTTP 또는 WebSocket 통신을 맡고 VoiceService 가 선택·설정·시간 제한을 관리한다.
 * 테스트에서는 전송 함수를 주입해 외부 연결 없이 확인한다.
 */

export interface ProviderContext {
  config: VoiceConfig;
  fetch: typeof fetch;
  /** 실시간 API 를 쓰는 공급자용(Soniox). 테스트가 가짜를 끼운다. */
  WebSocket?: typeof WebSocket;
  realtimeSocket?: typeof import('ws');
  signal?: AbortSignal;
}

export interface SttInput {
  audio: Buffer;
  /** 녹음 형식 그대로(`audio/webm;codecs=opus`, `audio/mp4` …). */
  mimeType: string;
  model: string;
  /** ISO 639-1 힌트. 비어 있으면 공급자가 언어를 알아서 판정한다. */
  languages: string[];
  /** 인식기가 기대해야 할 어휘(제품·호스트 이름 등). */
  terms: string[];
}

export interface SttProvider {
  id: SttProviderId;
  defaultModel: string;
  /** 키·지역 같은 필수 설정이 빠졌으면 사유, 아니면 null. */
  missing(config: VoiceConfig): string | null;
  transcribe(input: SttInput, ctx: ProviderContext): Promise<string>;
}

export interface TtsInput {
  text: string;
  model: string;
  voice: string;
  languages: string[];
}

export interface TtsOutput {
  audio: Buffer;
  contentType: string;
  /** Usage estimate for an admin Lab run. Never include provider payloads. */
  estimatedUsd?: number;
}

/** 목소리 하나 — 공급자마다 다른 모양을 이 모양으로 맞춘다(Admin → Voice 의 목소리 고르기). */
export interface VoiceOption {
  id: string;
  name: string;
  /**
   * 이 목소리가 말하는 언어(BCP-47 로캘 또는 ISO 639-1), 주 언어가 먼저. 비어 있으면 공급자가 언어를
   * 정하지 않은 다국어 목소리다(OpenAI · Typecast).
   */
  languages: string[];
  gender?: 'female' | 'male' | 'neutral';
  /** 스타일 · 억양 · 나이 · 쓰임새 같은 짧은 설명(공급자가 준 그대로). */
  description?: string;
  /** 공급자가 주는 견본 소리(있을 때만). 미리듣기는 이것이 아니라 실제 합성 경로를 쓴다. */
  preview_url?: string;
}

/**
 * 공급자가 알려 준 목소리 목록.
 * - `api`: 공급자의 목록 API · `server`: 셀프호스팅 서버의 목록 · `docs`: 목록 API 가 없어 공식 문서의 목록을
 *   코드에 적어 둔 것(`reference` 에 출처와 확인 날짜).
 */
export interface VoiceListing {
  voices: VoiceOption[];
  source: 'api' | 'server' | 'docs';
  reference?: string;
  /** 서버가 정한 기본 목소리(셀프호스팅 서버). */
  default?: string;
  /** 페이지를 다 읽지 못했으면 false — 목록에 없다고 "사라진 목소리" 로 판정하지 않는다. */
  complete: boolean;
}

export interface TtsProvider {
  id: TtsProviderId;
  defaultModel: string;
  /**
   * 목소리를 정하지 않았을 때 쓸 기본값. 비어 있으면 voice 설정이 필수다 — 언어마다 고를 목소리가
   * 다른 공급자에 우리가 고른 목록을 박아 두지 않는다(낡은 목록이 실패를 가린다). 고르는 일은
   * Admin → Voice 가 공급자의 목소리 목록(listVoices)으로 돕는다.
   */
  defaultVoice: string;
  missing(config: VoiceConfig): string | null;
  modelError?(model: string, config: VoiceConfig): string | null;
  synthesize(input: TtsInput, ctx: ProviderContext): Promise<TtsOutput>;
  /** Raw signed little-endian 16-bit PCM, mono, 24 kHz. Body stays live until consumed/cancelled. */
  stream?(input: TtsInput, ctx: ProviderContext): Promise<ReadableStream<Uint8Array>>;
  /**
   * 이 엔진에서 고를 수 있는 목소리 전부(언어로 거르지 않는다 — 화면이 언어별로 묶는다). `model` 은 이 엔진에
   * 설정된(또는 기본) 모델이다. 목록을 줄 수 없으면 사유를 담아 던진다.
   */
  listVoices(model: string, ctx: ProviderContext): Promise<VoiceListing>;
}

/** 공급자마다 다른 성별 표기(`FEMALE` · `Female` · `f`)를 맞춘다. 모르는 값은 버린다. */
export function voiceGender(raw: unknown): VoiceOption['gender'] {
  const value = String(raw ?? '').trim().toLowerCase();
  if (value === 'female' || value === 'f' || value === 'woman') return 'female';
  if (value === 'male' || value === 'm' || value === 'man') return 'male';
  if (value === 'neutral') return 'neutral';
  return undefined;
}

/** 알 수 있는 성별만 싣는다(`{ gender }` 또는 `{}`). */
export function genderOf(raw: unknown): Pick<VoiceOption, 'gender'> {
  const gender = voiceGender(raw);
  return gender ? { gender } : {};
}

/** `young_adult` → `young adult` — 공급자 라벨을 읽을 수 있게. */
export function voiceLabel(raw: unknown): string {
  return String(raw ?? '').trim().replace(/[_-]+/g, ' ');
}

/** 중복 없이, 빈 값 없이 — 언어 목록용. */
export function uniqueLanguages(values: unknown[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    const code = String(value ?? '').trim();
    if (code && !out.some((seen) => seen.toLowerCase() === code.toLowerCase())) out.push(code);
  }
  return out;
}

/** 공급자가 돌려준 실패. 상태 코드와 공급자 메시지를 그대로 싣는다 — 운영자가 키·쿼터 문제를 바로 알아보게. */
export class VoiceProviderError extends Error {
  constructor(
    readonly provider: string,
    readonly upstreamStatus: number,
    message: string,
  ) {
    super(message);
    this.name = 'VoiceProviderError';
  }
}

/** 실패 응답 본문에서 사람이 읽을 사유를 꺼낸다(공급자마다 모양이 다르다). */
export async function upstreamFailure(provider: string, res: Response): Promise<VoiceProviderError> {
  const raw = await res.text().catch(() => '');
  let detail = raw;
  try {
    const body = JSON.parse(raw);
    detail = body?.detail?.message || body?.detail?.status || (typeof body?.detail === 'string' ? body.detail : '')
      || body?.error?.message || (typeof body?.error === 'string' ? body.error : '')
      || body?.message || body?.error_message || raw;
  } catch { /* plain text */ }
  const trimmed = String(detail || res.statusText || 'request failed').slice(0, 300);
  return new VoiceProviderError(provider, res.status, `${provider} ${res.status}: ${trimmed}`);
}
