import type { VoiceConfig } from '../voice-config';
import { audioBlob, audioFileName } from './audio-file';
import type { ProviderContext, SttProvider, TtsProvider, VoiceListing, VoiceOption } from './types';
import { VoiceProviderError, uniqueLanguages, upstreamFailure, genderOf } from './types';

/**
 * 셀프호스팅 음성 서버(docs/voice-operator.md "셀프호스팅 엔진") — 기본은 ragnar 의 `awb-voice-server`.
 *
 * 그 서버는 OpenAI 오디오 API 의 모양을 따르고(그래서 다른 OpenAI 호환 서버로도 바꿔 끼울 수 있다),
 * 목소리 목록을 더 준다:
 *   POST {base}/audio/transcriptions  multipart: file, [model], [language], [prompt] → { text }
 *   POST {base}/audio/speech          { input, [model], voice, response_format } → 오디오 바이트
 *   GET  {base}/audio/voices          → { voices: [{ id, name, language?, gender? }], default? }
 * 인증은 `Authorization: Bearer <voice.local.api_key>`(키를 비워 두면 보내지 않는다).
 *
 * OpenAI 클라우드 어댑터(`openai.ts`)와 따로 둔 이유: 둘을 동시에 설정해 두고 Voice lab 에서 나란히
 * 비교하려면 주소·키가 서로 달라야 한다.
 */

function headers(config: VoiceConfig): Record<string, string> {
  return config.keys.local ? { Authorization: `Bearer ${config.keys.local}` } : {};
}

const missing = (config: VoiceConfig) =>
  (config.localBaseUrl ? null : 'Self-hosted voice server URL is not set (voice.local.base_url).');

/** 모델 이름을 비워 두면 서버의 기본 모델을 쓴다 — 서버가 무엇을 띄웠는지는 서버가 안다. */
export const LOCAL_DEFAULT_VOICE = 'default';

export const localStt: SttProvider = {
  id: 'local',
  defaultModel: '',
  missing,

  async transcribe(input, ctx) {
    const form = new FormData();
    form.append('file', audioBlob(input.audio, input.mimeType), audioFileName(input.mimeType));
    if (input.model) form.append('model', input.model);
    // Qwen/Whisper can detect mixed speech. Forcing Korean also rewrites accented English terms.
    if (input.languages.length === 1) form.append('language', input.languages[0]);
    if (input.terms.length) form.append('prompt', `${input.terms.join(', ')}.`);
    form.append('response_format', 'json');
    const res = await ctx.fetch(`${ctx.config.localBaseUrl}/audio/transcriptions`, {
      method: 'POST',
      headers: headers(ctx.config),
      body: form,
      signal: ctx.signal,
    });
    if (!res.ok) throw await upstreamFailure('local', res);
    const body = await res.json();
    return typeof body?.text === 'string' ? body.text : '';
  },
};

export const localTts: TtsProvider = {
  id: 'local',
  defaultModel: '',
  defaultVoice: LOCAL_DEFAULT_VOICE,
  missing,

  async stream(input, ctx) {
    const res = await ctx.fetch(`${ctx.config.localBaseUrl}/audio/speech`, {
      method: 'POST',
      headers: { ...headers(ctx.config), 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: input.text, voice: input.voice, model: input.model || undefined,
        language: input.languages.length === 1 ? input.languages[0] : undefined,
        stream: true, stream_format: 'audio', response_format: 'pcm', sample_rate: 24000 }),
      signal: ctx.signal,
    });
    if (!res.ok) throw await upstreamFailure('local', res);
    if (!res.body || !res.headers.get('content-type')?.startsWith('audio/pcm')) {
      await res.body?.cancel();
      throw new Error('Self-hosted gateway must support PCM streaming; update services/voice-server.');
    }
    return res.body;
  },

  async synthesize(input, ctx) {
    const body: Record<string, unknown> = { input: input.text, voice: input.voice, response_format: 'mp3' };
    if (input.model) body.model = input.model;
    if (input.languages.length) body.language = input.languages[0];
    const res = await ctx.fetch(`${ctx.config.localBaseUrl}/audio/speech`, {
      method: 'POST',
      headers: { ...headers(ctx.config), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctx.signal,
    });
    if (!res.ok) throw await upstreamFailure('local', res);
    return { audio: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get('content-type') || 'audio/mpeg' };
  },

  /** 서버의 목소리 카탈로그(`voices.json`). 백엔드 요청 내용(`request`)은 서버 밖으로 내지 않는다. */
  async listVoices(_model, ctx) {
    return listServerVoices('local', ctx.config.localBaseUrl, headers(ctx.config), ctx);
  },
};

/** `GET {base}/audio/voices` → `{ voices: [{ id, name, language?, gender?, description? }], default? }`. */
export async function listServerVoices(provider: string, baseUrl: string, auth: Record<string, string>, ctx: ProviderContext): Promise<VoiceListing> {
  const res = await ctx.fetch(`${baseUrl}/audio/voices`, { headers: auth, signal: ctx.signal });
  if (!res.ok) throw await upstreamFailure(provider, res);
  const body = await res.json().catch(() => null);
  if (!body || !Array.isArray(body.voices)) {
    throw new VoiceProviderError(provider, 502, `${provider}: the server did not return a voice list from /audio/voices.`);
  }
  const voices = body.voices
    .map((v: any): VoiceOption | null => {
      const id = String(v?.id || '').trim();
      if (!id) return null;
      const description = typeof v?.description === 'string' ? v.description.trim().slice(0, 160) : '';
      return {
        id,
        name: String(v?.name || id).trim(),
        languages: uniqueLanguages(Array.isArray(v?.languages) ? v.languages : [v?.language]),
        ...genderOf(v?.gender),
        ...(description ? { description } : {}),
      };
    })
    .filter((v: VoiceOption | null): v is VoiceOption => !!v);
  const fallback = typeof body.default === 'string' ? body.default.trim() : '';
  return { voices, source: 'server', complete: true, ...(fallback ? { default: fallback } : {}) };
}
