import { t as translate } from '../i18n/core';
import { useLocale } from '../i18n/react';
import { useCallback, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api';
import { useAuth } from '../contexts/AuthContext';
import { useBoardStream, useBoardStreamEvent } from '../contexts/BoardStreamContext';
import { useNotifications } from '../contexts/NotificationContext';
import { useToast } from '../contexts/ToastContext';
import type { VoiceAnnouncementEvent } from '../types';
import { announcementPath, announcementPlayback, claimAnnouncement, isViewingTarget, shouldSpeakAnnouncement } from './announcements';
import { speechPlayer } from './speechPlayer';
import { loadVoiceConfig, useSpeechState, useVoiceConfig } from './useVoice';
import { notificationSoundClip } from './notificationSound';
import { wakeStore } from './wakeState';
import { announceOperatorsChanged, loadVoiceOperators, useVoiceOperators } from './operator';
import { sessionPath } from '../components/sessions/sessionList.logic';
import { KEEP_FRAME } from '../modes/registry';
import { hiddenInAndroidApp } from '../native/androidBridge';

const KEY_PREFIX = 'announcement:';

/**
 * Work updates play a selected cue; only operator conversation replies use TTS.
 * Reports remain in the operator's context for a later request for details.
 * Mounted once in AppLayout, with cross-tab claims, viewing suppression and a shared audio queue.
 */
export default function VoiceAnnouncer() {
  useLocale();
  const config = useVoiceConfig();
  const { prefs } = useNotifications();
  const { showToast } = useToast();
  const { currentAccountId } = useAuth();
  const navigate = useNavigate();
  const speech = useSpeechState();
  useVoiceOperators(!!config);

  // 이 브라우저의 SSE 가 끊겼다 다시 붙으면(대개 서버 재시작) operator 목록을 다시 묻는다 — 끊긴 사이에 바뀌었을 수
  // 있고, 재시작 중의 실패로 재시도가 멈췄을 수도 있다. 이 컴포넌트는 앱에 하나만 있으므로 여기서 한 번만 한다.
  // 첫 연결(false→true)은 끊김이 아니다.
  const { isConnected: streamConnected } = useBoardStream();
  const streamStateRef = useRef({ was: false, ever: false });
  useEffect(() => {
    const st = streamStateRef.current;
    const reconnected = streamConnected && !st.was && st.ever;
    st.was = streamConnected;
    if (streamConnected) st.ever = true;
    if (reconnected) announceOperatorsChanged();
  }, [streamConnected]);

  const latest = useRef({ ready: false, enabled: true, audio: true, listen: prefs.listenAfterWorkSound, sound: prefs.workSound, accountId: currentAccountId });
  latest.current = { ready: !!config?.tts.ready, enabled: prefs.voice, audio: prefs.audio, listen: prefs.listenAfterWorkSound, sound: prefs.workSound, accountId: currentAccountId };

  useEffect(() => {
    if (!prefs.voice || !prefs.audio || !prefs.listenAfterWorkSound) {
      wakeStore.closeNotificationFollowUp();
      if (wakeStore.state.source === 'notification') wakeStore.sleep();
    }
  }, [prefs.voice, prefs.audio, prefs.listenAfterWorkSound]);

  // 알림은 사용자 제스처 없이 나온다 — 앱에서 처음 누르는 순간 재생 요소를 깨워 둔다
  // (iOS 는 제스처 안에서 한 번 재생된 요소만 나중에 소리를 낸다).
  useEffect(() => {
    const unlock = () => speechPlayer.unlock();
    document.addEventListener('pointerdown', unlock, { once: true });
    document.addEventListener('keydown', unlock, { once: true });
    return () => {
      document.removeEventListener('pointerdown', unlock);
      document.removeEventListener('keydown', unlock);
    };
  }, []);

  useBoardStreamEvent('voice_announcement', useCallback((data: VoiceAnnouncementEvent) => {
    // Android 앱 안에서 화면이 숨어 있으면 앱의 상시 음성이 읽고 알린다(같은 소식을 두 번 듣지 않게).
    if (hiddenInAndroidApp()) return;
    const { ready, enabled, audio, sound, accountId } = latest.current;
    const playback = announcementPlayback(data?.kind || '');
    // 음성 지원이 꺼져 있으면 operator 의 내용을 읽지 않는다 — TTS가 준비됐어도
    // 대화 답(speech)은 건너뛴다. 토스트·알림음(cue)은 알림 설정대로 그대로 둔다.
    if (!data?.id || !data.text || !enabled || (playback === 'speech' && (!ready || !wakeStore.state.enabled))) return;
    const visible = document.visibilityState === 'visible';
    void (async () => {
      // Claim viewed updates too, so another tab cannot announce them.
      const viewing = isViewingTarget(data.target, visible);
      // All tabs retain the report address; only one claims and plays the cue.
      if (playback === 'cue' && data.operator && shouldSpeakAnnouncement(viewing, !!data.needs_decision)) wakeStore.rememberReportOperator(data.operator.id);
      if (!(await claimAnnouncement(data.id, visible)) || !shouldSpeakAnnouncement(viewing, !!data.needs_decision)) return;
      const path = announcementPath(data.target, accountId);
      // operator 가 쓴 글이면(작업 보고 요약 · operator 의 답) 누가 말하는지 붙인다.
      const text = data.operator ? `🎙 ${data.operator.name}: ${data.text}` : data.text;
      showToast(text, 'info', {
        durationMs: data.needs_decision ? 20000 : data.operator ? 12000 : 8000,
        ...(path ? { onClick: () => navigate(path) } : {}),
      });
      const key = `${KEY_PREFIX}${data.id}`;
      if (playback === 'speech') {
        speechPlayer.enqueueClip(() => api.getVoiceAnnouncementAudio(data.id), key);
      } else if (audio) {
        speechPlayer.enqueueClip(async () => notificationSoundClip(sound), key);
        // 음성 지원이 꺼져 있으면 받지 않는다 — 토스트+알림음까지만 내고 operator 세션으로
        // 끌고 가지 않는다(이 단말의 선택이라 서버가 아닌 화면이 막는다).
        if (!data.operator || !latest.current.listen || !wakeStore.state.enabled) return;
        const operatorId = data.operator.id;
        const [operators, voiceConfig] = await Promise.all([loadVoiceOperators(), loadVoiceConfig()]);
        let operator = operators.find((op) => op.id === operatorId);
        if (!operator) {
          announceOperatorsChanged();
          operator = (await loadVoiceOperators()).find((op) => op.id === operatorId);
        }
        const now = latest.current;
        if (!now.enabled || !now.audio || !now.listen) return;
        if (!operator || !now.accountId || !voiceConfig?.stt.ready) {
          showToast(translate('오퍼레이터의 마이크를 켜지 못했습니다 — 오퍼레이터 등록과 음성 입력 설정을 확인해 주세요.'), 'error');
          return;
        }
        // Open the actual composer before the user speaks. Cue playback can be blocked;
        // microphone startup must not depend on an audio completion callback.
        wakeStore.wake(operator.id, null, 'notification');
        navigate(sessionPath(``, operator.manager_id, operator.cli, operator.session_id), { state: KEEP_FRAME });
      }
    })();
  }, [navigate, showToast]));

  // 알림 소리를 못 냈으면(자동 재생 차단 · 엔진 오류) 한 번 알려 준다 — 조용히 삼키지 않는다.
  const shownErrorRef = useRef<string | null>(null);
  useEffect(() => {
    const err = speech.key?.startsWith(KEY_PREFIX) ? speech.error : null;
    if (err && err !== shownErrorRef.current) showToast(translate('음성 알림을 재생하지 못했습니다: {0}', { 0: err }), 'error');
    shownErrorRef.current = err;
  }, [speech.error, speech.key, showToast]);

  return null;
}
