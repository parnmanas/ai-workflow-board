import React, { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { Button, Card, Select } from '../components/common';
import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import { tokens } from '../tokens';
import type { LiveVoiceProvider, VoiceConfigView, VoiceOperator } from '../types';
import { startLiveConversation } from './liveConversation';
import { liveModelOptions } from './liveModels';
import { speechPlayer } from './speechPlayer';
import { turnAnswerText } from './turnAnswer.logic';
import { wakeStore } from './wakeState';

export interface PhoneDraft {
  destination: string;
  objective: string;
  conditions: string;
}

async function askOperator(operator: VoiceOperator, request: string, signal: AbortSignal): Promise<string> {
  const { manager_id, cli, session_id } = operator;
  signal.throwIfAborted();
  const { turn_id } = await api.promptHostSession(manager_id, cli, session_id, request);
  // Only return the delegated turn. Other work in the native session can be private.
  for (let attempt = 0; attempt < 12; attempt++) {
    signal.throwIfAborted();
    const { events, live } = await api.getHostSession(manager_id, cli, session_id);
    if (events.some(ev => ev.turn_id === turn_id && ev.type === 'turn' && ev.payload?.phase === 'finished')) {
      return turnAnswerText(events, turn_id).slice(0, 6000) || t('The operator finished without a spoken answer.');
    }
    if (live.status === 'error') break;
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
  return t('The request was sent. Check the operator session for progress.');
}

type Caption = { role: 'user' | 'assistant'; text: string; partial: boolean };

export default function LiveVoicePanel({ live, operators, initialOperator, preparePhone }: {
  live: NonNullable<VoiceConfigView['live']>;
  operators: VoiceOperator[];
  initialOperator: string;
  preparePhone?: (draft: PhoneDraft) => void;
}) {
  useLocale();
  const [provider, setProvider] = useState<LiveVoiceProvider | ''>(() =>
    live.provider !== 'none' && live.providers[live.provider] ? live.provider : liveModelOptions.find(m => live.providers[m.value])?.value ?? '');
  const [operatorId, setOperatorId] = useState(initialOperator);
  const [phase, setPhase] = useState<'idle' | 'starting' | 'active'>('idle');
  const [error, setError] = useState('');
  const [captions, setCaptions] = useState<Caption[]>([]);
  const current = useRef<AbortController | null>(null);
  const phoneDraft = useRef(preparePhone);
  useEffect(() => { phoneDraft.current = preparePhone; }, [preparePhone]);
  useEffect(() => () => {
    const controller = current.current;
    current.current = null;
    controller?.abort();
  }, []);

  async function start() {
    if (!provider || current.current || live.provider === 'none') return;
    const controller = new AbortController();
    const { signal } = controller;
    current.current = controller;
    const selected = operators.find(op => op.id === operatorId);
    const releaseMic = wakeStore.claimMic();
    signal.addEventListener('abort', releaseMic, { once: true });
    speechPlayer.stop();
    setPhase('starting');
    setError('');
    setCaptions([]);
    const end = (err?: Error) => {
      if (current.current !== controller) return;
      current.current = null;
      if (err && !signal.aborted) setError(err.message);
      controller.abort();
      setPhase('idle');
    };
    try {
      const connection = await startLiveConversation({
        provider, signal, onEnded: end,
        onTranscript(role, text, partial) {
          if (signal.aborted || !text) return;
          setCaptions(old => {
            const last = old[old.length - 1];
            if (last?.role === role && last.partial) {
              return [...old.slice(0, -1), { role, text: (partial ? last.text + text : text).slice(-4000), partial }];
            }
            return [...old.slice(-15), { role, text, partial }];
          });
        },
        async onDelegate(request) {
          signal.throwIfAborted();
          let draft: Record<string, unknown> | null = null;
          try { draft = JSON.parse(request); } catch { /* An ordinary operator request is plain text. */ }
          if (draft?.type === 'prepare_phone_call') {
            if (!phoneDraft.current) return t('Outbound calling is unavailable.');
            phoneDraft.current({
              destination: typeof draft.destination === 'string' ? draft.destination : '',
              objective: typeof draft.objective === 'string' ? draft.objective : '',
              conditions: typeof draft.conditions === 'string' ? draft.conditions : '',
            });
            return t('The call is ready for review. The user can edit it and press Place call.');
          }
          return selected ? askOperator(selected, request, signal) : t('No AWB operator is connected to this conversation.');
        },
      });
      if (signal.aborted) { connection.stop(); return; }
      signal.addEventListener('abort', () => connection.stop(), { once: true });
      setPhase('active');
    } catch (err) { end(err instanceof Error ? err : new Error(t('Could not start the conversation.'))); }
  }

  function stop() {
    current.current?.abort();
    current.current = null;
    setPhase('idle');
  }

  return <Card padding="18px">
    <h2 style={{ margin: '0 0 12px', fontSize: 17 }}>{t('Live conversation')}</h2>
    {live.provider === 'none' ? <p>{t('Live conversations are off in Voice settings.')}</p> : <>
      <p style={{ color: tokens.colors.textMuted, fontSize: 13 }}>{t('While connected, your microphone streams directly to the selected provider, including other voices nearby. My Voice filtering applies only to speech-to-text.')}</p>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(min(220px,100%),1fr))', gap: 10 }}>
        <Select label={t('Voice model')} aria-label={t('Voice model')} value={provider} placeholder={t('Choose a configured model')} disabled={phase !== 'idle'}
          options={liveModelOptions.map(m => ({ ...m, disabled: !live.providers[m.value] }))} onChange={e => setProvider(e.target.value as LiveVoiceProvider)} />
        {operators.length > 0 && <Select label={t('AWB operator')} aria-label={t('AWB operator')} value={operatorId} disabled={phase !== 'idle'}
          options={[{ value: '', label: t('Conversation only') }, ...operators.map(op => ({ value: op.id, label: op.name }))]} onChange={e => setOperatorId(e.target.value)} />}
      </div>
      <div style={{ marginTop: 12, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        {phase === 'idle' ? <Button onClick={() => void start()} disabled={!provider || !live.providers[provider]}>{t('Start conversation')}</Button>
          : <Button variant="secondary" onClick={stop}>{t('End conversation')}</Button>}
        <span role="status">{phase === 'starting' ? t('Connecting…') : phase === 'active' ? t('Microphone on') : ''}</span>
      </div>
    </>}
    {error && <p role="alert" style={{ color: tokens.colors.dangerLight }}>{error}</p>}
    {!!captions.length && <div aria-label={t('Conversation captions')} style={{ maxHeight: 150, overflowY: 'auto', marginTop: 12 }}>
      {captions.map((line, index) => <p key={index} style={{ margin: '2px 0', overflowWrap: 'anywhere' }}><b>{line.role === 'user' ? t('You') : t('Assistant')}</b> {line.text}</p>)}
    </div>}
  </Card>;
}
