import type { VoiceConfig } from '../voice-config';
import { audioBlob, audioFileName } from './audio-file';
import type { SttProvider, TtsProvider } from './types';
import { upstreamFailure, VoiceProviderError } from './types';
import { openAiSpeechListing } from './documented-voices';
import { listServerVoices } from './local';

/**
 * OpenAI 오디오 API — 그리고 같은 경로를 구현한 셀프호스팅 서버(vLLM · vLLM-Omni · speaches ·
 * LocalAI). `voice.openai.base_url` 하나로 갈린다(docs/voice-operator.md "공급자 인터페이스").
 *
 * 셀프호스팅 서버는 `languages[]` / `keywords[]` 를 모른다 — 그쪽에는 `language` 와 `prompt` 만 보낸다.
 * https://developers.openai.com/api/docs/guides/speech-to-text
 */

export function isOpenAiHosted(config: VoiceConfig): boolean {
  return /^https:\/\/api\.openai\.com(\/|$)/.test(config.openaiBaseUrl);
}

/** gpt-transcribe 만 `languages[]`·`keywords[]` 를 받는다(같이 `language` 를 보내면 안 된다). */
function takesKeywords(model: string): boolean {
  return /^gpt-transcribe/.test(model);
}

const missing = (config: VoiceConfig) =>
  (isOpenAiHosted(config) && !config.keys.openai ? 'OpenAI API key is not set (voice.openai.api_key).' : null);

function authHeaders(config: VoiceConfig): Record<string, string> {
  return config.keys.openai ? { Authorization: `Bearer ${config.keys.openai}` } : {};
}

export const openAiStt: SttProvider = {
  id: 'openai',
  defaultModel: 'gpt-transcribe',
  missing,

  async transcribe(input, ctx) {
    const form = new FormData();
    form.append('model', input.model);
    form.append('file', audioBlob(input.audio, input.mimeType), audioFileName(input.mimeType));
    form.append('response_format', 'json');
    if (takesKeywords(input.model) && isOpenAiHosted(ctx.config)) {
      for (const lang of input.languages) form.append('languages[]', lang);
      for (const term of input.terms) form.append('keywords[]', term);
    } else {
      // Single language is an explicit hint; multiple languages leave code-switching detection to the engine.
      if (input.languages.length === 1) form.append('language', input.languages[0]);
      if (input.terms.length) form.append('prompt', `${input.terms.join(', ')}.`);
    }
    const res = await ctx.fetch(`${ctx.config.openaiBaseUrl}/audio/transcriptions`, {
      method: 'POST',
      headers: authHeaders(ctx.config),
      body: form,
      signal: ctx.signal,
    });
    if (!res.ok) throw await upstreamFailure('openai', res);
    const body = await res.json();
    return typeof body?.text === 'string' ? body.text : '';
  },
};

export const openAiTts: TtsProvider = {
  id: 'openai',
  defaultModel: 'gpt-4o-mini-tts',
  defaultVoice: 'marin',
  missing,
  modelError: (model, config) => isOpenAiHosted(config) && model.startsWith('gpt-realtime')
    ? 'Choose the OpenAI Realtime TTS provider for this model.' : null,

  async synthesize(input, ctx) {
    const res = await ctx.fetch(`${ctx.config.openaiBaseUrl}/audio/speech`, {
      method: 'POST',
      headers: { ...authHeaders(ctx.config), 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: input.model, input: input.text, voice: input.voice, response_format: 'mp3' }),
      signal: ctx.signal,
    });
    if (!res.ok) {
      // Speech errors may contain the API key or a fragment of the source text.
      await res.body?.cancel();
      const reason = [401, 403].includes(res.status) ? 'check API key and permissions.' : 'speech request failed.';
      throw new VoiceProviderError('openai', res.status, `openai ${res.status}: ${reason}`);
    }
    return { audio: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get('content-type') || 'audio/mpeg' };
  },

  /**
   * 공식 API 에는 목록 API 가 없어 문서의 목록을 쓴다. 호환 서버(speaches · Kokoro-FastAPI · awb-voice-server)는
   * 각자 목소리가 다르므로 그 서버의 `GET /audio/voices` 를 묻고, 없으면 사유를 낸다(문서 목록으로 채우지 않는다).
   */
  async listVoices(model, ctx) {
    if (isOpenAiHosted(ctx.config)) return openAiSpeechListing(model);
    try {
      return await listServerVoices('openai', ctx.config.openaiBaseUrl, authHeaders(ctx.config), ctx);
    } catch (err) {
      if (err instanceof VoiceProviderError && err.upstreamStatus !== 401 && err.upstreamStatus !== 403) {
        throw new VoiceProviderError('openai', err.upstreamStatus,
          'This OpenAI-compatible server does not list its voices (GET /audio/voices). Type the voice id the server expects.');
      }
      throw err;
    }
  },
};
