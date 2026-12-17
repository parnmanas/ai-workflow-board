import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { t as translate, getLocaleTag } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import { api } from '../../api';
import { tokens, alpha } from '../../tokens';
import type { TtsEngineId, TtsEngineView, VoiceListView } from '../../types';
import { speechPlayer } from '../../voice/speechPlayer';
import { useSpeechState } from '../../voice/useVoice';
import { Button, Input } from '../common';
import VoicePicker from './VoicePicker';
import { ttsSettingKeys } from './voiceLab.logic';
import { splitReference } from './voicePicker.logic';
import { pill, type FieldRenderer } from './voiceSettingsUi';

/**
 * Admin → Voice 의 "음성 출력" — TTS 엔진마다 카드 하나(docs/voice-operator.md "목소리 고르기").
 * 카드에는 상태 · 목소리 고르기 · 미리듣기(한국어 · 영어 예문) · 모델 · 연결 설정이 있다. 연결이 안 된 엔진은
 * 아래에 한 줄씩 접어 둔다. 고른 값은 페이지의 저장 막대로 함께 저장한다(엔진마다 따로 남는다).
 */

interface Field { key: string; label: string; secret?: boolean; placeholder?: string }

export const TTS_ENGINES: Array<{ id: TtsEngineId; label: string; fields: Field[] }> = [
  { id: 'local', get label() { return translate('Self-hosted (ragnar)'); }, fields: [
    { key: 'voice.local.base_url', get label() { return translate('Self-hosted server URL'); }, placeholder: 'http://192.168.0.6:8410/v1' },
    { key: 'voice.local.api_key', get label() { return translate('Self-hosted server key'); }, secret: true },
  ] },
  { id: 'openai-realtime', label: 'OpenAI Realtime TTS', fields: [
    { key: 'voice.openai_realtime.api_key', get label() { return translate('OpenAI Realtime TTS API key'); }, secret: true, get placeholder() { return translate('Uses the saved official OpenAI key if blank'); } },
  ] },
  { id: 'openai', get label() { return translate('OpenAI / OpenAI-compatible'); }, fields: [
    { key: 'voice.openai.api_key', get label() { return translate('OpenAI API key'); }, secret: true },
    { key: 'voice.openai.base_url', get label() { return translate('OpenAI base URL'); }, placeholder: 'https://api.openai.com/v1' },
  ] },
  { id: 'elevenlabs', get label() { return translate('ElevenLabs'); }, fields: [
    { key: 'voice.elevenlabs.api_key', get label() { return translate('ElevenLabs API key'); }, secret: true },
  ] },
  { id: 'typecast', get label() { return translate('Typecast'); }, fields: [
    { key: 'voice.typecast.api_key', get label() { return translate('Typecast API key'); }, secret: true },
  ] },
  { id: 'azure', get label() { return translate('Azure Speech'); }, fields: [
    { key: 'voice.azure.api_key', get label() { return translate('Azure Speech key'); }, secret: true },
    { key: 'voice.azure.region', get label() { return translate('Azure region'); }, placeholder: 'eastus' },
  ] },
  { id: 'google', get label() { return translate('Google Cloud TTS'); }, fields: [
    { key: 'voice.google.api_key', get label() { return translate('Google Cloud API key'); }, secret: true },
  ] },
];

export const engineLabel = (id: string) => TTS_ENGINES.find((engine) => engine.id === id)?.label ?? id;

// 미리듣기 소리는 이 탭에서도 기억한다 — 같은 ▶ 를 다시 눌러도 서버에 묻지 않는다(서버도 하루 캐시한다).
const previewClips = new Map<string, Promise<Blob>>();

function previewClip(provider: string, voice: string, model: string, language: 'ko' | 'en'): Promise<Blob> {
  const key = [provider, model, voice, language].join('\u0000');
  let clip = previewClips.get(key);
  if (!clip) {
    clip = api.previewVoice(provider, { voice: voice || undefined, model: model || undefined, language });
    previewClips.set(key, clip);
    clip.catch(() => previewClips.delete(key));
  }
  return clip;
}

function forgetPreviews(provider: string) {
  for (const key of previewClips.keys()) if (key.startsWith(`${provider}\u0000`)) previewClips.delete(key);
}


interface SectionProps {
  engines: TtsEngineView[] | null;
  error: string | null;
  values: Record<string, string>;
  set: (key: string, value: string) => void;
  field: FieldRenderer;
  preferred: string[];
}


export default function VoiceEngineCards({ engines, error, values, set, field, preferred }: SectionProps) {
  useLocale();
  const activeId = values['voice.tts.provider'] || 'none';
  const ordered = useMemo(() => {
    if (!engines) return { ready: [], waiting: [] };
    const byOrder = (a: TtsEngineView, b: TtsEngineView) => TTS_ENGINES.findIndex((e) => e.id === a.provider) - TTS_ENGINES.findIndex((e) => e.id === b.provider);
    const ready = engines.filter((e) => e.ready).sort((a, b) => Number(b.provider === activeId) - Number(a.provider === activeId) || byOrder(a, b));
    const waiting = engines.filter((e) => !e.ready).sort(byOrder);
    return { ready, waiting };
  }, [engines, activeId]);

  const active = engines?.find((e) => e.provider === activeId);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 12.5, color: tokens.colors.textSecondary }}>
        <span style={{ width: 8, height: 8, borderRadius: '50%', flexShrink: 0, background: activeId === 'none' ? tokens.colors.textMuted : active?.ready ? tokens.colors.success : tokens.colors.warning }} />
        <span style={{ flex: 1, minWidth: 200 }}>
          {activeId === 'none'
            ? translate('Spoken replies are off. Choose an engine below to turn them on.')
            : translate('Spoken replies, report read-aloud and announcements use {engine}.', { engine: engineLabel(activeId) })}
        </span>
        {activeId !== 'none' && <Button size="sm" variant="ghost" onClick={() => set('voice.tts.provider', 'none')}>{translate('Turn off')}</Button>}
      </div>
      {error && <div style={{ fontSize: 12.5, color: tokens.colors.warning }}>{error}</div>}
      {!engines && !error && <div style={{ fontSize: 12.5, color: tokens.colors.textMuted }}>{translate('Loading…')}</div>}
      {ordered.ready.length > 0 && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 340px), 1fr))', gap: 14, alignItems: 'start' }}>
          {ordered.ready.map((engine) => (
            <EngineCard key={engine.provider} engine={engine} active={engine.provider === activeId} values={values} set={set} field={field} preferred={preferred} />
          ))}
        </div>
      )}
      {ordered.waiting.length > 0 && (
        <div>
          <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.3, textTransform: 'uppercase', color: tokens.colors.textMuted, margin: '4px 0 8px' }}>
            {translate('Not connected')}
          </div>
          <div style={{ border: `1px solid ${tokens.colors.border}`, borderRadius: tokens.radii.lg, overflow: 'hidden' }}>
            {ordered.waiting.map((engine, index) => (
              <WaitingEngine key={engine.provider} engine={engine} first={index === 0} field={field} />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/** 연결이 안 된 엔진 — 한 줄(이름 · 사유). 누르면 연결 칸이 펼쳐진다. */
function WaitingEngine({ engine, first, field }: { engine: TtsEngineView; first: boolean; field: FieldRenderer }) {
  useLocale();
  const [open, setOpen] = useState(false);
  const info = TTS_ENGINES.find((e) => e.id === engine.provider);
  return (
    <div style={{ borderTop: first ? 'none' : `1px solid ${tokens.colors.border}` }}>
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} style={{
        display: 'flex', alignItems: 'center', gap: 10, width: '100%', padding: '10px 14px', background: 'transparent', border: 'none',
        textAlign: 'left', cursor: 'pointer', fontFamily: 'inherit', color: tokens.colors.textPrimary,
      }}>
        <span style={{ fontSize: 13, fontWeight: 600, minWidth: 0, flexShrink: 0 }}>{engineLabel(engine.provider)}</span>
        <span style={{ flex: 1, minWidth: 0, fontSize: 11.5, color: tokens.colors.textMuted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{engine.error}</span>
        <span style={{ fontSize: 12, color: tokens.colors.accentLight, fontWeight: 600, whiteSpace: 'nowrap' }}>{open ? translate('Close') : translate('Connect')}</span>
      </button>
      {open && (
        <div style={{ padding: '2px 14px 14px', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))', gap: 10 }}>
          {info?.fields.map((f) => field(f.key, f.label, { secret: f.secret, placeholder: f.placeholder }))}
        </div>
      )}
    </div>
  );
}

function EngineCard({ engine, active, values, set, field, preferred }: {
  engine: TtsEngineView; active: boolean; values: Record<string, string>; set: (key: string, value: string) => void;
  field: FieldRenderer; preferred: string[];
}) {
  useLocale();
  const speech = useSpeechState();
  const keys = ttsSettingKeys(engine.provider);
  const voice = (values[keys.voice] ?? engine.voice).trim();
  const model = engine.has_model ? (values[keys.model] ?? engine.model).trim() : '';
  // 목록이 모델에 따라 다른 엔진만 모델을 실어 묻는다(Typecast · OpenAI tts-1).
  const listModel = engine.provider === 'typecast' || engine.provider === 'openai' ? model : '';
  const [listing, setListing] = useState<VoiceListView | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [connection, setConnection] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const info = TTS_ENGINES.find((e) => e.id === engine.provider);

  const load = useCallback(async (refresh: boolean, modelForList: string) => {
    setLoading(true);
    try {
      const next = await api.voiceEngineVoices(engine.provider, { refresh, model: modelForList || undefined });
      if (refresh) forgetPreviews(engine.provider);
      setListing(next);
      setListError(null);
    } catch (err: any) {
      setListError(err?.message || translate('Failed to list voices'));
    } finally {
      setLoading(false);
    }
  }, [engine.provider]);

  useEffect(() => {
    const timer = setTimeout(() => { void load(false, listModel); }, listModel ? 500 : 0);
    return () => clearTimeout(timer);
  }, [load, listModel]);

  const previewKey = (language: 'ko' | 'en') => `voice-preview:${engine.provider}:${model}:${voice}:${language}`;
  const playing = (language: 'ko' | 'en') => speech.speaking && speech.key === previewKey(language);
  useEffect(() => {
    if (speech.key?.startsWith(`voice-preview:${engine.provider}:`) && speech.error) setPreviewError(speech.error);
  }, [speech, engine.provider]);

  const preview = (language: 'ko' | 'en') => {
    if (playing(language)) { speechPlayer.stop(); return; }
    setPreviewError(null);
    speechPlayer.stop();
    speechPlayer.unlock();
    speechPlayer.enqueueClip(() => previewClip(engine.provider, voice, model, language), previewKey(language));
  };

  const defaultVoice = engine.default_voice === 'default' ? listing?.default ?? '' : engine.default_voice;
  const defaultName = listing?.voices.find((v) => v.id === defaultVoice)?.name ?? defaultVoice;
  const defaultOption = engine.default_voice
    ? { label: translate('Default voice'), detail: defaultName ? translate('Uses {voice}', { voice: defaultName }) : translate('The server decides') }
    : null;
  const canPreview = !!(voice || engine.default_voice);
  const fallback = engine.voice_fallback && voice === engine.voice ? engine.voice_fallback : null;
  const fallbackName = fallback?.used ? listing?.voices.find((v) => v.id === fallback.used)?.name ?? fallback.used : '';
  const reference = splitReference(listing?.reference);
  const sourceText = listing?.source === 'docs'
    ? translate('from the official docs')
    : listing?.source === 'server' ? translate('from the server') : translate('from the provider API');
  const fetchedAt = listing ? new Date(listing.fetched_at).toLocaleTimeString(getLocaleTag(), { hour: '2-digit', minute: '2-digit' }) : '';

  return (
    <div data-engine={engine.provider} style={{
      display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0, padding: 16, borderRadius: tokens.radii.lg,
      border: `1px solid ${active ? alpha(tokens.colors.accent, 0x90) : tokens.colors.border}`,
      background: active ? tokens.overlays.accentFaint : tokens.colors.surfaceSubtle,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 14.5, fontWeight: 700, color: tokens.colors.textStrong, minWidth: 0, overflowWrap: 'anywhere' }}>{engineLabel(engine.provider)}</span>
        <span style={pill(active ? 'success' : 'neutral')}>
          <span aria-hidden style={{ width: 6, height: 6, borderRadius: '50%', background: 'currentColor' }} />
          {active ? translate('In use') : translate('Ready')}
        </span>
        <span style={{ flex: 1 }} />
        {!active && <Button size="sm" variant="secondary" onClick={() => set('voice.tts.provider', engine.provider)}>{translate('Use this engine')}</Button>}
      </div>

      {listError && !listing ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <Input label={translate('Voice')} aria-label={translate('Voice')} value={voice} placeholder={engine.default_voice || translate('voice id / name')}
            onChange={(e) => set(keys.voice, e.target.value)} />
          <div style={{ fontSize: 11.5, color: tokens.colors.warning, lineHeight: 1.45 }}>{listError}</div>
        </div>
      ) : (
        <VoicePicker
          label={translate('Voice')}
          voices={listing?.voices ?? []}
          value={voice}
          onChange={(next) => set(keys.voice, next)}
          defaultOption={defaultOption}
          preferred={preferred}
          placeholder={loading && !listing ? translate('Loading voices…') : translate('Pick a voice…')}
          disabled={!listing}
        />
      )}

      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        {(['ko', 'en'] as const).map((language) => (
          <Button key={language} size="sm" variant="secondary" disabled={!canPreview} onClick={() => preview(language)}
            aria-label={translate('Preview in {language}', { language: language === 'ko' ? '한국어' : 'English' })}>
            {playing(language) ? '■' : '▶'} {language === 'ko' ? '한국어' : 'English'}
          </Button>
        ))}
        {!canPreview && <span style={{ fontSize: 11.5, color: tokens.colors.textMuted }}>{translate('Pick a voice to preview it.')}</span>}
        {previewError && <span style={{ fontSize: 11.5, color: tokens.colors.warning, overflowWrap: 'anywhere' }}>{previewError}</span>}
      </div>

      {fallback && (
        <div role="status" style={{ fontSize: 12, lineHeight: 1.5, padding: '8px 10px', borderRadius: tokens.radii.md, color: tokens.colors.warningLight, background: alpha(tokens.colors.warningBg, 0x40) }}>
          {fallback.used
            ? translate('“{selected}” is no longer offered by this engine, so it reads with {used}. Pick another voice and save.', { selected: fallback.selected, used: fallbackName })
            : translate('“{selected}” is no longer offered by this engine and there is no voice to use instead. Pick another voice and save.', { selected: fallback.selected })}
        </div>
      )}

      {engine.has_model && (
        <Input label={translate('Model')} aria-label={`${engineLabel(engine.provider)} ${translate('Model')}`} value={values[keys.model] ?? engine.model}
          placeholder={engine.default_model || translate('provider default')} onChange={(e) => set(keys.model, e.target.value)} />
      )}

      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 11.5, color: tokens.colors.textMuted, borderTop: `1px solid ${tokens.colors.border}`, paddingTop: 10 }}>
        <span style={{ flex: 1, minWidth: 160 }}>
          {listing ? (
            <>
              {translate('{count} voices', { count: listing.voices.length })}{' · '}
              {/* 문서 목록은 받은 시각이 의미 없다 — 문서를 확인한 날짜를 툴팁으로. */}
              {reference
                ? <a href={reference.url} target="_blank" rel="noreferrer" title={reference.checked || undefined} style={{ color: tokens.colors.textSecondary }}>{sourceText}</a>
                : <>{sourceText}{' · '}{fetchedAt}</>}
              {!listing.complete && <> · {translate('only part of the library')}</>}
            </>
          ) : loading ? translate('Loading voices…') : null}
        </span>
        {/* 좁은 화면에서도 두 버튼은 한 줄에 붙어 있게. */}
        <span style={{ display: 'flex', gap: 4, marginLeft: 'auto' }}>
          <Button size="sm" variant="ghost" onClick={() => void load(true, listModel)} disabled={loading} aria-label={translate('Refresh the voice list')}>
            ↻ {translate('Refresh')}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setConnection((v) => !v)} aria-expanded={connection}>
            {translate('Connection')} {connection ? '▴' : '▾'}
          </Button>
        </span>
      </div>
      {connection && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 200px), 1fr))', gap: 10 }}>
          {info?.fields.map((f) => field(f.key, f.label, { secret: f.secret, placeholder: f.placeholder }))}
        </div>
      )}
    </div>
  );
}
