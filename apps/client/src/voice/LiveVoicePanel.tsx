import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { Button, Card, Select } from '../components/common';
import { contactsApi } from '../components/contacts/contactsApi';
import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import { tokens } from '../tokens';
import type { LiveVoiceProvider, VoiceConfigView, VoiceOperator } from '../types';
import { startLiveConversation } from './liveConversation';
import { LIVE_ENGINES, liveChoiceOptions, liveModelOptions, liveVoiceName, liveVoiceOptions } from './liveModels';
import { useHandsFreeConversation } from './useVoice';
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
type LiveChoice = LiveVoiceProvider | typeof LIVE_ENGINES;

export default function LiveVoicePanel({ live, operators, initialOperator, preparePhone }: {
  live: NonNullable<VoiceConfigView['live']>;
  operators: VoiceOperator[];
  initialOperator: string;
  preparePhone?: (draft: PhoneDraft) => void;
}) {
  useLocale();
  // 엔진 설정 대화는 AWB operator 가 답한다 — operator 가 없으면 고를 수 없다.
  const enginesReady = !!live.engines?.ready && operators.length > 0;
  const available = (choice: LiveChoice) => (choice === LIVE_ENGINES ? enginesReady : !!live.providers[choice]);
  const [provider, setProvider] = useState<LiveChoice | ''>(() =>
    live.provider !== 'none' && available(live.provider) ? live.provider
      : liveModelOptions.find(m => live.providers[m.value])?.value ?? (enginesReady ? LIVE_ENGINES : ''));
  const engines = provider === LIVE_ENGINES;
  // operator 목록은 따로 도착한다 — 기본값이 엔진 설정이면, 사람이 모델을 고르기 전까지는 목록이 오는 대로 맞춘다.
  const picked = useRef(false);
  useEffect(() => {
    if (!picked.current && live.provider === LIVE_ENGINES && enginesReady) setProvider(LIVE_ENGINES);
  }, [live.provider, enginesReady]);
  const [voice, setVoice] = useState('');
  const choices = provider && provider !== LIVE_ENGINES ? live.voices?.[provider] : undefined;
  const [operatorId, setOperatorId] = useState(initialOperator);
  const [phase, setPhase] = useState<'idle' | 'starting' | 'active'>('idle');
  const [error, setError] = useState('');
  const [captions, setCaptions] = useState<Caption[]>([]);
  const [waiting, setWaiting] = useState(false);
  const current = useRef<AbortController | null>(null);
  const turns = useRef<Promise<void>>(Promise.resolve());
  const phoneDraft = useRef(preparePhone);
  useEffect(() => { phoneDraft.current = preparePhone; }, [preparePhone]);
  useEffect(() => () => {
    const controller = current.current;
    current.current = null;
    controller?.abort();
  }, []);

  const addCaption = (role: Caption['role'], text: string) => setCaptions(old => [...old.slice(-15), { role, text, partial: false }]);
  const engineOperator = operators.find(op => op.id === operatorId) ?? operators[0];

  // 엔진 설정 대화: 들은 말(STT)을 operator 에게 차례로 보내고, 답을 음성 출력 엔진과 목소리로 읽는다.
  // 앞 답을 기다리는 동안 한 말도 버리지 않고 순서대로 보낸다. 답을 읽는 동안에는 듣기를 멈춘다(useHandsFreeConversation).
  const conversation = useHandsFreeConversation(useCallback((heard: string) => {
    const controller = current.current;
    const operator = engineOperator;
    if (!controller || !operator) return;
    addCaption('user', heard);
    turns.current = turns.current.then(async () => {
      if (controller.signal.aborted) return;
      setWaiting(true);
      try {
        const answer = await askOperator(operator, heard, controller.signal);
        if (controller.signal.aborted) return;
        addCaption('assistant', answer);
        setWaiting(false);
        await speechPlayer.speak(answer, 'live-engines', { summary: true });
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : t('The operator did not answer.'));
      } finally {
        if (!controller.signal.aborted) setWaiting(false);
      }
    });
  }, [engineOperator]), { liveCaptions: false });

  async function startEngines() {
    if (current.current || !engineOperator) return;
    current.current = new AbortController();
    turns.current = Promise.resolve();
    setError('');
    setCaptions([]);
    setPhase('active');
    await conversation.start(true);
  }

  async function start() {
    if (!provider || current.current || live.provider === 'none') return;
    picked.current = true;
    if (provider === LIVE_ENGINES) { await startEngines(); return; }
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
      setVoice('');
      setPhase('idle');
    };
    try {
      const connection = await startLiveConversation({
        provider, voice: voice || undefined, signal, onEnded: end,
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
          if (draft?.type === 'find_contact') return (await contactsApi.brief(String(draft.query))).text;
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
    if (engines || conversation.phase !== 'off') {
      conversation.stop();
      speechPlayer.stop();
    }
    setWaiting(false);
    setVoice('');
    setPhase('idle');
  }

  // 엔진 설정 대화가 스스로 꺼졌으면(마이크 거부 등) 화면도 대기로 돌린다.
  useEffect(() => {
    if (engines && phase === 'active' && conversation.phase === 'off' && current.current) {
      current.current.abort();
      current.current = null;
      setPhase('idle');
    }
  }, [engines, phase, conversation.phase]);

  const engineStatus = waiting ? t('Waiting for the operator…')
    : conversation.phase === 'listening' ? t('Listening…')
      : conversation.phase === 'hearing' ? t('Hearing you…')
        : conversation.phase === 'transcribing' ? t('Transcribing…')
          : conversation.phase === 'paused-for-reply' ? t('Speaking…')
            : conversation.phase === 'waiting-gesture' || conversation.phase === 'starting' ? t('Connecting…') : '';
  const shownError = error || (engines ? conversation.error || '' : '');

  return <Card padding="18px">
    <h2 style={{ margin: '0 0 12px', fontSize: 17 }}>{t('Live conversation')}</h2>
    {live.provider === 'none' ? <p>{t('Live conversations are off in Voice settings.')}</p> : <>
      <p style={{ color: tokens.colors.textMuted, fontSize: 13 }}>
        {engines
          ? t('Uses the speech-to-text engine, speech engine and voice from Voice settings. The AWB operator answers, so replies take longer than with live models.')
          : t('While connected, your microphone streams directly to the selected provider, including other voices nearby. My Voice filtering applies only to speech-to-text.')}
      </p>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(min(220px,100%),1fr))', gap: 10 }}>
        <Select label={t('Voice model')} aria-label={t('Voice model')} value={provider} placeholder={t('Choose a configured model')} disabled={phase !== 'idle'}
          options={liveChoiceOptions().map(m => ({ ...m, disabled: !available(m.value) }))}
          onChange={e => { picked.current = true; setProvider(e.target.value as LiveChoice); setVoice(''); }} />
        {choices && <Select label={t('Voice for this conversation')} aria-label={t('Voice for this conversation')}
          value={voice} disabled={phase !== 'idle'} onChange={e => setVoice(e.target.value)}
          options={[{ value: '', label: choices.selected ? t('Default') + ' · ' + liveVoiceName(choices.selected) : liveVoiceName('') },
            ...liveVoiceOptions(choices.options.filter(id => id !== choices.selected))]} />}
        {engines
          ? <Select label={t('AWB operator')} aria-label={t('AWB operator')} value={engineOperator?.id ?? ''} disabled={phase !== 'idle'}
            options={operators.map(op => ({ value: op.id, label: op.name }))} onChange={e => setOperatorId(e.target.value)} />
          : operators.length > 0 && <Select label={t('AWB operator')} aria-label={t('AWB operator')} value={operatorId} disabled={phase !== 'idle'}
            options={[{ value: '', label: t('Conversation only') }, ...operators.map(op => ({ value: op.id, label: op.name }))]} onChange={e => setOperatorId(e.target.value)} />}
      </div>
      <div style={{ marginTop: 12, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        {phase === 'idle' ? <Button onClick={() => void start()} disabled={!provider || !available(provider)}>{t('Start conversation')}</Button>
          : <Button variant="secondary" onClick={stop}>{t('End conversation')}</Button>}
        <span role="status">{engines && phase === 'active' ? engineStatus
          : phase === 'starting' ? t('Connecting…') : phase === 'active' ? t('Microphone on') : ''}</span>
      </div>
    </>}
    {shownError && <p role="alert" style={{ color: tokens.colors.dangerLight }}>{shownError}</p>}
    {!!captions.length && <div aria-label={t('Conversation captions')} style={{ maxHeight: 150, overflowY: 'auto', marginTop: 12 }}>
      {captions.map((line, index) => <p key={index} style={{ margin: '2px 0', overflowWrap: 'anywhere' }}><b>{line.role === 'user' ? t('You') : t('Assistant')}</b> {line.text}</p>)}
    </div>}
  </Card>;
}
