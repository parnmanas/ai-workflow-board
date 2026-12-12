import { t as translate } from '../i18n/core';
import { useLocale } from '../i18n/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { Button, Input, Modal, Select, Textarea } from '../components/common';
import { tokens } from '../tokens';
import type { OperatorGuidance, VoiceOperator } from '../types';
import { startHandsFree, type HandsFreeSession } from './handsFree';
import { PROJECT_CHECK_DEFAULT_HOURS, announceOperatorsChanged, parseAliasInput, projectCheckIntervalOptions } from './operator';
import { voiceRecordingSupported } from './recorder';
import { heardName, matchWake, withVocative } from './wake.logic';
import { wakeStore } from './wakeState';

/** 불러 보기 — 말을 기다리는 최대 시간. */
const TEST_LISTEN_MS = 8_000;

type TestState =
  | { phase: 'idle' }
  | { phase: 'listening' }
  | { phase: 'checking' }
  | { phase: 'done'; text: string; matched: boolean; heard: string }
  | { phase: 'error'; message: string };

export interface OperatorDialogSession {
  manager_id: string;
  cli: string;
  session_id: string;
  cwd: string;
  title: string;
}

/**
 * operator 등록·수정(docs/voice-operator.md "Operator"). 이름은 부르는 말이라, 저장하기 전에 **불러 보게**
 * 한다: "헤이 <이름>" 을 실제 엔진으로 받아 적어 보고, 엔진이 이름을 다르게 적으면(`Jarvis` → `자비스`)
 * 그 철자를 별칭으로 더한다. 키워드 모델 학습 대신 이 한 번의 확인이 인식률을 정한다.
 *
 * 등록된 operator 를 고칠 때는 그 계정의 **운영 지침**도 여기서 고친다(docs/voice-operator.md "지침"). 지침의 원본은
 * 서버에 있고 AWB 가 세션을 띄울 때마다 넣으므로 "지침 다시 보내기" 는 없다 — 고치면 다음 턴에 새 판이 간다.
 */
export default function OperatorDialog({ open, onClose, operator, session, onSaved, onRemoved }: {
  open: boolean;
  onClose: () => void;
  /** 고칠 operator — 없으면 `session` 을 새로 등록한다. */
  operator?: VoiceOperator | null;
  session?: OperatorDialogSession | null;
  /** 저장 뒤. `sendBrief` 는 새 등록에서 "등록을 지금 알리기" 를 골랐는가. */
  onSaved?: (saved: VoiceOperator, opts: { sendBrief: boolean; created: boolean }) => void;
  /** 등록을 푼 뒤 — 세션은 그 장비에 그대로 남는다. */
  onRemoved?: () => void;
}) {
  useLocale();
  const [name, setName] = useState('');
  const [aliases, setAliases] = useState('');
  const [sendBrief, setSendBrief] = useState(true);
  const [sessionChecker, setSessionChecker] = useState(false);
  const [projectChecker, setProjectChecker] = useState(false);
  const [projectCheckHours, setProjectCheckHours] = useState(PROJECT_CHECK_DEFAULT_HOURS);
  const [saving, setSaving] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [test, setTest] = useState<TestState>({ phase: 'idle' });
  /** 이 operator 계정의 운영 지침 — 서버가 준 것(`guidance`)과 고치는 중인 글(`guidanceText`). */
  const [guidance, setGuidance] = useState<OperatorGuidance | null>(null);
  const [guidanceText, setGuidanceText] = useState('');
  const [guidanceError, setGuidanceError] = useState<string | null>(null);
  const testSessionRef = useRef<HandsFreeSession | null>(null);
  const releaseMicRef = useRef<(() => void) | null>(null);
  const testTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!open) return;
    setName(operator?.name ?? '');
    setAliases((operator?.aliases ?? []).join(', '));
    setSendBrief(true);
    setSessionChecker(!!operator?.session_checker);
    setProjectChecker(!!operator?.project_checker);
    setProjectCheckHours(operator?.project_check_interval_hours || PROJECT_CHECK_DEFAULT_HOURS);
    setConfirmRemove(false);
    setError(null);
    setTest({ phase: 'idle' });
  }, [open, operator]);

  const guidanceAccountId = operator?.account_id || '';
  useEffect(() => {
    setGuidance(null);
    setGuidanceText('');
    setGuidanceError(null);
    if (!open || !guidanceAccountId) return;
    let alive = true;
    api.getOperatorGuidance(guidanceAccountId)
      .then((view) => { if (alive) { setGuidance(view); setGuidanceText(view.guidance); } })
      .catch((err: any) => { if (alive) setGuidanceError(err?.message || translate('Could not load the operating guidance')); });
    return () => { alive = false; };
  }, [open, guidanceAccountId]);

  const stopTest = useCallback(() => {
    if (testTimerRef.current) clearTimeout(testTimerRef.current);
    testTimerRef.current = null;
    const s = testSessionRef.current;
    testSessionRef.current = null;
    void s?.destroy();
    releaseMicRef.current?.();
    releaseMicRef.current = null;
  }, []);

  useEffect(() => { if (!open) stopTest(); }, [open, stopTest]);
  useEffect(() => stopTest, [stopTest]);

  const draft = { id: operator?.id ?? 'draft', name: name.trim(), aliases: parseAliasInput(aliases) };
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const runTest = useCallback(async () => {
    stopTest();
    setTest({ phase: 'listening' });
    // 불러 보는 동안 상시 청취를 쉬게 한다 — 이미 등록된 이름이면 그쪽이 깨어나 화면을 옮긴다.
    releaseMicRef.current = wakeStore.claimMic();
    try {
      const s = await startHandsFree({
        onUtterance: (wav) => {
          stopTest();
          setTest({ phase: 'checking' });
          api.transcribeVoice(wav)
            .then((t) => {
              const text = (t.text || '').trim();
              setTest({ phase: 'done', text, heard: heardName(text), matched: !!matchWake(text, [draftRef.current]) });
            })
            .catch((err: any) => setTest({ phase: 'error', message: err?.message || translate('받아 적지 못했습니다') }));
        },
      });
      testSessionRef.current = s;
      testTimerRef.current = setTimeout(() => {
        stopTest();
        setTest({ phase: 'error', message: translate('아무 말도 듣지 못했습니다 — 다시 눌러 "헤이 이름" 하고 불러 보세요.') });
      }, TEST_LISTEN_MS);
    } catch (err: any) {
      stopTest();
      setTest({ phase: 'error', message: err?.name === 'NotAllowedError' ? translate('마이크 권한이 없습니다.') : (err?.message || translate('마이크를 열지 못했습니다')) });
    }
  }, [stopTest]);

  const addHeardAsAlias = (heard: string) => {
    const list = parseAliasInput(aliases);
    if (!list.includes(heard)) setAliases([...list, heard].join(', '));
    setTest((t) => (t.phase === 'done' ? { ...t, matched: true } : t));
  };

  const save = async () => {
    if (!draft.name) { setError(translate('이름을 정해 주세요 — 부르는 말입니다.')); return; }
    setSaving(true);
    setError(null);
    try {
      const roles = { session_checker: sessionChecker, project_checker: projectChecker, project_check_interval_hours: projectCheckHours };
      const saved = operator
        ? (await api.updateVoiceOperator(operator.id, { name: draft.name, aliases: draft.aliases, ...roles })).operator
        : session
          ? (await api.createVoiceOperator({ ...session, name: draft.name, aliases: draft.aliases, ...roles })).operator
          : null;
      if (!saved) return;
      announceOperatorsChanged();
      // 운영 지침은 계정의 것이라 operator 저장과 따로 간다 — 고쳤을 때만 보낸다.
      if (guidance && guidanceText !== guidance.guidance) {
        const view = await api.saveOperatorGuidance({ account_id: guidance.account_id, guidance: guidanceText });
        setGuidance(view);
        setGuidanceText(view.guidance);
      }
      onSaved?.(saved, { sendBrief: !operator && sendBrief, created: !operator });
      onClose();
    } catch (err: any) {
      setError(err?.message || translate('저장하지 못했습니다'));
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!operator) return;
    if (!confirmRemove) { setConfirmRemove(true); return; }
    setSaving(true);
    try {
      await api.deleteVoiceOperator(operator.id);
      announceOperatorsChanged();
      onRemoved?.();
      onClose();
    } catch (err: any) {
      setError(err?.message || translate('해제하지 못했습니다'));
    } finally {
      setSaving(false);
    }
  };

  const testLabel = test.phase === 'listening' ? translate('듣는 중… "헤이 이름" 하고 불러 보세요')
    : test.phase === 'checking' ? translate('받아 적는 중…')
      : translate('🎙 불러 보기');

  return (
    <Modal
      isOpen={open}
      onClose={onClose}
      title={operator ? translate('Operator — {0}', { 0: operator.name }) : translate('이 세션을 Operator 로 등록')}
      maxWidth={520}
      footer={(
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
          {operator && (
            <Button variant={confirmRemove ? 'danger' : 'ghost'} size="sm" onClick={() => void remove()} disabled={saving} style={{ marginRight: 'auto' }}>
              {confirmRemove ? translate('정말 해제') : translate('해제')}
            </Button>
          )}
          <Button variant="secondary" size="sm" onClick={onClose}>{translate('취소')}</Button>
          <Button variant="primary" size="sm" onClick={() => void save()} loading={saving} disabled={!draft.name}>
            {operator ? translate('저장') : sendBrief ? translate('Register and notify') : translate('등록')}
          </Button>
        </div>
      )}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14, fontSize: 13, color: tokens.colors.textSecondary }}>
        <div>
          {translate('이름을 부르면 깨어납니다 —')} <b>{translate('"헤이')} {draft.name || translate('이름')}"</b>, <b>"{withVocative(draft.name || translate('이름'))}"</b>{translate('. 깨어난 뒤에는 이름 없이 이어서 말하면 되고, 대화를 마치는 말을 하면 operator 가 알아듣고 다시 잠듭니다.')}</div>
        <Input label={translate('이름')} aria-label={translate('Operator name')} value={name} maxLength={32} placeholder={translate('예: 자비스')} onChange={(e) => setName(e.target.value)} autoFocus />
        <Input
          label={translate('별칭 (쉼표로 구분)')}
          aria-label={translate('Operator aliases')}
          value={aliases}
          placeholder={translate('음성 인식이 이름을 다르게 적을 때 — 예: Jarvis, 쟈비스')}
          onChange={(e) => setAliases(e.target.value)}
        />
        {voiceRecordingSupported() && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Button variant="secondary" size="sm" onClick={() => void runTest()} disabled={!draft.name || test.phase === 'listening' || test.phase === 'checking'}>
                {testLabel}
              </Button>
              <span style={{ fontSize: 11.5, color: tokens.colors.textMuted }}>{translate('엔진이 이름을 어떻게 적는지 확인합니다')}</span>
            </div>
            {test.phase === 'done' && (
              <div role="status" style={{ fontSize: 12, padding: '6px 10px', borderRadius: tokens.radii.md, border: `1px solid ${tokens.colors.border}` }}>
                {translate('들은 말:')} <i>{test.text || translate('(없음)')}</i>
                <div style={{ marginTop: 4, color: test.matched ? tokens.colors.successLight : tokens.colors.warningLight }}>
                  {test.matched ? translate('✓ 이 이름으로 깨어납니다.') : translate('이 말로는 깨어나지 않습니다.')}
                  {!test.matched && test.heard && (
                    <Button variant="ghost" size="sm" onClick={() => addHeardAsAlias(test.heard)} style={{ marginLeft: 6 }}>
                      "{test.heard}{translate('" 를 별칭으로 추가')}</Button>
                  )}
                </div>
              </div>
            )}
            {test.phase === 'error' && <div role="status" style={{ fontSize: 12, color: tokens.colors.warningLight }}>{test.message}</div>}
          </div>
        )}
        <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, cursor: 'pointer' }}>
          <input type="checkbox" aria-label={translate('Session check operator')} checked={sessionChecker} onChange={(e) => setSessionChecker(e.target.checked)} style={{ marginTop: 3 }} />
          <span>
            <b>{translate('세션 점검 전담')}</b>{' — '}{translate('매 정시와 Agent Manager가 다시 시작할 때 이 operator가 계정의 모든 호스트 세션을 점검하고 멈춘 작업을 이어서 진행시킵니다. 계정마다 한 명이며, 다른 operator에게는 점검 메시지가 가지 않습니다. 작업 보고는 다른 operator가 받습니다.')}</span>
        </label>
        <div data-operator-project-check style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, cursor: 'pointer' }}>
            <input type="checkbox" aria-label={translate('Project check operator')} checked={projectChecker} onChange={(e) => setProjectChecker(e.target.checked)} style={{ marginTop: 3 }} />
            <span>
              <b>{translate('Project checker')}</b>{' — '}{translate('On the chosen interval AWB collects what is left unfinished in the git repositories on every host of the account (uncommitted or unpushed work, stashes, leftover worktrees) and reports it to this operator, who tells you. Repositories a session is working in right now are left out, and nothing is reported when nothing is left. One per account.')}</span>
          </label>
          {projectChecker && (
            // 체크박스 글과 왼쪽을 맞춘다(체크박스 13px + 간격 8px).
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, paddingLeft: 21 }}>
              <span style={{ fontSize: 12.5, color: tokens.colors.textSecondary, whiteSpace: 'nowrap' }}>{translate('Check interval')}</span>
              <div style={{ width: 170, maxWidth: '100%' }}>
                <Select
                  aria-label={translate('Project check interval')}
                  value={String(projectCheckHours)}
                  options={projectCheckIntervalOptions(projectCheckHours)}
                  onChange={(e) => setProjectCheckHours(Number(e.target.value) || PROJECT_CHECK_DEFAULT_HOURS)}
                />
              </div>
            </div>
          )}
        </div>
        {!operator && (
          <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, cursor: 'pointer' }}>
            <input type="checkbox" aria-label={translate('Notify the session now')} checked={sendBrief} onChange={(e) => setSendBrief(e.target.checked)} style={{ marginTop: 3 }} />
            <span>
              {translate('Tell the session now that it is an operator, so it reads its instructions and answers that it is ready. AWB adds the operator instructions itself every time the session starts, and sends them again when they change. After registering, edit the operating guidance in this dialog.')}</span>
          </label>
        )}
        {operator && guidanceAccountId && (
          <div data-operator-guidance style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <Textarea
              label={guidance?.is_default && guidanceText === guidance.guidance ? translate('Operating guidance (default)') : translate('Operating guidance')}
              aria-label={translate('Operating guidance')}
              value={guidanceText}
              rows={10}
              maxLength={guidance?.max_chars}
              disabled={!guidance || saving}
              onChange={(e) => setGuidanceText(e.target.value)}
            />
            <div style={{ fontSize: 11.5, color: tokens.colors.textMuted, lineHeight: 1.5 }}>
              {translate('Every operator in this account follows this, after the fixed operator instructions. When you save a change, each operator receives the new instructions at the start of its next turn.')}
              {guidance && (
                <>
                  {' '}
                  {translate('Model placeholders are filled from Admin Settings (operator.model_tier.*): {0}.', {
                    0: (['top', 'high', 'standard', 'light'] as const).map((tier) => `{{model.${tier}}} = ${guidance.model_tiers[tier]}`).join(', '),
                  })}
                </>
              )}
            </div>
            {guidance && guidanceText !== guidance.default_guidance && (
              <div>
                <Button variant="ghost" size="sm" onClick={() => setGuidanceText(guidance.default_guidance)} disabled={saving}>
                  {translate('Restore the default guidance')}</Button>
              </div>
            )}
            {guidanceError && <div role="status" style={{ fontSize: 12, color: tokens.colors.warningLight }}>{guidanceError}</div>}
          </div>
        )}
        {error && <div role="alert" style={{ color: tokens.colors.dangerLight, fontSize: 12 }}>{error}</div>}
      </div>
    </Modal>
  );
}
