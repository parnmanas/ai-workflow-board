import type { VoiceOptionView } from '../../types';

/**
 * 목소리 고르기의 순수 로직 — 언어별 묶음(한국어 먼저), 검색, 표시용 이름. docs/voice-operator.md "목소리 고르기".
 * 서버는 엔진의 목소리를 모두 준다(Google 은 천 개가 넘는다). 화면은 원하는 언어의 묶음만 펼쳐 두고 나머지 언어는
 * 접어 두며, 검색하면 전부에서 찾는다.
 */

/** 언어 정보가 없는(다국어) 목소리의 묶음 키. */
export const MULTILINGUAL = 'multi';

export interface VoiceGroup {
  /** ISO 639-1 기본 언어(`ko`) 또는 `multi`. */
  key: string;
  voices: VoiceOptionView[];
  /** 원하는 언어의 묶음(또는 다국어) — 기본으로 펼쳐 둔다. */
  preferred: boolean;
}

const baseLanguage = (code: string) => code.trim().toLowerCase().split('-')[0];

/** 한국어가 언제나 먼저, 그다음 설정한 언어 순(`voice.stt.languages`). 서버 `preferredLanguages` 와 같은 규칙. */
export function preferredLanguages(configured: readonly string[]): string[] {
  const out = ['ko'];
  for (const raw of configured) {
    const code = baseLanguage(raw);
    if (code && !out.includes(code)) out.push(code);
  }
  return out;
}

/** 목소리가 들어갈 묶음: 원하는 언어(앞 순서부터)를 말하면 그 언어, 아니면 주 언어, 언어 정보가 없으면 다국어. */
export function voiceGroupKey(voice: VoiceOptionView, preferred: readonly string[]): string {
  const spoken = voice.languages.map(baseLanguage).filter(Boolean);
  if (!spoken.length) return MULTILINGUAL;
  return preferred.find((code) => spoken.includes(code)) ?? spoken[0];
}

/**
 * 언어별 묶음. 순서: 원하는 언어(한국어 먼저) → 다국어 → 나머지 언어(코드 순). 묶음 안에서는 그 언어가 주 언어인
 * 목소리가 먼저이고, 그 밖의 순서는 서버가 준 그대로다(Google 은 품질 순).
 */
export function groupVoices(voices: readonly VoiceOptionView[], preferred: readonly string[]): VoiceGroup[] {
  const groups = new Map<string, VoiceOptionView[]>();
  for (const voice of voices) {
    const key = voiceGroupKey(voice, preferred);
    const list = groups.get(key) ?? [];
    list.push(voice);
    groups.set(key, list);
  }
  const native = (voice: VoiceOptionView, key: string) => (voice.languages[0] && baseLanguage(voice.languages[0]) === key ? 0 : 1);
  const rank = (key: string) => {
    const index = preferred.indexOf(key);
    if (index >= 0) return index;
    return key === MULTILINGUAL ? preferred.length : preferred.length + 1;
  };
  return [...groups.entries()]
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .map(([key, list]) => ({
      key,
      // 안정 정렬 — 같은 순위 안에서는 서버 순서를 지킨다.
      voices: list.map((voice, index) => ({ voice, index }))
        .sort((x, y) => native(x.voice, key) - native(y.voice, key) || x.index - y.index)
        .map(({ voice }) => voice),
      preferred: key === MULTILINGUAL || preferred.includes(key),
    }));
}

/**
 * 검색: 낱말마다 이름 · id · 설명 · 언어 코드 · (주어지면) 언어 이름 중 하나에 들어 있거나 성별과 같아야 한다.
 * 대소문자 무시. 성별은 낱말 전체가 같아야 맞는다 — "male" 이 "female" 에 걸리면 안 된다.
 */
export function matchesVoice(
  voice: VoiceOptionView,
  query: string,
  languageNames: (code: string) => string = () => '',
  genderName: (gender: VoiceOptionView['gender']) => string = () => '',
): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const haystack = [voice.name, voice.id, voice.description ?? '', ...voice.languages, ...voice.languages.map(languageNames)]
    .join(' ').toLowerCase();
  const genders = voice.gender ? [voice.gender, genderName(voice.gender).toLowerCase()].filter(Boolean) : [];
  return words.every((word) => haystack.includes(word) || genders.includes(word));
}

/** `ko-KR` → "한국어(대한민국)" · `ko` → "한국어" — 표시 언어로. 모르는 코드는 그대로. */
export function languageName(code: string, localeTag: string): string {
  try {
    const names = new Intl.DisplayNames([localeTag], { type: 'language' });
    return names.of(code) || code;
  } catch {
    return code;
  }
}

/** 화면에 한 번에 그리는 목소리 수의 상한 — 넘으면 검색으로 좁히라고 알린다. */
export const VOICE_RENDER_LIMIT = 250;

/** 목록 출처의 문서 주소(`https://… (checked 2026-12-14)` → 주소와 날짜). */
export function splitReference(reference: string | undefined): { url: string; checked: string } | null {
  if (!reference) return null;
  const match = /^(https?:\/\/\S+)(?:\s+\(checked ([^)]+)\))?/.exec(reference.trim());
  return match ? { url: match[1], checked: match[2] ?? '' } : null;
}
