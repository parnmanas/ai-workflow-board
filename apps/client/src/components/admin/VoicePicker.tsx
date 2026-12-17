import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { t as translate, getLocaleTag } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import { tokens, alpha } from '../../tokens';
import { fieldLabelStyle } from '../common/Select';
import type { VoiceOptionView } from '../../types';
import { MULTILINGUAL, VOICE_RENDER_LIMIT, groupVoices, languageName, matchesVoice } from './voicePicker.logic';

/**
 * 목소리 고르기 — 검색할 수 있고 언어별로 묶인(한국어 먼저) 드롭다운. docs/voice-operator.md "목소리 고르기".
 * 원하는 언어의 묶음만 펼쳐 두고 나머지 언어는 "다른 언어" 뒤에 접는다. 검색하면 전부에서 찾는다. 목록에 없는 id 도
 * 검색어로 바로 쓸 수 있다(OpenAI 처럼 문서 목록뿐인 엔진에 새 목소리가 생겼을 때).
 *
 * 패널은 body 로 띄운다(fixed) — 카드의 overflow 에 잘리지 않고, 화면 아래쪽이면 위로 연다.
 */

export interface VoicePickerProps {
  label: string;
  voices: VoiceOptionView[];
  value: string;
  onChange: (voice: string) => void;
  /** 비운 값('')의 뜻 — 엔진 기본값이 있을 때만. 없으면 비운 값은 "아직 고르지 않음" 이다. */
  defaultOption: { label: string; detail?: string } | null;
  preferred: string[];
  placeholder: string;
  disabled?: boolean;
}

type Row =
  | { kind: 'default'; id: '' }
  | { kind: 'voice'; id: string; voice: VoiceOptionView }
  | { kind: 'custom'; id: string }
  | { kind: 'more'; id: string; count: number };

const MARGIN = 8;

export function genderLabel(gender: VoiceOptionView['gender']): string {
  if (gender === 'female') return translate('Female');
  if (gender === 'male') return translate('Male');
  if (gender === 'neutral') return translate('Neutral');
  return '';
}

/** "한국어(대한민국) · 여성 · Chirp3 HD" — 목소리 한 줄 설명. 언어가 많으면 둘까지 + 개수. */
export function voiceDetail(voice: VoiceOptionView, localeTag: string): string {
  const languages = voice.languages.length
    ? voice.languages.slice(0, 2).map((code) => languageName(code, localeTag)).join(', ')
      + (voice.languages.length > 2 ? ` +${voice.languages.length - 2}` : '')
    : translate('Multilingual');
  return [languages, genderLabel(voice.gender), voice.description].filter(Boolean).join(' · ');
}

export default function VoicePicker({ label, voices, value, onChange, defaultOption, preferred, placeholder, disabled }: VoicePickerProps) {
  useLocale();
  const localeTag = getLocaleTag();
  const listId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [showAll, setShowAll] = useState(false);
  const [active, setActive] = useState(0);
  const [place, setPlace] = useState<{ left: number; top: number; width: number; maxHeight: number; up: boolean } | null>(null);

  const selected = voices.find((voice) => voice.id === value) ?? null;
  const groups = useMemo(() => groupVoices(voices, preferred), [voices, preferred]);
  const names = useCallback((code: string) => languageName(code, localeTag), [localeTag]);

  // 그릴 행들(키보드가 오가는 순서 그대로).
  const { rows, headers, truncated } = useMemo(() => {
    const searching = !!query.trim();
    const out: Row[] = [];
    const heads = new Map<number, string>();
    let hidden = 0;
    let shown = 0;
    let cut = false;
    if (defaultOption && !searching) out.push({ kind: 'default', id: '' });
    for (const group of groups) {
      const matches = searching ? group.voices.filter((voice) => matchesVoice(voice, query, names, genderLabel)) : group.voices;
      if (!matches.length) continue;
      if (!searching && !group.preferred && !showAll) { hidden += matches.length; continue; }
      if (shown >= VOICE_RENDER_LIMIT) { cut = true; break; }
      heads.set(out.length, group.key === MULTILINGUAL ? translate('Multilingual') : languageName(group.key, localeTag));
      for (const voice of matches) {
        if (shown >= VOICE_RENDER_LIMIT) { cut = true; break; }
        out.push({ kind: 'voice', id: voice.id, voice });
        shown += 1;
      }
    }
    if (hidden) out.push({ kind: 'more', id: '__more__', count: hidden });
    const typed = query.trim();
    if (typed && !voices.some((voice) => voice.id === typed)) out.push({ kind: 'custom', id: typed });
    return { rows: out, headers: heads, truncated: cut };
  }, [groups, query, showAll, defaultOption, voices, names, localeTag]);

  const close = useCallback((focusTrigger: boolean) => {
    setOpen(false);
    setQuery('');
    setShowAll(false);
    if (focusTrigger) trigger.current?.focus();
  }, []);

  const placePanel = useCallback(() => {
    const rect = trigger.current?.getBoundingClientRect();
    if (!rect) return;
    const below = window.innerHeight - rect.bottom - MARGIN;
    const above = rect.top - MARGIN;
    const up = below < 260 && above > below;
    const maxHeight = Math.max(180, Math.min(420, up ? above - 4 : below - 4));
    const width = Math.min(Math.max(rect.width, 280), window.innerWidth - MARGIN * 2);
    const left = Math.min(Math.max(MARGIN, rect.left), window.innerWidth - width - MARGIN);
    setPlace({ left, width, maxHeight, up, top: up ? rect.top - 4 : rect.bottom + 4 });
  }, []);

  useLayoutEffect(() => {
    if (!open) { setPlace(null); return; }
    placePanel();
    const onMove = () => placePanel();
    window.addEventListener('resize', onMove);
    window.addEventListener('scroll', onMove, true);
    return () => { window.removeEventListener('resize', onMove); window.removeEventListener('scroll', onMove, true); };
  }, [open, placePanel]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node;
      if (panel.current?.contains(target) || trigger.current?.contains(target)) return;
      close(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('touchstart', onDown); };
  }, [open, close]);

  // 열면 지금 고른 목소리에 커서를 둔다.
  useEffect(() => {
    if (!open) return;
    const index = rows.findIndex((row) => (row.kind === 'voice' || row.kind === 'default') && row.id === value);
    setActive(index >= 0 ? index : 0);
    requestAnimationFrame(() => search.current?.focus());
    // 여는 순간에만.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => { setActive(0); }, [query]);

  useEffect(() => {
    if (!open) return;
    list.current?.querySelector<HTMLElement>(`[data-row="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active, open]);

  const choose = (row: Row | undefined) => {
    if (!row) return;
    if (row.kind === 'more') { setShowAll(true); return; }
    onChange(row.id);
    close(true);
  };

  const onKey = (event: React.KeyboardEvent) => {
    if (event.key === 'ArrowDown') { event.preventDefault(); setActive((i) => Math.min(rows.length - 1, i + 1)); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); setActive((i) => Math.max(0, i - 1)); }
    else if (event.key === 'Enter') { event.preventDefault(); choose(rows[active]); }
    else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); }
    else if (event.key === 'Tab') close(false);
  };

  const summary = selected
    ? { title: selected.name, detail: voiceDetail(selected, localeTag) }
    : value
      ? { title: value, detail: translate('Not in the voice list') }
      : defaultOption
        ? { title: defaultOption.label, detail: defaultOption.detail ?? '' }
        : null;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
      <span style={fieldLabelStyle}>{label}</span>
      <button
        ref={trigger}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={`${label}: ${summary?.title ?? placeholder}`}
        disabled={disabled}
        onClick={() => (open ? close(false) : setOpen(true))}
        onKeyDown={(event) => { if (!open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) { event.preventDefault(); setOpen(true); } }}
        style={{
          display: 'flex', alignItems: 'center', gap: 10, width: '100%', minHeight: 46, padding: '7px 12px',
          textAlign: 'left', fontFamily: 'inherit', cursor: disabled ? 'not-allowed' : 'pointer',
          background: tokens.colors.surface, color: tokens.colors.textPrimary, opacity: disabled ? 0.6 : 1,
          border: `1px solid ${open ? tokens.colors.accent : tokens.colors.border}`, borderRadius: tokens.radii.md,
        }}
      >
        <span style={{ flex: 1, minWidth: 0 }}>
          <span style={{ display: 'block', fontSize: 13.5, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: summary ? tokens.colors.textPrimary : tokens.colors.textMuted }}>
            {summary?.title ?? placeholder}
          </span>
          {summary?.detail && (
            <span style={{ display: 'block', fontSize: 11.5, color: tokens.colors.textMuted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginTop: 1 }}>
              {summary.detail}
            </span>
          )}
        </span>
        <span aria-hidden style={{ color: tokens.colors.textMuted, fontSize: 11, transform: open ? 'rotate(180deg)' : 'none', transition: 'transform 120ms' }}>▼</span>
      </button>
      {open && createPortal(
        <div
          ref={panel}
          onKeyDown={onKey}
          style={{
            position: 'fixed', left: place?.left ?? 0, width: place?.width ?? 320, zIndex: 1500,
            ...(place?.up ? { bottom: window.innerHeight - (place?.top ?? 0) } : { top: place?.top ?? 0 }),
            maxHeight: place?.maxHeight ?? 360, visibility: place ? 'visible' : 'hidden',
            display: 'flex', flexDirection: 'column', overflow: 'hidden',
            background: tokens.colors.surfaceCard, border: `1px solid ${tokens.colors.border}`,
            borderRadius: tokens.radii.lg, boxShadow: tokens.shadows.dropdown,
          }}
        >
          <div style={{ padding: 8, borderBottom: `1px solid ${tokens.colors.border}` }}>
            <input
              ref={search}
              type="search"
              role="combobox"
              aria-expanded
              aria-controls={listId}
              aria-activedescendant={rows[active] ? `${listId}-${active}` : undefined}
              aria-label={translate('Search voices')}
              placeholder={translate('Search by name, language or style')}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              style={{
                width: '100%', boxSizing: 'border-box', padding: '8px 10px', fontSize: 13, fontFamily: 'inherit',
                background: tokens.colors.surface, color: tokens.colors.textPrimary,
                border: `1px solid ${tokens.colors.border}`, borderRadius: tokens.radii.md, outline: 'none',
              }}
            />
          </div>
          <div ref={list} id={listId} role="listbox" aria-label={label} style={{ overflowY: 'auto', padding: '4px 0', overscrollBehavior: 'contain' }}>
            {rows.length === 0 && (
              <div style={{ padding: '14px 14px', fontSize: 12.5, color: tokens.colors.textMuted }}>{translate('No voice matches.')}</div>
            )}
            {rows.map((row, index) => {
              const header = headers.get(index);
              const isActive = index === active;
              const isSelected = (row.kind === 'voice' || row.kind === 'default') && row.id === value;
              const rowStyle: React.CSSProperties = {
                display: 'flex', alignItems: 'center', gap: 10, padding: '7px 14px', cursor: 'pointer',
                background: isActive ? tokens.overlays.accentFaint : 'transparent',
              };
              return (
                <React.Fragment key={`${row.kind}:${row.id}`}>
                  {header && (
                    <div role="presentation" style={{
                      position: 'sticky', top: -4, zIndex: 1, padding: '8px 14px 4px', fontSize: 11, fontWeight: 700,
                      letterSpacing: 0.3, textTransform: 'uppercase', color: tokens.colors.textMuted, background: tokens.colors.surfaceCard,
                    }}>{header}</div>
                  )}
                  {row.kind === 'more' ? (
                    <div data-row={index} id={`${listId}-${index}`} role="option" aria-selected={false}
                      onMouseEnter={() => setActive(index)} onClick={() => choose(row)}
                      style={{ ...rowStyle, color: tokens.colors.accentLight, fontSize: 12.5, fontWeight: 600, borderTop: `1px solid ${tokens.colors.border}`, marginTop: 4 }}>
                      {translate('Show {count} voices in other languages', { count: row.count })}
                    </div>
                  ) : (
                    <div data-row={index} id={`${listId}-${index}`} role="option" aria-selected={isSelected}
                      onMouseEnter={() => setActive(index)} onClick={() => choose(row)} style={rowStyle}>
                      <span style={{ flex: 1, minWidth: 0 }}>
                        <span style={{ display: 'block', fontSize: 13, fontWeight: isSelected ? 700 : 500, color: tokens.colors.textPrimary, overflowWrap: 'anywhere' }}>
                          {row.kind === 'voice' ? row.voice.name : row.kind === 'default' ? defaultOption?.label : translate('Use “{id}” as the voice id', { id: row.id })}
                        </span>
                        {(row.kind === 'voice' || (row.kind === 'default' && defaultOption?.detail)) && (
                          <span style={{ display: 'block', fontSize: 11.5, color: tokens.colors.textMuted, marginTop: 1, overflowWrap: 'anywhere' }}>
                            {row.kind === 'voice' ? voiceDetail(row.voice, localeTag) : defaultOption?.detail}
                          </span>
                        )}
                      </span>
                      {isSelected && <span aria-hidden style={{ color: tokens.colors.accentLight, fontWeight: 700 }}>✓</span>}
                    </div>
                  )}
                </React.Fragment>
              );
            })}
            {truncated && (
              <div style={{ padding: '8px 14px', fontSize: 11.5, color: tokens.colors.textMuted, borderTop: `1px solid ${alpha(tokens.colors.border, 0x80)}` }}>
                {translate('Showing the first {count} voices — type to narrow the list.', { count: VOICE_RENDER_LIMIT })}
              </div>
            )}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
