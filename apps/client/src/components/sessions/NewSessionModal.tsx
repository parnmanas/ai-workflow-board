import { t as translate, getLocale } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import RuntimeSelectionFields, { emptyRuntimeSelection, type RuntimeSelectionValue } from '../runtime/RuntimeSelectionFields';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api';
import { tokens } from '../../tokens';
import type { AgentSessionCliSettings, AgentSessionConfigOption, AgentSessionHost, AgentSessionLiveSnapshot } from '../../types';
import { Button, Input, Modal } from '../common';
import RuntimeConnectionFields from '../runtime/RuntimeConnectionFields';
import RuntimeOptionControl from '../runtime/RuntimeOptionControl';
import WorkingDirectoryField from '../runtime/WorkingDirectoryField';
import { inheritedSessionValues, lastCwdStorageKey, sessionLaunchCwd, type NewSessionSource } from './sessionList.logic';
import { runtimeLabel } from './sessionTranscript.logic';
import { hostEffortCatalog } from '../../cli/hostEfforts';
import { peekHostModels, useHostModels, withHostModelOption } from '../../cli/hostModels';

/**
 * 새 Agent Session — Runtime Host 와 CLI 를 고르고 작업 폴더를 준다. Chat 의
 * NewChatModal(참여자 여러 명, DM/그룹)과 의도적으로 다른 모양이다. 세션은 AWB Agent 가
 * 아니라 그 장비의 CLI로 열고, 선택한 credential 또는 장비 자체 로그인으로 인증한다.
 */
export interface NewSessionModalProps {
  open: boolean;
  onClose: () => void;
  hosts: AgentSessionHost[];
  initialManagerId?: string;
  initialCli?: string;
  /** 그룹 헤더의 "+ New" 버튼에서 전달되는 cwd 프리필 값. */
  initialCwd?: string;
  /**
   * 세션 화면의 "New session" — 그 세션과 같은 Host·CLI·폴더·설정(credential, 모델, effort, 권한, Git workflow)으로
   * 채운다. 서버는 Host 기본값이 아니라 그 세션의 실행 설정에서 시작한다(`settings_from`). Host·CLI 를 바꾸면 평소처럼 연다.
   */
  source?: NewSessionSource;
  onCreated: (live: AgentSessionLiveSnapshot) => void;
}

const labelStyle: React.CSSProperties = {
  display: 'block',
  fontSize: 12,
  color: tokens.colors.textSecondary,
  marginBottom: 4,
};

function readLastCwd(managerId: string, cli: string): string {
  try {
    return window.localStorage.getItem(lastCwdStorageKey(managerId, cli)) || '';
  } catch {
    return '';
  }
}

function rememberCwd(managerId: string, cli: string, cwd: string): void {
  try {
    window.localStorage.setItem(lastCwdStorageKey(managerId, cli), cwd);
  } catch {
    /* best-effort */
  }
}

export default function NewSessionModal({ open, onClose, hosts, initialManagerId, initialCli, initialCwd, source, onCreated }: NewSessionModalProps) {
  useLocale();
  const [managerId, setManagerId] = useState('');
  const [cli, setCli] = useState('');
  const [selection, setSelection] = useState<RuntimeSelectionValue>(emptyRuntimeSelection());
  const selectionEdited = useRef(false);
  const [cwd, setCwd] = useState('');
  const [title, setTitle] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Launch options come from the host CLI modules; model/config options come from ACP.
  const [settingsLoading, setSettingsLoading] = useState(false);
  const [settings, setSettings] = useState<AgentSessionCliSettings | null>(null);
  const [credentialId, setCredentialId] = useState('');
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [settingsRefresh, setSettingsRefresh] = useState(0);
  const settingsKey = useRef('');
  const [knownOptions, setKnownOptions] = useState<AgentSessionConfigOption[]>([]);
  const [saveDefaults, setSaveDefaults] = useState(false);
  const [chosenConfig, setChosenConfig] = useState<Record<string, string | boolean>>({});
  // The copied session's login — a different pick applies to the new session only.
  const [baseCredentialId, setBaseCredentialId] = useState('');
  const fromSource = !!source && source.managerId === managerId && source.cli === cli;

  // 닫힐 때 폼을 비운다 — 다음에 열릴 때 아래 effect 가 "아직 고른 호스트가 없다" 를
  // 보고 기본값을 채우게 하려는 것이지, 열려 있는 동안 되돌리려는 것이 아니다.
  useEffect(() => {
    if (open) return;
    selectionEdited.current = false;
    setSelection(emptyRuntimeSelection());
    setManagerId('');
    setCli('');
    setCwd('');
    setTitle('');
    setSaveDefaults(false);
    setError(null);
  }, [open]);

  // 기본 호스트/CLI/cwd 는 **아직 아무것도 고르지 않았을 때만** 채운다. `hosts` 는 매니저
  // 하트비트마다(`agent_instance_update` → useAgentSessionsNav 재조회) 새 배열로 내려오므로,
  // 예전처럼 hosts 가 바뀔 때마다 초기화하면 사용자가 고르던 호스트가 30초 간격으로
  // 첫 번째 호스트로 되돌아가고 cwd·제목·DirectoryPicker 트리까지 함께 리셋됐다.
  // 모달이 호스트 목록보다 먼저 열린 경우(사이드바 "New session" 직후)에도 이 effect 가
  // 목록 도착 시 한 번만 기본값을 채운다.
  useEffect(() => {
    if (!open || managerId) return;
    const wantedManager = source?.managerId ?? initialManagerId;
    const wantedCli = source?.cli ?? initialCli;
    const host = hosts.find((h) => h.manager_id === wantedManager) ?? hosts[0] ?? null;
    if (!host) return;
    const nextCli = wantedCli && host.clis.includes(wantedCli) ? wantedCli : host.clis[0] || '';
    setManagerId(host.manager_id);
    setCli(nextCli);
    // 세션에서 연 새 세션은 그 세션의 폴더, 그룹 헤더 "+ New" 는 그 그룹의 폴더, 아니면 마지막 기억 cwd
    const sourceCwd = source && source.managerId === host.manager_id && source.cli === nextCli ? sessionLaunchCwd(source.cwd) : '';
    setCwd((prev) => prev || sourceCwd || initialCwd || (nextCli ? readLastCwd(host.manager_id, nextCli) : ''));
  }, [open, hosts, managerId, initialManagerId, initialCli, initialCwd, source]);

  // 호스트/CLI 가 정해지면 그 조합의 기억된 설정과 선택지를 불러온다.
  useEffect(() => {
    if (!open || !managerId || !cli) {
      settingsKey.current = '';
      setSettings(null);
      setCredentialId('');
      setBaseCredentialId('');
      setSettingsError(null);
      setSettingsLoading(false);
      setKnownOptions([]);
      setChosenConfig({});
      return;
    }
    let cancelled = false;
    const copied = fromSource ? source : null;
    const key = `${managerId}/${cli}/${copied?.sessionId ?? ''}`;
    const reset = settingsKey.current !== key;
    setSettingsLoading(true);
    setSettingsError(null);
    if (reset) {
      setSettings(null);
      setCredentialId('');
      setBaseCredentialId('');
      setKnownOptions([]);
      setChosenConfig({});
    }
    void (async () => {
      try {
        // Choices always come from the Host; a copied session supplies the values.
        const [settings, sessionSettings] = await Promise.all([
          api.getHostCliSettings(managerId, cli),
          copied ? api.getHostSessionSettings(managerId, cli, copied.sessionId) : Promise.resolve(null),
        ]);
        if (cancelled) return;
        settingsKey.current = key;
        setSettings(settings);
        setKnownOptions(settings.known_config_options ?? []);
        const credential = sessionSettings
          ? sessionSettings.credential_id ?? sessionSettings.credential?.id ?? ''
          : settings.credential_id ?? settings.credential?.id ?? '';
        const values = sessionSettings
          ? inheritedSessionValues(sessionSettings.default_config ?? {}, copied?.liveConfig ?? [], settings.known_config_options ?? [])
          : null;
        if (reset) {
          setCredentialId(credential);
          setBaseCredentialId(credential);
          setChosenConfig(values?.config ?? settings.default_config ?? {});
        }
        if (reset && !selectionEdited.current) {
          const model = settings.known_config_options?.find((o) => o.category === 'model');
          // The cached options lack an effort setting when their model takes none — the Host's catalog still names it.
          const effortId = settings.known_config_options?.find((o) => o.category === 'thought_level')?.config_id
            ?? hostEffortCatalog(peekHostModels(managerId), cli)?.config_id;
          setSelection((prev) => ({ ...prev,
            model: values ? values.model : model ? String(settings.default_config?.[model.config_id] || '') || null : null,
            effort: values ? values.effort : effortId ? String(settings.default_config?.[effortId] || '') || null : null,
          }));
        }
      } catch (err: any) {
        if (cancelled) return;
        setSettingsError(err?.message || translate('Failed to load CLI settings. Refresh before starting the session.'));
        settingsKey.current = '';
      } finally { if (!cancelled) setSettingsLoading(false); }
    })();
    return () => { cancelled = true; };
  }, [open, managerId, cli, settingsRefresh, fromSource, source]);

  // 모델 목록은 모든 화면이 공유하는 스토어에서 온다(src/cli/hostModels.ts) — 오래된/빈
  // 목록은 열릴 때 재열거된다. 어댑터가 보고한 목록이 있으면 스토어도 그것만 준다(세션 안과 같은 목록).
  const hostModels = useHostModels(open ? managerId : null, cli);
  // Host-declared launch choices are available even before the first ACP session.
  const modalOptions = useMemo(
    () => [
      ...(settings?.launch_options ?? []),
      ...withHostModelOption(knownOptions, hostModels.models, hostModels.labels)
        .filter((o) => o.type === 'select' && o.category === 'mode' && o.options.length > 0
          && !settings?.launch_options?.some((launch) => launch.config_id === '__permission_mode')),
    ],
    [settings, knownOptions, hostModels.models, hostModels.labels, getLocale()],
  );

  const host = useMemo(() => hosts.find((h) => h.manager_id === managerId) ?? null, [hosts, managerId, getLocale()]);
  // 하트비트 TTL 사이에 잠깐 목록에서 빠진 호스트는 선택을 유지한다(다음 하트비트에 돌아온다).
  const selectedHostMissing = !!managerId && !host;
  const credentialUnavailable = !!credentialId && !!settings
    && !settings.candidates.some((candidate) => candidate.id === credentialId);

  useEffect(() => {
    if (!host) return;
    if (!host.clis.includes(cli)) setCli(host.clis[0] || '');
  }, [host, cli]);

  useEffect(() => {
    if (managerId && cli) setCwd((prev) => prev || readLastCwd(managerId, cli));
  }, [managerId, cli]);

  const create = async () => {
    if (!managerId || !cli || creating || settingsLoading || !settings || settingsError || credentialUnavailable) return;
    const trimmed = cwd.trim();
    if (!trimmed) {
      setError(translate('A working directory on the Runtime Host is required.'));
      return;
    }
    setCreating(true);
    setError(null);
    try {
      // Per-session overrides are pinned by the server. Saving defaults is an explicit choice.
      const changed: Record<string, string | boolean | null> = Object.fromEntries(
        modalOptions
          .map((o) => [o.config_id, chosenConfig[o.config_id] || null] as const),
      );
      if (settings.launch_options?.some((o) => o.config_id === '__permission_mode')) {
        changed.__mode = null;
        for (const option of knownOptions.filter((o) => o.category === 'mode')) changed[option.config_id] = null;
      }
      const modelOption = withHostModelOption(knownOptions, hostModels.models, hostModels.labels).find((o) => o.category === 'model');
      // Effort is stored under the adapter's setting id — from the Host's catalog (the picker's source), else the cache.
      const effortId = hostEffortCatalog(hostModels.view, cli)?.config_id
        ?? knownOptions.find((o) => o.category === 'thought_level')?.config_id ?? null;
      if (selection.effort && !effortId) throw new Error(translate('이 CLI로 세션을 한 번 열면 Effort를 고를 수 있습니다.'));
      if (selection.model && !modelOption) throw new Error(translate('이 CLI의 model 설정을 아직 확인할 수 없습니다.'));
      if (modelOption && (selection.model || selectionEdited.current)) changed[modelOption.config_id] = selection.model;
      if (effortId && (selection.effort || selectionEdited.current)) changed[effortId] = selection.effort;
      // Clear remembered effort on model changes even when the new model has no reported selector.
      if (!selection.effort && selectionEdited.current) {
        for (const option of knownOptions.filter((o) => o.category === 'thought_level')) changed[option.config_id] = null;
      }
      const credentialChanged = credentialId !== (fromSource ? baseCredentialId : settings.credential_id ?? settings.credential?.id ?? '');
      // A copied session keeps a different login to itself; otherwise picking one changes the Host default as before.
      if (saveDefaults || (credentialChanged && !fromSource)) {
        await api.setHostCliSettings(managerId, cli, credentialId || null, saveDefaults ? changed : undefined);
      }
      const live = await api.openHostSession(managerId, cli, {
        cwd: trimmed, title: title.trim(), config_overrides: changed,
        ...(fromSource && source ? { settings_from: source.sessionId, ...(credentialChanged ? { credential_id: credentialId || null } : {}) } : {}),
      });
      rememberCwd(managerId, cli, trimmed);
      onCreated(live);
    } catch (err: any) {
      setError(err?.message || translate('Failed to open the session'));
    } finally {
      setCreating(false);
    }
  };

  return (
    <Modal
      isOpen={open}
      onClose={onClose}
      title={translate('New session')}
      maxWidth={520}
      footer={(
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Button variant="secondary" onClick={onClose} disabled={creating}>{translate('Cancel')}</Button>
          <Button variant="primary" onClick={() => void create()} disabled={!managerId || !cli || creating || settingsLoading || !settings || !!settingsError || credentialUnavailable} loading={creating}>
            {translate('Start session')}</Button>
        </div>
      )}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <p style={{ margin: 0, fontSize: 12.5, color: tokens.colors.textSecondary, lineHeight: 1.5 }}>
          {translate('Choose how the CLI signs in on the Runtime Host. Its session history stays on that machine, and output streams here. Choose permissions and a Git workflow before starting.')}</p>

        <RuntimeSelectionFields session idPrefix="new-session"
          value={{ ...selection, host_id: managerId, cli }}
          hosts={hosts.map((h) => ({ id: h.manager_id, name: h.name, clis: h.clis }))}
          disabled={creating}
          modelConfigId={knownOptions.find((o) => o.category === 'model')?.config_id}
          onChange={(next, source) => {
            selectionEdited.current = source !== 'host' && source !== 'cli';
            setSelection(next);
            if (next.host_id !== managerId) setCwd('');
            setManagerId(next.host_id); setCli(next.cli);
          }}
        />

        {managerId && cli && (
          <div>
            {settingsLoading && <div role="status" style={labelStyle}>{translate('Loading CLI settings…')}</div>}
            {settings && <RuntimeConnectionFields idPrefix="new-session" hostId={managerId} cli={cli} settings={settings}
              credentialId={credentialId} onCredentialChange={setCredentialId} disabled={creating || settingsLoading} />}
            {settingsError && <div role="alert" style={{ fontSize: 12, color: tokens.colors.dangerLight }}>{settingsError}</div>}
            <Button variant="ghost" size="sm" disabled={creating || settingsLoading}
              onClick={() => setSettingsRefresh((value) => value + 1)}>{translate('Refresh credentials')}</Button>
          </div>
        )}

        <WorkingDirectoryField hostId={managerId} value={cwd} onChange={setCwd} disabled={creating} />

        {modalOptions.map((option) => (
          <div key={option.config_id}>
            <label htmlFor={`new-session-config-${option.config_id}`} style={labelStyle}>
              {option.name}
            </label>
            <RuntimeOptionControl option={option} id={`new-session-config-${option.config_id}`}
              style={{ width: '100%' }} disabled={creating || settingsLoading}
              value={chosenConfig[option.config_id] ?? ''}
              defaultLabel={option.config_id === '__git_workflow' ? translate('Main / master (default)') : translate('{0} default', { 0: runtimeLabel(cli) })}
              onChange={(value) => setChosenConfig((prev) => ({ ...prev, [option.config_id]: value }))} />
            <p style={{ ...labelStyle, marginTop: 6, lineHeight: 1.5 }}>
              {option.options.find((choice) => choice.value === (chosenConfig[option.config_id] || option.current_value))?.description || option.description}
            </p>
          </div>
        ))}

        <label style={{ ...labelStyle, display: 'flex', gap: 8, alignItems: 'center' }}>
          <input type="checkbox" checked={saveDefaults} disabled={creating || settingsLoading}
            onChange={(e) => setSaveDefaults(e.target.checked)} />
          {translate('Save these options as defaults for new sessions on this host and CLI')}</label>

        <Input
          label={translate('Title (optional)')}
          value={title}
          placeholder={translate('Defaults to your first prompt')}
          onChange={(e) => setTitle(e.target.value)}
        />

        {error && <div role="alert" style={{ fontSize: 12, color: tokens.colors.dangerLight }}>{error}</div>}
      </div>
    </Modal>
  );
}
