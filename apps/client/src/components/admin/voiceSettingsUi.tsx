import React, { useEffect, useState } from 'react';
import { t as translate } from '../../i18n/core';
import { api } from '../../api';
import { tokens, alpha } from '../../tokens';
import type { VoiceListView } from '../../types';

/**
 * Admin → Voice 화면이 함께 쓰는 작은 조각들 — 섹션 머리, 상태 알약, 칸 그리기 함수의 모양, 엔진 목소리 목록.
 * 카드마다 따로 만들면 같은 화면 안에서 모양이 갈라진다.
 */

export const sectionTitle: React.CSSProperties = { fontSize: 15, fontWeight: 700, color: tokens.colors.textStrong, marginBottom: 4 };
export const sectionHint: React.CSSProperties = { fontSize: 12, color: tokens.colors.textMuted, marginBottom: 14, lineHeight: 1.5 };
export const grid2: React.CSSProperties = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))', gap: 12 };

export function SectionHead({ title, hint, children }: { title: string; hint?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap', marginBottom: 14 }}>
      <div style={{ flex: '1 1 260px', minWidth: 0 }}>
        <div style={sectionTitle}>{title}</div>
        {hint && <div style={{ ...sectionHint, marginBottom: 0 }}>{hint}</div>}
      </div>
      {children}
    </div>
  );
}

export type Tone = 'success' | 'neutral' | 'warning';

export const pill = (tone: Tone): React.CSSProperties => ({
  display: 'inline-flex', alignItems: 'center', gap: 5, padding: '2px 8px', borderRadius: 999, fontSize: 11, fontWeight: 700, whiteSpace: 'nowrap',
  color: tone === 'success' ? tokens.colors.successLight : tone === 'warning' ? tokens.colors.warningLight : tokens.colors.textSecondary,
  background: tone === 'success' ? alpha(tokens.colors.successBg, 0x40) : tone === 'warning' ? alpha(tokens.colors.warningBg, 0x40) : alpha(tokens.colors.border, 0x50),
});

/** 점 하나가 붙은 상태 알약. */
export function Pill({ tone, children }: { tone: Tone; children: React.ReactNode }) {
  return (
    <span style={pill(tone)}>
      <span aria-hidden style={{ width: 6, height: 6, borderRadius: '50%', background: 'currentColor' }} />
      {children}
    </span>
  );
}

/** 카드 한 칸(엔진 · 모델 · 전화 공급자) — 테두리 상자. 쓰는 중이면 강조한다. */
export const itemBox = (active = false): React.CSSProperties => ({
  display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0, padding: 16, borderRadius: tokens.radii.lg,
  border: `1px solid ${active ? alpha(tokens.colors.accent, 0x90) : tokens.colors.border}`,
  background: active ? tokens.overlays.accentFaint : tokens.colors.surfaceSubtle,
});

/** 상자 아래쪽 줄 — 상태 글과 보조 버튼. */
export const itemFooter: React.CSSProperties = {
  display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 11.5, color: tokens.colors.textMuted,
  borderTop: `1px solid ${tokens.colors.border}`, paddingTop: 10,
};

/** 음성 입력(STT) 공급자 — 음성 입력 카드의 선택지이자 실시간 대화 "엔진 설정 사용" 상자의 이름. */
export const STT_OPTIONS = [
  { value: 'none', get label() { return translate('Off'); } },
  { value: 'soniox', get label() { return translate('Soniox'); } },
  { value: 'elevenlabs', get label() { return translate('ElevenLabs Scribe'); } },
  { value: 'openai', get label() { return translate('OpenAI / OpenAI-compatible'); } },
  { value: 'local', get label() { return translate('Self-hosted (ragnar)'); } },
];
export const sttLabel = (id: string) => STT_OPTIONS.find((o) => o.value === id)?.label ?? id;

/** 칸 하나를 그리는 함수(VoicePage 의 `field`) — 값 · 저장 상태는 페이지가 갖는다. */
export type FieldRenderer = (key: string, label: string, opts?: { secret?: boolean; placeholder?: string }) => React.ReactNode;

// 실시간 대화와 전화 카드가 같은 ElevenLabs 목록을 쓴다 — 동시에 그려질 때 요청 하나를 나눠 쓴다.
const LISTING_SHARE_MS = 30_000;
const listings = new Map<string, { at: number; promise: Promise<VoiceListView> }>();
function sharedListing(provider: string): Promise<VoiceListView> {
  const hit = listings.get(provider);
  if (hit && Date.now() - hit.at < LISTING_SHARE_MS) return hit.promise;
  const promise = api.voiceEngineVoices(provider);
  listings.set(provider, { at: Date.now(), promise });
  promise.catch(() => { if (listings.get(provider)?.promise === promise) listings.delete(provider); });
  return promise;
}

/** 엔진의 목소리 목록(서버가 하루 캐시한다). provider 가 없으면 받지 않는다. */
export function useVoiceListing(provider: string | undefined) {
  const [listing, setListing] = useState<VoiceListView | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    setListing(null);
    setError(null);
    if (!provider) return;
    sharedListing(provider)
      .then((next) => { if (alive) setListing(next); })
      .catch((err) => { if (alive) setError(err?.message || translate('Failed to list voices')); });
    return () => { alive = false; };
  }, [provider]);
  return { listing, error };
}
