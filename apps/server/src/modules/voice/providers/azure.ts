import type { TtsProvider, VoiceOption } from './types';
import { uniqueLanguages, upstreamFailure, genderOf } from './types';

/**
 * Azure Speech TTS(REST). 한국어 HD 목소리(`ko-KR-SunHi:DragonHDLatestNeural` 등)는 koreacentral 에
 * 없다 — 리소스 지역을 eastus 같은 HD 지역에 두어야 한다.
 * https://learn.microsoft.com/en-us/azure/ai-services/speech-service/rest-text-to-speech
 */

function escapeXml(text: string): string {
  return text.replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c] as string));
}

/** 목소리 이름의 로캘 접두(`ko-KR-SunHiNeural` → `ko-KR`). SSML xml:lang 에 쓴다. */
export function azureVoiceLocale(voice: string): string {
  const m = /^([a-z]{2,3}-[A-Z]{2})-/.exec(voice);
  return m ? m[1] : 'en-US';
}

export function azureSsml(text: string, voice: string): string {
  const lang = azureVoiceLocale(voice);
  return `<speak version='1.0' xml:lang='${lang}'><voice name='${escapeXml(voice)}'>${escapeXml(text)}</voice></speak>`;
}

export const azureTts: TtsProvider = {
  id: 'azure',
  defaultModel: '',
  defaultVoice: '',
  missing: (config) => {
    if (!config.keys.azure) return 'Azure Speech key is not set (voice.azure.api_key).';
    if (!config.azureRegion) return 'Azure Speech region is not set (voice.azure.region).';
    return null;
  },

  async synthesize(input, ctx) {
    const res = await ctx.fetch(`https://${ctx.config.azureRegion}.tts.speech.microsoft.com/cognitiveservices/v1`, {
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': ctx.config.keys.azure,
        'Content-Type': 'application/ssml+xml',
        'X-Microsoft-OutputFormat': 'audio-24khz-96kbitrate-mono-mp3',
        'User-Agent': 'awb-voice-gateway',
      },
      body: azureSsml(input.text, input.voice),
      signal: ctx.signal,
    });
    if (!res.ok) throw await upstreamFailure('azure', res);
    return { audio: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get('content-type') || 'audio/mpeg' };
  },

  /**
   * 그 지역 리소스가 쓸 수 있는 목소리 전부. 다국어 목소리는 `SecondaryLocaleList` 의 로캘도 말한다.
   * https://learn.microsoft.com/en-us/azure/ai-services/speech-service/rest-text-to-speech#get-a-list-of-voices
   */
  async listVoices(_model, ctx) {
    const res = await ctx.fetch(`https://${ctx.config.azureRegion}.tts.speech.microsoft.com/cognitiveservices/voices/list`, {
      headers: { 'Ocp-Apim-Subscription-Key': ctx.config.keys.azure },
      signal: ctx.signal,
    });
    if (!res.ok) throw await upstreamFailure('azure', res);
    const list = await res.json();
    const voices = (Array.isArray(list) ? list : []).map(azureVoice).filter((v): v is VoiceOption => !!v);
    return { voices, source: 'api', complete: true };
  },
};

export function azureVoice(v: any): VoiceOption | null {
  const id = String(v?.ShortName || '').trim();
  if (!id) return null;
  const display = String(v?.DisplayName || '').trim();
  const local = String(v?.LocalName || '').trim();
  const name = display && local && display !== local ? `${display} (${local})` : display || local || id;
  const styles: string[] = Array.isArray(v?.StyleList) ? v.StyleList.map(String) : [];
  const styleText = styles.length ? `styles: ${styles.slice(0, 4).join(', ')}${styles.length > 4 ? ` +${styles.length - 4}` : ''}` : '';
  const description = [v?.VoiceType, v?.Status && v.Status !== 'GA' ? v.Status : '', styleText].filter(Boolean).join(' · ');
  return {
    id,
    name,
    languages: uniqueLanguages([v?.Locale, ...(Array.isArray(v?.SecondaryLocaleList) ? v.SecondaryLocaleList : [])]),
    ...genderOf(v?.Gender),
    ...(description ? { description } : {}),
  };
}
