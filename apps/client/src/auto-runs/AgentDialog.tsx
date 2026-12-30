import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { cliCredentialPrefix, cliDescriptor, useCliCatalog } from '../cli/catalog';
import { Button, Input, Modal, Select } from '../components/common';
import RuntimeSelectionFields, { emptyRuntimeSelection, type RuntimeSelectionValue } from '../components/runtime/RuntimeSelectionFields';
import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import { useRuntimeHosts } from '../runtime/useRuntimeHosts';
import type { AgentSessionCliSettings } from '../types';
import { autoRunsApi } from './api';
import { errorText } from './autoRuns.logic';
import type { AutoAgent, AutoAgentInput } from './types';

/** 서버의 `AUTO_MAX_CONCURRENT_LIMIT` 와 같다. */
const MAX_AT_ONCE = 8;

const runtimeOf = (agent: AutoAgent | null): RuntimeSelectionValue => (agent
  ? { ...emptyRuntimeSelection(), host_id: agent.host_id, cli: agent.cli, model: agent.model || null, effort: agent.effort || null }
  : emptyRuntimeSelection());

/** 자동 실행을 맡을 에이전트 하나를 만들거나 고친다. 사람이 없는 동안 일하므로 묻지 않고 일할 수 있는 CLI 만 고르게 한다. */
export default function AgentDialog({ agent, onClose, onSaved, onDelete }: {
  /** null = 새 에이전트. */
  agent: AutoAgent | null;
  onClose(): void;
  onSaved(saved: AutoAgent): void;
  onDelete(agent: AutoAgent): void;
}) {
  useLocale();
  const catalog = useCliCatalog();
  const { hosts, loading, error: hostsError } = useRuntimeHosts();
  const [name, setName] = useState(agent?.name ?? '');
  const [runtime, setRuntime] = useState(() => runtimeOf(agent));
  const [credential, setCredential] = useState(agent?.credential_id ?? '');
  const [atOnce, setAtOnce] = useState(String(agent?.max_concurrent ?? 1));
  const [logins, setLogins] = useState<{ key: string; settings: AgentSessionCliSettings } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const usable = useMemo(() => {
    const unattended = catalog.filter((cli) => cli.sessions.unattended_modes.length).map((cli) => cli.id);
    return hosts.map((host) => ({ ...host, clis: (host.clis ?? unattended).filter((cli) => unattended.includes(cli)) }))
      .filter((host) => host.clis.length || host.id === agent?.host_id);
  }, [hosts, catalog, agent?.host_id]);

  const key = runtime.host_id && runtime.cli ? `${runtime.host_id}:${runtime.cli}` : '';
  useEffect(() => {
    if (!key) return;
    let stale = false;
    api.getHostCliSettings(runtime.host_id, runtime.cli)
      .then((settings) => { if (!stale) setLogins({ key, settings }); })
      .catch(() => { if (!stale) setLogins(null); });
    return () => { stale = true; };
  }, [key, runtime.host_id, runtime.cli]);

  const settings = logins?.key === key ? logins.settings : null;
  const prefix = cliCredentialPrefix(runtime.cli);
  const candidates = (settings?.candidates ?? []).filter((item) => prefix && item.provider.startsWith(prefix));
  const listed = !credential || candidates.some((item) => item.id === credential);
  const count = Number(atOnce);
  const countOk = Number.isInteger(count) && count >= 1 && count <= MAX_AT_ONCE;

  const changeRuntime = (next: RuntimeSelectionValue) => {
    // 로그인은 CLI 마다 다르다 — 다른 CLI 로 옮기면 고른 것이 맞지 않는다.
    if (next.cli !== runtime.cli) setCredential('');
    setRuntime(next);
  };

  const save = async () => {
    if (saving || !key || !countOk) return;
    const wanted: Required<Omit<AutoAgentInput, 'enabled'>> = {
      name: name.trim(), host_id: runtime.host_id, cli: runtime.cli, model: runtime.model ?? '', effort: runtime.effort ?? '', credential, max_concurrent: count,
    };
    setSaving(true);
    setError('');
    try {
      if (!agent) return onSaved(await autoRunsApi.createAgent(wanted));
      const had: typeof wanted = { ...agent, credential: agent.credential_id ?? '' };
      const changed = Object.fromEntries(Object.entries(wanted).filter(([field, value]) => value !== had[field as keyof typeof had]));
      // 이름을 비우면 예전 이름을 그대로 둔다.
      if (!wanted.name) delete changed.name;
      onSaved(Object.keys(changed).length ? await autoRunsApi.updateAgent(agent.id, changed) : agent);
    } catch (err) {
      setError(errorText(err));
      setSaving(false);
    }
  };

  const loginHelp = settings?.credential && !credential ? t('As set on the host ({0})', { 0: settings.credential.name }) : t('As set on the host');
  return (
    <Modal isOpen onClose={() => { if (!saving) onClose(); }} title={agent ? t('Edit agent') : t('Add agent')} maxWidth={520} scrollBody
      footer={<>
        {agent && <span className="ar-dialog-delete"><Button variant="danger" disabled={saving} onClick={() => onDelete(agent)}>{t('Delete')}</Button></span>}
        <Button variant="secondary" disabled={saving} onClick={onClose}>{t('Cancel')}</Button>
        <Button variant="primary" disabled={saving || !key || !countOk} onClick={() => void save()}>{saving ? t('Saving…') : agent ? t('Save') : t('Add')}</Button>
      </>}>
      <div className="ar-form">
        {hostsError && <div role="alert" className="ui-callout" data-tone="fail">{hostsError}</div>}
        {!loading && !usable.length && <div className="ui-callout" data-tone="warn">{t('No connected host has a CLI that can work without asking (Claude or Codex).')}</div>}
        <RuntimeSelectionFields value={runtime} onChange={changeRuntime} hosts={usable} disabled={saving} showTemplates={!agent} session />
        {key && prefix && (
          <Select label={t('Login')} aria-label={t('Login')} value={credential} disabled={saving} onChange={(event) => setCredential(event.target.value)} options={[
            { value: '', label: loginHelp },
            ...(listed ? [] : [{ value: credential, label: agent?.credential_name ?? t('A login that no longer exists') }]),
            ...candidates.map((item) => ({ value: item.id, label: item.name })),
          ]} />
        )}
        <Input label={t('Projects at once')} aria-label={t('Projects at once')} type="number" inputMode="numeric" min={1} max={MAX_AT_ONCE} step={1} value={atOnce} disabled={saving}
          error={countOk ? undefined : t('Enter a whole number from {0} to {1}.', { 0: 1, 1: MAX_AT_ONCE })} onChange={(event) => setAtOnce(event.target.value)} />
        <Input label={t('Name')} aria-label={t('Name')} value={name} maxLength={80} disabled={saving} onChange={(event) => setName(event.target.value)}
          placeholder={key ? `${cliDescriptor(runtime.cli)?.label ?? runtime.cli} · ${usable.find((host) => host.id === runtime.host_id)?.name ?? ''}` : ''} />
        {error && <div role="alert" className="ui-callout" data-tone="fail">{error}</div>}
      </div>
    </Modal>
  );
}
