import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router-dom';
import { t as translate } from '../i18n/core';
import { useLocale } from '../i18n/react';
import { api } from '../api';
import { useBoardStreamEvent } from '../contexts/BoardStreamContext';
import Markdown, { markdownReadingUnits } from '../components/common/Markdown';
import RuntimeSpecEditor from '../components/runtime/RuntimeSpecEditor';
import { sessionPath } from '../components/sessions/sessionList.logic';
import { KEEP_FRAME } from '../modes/registry';
import { isAndroidApp } from '../native/androidBridge';
import { useHiddenInAndroidApp } from '../native/AndroidAppBridge';
import { useRuntimeHosts } from '../runtime/useRuntimeHosts';
import { emptyRuntimeSpec, isRuntimeSpecComplete, type RuntimeSpecDraft } from '../runtime/runtimeSpec';
import { playEarcon } from '../voice/earcon';
import { startHandsFree, type HandsFreeSession } from '../voice/handsFree';
import { useVoiceOperators } from '../voice/operator';
import { voiceRecordingSupported } from '../voice/recorder';
import { speechPlayer } from '../voice/speechPlayer';
import { transcriptionFeedback } from '../voice/transcriptionFeedback';
import { useVoiceConfig } from '../voice/useVoice';
import { useWakeState, wakeStore } from '../voice/wakeState';
import { reportsApi } from './api';
import { reportErrorText } from './logic';
import { ReadAloudController } from './readAloudController';
import {
  ANSWER_LATE_MS, CONVERSATION_IDLE_MS, readerActive, routeUtterance, splitAnswerMarker, type ReaderState, type UtteranceRoute,
} from './readAloud.logic';
import type { ReportConversationView, ReportDetail } from './types';

/**
 * Read a report aloud, and talk with the Reporter about it (docs/reports.md "읽어주기 · 리포터 대화").
 *
 *   - The bar under the report title: 읽어주기, then ⏮ ⏸ ⏭ ■ and where the reading is. The paragraph being read
 *     is marked in the text; a click on a paragraph reads from there.
 *   - 🎙 리포터 turns the microphone on for this screen: while reading, "리포터" suspends the reading and starts
 *     a conversation; in the conversation everything said goes to the Reporter until "계속 읽어" or "그만".
 *     The microphone is open only while this screen reads or talks, and the chip says when it listens.
 *   - 💬 opens the same conversation by typing (no microphone, no voice permission needed).
 */

const CALL_KEY = 'awb.reports.reporterCall';
type MicStatus = 'off' | 'waiting-gesture' | 'starting' | 'listening' | 'hearing' | 'checking' | 'error';
type Talk = 'closed' | 'live' | 'quiet';

function readCallSetting(): boolean {
  try {
    const saved = localStorage.getItem(CALL_KEY);
    if (saved === '1' || saved === '0') return saved === '1';
  } catch { /* private mode */ }
  return wakeStore.state.enabled; // someone who already calls operators by name has granted the microphone
}

function hasTouch(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches;
}

// ─── Reader ──────────────────────────────────────────────────────────────────

function useReader(reportId: string, body: string): { controller: ReadAloudController | null; state: ReaderState } {
  const [controller, setController] = useState<ReadAloudController | null>(null);
  useEffect(() => {
    const created = new ReadAloudController({
      speakable: (units, signal) => api.voiceSpeakableUnits(units, signal).then((r) => r.units),
      synthesize: (text, signal) => api.synthesizeVoice(text, signal),
      beginReading: (key, onLost) => speechPlayer.beginReading(key, onLost),
    }, `report:${reportId}`);
    created.setUnits(markdownReadingUnits(body).map((u) => ({ index: u.index, markdown: u.markdown })));
    setController(created);
    return () => created.dispose();
  }, [reportId, body]);
  const subscribe = useCallback((listener: () => void) => controller?.subscribe(listener) ?? (() => {}), [controller]);
  const state = useSyncExternalStore(subscribe, () => controller?.state ?? IDLE);
  return { controller, state };
}
const IDLE: ReaderState = { status: 'idle', position: 0, total: 0, finished: false, error: null };

/** Mark the paragraph being read, bring it into view while reading, and read from a clicked paragraph. */
function useReadingMarks(content: React.RefObject<HTMLElement | null>, controller: ReadAloudController | null, state: ReaderState) {
  const unit = controller && state.status !== 'idle' && state.status !== 'loading' ? controller.currentUnit : null;
  const active = state.status === 'playing' || state.status === 'paused' || state.status === 'conversation';
  useEffect(() => {
    const root = content.current;
    if (!root) return;
    root.classList.toggle('rp-reading-active', active);
    for (const el of root.querySelectorAll('.rp-reading-now')) el.classList.remove('rp-reading-now');
    if (unit === null) return;
    const el = root.querySelector<HTMLElement>(`[data-read-unit="${unit}"]`);
    if (!el) return;
    el.classList.add('rp-reading-now');
    if (state.status !== 'playing') return;
    const reader = root.closest<HTMLElement>('.rp-reader');
    if (!reader) return;
    const frame = reader.getBoundingClientRect();
    const toolbar = reader.querySelector('.rp-listen');
    const top = frame.top + (toolbar?.getBoundingClientRect().height ?? 0) + 12;
    const bottom = frame.bottom - 16;
    const box = el.getBoundingClientRect();
    if (box.top < top || box.bottom > bottom) {
      // Center a short paragraph, or expose the beginning of a long one. Never scroll the outer workspace.
      reader.scrollBy({
        top: box.top - top - Math.max(0, (bottom - top - box.height) / 2),
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
      });
    }
  }, [content, unit, active, state.status, state.position]);

  useEffect(() => () => {
    const root = content.current;
    root?.classList.remove('rp-reading-active');
    for (const el of root?.querySelectorAll('.rp-reading-now') ?? []) el.classList.remove('rp-reading-now');
  }, [content]);

  useEffect(() => {
    const root = content.current;
    if (!root || !controller) return;
    const onClick = (event: MouseEvent) => {
      const s = controller.state.status;
      if (s !== 'playing' && s !== 'paused') return;
      const target = event.target as Element | null;
      if (!target || target.closest('a, button, input, textarea, summary, video, audio')) return;
      if (window.getSelection()?.toString()) return; // selecting text, not choosing where to read
      const block = target.closest('[data-read-unit]');
      if (!block) return;
      const position = controller.items.findIndex((item) => item.unit === Number(block.getAttribute('data-read-unit')));
      if (position >= 0) controller.seek(position);
    };
    root.addEventListener('click', onClick);
    return () => root.removeEventListener('click', onClick);
  }, [content, controller]);
}

/** Keep the screen on while reading or talking (a phone would otherwise lock and take the page with it). */
function useScreenAwake(on: boolean) {
  useEffect(() => {
    const wakeLock = (navigator as any).wakeLock;
    if (!on || !wakeLock?.request) return;
    let lock: any = null;
    let done = false;
    const acquire = () => {
      if (document.visibilityState !== 'visible' || (lock && !lock.released)) return;
      wakeLock.request('screen').then((l: any) => { if (done) void l.release().catch(() => undefined); else lock = l; }).catch(() => undefined);
    };
    acquire();
    document.addEventListener('visibilitychange', acquire);
    return () => {
      done = true;
      document.removeEventListener('visibilitychange', acquire);
      void lock?.release?.().catch(() => undefined);
    };
  }, [on]);
}

// ─── Microphone ──────────────────────────────────────────────────────────────

/**
 * The Reporter's microphone. Open while `mode` is not off; each utterance is transcribed — as a wake check while
 * reading (self-hosted STT only, like operator names), as an utterance in the conversation — and handed over.
 * While it is open the operators' always-on listener steps aside (one microphone per device).
 */
function useReporterMic(mode: 'off' | 'call' | 'talk', paused: boolean, onHeard: (text: string, mode: 'call' | 'talk') => void) {
  const [status, setStatus] = useState<MicStatus>('off');
  const [error, setError] = useState<string | null>(null);
  const sessionRef = useRef<HandsFreeSession | null>(null);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const heardRef = useRef(onHeard);
  heardRef.current = onHeard;
  const open = mode !== 'off';

  useEffect(() => {
    if (!open) { setStatus('off'); return; }
    const run = { cancelled: false };
    const abort = new AbortController();
    const releaseMic = wakeStore.claimMic();
    let checking = 0;
    setError(null);
    setStatus('starting');
    const onUtterance = (wav: Blob) => {
      const heardIn = modeRef.current;
      if (heardIn === 'off') return;
      checking += 1;
      setStatus('checking');
      api.transcribeVoice(wav, heardIn === 'call' ? 'wake' : 'utterance')
        .then((t) => {
          if (run.cancelled) return;
          const text = (t.text || '').trim();
          if (!text) { if (heardIn === 'talk' && t.ignored) setError(transcriptionFeedback(t)); return; }
          setError(null);
          heardRef.current(text, heardIn);
        })
        .catch((err: any) => { if (!run.cancelled) setError(err?.message || translate('Could not hear that.')); })
        .finally(() => {
          checking -= 1;
          if (!run.cancelled && checking === 0) setStatus('listening');
        });
    };
    void (async () => {
      try {
        const session = await startHandsFree({
          onUtterance,
          onSpeechStart: () => { if (!run.cancelled) setStatus('hearing'); },
          onMisfire: () => { if (!run.cancelled && checking === 0) setStatus('listening'); },
          onWaitingForGesture: () => { if (!run.cancelled) setStatus('waiting-gesture'); },
          onAudioRunning: () => { if (!run.cancelled) setStatus('starting'); },
        }, { signal: abort.signal });
        if (run.cancelled) { void session.destroy().catch(() => undefined); return; }
        sessionRef.current = session;
        if (pausedRef.current) void session.pause();
        setStatus('listening');
      } catch (err: any) {
        if (run.cancelled) return;
        setStatus('error');
        setError(err?.name === 'NotAllowedError'
          ? translate('마이크 권한이 없습니다 — 브라우저 설정에서 허용해 주세요.')
          : (err?.message || translate('마이크를 열지 못했습니다')));
      }
    })();
    return () => {
      run.cancelled = true;
      abort.abort();
      const session = sessionRef.current;
      sessionRef.current = null;
      void session?.destroy().catch(() => undefined);
      releaseMic();
    };
  }, [open]);

  // Not while the Reporter's answer is being read (its own voice is not a question).
  useEffect(() => {
    const session = sessionRef.current;
    if (!session) return;
    if (paused) void session.pause();
    else void session.resume().catch(() => undefined);
  }, [paused]);

  return { status, error };
}

// ─── Conversation ────────────────────────────────────────────────────────────

function useConversation(accountId: string | null, topicId: string, reportId: string, wanted: boolean) {
  const [view, setView] = useState<ReportConversationView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const roomRef = useRef<string | null>(null);
  roomRef.current = view?.conversation?.room_id ?? null;
  const load = useCallback(async () => {
    try {
      const next = await reportsApi.getConversation(accountId, topicId, reportId);
      setView(next);
      setError(null);
      return next;
    } catch (err: any) {
      setError(err?.message || translate('Could not load the conversation.'));
      return null;
    }
  }, [accountId, topicId, reportId]);

  useEffect(() => { if (wanted) void load(); }, [wanted, load]);

  useBoardStreamEvent('chat_room_message', (data: any) => {
    if (!data || !roomRef.current || data.room_id !== roomRef.current) return;
    if (data.sender_type !== 'agent' || (data.type && data.type !== 'message')) return;
    void load();
  });

  // The stream can miss an event (a reconnect): while an answer is due, look now and then.
  const waiting = !!view?.waiting_since;
  useEffect(() => {
    if (!wanted || !waiting) return;
    const timer = setInterval(() => { void load(); }, 8_000);
    return () => clearInterval(timer);
  }, [wanted, waiting, load]);

  return { view, setView, error, setError, load };
}

// ─── Icons ───────────────────────────────────────────────────────────────────

const ICONS: Record<string, string> = {
  speaker: 'M4 9v6h4l5 4V5L8 9H4zm12.5 3a4.5 4.5 0 0 0-2.5-4v8a4.5 4.5 0 0 0 2.5-4z',
  play: 'M8 5v14l11-7z',
  pause: 'M7 5h4v14H7zm6 0h4v14h-4z',
  stop: 'M6 6h12v12H6z',
  prev: 'M6 5h2v14H6zm3.5 7L18 19V5z',
  next: 'M16 5h2v14h-2zM6 19l8.5-7L6 5z',
  mic: 'M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.9V21h2v-3.1a7 7 0 0 0 6-6.9h-2z',
  chat: 'M4 4h16v12H7l-3 3V4z',
};

function Icon({ name }: { name: keyof typeof ICONS }) {
  return <svg className="rp-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d={ICONS[name]} /></svg>;
}

// ─── The bar and the conversation ────────────────────────────────────────────

export function ReportReadAloud({ topicId, accountId, report, content }: {
  topicId: string;
  accountId: string | null;
  report: ReportDetail;
  /** The rendered report body (its blocks carry `data-read-unit`). */
  content: React.RefObject<HTMLElement | null>;
}) {
  useLocale();
  const config = useVoiceConfig();
  const canRead = !!config?.tts.ready;
  const { controller, state } = useReader(report.id, report.body || '');
  useReadingMarks(content, controller, state);

  const [talk, setTalk] = useState<Talk>('closed');
  const talking = talk !== 'closed';
  useEffect(() => {
    if (talking) content.current?.closest('.rp-reader')?.querySelector('.rp-talk')?.scrollIntoView({ block: 'nearest' });
  }, [content, talking]);
  const [callOn, setCallOn] = useState(readCallSetting);
  const wake = useWakeState();
  const operators = useVoiceOperators(!!config);
  const navigate = useNavigate();
  const hiddenInApp = useHiddenInAndroidApp();
  const [hidden, setHidden] = useState(() => typeof document !== 'undefined' && document.visibilityState === 'hidden');
  useEffect(() => {
    const update = () => setHidden(document.visibilityState === 'hidden');
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);

  const conversation = useConversation(accountId, topicId, report.id, talk !== 'closed');
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [agentDraft, setAgentDraft] = useState<RuntimeSpecDraft>(emptyRuntimeSpec);
  const needsAgent = !!conversation.view?.needs_agent;
  const hostsWanted = talk !== 'closed' && needsAgent && !!accountId;
  const { hosts, loading: hostsLoading, error: hostsError } = useRuntimeHosts(hostsWanted, accountId ?? undefined);
  const [answering, setAnswering] = useState(false);
  const answerRun = useRef(0);
  const spoken = useRef<Set<string> | null>(null);
  const [activity, setActivity] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  // In the Android app a hidden page has its timers paused by the app: stop cleanly instead of mid-word.
  useEffect(() => { if (hiddenInApp) controller?.interrupt(); }, [hiddenInApp, controller]);
  useScreenAwake(state.status === 'playing' || talk === 'live');

  const micSupported = !!config?.stt.ready && voiceRecordingSupported();
  const callReady = micSupported && !!config?.wake.ready;
  // A phone does not keep listening in a hidden tab (and the app's own listener takes over there).
  const micVisible = !hidden || (!hasTouch() && !isAndroidApp());
  const micMode: 'off' | 'call' | 'talk' = !callOn || !micVisible ? 'off'
    : talk === 'live' ? (micSupported ? 'talk' : 'off')
      : state.status === 'playing' && callReady ? 'call' : 'off';

  // ── the conversation ──
  const openTalk = useCallback(() => {
    if (!controller) return;
    const s = controller.state.status;
    if (s === 'playing' || s === 'paused') controller.suspendForConversation();
    setTalk('live');
    setActivity((n) => n + 1);
  }, [controller]);

  const closeTalk = useCallback((then: 'keep' | 'resume' | 'stop') => {
    answerRun.current += 1;
    if (speechPlayer.state.key === `report-answer:${report.id}`) speechPlayer.stop();
    setAnswering(false);
    setTalk('closed');
    if (!controller) return;
    if (then === 'resume') {
      if (controller.state.status === 'conversation') controller.resumeFromConversation();
      else void controller.play();
    } else if (then === 'stop') {
      controller.stop();
    } else {
      controller.conversationIdle();
    }
  }, [controller, report.id]);

  const ask = useCallback(async (text: string) => {
    const question = text.trim();
    if (!question || !controller) return;
    const view = conversation.view;
    if (view?.needs_agent && !isRuntimeSpecComplete(agentDraft)) {
      conversation.setError(translate('First choose the agent on your Runtime Host that answers.'));
      return;
    }
    if (controller.state.status === 'playing' || controller.state.status === 'paused') controller.suspendForConversation();
    setTalk('live');
    setActivity((n) => n + 1);
    const s = controller.state;
    const item = controller.currentItem;
    const reading = s.total > 0 && item ? { unit: s.position + 1, total: s.total, text: item.text } : null;
    setSending(true);
    conversation.setError(null);
    try {
      const sent = await reportsApi.askReport(accountId, topicId, report.id, {
        text: question, reading, ...(view?.needs_agent ? { agent_runtime: agentDraft as unknown as Record<string, any> } : {}),
      });
      setDraft('');
      conversation.setView((current) => current ? {
        ...current,
        conversation: sent.conversation,
        messages: [...current.messages, sent.message],
        waiting_since: sent.message.created_at ?? new Date().toISOString(),
        needs_agent: false,
      } : current);
      void conversation.load();
    } catch (err: any) {
      if (err?.code === 'conversation_agent_required') {
        conversation.setView((current) => current ? { ...current, agent: null, needs_agent: true } : current);
      }
      conversation.setError(conversationErrorText(err));
    } finally {
      setSending(false);
    }
  }, [controller, conversation, agentDraft, accountId, topicId, report.id]);

  // Speak each new answer once (answers from before this visit are shown, not read).
  useEffect(() => {
    const view = conversation.view;
    if (!view) return;
    const answers = view.messages.filter((m) => m.role === 'agent');
    if (!spoken.current) { spoken.current = new Set(answers.map((m) => m.id)); return; }
    const fresh = answers.filter((m) => !spoken.current!.has(m.id));
    if (!fresh.length) return;
    for (const m of fresh) spoken.current.add(m.id);
    if (talk !== 'live') return;
    const { text, then } = splitAnswerMarker(fresh.map((m) => m.text).join('\n\n'));
    const run = ++answerRun.current;
    setAnswering(true);
    void (async () => {
      if (text && canRead) await speechPlayer.speak(text, `report-answer:${report.id}`, { summary: true });
      if (run !== answerRun.current) return;
      setAnswering(false);
      setActivity((n) => n + 1);
      if (then) closeTalk(then === 'resume' ? 'resume' : 'stop');
    })();
  }, [conversation.view, talk, canRead, closeTalk, report.id]);

  // A quiet conversation ends by itself: the place is kept, the microphone closes.
  const waiting = !!conversation.view?.waiting_since;
  useEffect(() => {
    if (talk !== 'live' || answering || sending) return;
    // An answer that never comes does not keep the microphone open for good.
    const timer = setTimeout(() => {
      setTalk('quiet');
      controller?.conversationIdle();
    }, waiting ? ANSWER_LATE_MS + CONVERSATION_IDLE_MS : CONVERSATION_IDLE_MS);
    return () => clearTimeout(timer);
  }, [talk, waiting, answering, sending, activity, controller]);

  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [waiting]);

  // ── what was heard ──
  const handOver = useCallback((route: Extract<UtteranceRoute, { kind: 'operator' }>, text: string) => {
    const operator = operators.find((op) => op.id === route.match.operator.id);
    if (!operator) return;
    if (talk !== 'closed') closeTalk('keep');
    controller?.pause();
    playEarcon('wake');
    wakeStore.wake(operator.id, text);
    navigate(sessionPath('', operator.manager_id, operator.cli, operator.session_id), { state: KEEP_FRAME });
  }, [operators, talk, closeTalk, controller, navigate]);

  const onHeard = (text: string, heardIn: 'call' | 'talk') => {
    if (!controller) return;
    setActivity((n) => n + 1);
    const route = routeUtterance(text, {
      status: heardIn === 'talk' ? 'conversation' : controller.state.status,
      reading: controller.currentItem?.text ?? '',
      operators: wake.enabled ? operators : [],
    });
    if (route.kind === 'call') {
      playEarcon('wake');
      openTalk();
      if (route.question) void ask(route.question);
    } else if (route.kind === 'command') {
      closeTalk(route.command);
    } else if (route.kind === 'question') {
      void ask(route.text);
    } else if (route.kind === 'operator') {
      handOver(route, text);
    }
  };
  const mic = useReporterMic(micMode, answering, onHeard);

  const toggleCall = () => {
    const next = !callOn;
    setCallOn(next);
    try { localStorage.setItem(CALL_KEY, next ? '1' : '0'); } catch { /* private mode */ }
    if (next && talk === 'quiet') openTalk();
  };

  const startReading = () => {
    // Inside the tap, so the chunks that follow may play without one. Only from the start: a paused clip waits in
    // the same audio element.
    if (controller?.state.status === 'idle') speechPlayer.unlock();
    void controller?.play();
  };

  if (!controller) return null;
  const active = readerActive(state);
  const s = state.status;
  const errorText = state.error === 'nothing-to-read'
    ? translate('There is nothing to read aloud in this report.')
    : state.error ? translate('Reading stopped: {0}', { 0: state.error }) : null;

  const micLabel = micStatusLabel(mic.status, micMode, callOn, callReady, micSupported);
  const showMic = micSupported && (active || talk !== 'closed');

  return (
    <div className="rp-listen" data-active={active || talk !== 'closed' ? 'true' : 'false'}>
      <div className="rp-listen-bar" role="toolbar" aria-label={translate('Read aloud')}>
        {!active ? (
          <>
            {canRead && (
              <button type="button" className="ui-btn rp-listen-start" onClick={startReading}>
                <Icon name="speaker" />{state.finished ? translate('Read again') : translate('Read aloud')}
              </button>
            )}
          </>
        ) : (
          <>
            <button type="button" className="ui-btn rp-icon-btn" onClick={() => controller.prev()} disabled={s === 'loading' || s === 'conversation' || state.position === 0}
              aria-label={translate('Previous paragraph')} title={translate('Previous paragraph')}><Icon name="prev" /></button>
            {s === 'playing' ? (
              <button type="button" className="ui-btn rp-icon-btn" onClick={() => controller.pause()} aria-label={translate('Pause')} title={translate('Pause')}><Icon name="pause" /></button>
            ) : (
              <button type="button" className="ui-btn rp-icon-btn" disabled={s === 'loading'}
                onClick={() => { if (s === 'conversation') closeTalk('resume'); else startReading(); }}
                aria-label={s === 'conversation' ? translate('Go on reading') : translate('Play')} title={s === 'conversation' ? translate('Go on reading') : translate('Play')}><Icon name="play" /></button>
            )}
            <button type="button" className="ui-btn rp-icon-btn" onClick={() => controller.next()} disabled={s === 'loading' || s === 'conversation' || state.position >= state.total - 1}
              aria-label={translate('Next paragraph')} title={translate('Next paragraph')}><Icon name="next" /></button>
            <button type="button" className="ui-btn rp-icon-btn" onClick={() => { if (talk !== 'closed') closeTalk('stop'); else controller.stop(); }}
              aria-label={translate('Stop reading')} title={translate('Stop reading')}><Icon name="stop" /></button>
            <span className="rp-listen-pos" aria-live="off">
              {s === 'loading' ? translate('Preparing…') : `${state.position + 1}/${state.total}`}
            </span>
          </>
        )}
        <span className="rp-listen-gap" />
        {showMic && (
          <button type="button" className="ui-chip rp-mic" aria-pressed={callOn} data-mic={micMode === 'off' ? 'off' : mic.status}
            onClick={toggleCall} title={micLabel} aria-label={`${translate('Reporter')} — ${micLabel}`}>
            <Icon name="mic" /><span className="rp-mic-name">{translate('Reporter')}</span><span className="rp-mic-dot" aria-hidden="true" />
          </button>
        )}
        {talk === 'closed' && (
          <button type="button" className={active ? 'ui-btn rp-icon-btn' : 'ui-btn'} onClick={openTalk}
            aria-label={translate('Ask the Reporter')} title={translate('Ask the Reporter')}>
            <Icon name="chat" />{!active && translate('Ask the Reporter')}
          </button>
        )}
      </div>
      {(mic.error || errorText) && <div className="rp-listen-note" role="status">{mic.error || errorText}</div>}
      {showMic && callOn && micMode !== 'off' && (
        <div className="rp-visually-hidden" aria-live="polite">{micLabel}</div>
      )}

      {talk !== 'closed' && (
        <section className="rp-talk" aria-label={translate('Conversation with the Reporter')}>
          <div className="rp-talk-head">
            <strong>{translate('Reporter')}</strong>
            <span className="rp-talk-agent">
              {conversation.view?.agent?.label || conversation.view?.conversation?.agent.label || ''}
            </span>
            <span className="rp-listen-gap" />
            {(s === 'conversation' || s === 'paused') && (
              <button type="button" className="ui-btn ui-btn-primary" onClick={() => closeTalk('resume')}>{translate('Go on reading')}</button>
            )}
            <button type="button" className="ui-btn" onClick={() => closeTalk('keep')}>{translate('Close')}</button>
          </div>
          <TalkLog view={conversation.view} />
          <div className="rp-talk-status" role="status">
            {talkStatus({ talk, waiting, since: conversation.view?.waiting_since ?? null, now, answering, sending, micMode, mic: mic.status, callOn, micSupported })}
          </div>
          {needsAgent && (
            <div className="rp-talk-agent-pick">
              <span className="rp-hint">{translate('The Reporter answers with an agent on your own Runtime Host — the writer belongs to the owner. Choose one once; it is remembered for this topic.')}</span>
              {accountId ? (
                <RuntimeSpecEditor value={agentDraft} onChange={(next) => { setAgentDraft(next); conversation.setError(null); }}
                  hosts={hosts} hostsLoading={hostsLoading} hostsError={hostsError} accountId={accountId} disabled={sending} />
              ) : (
                <div className="ui-callout" data-tone="warn">{translate('Choose an account first.')}</div>
              )}
            </div>
          )}
          {conversation.error && <div className="ui-callout" data-tone="fail" role="alert">{conversation.error}</div>}
          <form className="rp-talk-form" onSubmit={(e) => { e.preventDefault(); void ask(draft); }}>
            <input className="ui-input" value={draft} onChange={(e) => setDraft(e.target.value)} maxLength={4000}
              placeholder={translate('Ask about this report')} aria-label={translate('Ask about this report')} disabled={sending} />
            <button type="submit" className="ui-btn" disabled={sending || !draft.trim()}>{sending ? translate('Sending…') : translate('Ask')}</button>
          </form>
        </section>
      )}
    </div>
  );
}

/** The server's refusal in the reader's language (the codes are in docs/reports.md "대화 경로"). */
function conversationErrorText(err: any): string {
  switch (err?.code) {
    case 'conversation_agent_required': return translate('First choose the agent on your Runtime Host that answers.');
    case 'conversation_agent_not_yours': return translate('Choose an agent on one of your own Runtime Hosts.');
    case 'report_not_ready': return translate('This report is not finished yet, so there is nothing to talk about.');
    case 'agent_without_mcp': return translate('This CLI has no AWB MCP connection on its Runtime Host, so it cannot answer here. Choose a CLI that has one.');
    case undefined: case null: return err?.message || translate('Could not send the question.');
    default: return reportErrorText(err);
  }
}

function TalkLog({ view }: { view: ReportConversationView | null }) {
  useLocale();
  const end = useRef<HTMLDivElement | null>(null);
  const count = view?.messages.length ?? 0;
  useEffect(() => { end.current?.scrollIntoView({ block: 'nearest' }); }, [count]);
  if (!view) return <div className="rp-talk-log rp-hint">{translate('Loading…')}</div>;
  if (!view.messages.length) {
    return <div className="rp-talk-log rp-hint">{translate('Ask what this report means, where a number comes from, or what changed since the last one.')}</div>;
  }
  return (
    <div className="rp-talk-log">
      {view.messages.map((m) => (
        <div key={m.id} className="rp-talk-msg" data-role={m.role}>
          {m.role === 'agent' ? <Markdown text={splitAnswerMarker(m.text).text} /> : <p>{m.text}</p>}
        </div>
      ))}
      <div ref={end} />
    </div>
  );
}

function micStatusLabel(status: MicStatus, mode: 'off' | 'call' | 'talk', on: boolean, callReady: boolean, micSupported: boolean): string {
  if (!micSupported) return translate('Voice input is not available here.');
  if (!on) return translate('Microphone off — turn it on to call “Reporter” while reading.');
  if (mode === 'off') {
    return callReady
      ? translate('Microphone on — it listens while reading and while you talk with the Reporter.')
      : translate('Microphone on in the conversation. Calling “Reporter” while reading needs self-hosted speech recognition.');
  }
  switch (status) {
    case 'waiting-gesture': return translate('Tap the screen once to start the microphone.');
    case 'starting': return translate('Starting the microphone…');
    case 'hearing': return translate('Hearing you…');
    case 'checking': return translate('Checking what you said…');
    case 'error': return translate('The microphone is not working.');
    default: return mode === 'call' ? translate('Listening for “Reporter”') : translate('Listening — ask the Reporter');
  }
}

function talkStatus(input: {
  talk: Talk; waiting: boolean; since: string | null; now: number; answering: boolean; sending: boolean;
  micMode: 'off' | 'call' | 'talk'; mic: MicStatus; callOn: boolean; micSupported: boolean;
}): string {
  if (input.sending) return translate('Sending…');
  if (input.answering) return translate('The Reporter is answering.');
  if (input.waiting) {
    const late = input.since && input.now - new Date(input.since).getTime() > ANSWER_LATE_MS;
    return late ? translate('The answer is taking long. You can ask again or go on reading.') : translate('Waiting for the answer…');
  }
  if (input.talk === 'quiet') return translate('The conversation went quiet. Ask again, or go on reading.');
  if (input.micMode === 'talk' && input.mic === 'listening') return translate('Listening. Say “continue” to go on reading, or “stop” to end.');
  if (input.micSupported && !input.callOn) return translate('Type a question, or turn on the microphone to talk.');
  return translate('Type a question.');
}
