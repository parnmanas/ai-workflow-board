import type { LiveProvider, VoiceConfig } from './voice-config';

/**
 * Admin → Voice 의 "연결 확인" — 실시간 대화 모델마다 저장한 키로 무료 읽기 요청 하나를 보내 키와 모델 접근을
 * 확인한다(docs/voice-operator.md "실시간 대화"). 대화나 통화를 열지 않는다. 키 값은 결과에 싣지 않는다.
 *
 * - OpenAI: `GET /v1/models/gpt-live-1.1` — 이 키의 프로젝트가 모델을 쓸 수 있는가.
 * - Gemini: `GET /v1beta/models/gemini-3.8-live`.
 * - ElevenLabs: 실시간 대화가 실제로 받는 1분짜리 client secret 을 하나 만든다(세션은 열지 않는다) — 목록 읽기
 *   권한만 있는 키를 "연결됨" 으로 잘못 보이지 않게.
 */
export type LiveCheckCode = 'connected' | 'no_key' | 'unreachable' | 'key_rejected' | 'model_unavailable' | 'rate_limited' | 'http_error';

export interface LiveCheckResult {
  ok: boolean;
  /** 결과 종류 — 화면은 이 값으로 번역한 문장을 보인다. */
  code: LiveCheckCode;
  /** 사람이 읽을 결과(영어). 화면이 모르는 code 일 때 그대로 보인다. */
  message: string;
  /** 확인한 모델 id. */
  model: string;
  status?: number;
}

const CHECK_TIMEOUT_MS = 10_000;

export async function checkLiveProvider(live: VoiceConfig['live'], provider: LiveProvider, fetcher: typeof fetch = fetch): Promise<LiveCheckResult> {
  const key = { openai: live.openaiKey, gemini: live.geminiKey, elevenlabs: live.elevenlabsKey }[provider];
  const model = { openai: 'gpt-live-1.1', gemini: 'gemini-3.8-live', elevenlabs: 'eleven_realtime_v1_max' }[provider];
  if (!key) return { ok: false, code: 'no_key', message: 'No API key is saved for this model.', model };
  const request: { url: string; init: RequestInit } = provider === 'openai'
    ? { url: 'https://api.openai.com/v1/models/gpt-live-1.1', init: { headers: { Authorization: `Bearer ${key}` } } }
    : provider === 'gemini'
      ? { url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-live', init: { headers: { 'x-goog-api-key': key } } }
      : {
        url: 'https://api.elevenlabs.io/v1/convai/realtime/client_secrets',
        init: {
          method: 'POST',
          headers: { 'xi-api-key': key, 'Content-Type': 'application/json' },
          body: JSON.stringify({ expires_after: { anchor: 'created_at', seconds: 60 }, session: { type: 'realtime', model: 'eleven_realtime_v1_max' } }),
        },
      };
  let response: Response;
  try {
    response = await fetcher(request.url, { ...request.init, redirect: 'error', signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
  } catch {
    return { ok: false, code: 'unreachable', message: 'Could not reach the provider.', model };
  }
  const status = response.status;
  if (response.ok) return { ok: true, code: 'connected', message: `Connected — this key can use ${model}.`, model, status };
  // Gemini 는 잘못된 키를 400(API_KEY_INVALID)으로 답한다.
  if (status === 401 || status === 403 || (provider === 'gemini' && status === 400)) {
    return { ok: false, code: 'key_rejected', message: 'The provider rejected the key (or the key lacks permission for live voice).', model, status };
  }
  if (status === 404) return { ok: false, code: 'model_unavailable', message: `This key cannot use ${model}.`, model, status };
  if (status === 429) return { ok: false, code: 'rate_limited', message: 'The provider is rate limiting or the quota is used up.', model, status };
  return { ok: false, code: 'http_error', message: `The provider answered HTTP ${status}.`, model, status };
}
