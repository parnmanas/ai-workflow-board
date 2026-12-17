import { t as translate, getLocale } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../../api';
import { useAuth } from '../../contexts/AuthContext';
import { useToast } from '../../contexts/ToastContext';
import { useAgentSessionsNav } from '../../hooks/useAgentSessionsNav';
import { tokens } from '../../tokens';
import type { TtsEngineView, VoiceConfigView, VoiceOperator, VoiceTranscript } from '../../types';
import { loadVoiceConfig } from '../../voice/useVoice';
import { PROJECT_CHECK_DEFAULT_HOURS, projectCheckIntervalLabel, useVoiceOperators } from '../../voice/operator';
import OperatorDialog from '../../voice/OperatorDialog';
import VoiceSpeakerCard from './VoiceSpeakerCard';
import { useNotifications } from '../../contexts/NotificationContext';
import { NOTIFICATION_SOUNDS, notificationSoundClip, type NotificationSound } from '../../voice/notificationSound';
import { speechPlayer } from '../../voice/speechPlayer';
import { sessionPath } from '../sessions/sessionList.logic';
import { KEEP_FRAME } from '../../modes/registry';
import { runtimeLabel } from '../sessions/sessionTranscript.logic';
import { startVoiceRecording, voiceRecordingSupported, type ActiveRecording } from '../../voice/recorder';
import { Button, Card, Input, Select, Textarea } from '../common';
import { triggerBlobDownload } from '../chat/utils/attachments';
import {
  DEFAULT_BLIND_SENTENCES, TTS_COMPARISON, labMetrics, ttsSettingKeys,
  characterErrorRate,
  planBlindClips,
  summarizeBlindTest,
  type BlindClip,
  type TtsCandidate,
} from './voiceLab.logic';
import { TTS_SENTENCES } from './voiceLab.corpus';
import { inspectLabAudio } from './voiceLabAudio';
import VoiceEngineCards, { engineLabel } from './VoiceEngineCards';
import VoicePicker from './VoicePicker';
import { preferredLanguages } from './voicePicker.logic';
import { SectionHead, grid2, sectionHint, sectionTitle, useVoiceListing, STT_OPTIONS } from './voiceSettingsUi';
import { LiveSettingsCard, PhoneSettingsCard } from './VoiceLiveSettings';

/**
 * Admin → Voice. 음성 엔진 설정과 엔진 고르기(Voice lab)를 한 화면에 둔다 — docs/voice-operator.md.
 *
 * 품질이 기준이므로 본인 목소리와 본인 귀로 정한다: STT 는 같은 발화를 키가 있는 공급자 모두에
 * 보내 글자와 오류율(정답을 적으면)을 나란히 보고, TTS 는 같은 문장을 후보마다 합성해 문장마다
 * 순서를 섞은 A/B/C 로만 들려준 뒤 평점을 매기고 나서야 누구였는지 드러낸다.
 */

/** operator 이름 옆의 역할 표시(세션 점검 전담 · 프로젝트 점검 전담). */
const operatorRoleBadge: React.CSSProperties = { fontSize: 11, fontWeight: 600, color: tokens.colors.textSecondary, border: `1px solid ${tokens.colors.border}`, borderRadius: tokens.radii.sm, padding: '1px 6px', whiteSpace: 'nowrap' };

function EngineBadge({ label, status }: { label: string; status: { provider: string; ready: boolean; error: string | null } | undefined }) {
  useLocale();
  const ready = !!status?.ready;
  const off = !status || status.provider === 'none';
  const color = ready ? tokens.colors.success : off ? tokens.colors.textMuted : tokens.colors.warning;
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 12.5, color: tokens.colors.textSecondary }}>
      <span style={{ width: 8, height: 8, borderRadius: '50%', background: color, marginTop: 5, flexShrink: 0 }} />
      <span>
        <strong style={{ color: tokens.colors.textPrimary }}>{label}</strong>{' '}
        {ready ? translate('{0} — ready', { 0: status!.provider }) : off ? translate('off') : `${status!.provider} — ${status!.error || translate('not ready')}`}
      </span>
    </div>
  );
}

// ─── STT 비교 ────────────────────────────────────────────────────────────────

interface SttResult {
  key: string;
  provider: string;
  model?: string;
  label: string;
  transcript: VoiceTranscript | null;
  error: string | null;
}

function SttLab({ providers, onAdopt }: { providers: string[]; onAdopt: (provider: string, model: string) => void }) {
  useLocale();
  const [localModels, setLocalModels] = useState<Array<{ id: string; name: string }>>([]);
  const [reference, setReference] = useState('');
  const [recording, setRecording] = useState<ActiveRecording | null>(null);
  const recordingRef = useRef<ActiveRecording | null>(null);
  const [audio, setAudio] = useState<{ blob: Blob; url: string } | null>(null);
  const [results, setResults] = useState<SttResult[]>([]);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!providers.includes('local')) return;
    let alive = true;
    void api.voiceLocalModels().then((out) => { if (alive) setLocalModels(out.models); }).catch((e) => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, [providers]);
  const candidates = useMemo(() => providers.flatMap((provider) => provider === 'local' && localModels.length
    ? localModels.map((m) => ({ key: `local:${m.id}`, provider, model: m.id, label: m.name }))
    : [{ key: provider, provider, model: '', label: provider }]), [providers, localModels, getLocale()]);

  useEffect(() => () => { if (audio) URL.revokeObjectURL(audio.url); }, [audio]);
  useEffect(() => () => recordingRef.current?.cancel(), []);

  const run = useCallback(async (blob: Blob) => {
    setRunning(true);
    setResults(candidates.map((candidate) => ({ ...candidate, transcript: null, error: null })));
    await Promise.all(candidates.map(async ({ key, provider, model }) => {
      try {
        const transcript = await api.voiceLabTranscribe(provider, blob, model || undefined);
        setResults((prev) => prev.map((r) => (r.key === key ? { ...r, transcript } : r)));
      } catch (err: any) {
        setResults((prev) => prev.map((r) => (r.key === key ? { ...r, error: err?.message || 'failed' } : r)));
      }
    }));
    setRunning(false);
  }, [candidates]);

  const toggle = useCallback(async () => {
    setError(null);
    if (recording) {
      recordingRef.current = null;
      setRecording(null);
      try {
        const out = await recording.stop();
        if (audio) URL.revokeObjectURL(audio.url);
        setAudio({ blob: out.blob, url: URL.createObjectURL(out.blob) });
        await run(out.blob);
      } catch (err: any) {
        setError(err?.message || translate('Recording failed'));
      }
      return;
    }
    try {
      const next = await startVoiceRecording();
      recordingRef.current = next;
      setRecording(next);
    } catch (err: any) {
      setError(err?.name === 'NotAllowedError' ? translate('Microphone permission denied.') : (err?.message || translate('Could not open the microphone')));
    }
  }, [recording, audio, run]);

  return (
    <Card padding="20px">
      <div style={sectionTitle}>{translate('Speech-to-text comparison')}</div>
      <div style={sectionHint}>
        {translate('Record one utterance the way you will really talk — Korean with English terms and host names mixed in — and it goes to every provider that has a key. Type what you actually said to get a character error rate; spacing and punctuation are ignored, an English term written in Hangul counts as wrong.')}</div>
      {providers.length === 0 ? (
        <div style={{ fontSize: 12.5, color: tokens.colors.textMuted }}>{translate('Add at least one speech-to-text API key above, save, and come back.')}</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <Input label={translate('What you said (optional — enables CER)')} value={reference} onChange={(e) => setReference(e.target.value)} placeholder={translate('롤프의 agent-manager 상태 알려줘')} />
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <Button variant={recording ? 'danger' : 'primary'} size="sm" onClick={() => void toggle()} disabled={running || !voiceRecordingSupported()}>
              {recording ? translate('■ Stop and transcribe') : translate('🎙 Record')}
            </Button>
            {audio && !recording && (
              <>
                <audio src={audio.url} controls style={{ height: 32 }} />
                <Button variant="ghost" size="sm" onClick={() => void run(audio.blob)} disabled={running}>{translate('Run again')}</Button>
              </>
            )}
            <span style={{ fontSize: 12, color: tokens.colors.textMuted }}>{providers.join(' · ')}</span>
          </div>
          {error && <div style={{ fontSize: 12, color: tokens.colors.warning }}>{error}</div>}
          {results.length > 0 && (
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
              <thead>
                <tr style={{ color: tokens.colors.textMuted, textAlign: 'left' }}>
                  <th style={{ padding: '6px 8px' }}>{translate('Provider')}</th>
                  <th style={{ padding: '6px 8px' }}>{translate('Transcript')}</th>
                  <th style={{ padding: '6px 8px', whiteSpace: 'nowrap' }}>{translate('CER')}</th>
                  <th style={{ padding: '6px 8px', whiteSpace: 'nowrap' }}>{translate('Latency')}</th>
                </tr>
              </thead>
              <tbody>
                {results.map((r) => {
                  const cer = r.transcript && reference.trim() ? characterErrorRate(reference, r.transcript.text) : null;
                  return (
                    <tr key={r.key} style={{ borderTop: `1px solid ${tokens.colors.border}`, verticalAlign: 'top' }}>
                      <td style={{ padding: '6px 8px', whiteSpace: 'nowrap', color: tokens.colors.textPrimary }}>
                        {r.label}
                        {r.transcript && <Button size="sm" variant="ghost" onClick={() => onAdopt(r.provider, r.model || '')}>{translate('Use this engine')}</Button>}
                        {r.transcript?.model && <div style={{ fontSize: 11, color: tokens.colors.textMuted }}>{r.transcript.model}</div>}
                      </td>
                      <td style={{ padding: '6px 8px', color: r.error ? tokens.colors.warning : tokens.colors.textPrimary }}>
                        {r.error ? r.error : r.transcript ? (r.transcript.text || translate('(nothing recognised)')) : translate('Transcribing…')}
                      </td>
                      <td style={{ padding: '6px 8px', whiteSpace: 'nowrap' }}>{cer === null ? '—' : `${(cer * 100).toFixed(1)}%`}</td>
                      <td style={{ padding: '6px 8px', whiteSpace: 'nowrap' }}>{r.transcript ? translate('{0} ms', { 0: r.transcript.latency_ms }) : '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      )}
    </Card>
  );
}

// ─── TTS 블라인드 테스트 ─────────────────────────────────────────────────────

let candidateSeq = 0;
const newCandidateKey = () => `c${++candidateSeq}`;


function CandidateRow({ candidate, providers, preferred, onChange, onRemove }: {
  candidate: TtsCandidate;
  providers: string[];
  preferred: string[];
  onChange: (next: TtsCandidate) => void;
  onRemove: () => void;
}) {
  useLocale();
  const { listing, error } = useVoiceListing(candidate.provider);

  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'flex-end' }}>
      <div style={{ flex: '1 1 140px', minWidth: 0 }}>
        <Select
          label={translate('Provider')}
          value={candidate.provider}
          options={providers.map((p) => ({ value: p, label: engineLabel(p) }))}
          onChange={(e) => onChange({ ...candidate, provider: e.target.value, voice: '', model: '' })}
        />
      </div>
      <div style={{ flex: '2 1 220px', minWidth: 0 }}>
        {listing ? (
          <VoicePicker label={translate('Voice')} voices={listing.voices} value={candidate.voice} preferred={preferred}
            defaultOption={null}
            placeholder={translate('Pick a voice…')} onChange={(voice) => onChange({ ...candidate, voice })} />
        ) : (
          <Input label={translate('Voice')} value={candidate.voice} onChange={(e) => onChange({ ...candidate, voice: e.target.value })}
            placeholder={error ? translate('voice id / name') : translate('Loading voices…')} title={error ?? undefined} />
        )}
      </div>
      <div style={{ flex: '1 1 140px', minWidth: 0 }}>
        <Input label={translate('Model')} value={candidate.model} onChange={(e) => onChange({ ...candidate, model: e.target.value })} placeholder={translate('default')} />
      </div>
      <Button variant="ghost" size="sm" onClick={onRemove} aria-label={translate('Remove candidate')}>×</Button>
    </div>
  );
}

function TtsBlindTest({ providers, preferred, configured, official, onAdopt }: {
  providers: string[];
  preferred: string[];
  configured: { provider: string; voice: string; model: string };
  official: boolean;
  onAdopt: (candidate: TtsCandidate) => void;
}) {
  useLocale();
  const { showToast } = useToast();
  const [candidates, setCandidates] = useState<TtsCandidate[]>([]);
  const [sentences, setSentences] = useState(DEFAULT_BLIND_SENTENCES);
  const [clips, setClips] = useState<BlindClip[]>([]);
  const [running, setRunning] = useState(false);
  const [measure, setMeasure] = useState(false);
  const [load, setLoad] = useState('unknown');
  const operation = useRef<AbortController | null>(null);
  const urls = useRef(new Set<string>());
  const [revealed, setRevealed] = useState(false);
  const playingRef = useRef<HTMLAudioElement | null>(null);

  // Sharing the official API key should not silently add a second paid request to an existing comparison.
  useEffect(() => {
    const initial = providers.filter(id => id !== 'openai-realtime' || configured.provider === id || providers.length === 1);
    setCandidates((prev) => (prev.length ? prev : initial.map((provider) => ({
      key: newCandidateKey(),
      provider,
      voice: provider === configured.provider ? configured.voice : '',
      model: provider === configured.provider ? configured.model : '',
    }))));
  }, [providers, configured.provider, configured.voice, configured.model]);

  const release = useCallback(() => {
    operation.current?.abort();
    operation.current = null;
    playingRef.current?.pause();
    for (const url of urls.current) URL.revokeObjectURL(url);
    urls.current.clear();
  }, []);
  useEffect(() => release, [release]);

  const lines = useMemo(() => sentences.split('\n').map((s) => s.trim()).filter(Boolean), [sentences]);
  const update = (index: number, patch: Partial<BlindClip>) =>
    setClips(prev => prev.map((c, i) => i === index ? { ...c, ...patch } : c));

  const generate = async () => {
    if (operation.current || !candidates.length || !lines.length) return;
    release();
    const controller = new AbortController();
    operation.current = controller;
    const { signal } = controller;
    const plan = planBlindClips(lines.length, candidates);
    setRevealed(false);
    setClips(plan);
    setRunning(true);
    // Keep provider load comparable. No retry or substitution on failure.
    for (const [i, clip] of plan.entries()) {
      const candidate = candidates.find(c => c.key === clip.candidateKey)!;
      const requestedAt = new Date().toISOString();
      const startedAt = performance.now();
      try {
        const { blob, ...metrics } = await api.voiceLabSpeech({
          provider: candidate.provider, text: lines[clip.sentenceIndex],
          voice: candidate.voice || undefined, model: candidate.model || undefined,
        }, signal);
        signal.throwIfAborted();
        const url = URL.createObjectURL(blob);
        urls.current.add(url);
        const audio = await inspectLabAudio(url, startedAt, measure, signal);
        signal.throwIfAborted();
        update(i, { requestedAt, ...metrics, ...audio, url });
      } catch (err: any) {
        if (signal.aborted) break;
        update(i, { requestedAt, error: err?.message || 'failed' });
        if (err?.status === 401 || err?.status === 403) break;
        if (err?.name === 'NotAllowedError') {
          showToast(translate('Playback failed'), 'error');
          break;
        }
      }
    }
    if (operation.current === controller) {
      operation.current = null;
      setRunning(false);
      setClips(prev => prev.filter(c => c.url || c.error));
    }
  };

  const play = (url: string) => {
    playingRef.current?.pause();
    const el = new Audio(url);
    playingRef.current = el;
    el.play().catch((err) => showToast(err?.message || translate('Playback failed'), 'error'));
  };

  const bySentence = useMemo(() => {
    const groups = new Map<number, { c: BlindClip; i: number }[]>();
    if (!running) clips.forEach((c, i) => {
      const group = groups.get(c.sentenceIndex) ?? [];
      group.push({ c, i });
      groups.set(c.sentenceIndex, group);
    });
    return groups;
  }, [clips, running]);
  const summary = useMemo(() => !revealed ? [] : summarizeBlindTest(clips, candidates).map(row => ({
    ...row, ...labMetrics(clips.filter(c => c.candidateKey === row.candidateKey)),
  })), [clips, candidates, revealed]);
  const exportResults = () => {
    const samples = clips.map(({ url, error, ...sample }) => ({ ...sample, success: !!url && !error }));
    const file = new Blob([JSON.stringify({ load, measure, candidates, lines, samples, summary }, null, 2)], { type: 'application/json' });
    triggerBlobDownload(file, 'voice-lab-' + load + '.json');
  };
  const canCompare = official && TTS_COMPARISON.every(c => providers.includes(c.provider));
  const describe = (key: string) => {
    const c = candidates.find((x) => x.key === key);
    return c ? `${c.provider}${c.voice ? ` · ${c.voice}` : ''}${c.model ? ` · ${c.model}` : ''}` : key;
  };

  return (
    <Card padding="20px">
      <div style={sectionTitle}>{translate('Text-to-speech blind test')}</div>
      <div style={sectionHint}>
        {translate('Every sentence is synthesised by every candidate, then shown only as A / B / C — shuffled again for each sentence, so position gives nothing away. Rate what you hear, then reveal. There is no independent Korean naturalness benchmark, so this is the deciding test.')}</div>
      {providers.length === 0 ? (
        <div style={{ fontSize: 12.5, color: tokens.colors.textMuted }}>{translate('Add at least one text-to-speech API key above, save, and come back.')}</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <fieldset disabled={running || clips.length > 0} style={{ display: 'grid', gap: 10, border: 0, padding: 0, margin: 0, minWidth: 0 }}>
            {candidates.map((c) => (
              <CandidateRow
                key={c.key}
                candidate={c}
                providers={providers}
                preferred={preferred}
                onChange={(next) => setCandidates((prev) => prev.map((x) => (x.key === c.key ? next : x)))}
                onRemove={() => setCandidates((prev) => prev.filter((x) => x.key !== c.key))}
              />
            ))}
            <div>
              <Button variant="ghost" size="sm" onClick={() => setCandidates((prev) => [...prev, { key: newCandidateKey(), provider: providers[0], voice: '', model: '' }])}>
                {translate('+ Candidate')}</Button>
            </div>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              <Button size="sm" variant="secondary" onClick={() => setSentences(TTS_SENTENCES)}>{translate('Load 100 test sentences')}</Button>
              {canCompare && <Button size="sm" variant="secondary" onClick={() =>
                setCandidates(TTS_COMPARISON.map(c => ({ ...c, key: newCandidateKey() })))
              }>{translate('Compare Qwen, OpenAI Speech and Realtime')}</Button>}
            </div>
            <Textarea label={translate('Sentences (one per line)')} value={sentences} onChange={(e) => setSentences(e.target.value)} rows={5} />
            <Select label={translate('GPU load during test')} aria-label={translate('GPU load during test')} value={load} onChange={e => setLoad(e.target.value)}
              options={[{ value: 'unknown', label: translate('Unknown') }, { value: 'idle', label: translate('Idle') },
                { value: 'llm', label: translate('LLM active') }]} />
            <label><input type="checkbox" checked={measure} onChange={e => setMeasure(e.target.checked)} /> {translate('Play each clip immediately to measure playback start')}</label>
            <div style={sectionHint}>{translate('{0} requests. Text goes to each selected provider and may incur charges.', { 0: candidates.length * lines.length })}</div>
          </fieldset>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            {!running && !clips.length && <Button variant="primary" size="sm" onClick={() => void generate()} disabled={!candidates.length || !lines.length}>
              {translate('Generate clips')}
            </Button>}
            {running && <>
              <span>{translate('Synthesising…')} {clips.filter(c => c.url || c.error).length} / {clips.length}</span>
              <Button variant="secondary" size="sm" onClick={() => operation.current?.abort()}>{translate('Stop')}</Button>
            </>}
            {clips.length > 0 && !running && <>
              {!revealed && <Button variant="secondary" size="sm" onClick={() => setRevealed(true)}>{translate('Reveal')}</Button>}
              {revealed && <Button variant="secondary" size="sm" onClick={exportResults}>{translate('Export results')}</Button>}
              <Button variant="ghost" size="sm" onClick={() => { release(); setClips([]); setRevealed(false); }}>{translate('Clear clips and scores')}</Button>
            </>}
          </div>

          {lines.map((line, s) => {
            const mine = bySentence.get(s);
            if (!mine) return null;
            return (
              <div key={s} style={{ borderTop: `1px solid ${tokens.colors.border}`, paddingTop: 10 }}>
                <div style={{ fontSize: 12.5, color: tokens.colors.textPrimary, marginBottom: 8 }}>{line}</div>
                <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
                  {mine.map(({ c, i }) => (
                    <div key={`${c.sentenceIndex}-${c.label}`} style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                      <Button variant="secondary" size="sm" disabled={!c.url || running} onClick={() => c.url && play(c.url)} title={revealed && c.error || undefined}>
                        ▶ {c.label}{c.error ? ' ⚠' : !c.url ? ' …' : ''}
                      </Button>
                      <select
                        aria-label={translate('Rating for {0}', { 0: c.label })}
                        disabled={!c.url || revealed}
                        value={c.rating ?? ''}
                        onChange={(e) => update(i, { rating: e.target.value ? Number(e.target.value) : null })}
                        style={{ padding: '3px 6px', borderRadius: tokens.radii.sm, border: `1px solid ${tokens.colors.border}`, background: tokens.colors.surface, color: tokens.colors.textPrimary, fontSize: 12 }}
                      >
                        <option value="">–</option>
                        {[5, 4, 3, 2, 1].map((n) => <option key={n} value={n}>{n}</option>)}
                      </select>
                      {c.url && <>
                        <select aria-label={translate('Fidelity') + ' ' + c.label} disabled={revealed} value={c.fidelity || ''}
                          onChange={e => update(i, { fidelity: (e.target.value || undefined) as BlindClip['fidelity'] })}>
                          <option value="">{translate('Fidelity')}</option>
                          <option value="exact">{translate('Exact')}</option>
                          <option value="added">{translate('Added words')}</option>
                          <option value="summarized">{translate('Summarized')}</option>
                          <option value="other">{translate('Other error')}</option>
                        </select>
                        {/\d/.test(line) && <select aria-label={translate('Numbers and dates') + ' ' + c.label} disabled={revealed}
                          value={c.criticalCorrect == null ? '' : String(c.criticalCorrect)}
                          onChange={e => update(i, { criticalCorrect: e.target.value === '' ? undefined : e.target.value === 'true' })}>
                          <option value="">{translate('Numbers and dates')}</option>
                          <option value="true">{translate('Correct')}</option>
                          <option value="false">{translate('Incorrect')}</option>
                        </select>}
                      </>}
                      {revealed && <span style={{ fontSize: 11.5, color: tokens.colors.textMuted }}>{describe(c.candidateKey)}{c.latencyMs ? translate(' · {0} ms', { 0: c.latencyMs }) : ''}</span>}
                    </div>
                  ))}
                </div>
              </div>
            );
          })}

          {revealed && summary.length > 0 && (
            <div style={{ overflowX: 'auto' }}><table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5, marginTop: 6 }}>
              <thead>
                <tr style={{ color: tokens.colors.textMuted, textAlign: 'left' }}>
                  <th style={{ padding: '6px 8px' }}>{translate('Candidate')}</th>
                  <th>MOS</th><th>{translate('Successful')}</th>
                  <th>{translate('Playback start')} p50 / p95 (ms)</th><th>RTF</th>
                  <th>{translate('Exact')}</th><th>{translate('Added words')} / {translate('Summarized')}</th>
                  <th>{translate('Numbers and dates')}</th><th>{translate('Estimated cost')} (USD)</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {summary.map((row) => (
                  <tr key={row.candidateKey} style={{ borderTop: `1px solid ${tokens.colors.border}` }}>
                    <td style={{ padding: '6px 8px', color: tokens.colors.textPrimary }}>{describe(row.candidateKey)}</td>
                    <td style={{ padding: '6px 8px' }}>{row.averageRating === null ? '—' : `${row.averageRating.toFixed(2)} (${row.rated})`}</td>
                    <td>{row.attempted ? `${row.succeeded}/${row.attempted}` : '—'}</td>
                    <td>{row.played ? `${row.p50} / ${row.p95} (${row.played})` : '—'}</td>
                    <td>{row.rtf?.toFixed(2) ?? '—'}</td>
                    <td>{row.checked ? `${row.exact}/${row.checked}` : '—'}</td>
                    <td>{row.checked ? `${row.additions} / ${row.summaries}` : '—'}</td>
                    <td>{row.criticalChecked ? `${row.criticalCorrect}/${row.criticalChecked}` : '—'}</td>
                    <td>{row.estimatedUsd == null ? '—' : `${row.estimatedUsd.toFixed(5)} (${row.costed})`}</td>
                    <td style={{ padding: '6px 8px', textAlign: 'right' }}>
                      <Button variant="ghost" size="sm" disabled={!row.succeeded} onClick={() => {
                        const c = candidates.find((x) => x.key === row.candidateKey);
                        if (c) onAdopt(c);
                      }}>{translate('Use this voice')}</Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          )}
        </div>
      )}
    </Card>
  );
}

// ─── 페이지 ─────────────────────────────────────────────────────────────────

/**
 * Operators — 이름 붙은 세션들(docs/voice-operator.md "Operator"). 등록은 세션 화면의 ☆ Operator 에서 한다
 * (그 세션에 지침을 보내야 해서). 여기서는 이름·별칭을 고치고, 장비에서 사라진 세션의 등록을 푼다.
 */
function OperatorsCard({ wake }: { wake: VoiceConfigView['wake'] | undefined }) {
  useLocale();
  const operators = useVoiceOperators(true);
  const { currentAccountId } = useAuth();
  const { hosts } = useAgentSessionsNav(currentAccountId ?? null);
  const navigate = useNavigate();
  const [editing, setEditing] = useState<VoiceOperator | null>(null);
  const hostName = (id: string) => hosts.find((h) => h.manager_id === id)?.name || id.slice(0, 8);
  return (
    <Card padding="20px">
      <div style={sectionTitle}>{translate('Operators')}</div>
      <div style={sectionHint}>
        {translate('Agent sessions with a name. Switch on name calling in the sidebar (OPERATORS → 👂) and say "헤이 <name>" or "<name>야" — the operator wakes, keeps listening without its name, and goes back to sleep when it decides the conversation is over. Register one from a session\'s header (☆ Operator).')}{wake && !wake.ready && wake.error ? <><br /><span style={{ color: tokens.colors.warningLight }}>{wake.error}</span></> : null}
      </div>
      {operators.length === 0 ? (
        <div style={{ fontSize: 12.5, color: tokens.colors.textMuted }}>{translate('No operator yet — open a session and press ☆ Operator.')}</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {operators.map((op) => (
            <div key={op.id} data-operator-id={op.id} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '8px 12px', border: `1px solid ${tokens.colors.border}`, borderRadius: tokens.radii.md }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px 8px', fontSize: 13.5, fontWeight: 700, color: tokens.colors.textPrimary }}>
                  <span>🎙 {op.name}</span>
                  {op.session_checker && <span style={operatorRoleBadge}>{translate('세션 점검 전담')}</span>}
                  {op.project_checker && (
                    <span style={operatorRoleBadge} title={projectCheckIntervalLabel(op.project_check_interval_hours || PROJECT_CHECK_DEFAULT_HOURS)}>
                      {translate('Project checker')}</span>
                  )}
                </div>
                <div style={{ fontSize: 11.5, color: tokens.colors.textMuted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {op.aliases.length ? translate('also: {0} · ', { 0: op.aliases.join(', ') }) : ''}{hostName(op.manager_id)} · {runtimeLabel(op.cli)}{op.title ? ` · ${op.title}` : ''}
                </div>
              </div>
              {currentAccountId && (
                <Button variant="ghost" size="sm" onClick={() => navigate(sessionPath(``, op.manager_id, op.cli, op.session_id), { state: KEEP_FRAME })}>{translate('Open')}</Button>
              )}
              <Button variant="secondary" size="sm" onClick={() => setEditing(op)}>{translate('Edit')}</Button>
            </div>
          ))}
        </div>
      )}
      <OperatorDialog open={!!editing} operator={editing} onClose={() => setEditing(null)} />
    </Card>
  );
}

/** 섹션 제목과 한 줄 설명 — 카드마다 같은 모양. */

/**
 * 비교 실험실(음성 인식 비교 · 음성 합성 블라인드 테스트) — 설정을 고를 때만 쓰므로 접어 둔다.
 * 열고 닫은 상태는 이 브라우저가 기억한다.
 */
const LAB_OPEN_KEY = 'awb.voice.lab.open';
function VoiceLabSection({ children }: { children: React.ReactNode }) {
  useLocale();
  const [open, setOpen] = useState(() => {
    try { return localStorage.getItem(LAB_OPEN_KEY) === '1'; } catch { return false; }
  });
  // 처음 열 때 그리고, 접어도 내리지 않는다 — 접기만으로 만든 클립과 평가가 사라지면 안 된다.
  const [mounted, setMounted] = useState(open);
  const toggle = () => {
    setMounted(true);
    setOpen((value) => {
      try { localStorage.setItem(LAB_OPEN_KEY, value ? '0' : '1'); } catch { /* private mode */ }
      return !value;
    });
  };
  return (
    <section aria-label={translate('Voice lab')} style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      <Card padding="16px 20px">
        <SectionHead title={translate('Voice lab')}
          hint={translate('Compare speech-to-text and speech engines side by side before choosing. Each run sends real requests to the providers.')}>
          <Button size="sm" variant="secondary" onClick={toggle} aria-expanded={open}>
            {open ? translate('Hide') : translate('Open the lab')}
          </Button>
        </SectionHead>
      </Card>
      {mounted && <div hidden={!open} style={{ display: open ? 'flex' : 'none', flexDirection: 'column', gap: 20 }}>{children}</div>}
    </section>
  );
}

export default function VoicePage() {
  useLocale();
  const { showToast } = useToast();
  const navigate = useNavigate();
  const { prefs, setPref } = useNotifications();
  const [values, setValues] = useState<Record<string, string>>({});
  const [descriptions, setDescriptions] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<VoiceConfigView | null>(null);
  const [engines, setEngines] = useState<TtsEngineView[] | null>(null);
  const [enginesError, setEnginesError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<Record<string, string>>({});
  const changes = Object.fromEntries(Object.entries(values).filter(([key, value]) => value !== saved[key]));
  const dirty = Object.keys(changes).length > 0;
  const activeTts = values['voice.tts.provider'] || 'none';
  const activeKeys = ttsSettingKeys(activeTts);
  const official = (saved['voice.openai.base_url']?.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '') === 'https://api.openai.com/v1';
  const preferred = useMemo(() => preferredLanguages((saved['voice.stt.languages'] || '').split(',')), [saved]);

  // 처음에만 화면 전체를 "불러오는 중" 으로 둔다 — 저장 뒤 다시 읽을 때 카드(받아 둔 목록)를 지우지 않게.
  const load = useCallback(async () => {
    try {
      const [rows, config] = await Promise.all([api.getSettings(), loadVoiceConfig(true)]);
      const vals: Record<string, string> = {};
      const desc: Record<string, string> = {};
      for (const row of rows) {
        if (!row.key.startsWith('voice.')) continue;
        vals[row.key] = row.value;
        desc[row.key] = row.description;
      }
      setValues(vals);
      setDescriptions(desc);
      setStatus(config);
      setSaved(vals);
    } catch (err: any) {
      showToast(err?.message || translate('Failed to load voice settings'), 'error');
    } finally {
      setLoading(false);
    }
    try {
      setEngines((await api.voiceEngines()).engines);
      setEnginesError(null);
    } catch (err: any) {
      setEnginesError(err?.message || translate('Failed to load voice settings'));
    }
  }, [showToast]);

  useEffect(() => { void load(); }, [load]);

  const set = useCallback((key: string, value: string) => {
    setValues((prev) => ({ ...prev, [key]: value }));
  }, []);

  const save = async () => {
    setSaving(true);
    try {
      await api.updateSettings(changes);
      showToast(translate('Voice settings saved.'), 'success');
      await load();
    } catch (err: any) {
      showToast(err?.message || translate('Failed to save'), 'error');
    } finally {
      setSaving(false);
    }
  };

  if (loading) return <div style={{ fontSize: 13, color: tokens.colors.textSecondary }}>{translate('Loading…')}</div>;

  const field = (key: string, label: string, opts: { secret?: boolean; placeholder?: string; hint?: boolean } = {}) => (
    <div key={key} style={{ minWidth: 0 }}>
      <Input
        label={label}
        aria-label={label}
        type={opts.secret ? 'password' : 'text'}
        autoComplete="off"
        value={values[key] ?? ''}
        placeholder={opts.placeholder}
        onChange={(e) => set(key, e.target.value)}
      />
      {opts.hint !== false && descriptions[key] && <div style={{ fontSize: 11, color: tokens.colors.textMuted, marginTop: 4 }}>{descriptions[key]}</div>}
    </div>
  );
  const cardField = (key: string, label: string, opts: { secret?: boolean; placeholder?: string } = {}) => field(key, label, { ...opts, hint: false });
  const sttProvider = values['voice.stt.provider'] || 'none';

  return (
    <div style={{ maxWidth: 960, display: 'flex', flexDirection: 'column', gap: 20 }}>
      <Card padding="20px">
        <SectionHead title={translate('Speech output')}
          hint={translate('Each engine keeps its own voice. ▶ reads a short Korean or English sentence with that engine, so you hear exactly what the operator will sound like.')} />
        <VoiceEngineCards engines={engines} error={enginesError} values={values} set={set} field={cardField} preferred={preferred} />
        {activeTts === 'openai' && official && (
          <div style={{ ...sectionHint, marginTop: 12, marginBottom: 0, color: tokens.colors.warning }}>
            {translate('OpenAI Speech models retire on January 6, 2027. Test Realtime TTS in the lab before switching.')}
          </div>
        )}
      </Card>

      <Card padding="20px">
        <SectionHead title={translate('Speech input')}
          hint={translate('Voice input sends your recording to the speech-to-text provider. ElevenLabs, OpenAI and the self-hosted server use the connection set in Speech output.')}>
          <EngineBadge label={translate('Speech-to-text:')} status={status?.stt} />
        </SectionHead>
        <div style={grid2}>
          <Select label={translate('Speech-to-text provider')} value={sttProvider} options={STT_OPTIONS} onChange={(e) => set('voice.stt.provider', e.target.value)} />
          {field('voice.stt.model', translate('STT model'), { placeholder: translate('provider default'), hint: false })}
          {field('voice.stt.languages', translate('Languages'), { hint: false, placeholder: 'ko,en' })}
          {field('voice.soniox.api_key', translate('Soniox API key'), { secret: true, hint: false })}
        </div>
        <div style={{ marginTop: 12 }}>{field('voice.stt.terms', translate('Vocabulary (comma-separated)'), { hint: false })}</div>
      </Card>

      <LiveSettingsCard values={values} saved={saved} set={set} field={cardField} status={status} preferred={preferred}
        onOpenAssistant={() => navigate('/voice')} />

      <PhoneSettingsCard values={values} saved={saved} set={set} field={cardField} status={status} preferred={preferred} />

      <OperatorsCard wake={status?.wake} />

      <Card padding="20px">
        <div style={sectionTitle}>{translate('Work update sound')}</div>
        <div style={sectionHint}>{translate('After the cue, the operator listens for 15 seconds. Say "보고해" or "Tell me what happened" without its name. Requires microphone permission; persistent name calling can stay off. These choices apply to this browser.')}</div>
        <div style={{ display: 'flex', gap: 12, alignItems: 'end', flexWrap: 'wrap' }}>
          <Select label={translate('Notification sound')} value={prefs.workSound} options={NOTIFICATION_SOUNDS.map((s) => ({ value: s.value, label: s.label }))} onChange={(e) => setPref('workSound', e.target.value as NotificationSound)} />
          <Button size="sm" variant="ghost" onClick={() => { speechPlayer.unlock(); speechPlayer.enqueueClip(async () => notificationSoundClip(prefs.workSound), 'sound-preview'); }}>{translate('Preview')}</Button>
          <label style={{ fontSize: 12 }}><input type="checkbox" checked={prefs.voice} onChange={(e) => setPref('voice', e.target.checked)} /> {translate('Work updates')}</label>
          <label style={{ fontSize: 12 }}><input type="checkbox" checked={prefs.audio} onChange={(e) => setPref('audio', e.target.checked)} /> {translate('Audio cues')}</label>
          <label style={{ fontSize: 12 }}><input type="checkbox" checked={prefs.listenAfterWorkSound} onChange={(e) => setPref('listenAfterWorkSound', e.target.checked)} /> {translate('Open operator and microphone on notification')}</label>
        </div>
      </Card>

      <VoiceSpeakerCard />

      <VoiceLabSection>
        <SttLab providers={status?.lab?.stt ?? []} onAdopt={(provider, model) => {
          set('voice.stt.provider', provider); set('voice.stt.model', model);
          showToast(translate('Filled in the speech-to-text settings — Save to apply.'), 'info');
        }} />

        <TtsBlindTest
          providers={status?.lab?.tts ?? []}
          preferred={preferred}
          official={official}
          configured={{ provider: values['voice.tts.provider'] || '', voice: values[activeKeys.voice] || '', model: values[activeKeys.model] || '' }}
          onAdopt={(c) => {
            const keys = ttsSettingKeys(c.provider);
            set('voice.tts.provider', c.provider);
            set(keys.voice, c.voice);
            if (keys.model in values) set(keys.model, c.model);
            showToast(translate('Filled in the engine settings — Save to apply.'), 'info');
          }}
        />
      </VoiceLabSection>

      {dirty && (
        <div role="region" aria-label={translate('Unsaved voice settings')} style={{
          position: 'sticky', bottom: 12, zIndex: 20, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
          padding: '10px 14px', borderRadius: tokens.radii.lg, background: tokens.colors.surfaceCard,
          border: `1px solid ${tokens.colors.accent}`, boxShadow: tokens.shadows.panel,
        }}>
          <span style={{ flex: '1 1 160px', fontSize: 13, color: tokens.colors.textPrimary }}>
            {translate('Unsaved changes: {count}', { count: Object.keys(changes).length })}
          </span>
          <Button size="sm" variant="ghost" onClick={() => setValues(saved)} disabled={saving}>{translate('Discard')}</Button>
          <Button size="sm" variant="primary" onClick={() => void save()} disabled={saving}>{saving ? translate('Saving…') : translate('Save')}</Button>
        </div>
      )}
    </div>
  );
}
