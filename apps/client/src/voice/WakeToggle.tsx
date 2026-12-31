import { useNavigate } from 'react-router-dom';
import { t as translate } from '../i18n/core';
import { useLocale } from '../i18n/react';
import { tokens } from '../tokens';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from '../contexts/ToastContext';
import type { VoiceConfigView } from '../types';
import { useVoiceOperators } from './operator';
import { speechPlayer } from './speechPlayer';
import { loadVoiceConfig, useVoiceConfig } from './useVoice';
import { useWakeState, wakeStore, type WakeSnapshot } from './wakeState';

/**
 * 지금 설정된 엔진으로 음성 지원이 할 수 있는 일. 이름 부르기는 자체 호스팅 STT 가 있어야 하지만(`wake.ready`), 작업
 * 소식을 듣고 답하는 것과 답 낭독은 클라우드 엔진으로도 된다 — 하나가 안 된다고 스위치를 잠그지 않는다.
 */
export interface VoiceAbility {
  /** 켜도 할 수 있는 일이 없으면 그 이유. */
  problem: string | null;
  /** "헤이 <이름>" 을 들을 수 있는가. */
  calls: boolean;
}

export function voiceAbility(config: VoiceConfigView | null): VoiceAbility {
  if (!config) return { problem: translate('음성 설정을 읽지 못했습니다 — 잠시 뒤 다시 눌러 주세요.'), calls: false };
  if (!config.stt.ready && !config.tts.ready) {
    return { problem: config.stt.error || config.tts.error || translate('음성 입력과 출력이 꺼져 있습니다 — 음성 설정에서 엔진을 고르세요.'), calls: false };
  }
  return { problem: null, calls: config.wake.ready };
}

/** 지금 상태를 한 줄로 — 버튼의 툴팁과, 켠 뒤의 알림. */
export function describeWake(state: WakeSnapshot, operators: readonly { id: string; name: string }[], ability: VoiceAbility, reportOperatorId?: string | null): string {
  if (state.mode === 'awake') {
    const name = operators.find((op) => op.id === state.operatorId)?.name || 'operator';
    return translate('{0} 깨어 있음 — 이름 없이 말하면 됩니다', { 0: name });
  }
  const names = operators.map((op) => translate('"헤이 {0}"', { 0: op.name })).join(', ');
  const answering = state.followUp ? operators.find((op) => op.id === state.followUp!.operatorId) : null;
  if (answering) {
    if (state.listener === 'error') return translate('음성 입력 오류: {0}', { 0: state.error || translate('마이크를 열지 못했습니다') });
    if (state.listener === 'other-tab') return translate('다른 탭에서 {0}에게 듣고 있습니다', { 0: answering.name });
    if (state.listener === 'starting') return translate('{0}의 마이크 여는 중…', { 0: answering.name });
    if (state.listener === 'waiting-gesture') return translate('화면을 한 번 누르면 알림을 보낸 operator에게 듣기 시작합니다');
    return translate('{0}에게 듣는 중 — 이름 없이 "보고해"라고 말하세요', { 0: answering.name });
  }
  const reporting = ability.calls ? operators.find((op) => op.id === reportOperatorId) : undefined;
  if (!state.enabled) {
    if (ability.problem) return ability.problem;
    if (reporting) return translate('마이크 꺼짐 — 누르면 "보고해"로 {0}의 알림 내용을 들을 수 있습니다', { 0: reporting.name });
    return `${ability.calls ? translate('음성 지원 꺼짐 — 켜면 "헤이 <이름>"을 듣고, 작업 소식과 답을 소리로 전합니다.')
      : translate('음성 지원 꺼짐 — 켜면 작업 소식과 답을 소리로 전합니다.')} ${
      translate('꺼 두면 세션 완료 소식이 오퍼레이터에게 가지 않습니다(켜 둔 다른 기기가 있으면 갑니다).')}`;
  }
  if (!ability.calls) return ability.problem || translate('음성 지원 켜짐 — 작업 소식과 답을 소리로 전합니다. 이름 부르기는 자체 음성 인식 엔진에서만 됩니다.');
  switch (state.listener) {
    case 'waiting-gesture': return translate('화면을 한 번 누르면 듣기 시작합니다(브라우저가 사용자 동작 전에는 마이크 소리를 막습니다)');
    case 'other-tab': return translate('다른 탭이 듣고 있습니다');
    case 'starting': return translate('마이크 여는 중…');
    case 'checking': return translate('들은 말이 이름인지 확인하는 중…');
    case 'error': return translate('음성 지원 오류: {0}', { 0: state.error || translate('알 수 없음') });
    case 'listening': return translate('듣는 중 — {0}{1}', { 0: names, 1: reporting ? translate(' 또는 "보고해" ({0})', { 0: reporting.name }) : '' });
    default: return state.micClaims > 0 ? translate('대화 모드가 마이크를 쓰는 동안 쉽니다') : translate('켜짐 — {0}', { 0: names });
  }
}

/**
 * 음성 지원 스위치의 상태와 누르기. 등록된 operator 가 있고 음성을 쓸 수 있는 사용자에게만 있다(아니면 null).
 *
 * 언제나 눌린다 — 켤 수 없으면 왜 그런지 말한다. 손가락으로는 툴팁을 볼 수 없어, 잠긴 버튼은 고장 난 버튼이다.
 */
function useVoiceSwitch() {
  useLocale();
  const { hasPermission } = useAuth();
  const { showToast } = useToast();
  const navigate = useNavigate();
  const operators = useVoiceOperators(hasPermission('agent_sessions.use') && hasPermission('voice.use'));
  const config = useVoiceConfig();
  const state = useWakeState();
  if (!operators.length) return null;

  const awake = state.mode === 'awake';
  const on = state.enabled || !!state.followUp || awake;
  const failed = on && !awake && state.listener === 'error';
  const press = async () => {
    if (on) {
      wakeStore.setEnabled(false);
      showToast(translate('음성 지원을 껐습니다. 세션 완료 소식도 오퍼레이터에게 가지 않습니다(켜 둔 다른 기기가 있으면 갑니다).'));
      return;
    }
    speechPlayer.unlock(); // 누르는 동작이 사용자 제스처다 — 나중에 제스처 없이 낼 소리(답 낭독)를 여기서 깨워 둔다.
    const now = config ?? await loadVoiceConfig();
    const ability = voiceAbility(now);
    if (ability.problem) {
      showToast(ability.problem, 'error', now && hasPermission('admin.access') ? { onClick: () => navigate('/admin/voice') } : {});
      return;
    }
    wakeStore.setEnabled(true);
    showToast(describeWake(wakeStore.state, operators, ability));
  };
  return {
    on, awake, failed, press,
    listener: awake ? 'awake' : on ? state.listener : 'off',
    description: describeWake(state, operators, voiceAbility(config), wakeStore.reportOperator()),
    word: awake ? translate('awake') : failed ? translate('error') : !on ? translate('off')
      : state.listener === 'starting' ? translate('starting') : state.listener === 'waiting-gesture' ? translate('tap')
        : state.followUp ? translate('listen') : translate('on'),
  };
}

/**
 * 음성 지원 켜기/끄기(맨 위 헤더 — 어느 작업 공간에서나 같은 자리). 단말마다 따로 켠다: 상시 청취는 그 단말의
 * 마이크다. 꺼져 있으면 듣지도 읽지도 않는다(알림 TTS·세션 종료 낭독 건너뜀). 사용자의 단말이 모두 꺼져 있으면
 * 서버가 세션 완료·오류를 operator 에게 보고하지도 않는다(`wakeStore.setEnabled` → `PUT /api/voice/support`).
 */
export default function WakeToggle() {
  const voice = useVoiceSwitch();
  if (!voice) return null;
  const { on, awake, failed } = voice;
  return (
    <button
      type="button"
      className="awb-hbtn awb-voice-switch awb-hide-xxs"
      role="switch"
      aria-checked={on}
      aria-label={translate('음성 지원')}
      title={voice.description}
      data-wake-listener={voice.listener}
      onClick={() => void voice.press()}
      style={awake ? { color: tokens.colors.successLight, borderColor: 'currentColor' } : failed ? { color: tokens.colors.warningLight, borderColor: 'currentColor' } : undefined}
    >
      <span aria-hidden="true" className="awb-hbtn-icon">{awake ? '●' : failed ? '!' : '👂'}</span>
      <span className="awb-voice-state">{voice.word}</span>
    </button>
  );
}

/** 헤더에 자리가 없는 아주 좁은 화면(359px 이하)에서는 같은 스위치가 계정 메뉴에 있다. */
export function WakeMenuItem() {
  const voice = useVoiceSwitch();
  if (!voice) return null;
  return (
    <button type="button" className="awb-menu-item awb-xxs-only" role="switch" aria-checked={voice.on} title={voice.description} onClick={() => void voice.press()}>
      <span aria-hidden="true">👂</span>{translate('음성 지원')}<small style={{ marginLeft: 'auto' }}>{voice.word}</small>
    </button>
  );
}
