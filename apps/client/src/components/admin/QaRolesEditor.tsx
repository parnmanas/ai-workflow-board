import { t as translate } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import React from 'react';
import { tokens } from '../../tokens';
import { Button, Input, Select } from '../common';
import DeclareRuntimeSection from '../runtime/DeclareRuntimeSection';
import { useRuntimeHosts } from '../../runtime/useRuntimeHosts';
import { specSummary } from '../../runtime/runtimeSpec';
import { projectSelectOptions } from './onFailureTicket.logic';
import { emptyRoleForm, type QaRoleForm } from './qaRoles.logic';
import type { BuildMode, CheckoutMode } from '../../types';

interface QaRolesEditorProps {
  accountId: string;
  forms: QaRoleForm[];
  projects: ReadonlyArray<{ id: string; name: string }>;
  onChange(forms: QaRoleForm[]): void;
}

/**
 * Roles of a coordinated QA scenario (docs/qa-multi-role.md): one card per part
 * of the system under test — its key (used by steps and {{role.output}}), the
 * project it tests, the runtime that tests it (its own Runtime Host), its driver
 * and checkout. Steps are edited in the scenario's steps JSON; QaRoleLanes
 * previews how they spread over these roles.
 */
export default function QaRolesEditor({ accountId, forms, projects, onChange }: QaRolesEditorProps) {
  useLocale();
  const { hosts } = useRuntimeHosts(true, accountId);
  const hostName = (id: string) => hosts.find((h) => h.id === id)?.name;
  const patch = (uid: string, change: Partial<QaRoleForm>) => onChange(forms.map((f) => (f.uid === uid ? { ...f, ...change } : f)));
  const move = (uid: string, delta: number) => {
    const i = forms.findIndex((f) => f.uid === uid);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= forms.length) return;
    const next = [...forms];
    [next[i], next[j]] = [next[j], next[i]];
    onChange(next);
  };
  const fieldLabel: React.CSSProperties = { fontSize: 12, fontWeight: 600, color: tokens.colors.textSecondary, marginBottom: 4, display: 'block' };
  const textarea: React.CSSProperties = {
    width: '100%', minHeight: 60, fontFamily: 'monospace', fontSize: 12, padding: 8,
    background: tokens.colors.surface, color: tokens.colors.textPrimary,
    border: `1px solid ${tokens.colors.border}`, borderRadius: tokens.radii.sm, resize: 'vertical',
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {forms.map((form, i) => (
        <div key={form.uid} data-testid="qa-role-card" style={{ border: `1px solid ${tokens.colors.border}`, borderRadius: tokens.radii.md, padding: 12, background: tokens.colors.surfaceCard }}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }}>
            <div style={{ width: 140 }}>
              <Input label={translate('Role key')} value={form.key} placeholder="api"
                onChange={(e) => patch(form.uid, { key: (e.target as HTMLInputElement).value.trim().toLowerCase() })} />
            </div>
            <div style={{ flex: 1, minWidth: 160 }}>
              <Input label={translate('Display name')} value={form.label} placeholder={translate('e.g. API server')}
                onChange={(e) => patch(form.uid, { label: (e.target as HTMLInputElement).value })} />
            </div>
            <div style={{ display: 'flex', gap: 4 }}>
              <Button variant="ghost" size="sm" onClick={() => move(form.uid, -1)} disabled={i === 0} title={translate('Move up')}>↑</Button>
              <Button variant="ghost" size="sm" onClick={() => move(form.uid, 1)} disabled={i === forms.length - 1} title={translate('Move down')}>↓</Button>
              <Button variant="danger" size="sm" onClick={() => onChange(forms.filter((f) => f.uid !== form.uid))}>{translate('Remove')}</Button>
            </div>
          </div>

          <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
            <div style={{ flex: 1, minWidth: 180 }}>
              <Select aria-label={translate('Project under test')} label={translate('Project under test')} value={form.projectId}
                options={projectSelectOptions(projects, form.projectId, translate('No repository'))}
                onChange={(e) => patch(form.uid, { projectId: e.target.value })} />
            </div>
            <div style={{ flex: 1, minWidth: 160 }}>
              <Input label={translate('QA driver')} value={form.qaDriver} placeholder="http-api / browser / game-client / android"
                onChange={(e) => patch(form.uid, { qaDriver: (e.target as HTMLInputElement).value })} />
            </div>
          </div>

          <div style={{ marginTop: 8 }}>
            <div style={{ fontSize: 12, color: tokens.colors.textSecondary, marginBottom: 4 }}>
              {form.runtime
                ? translate('Runs on: {runtime}', { runtime: specSummary(form.runtime, hostName(form.runtime.manager_agent_id)) })
                : <span style={{ color: tokens.colors.danger }}>{translate('No runtime yet — choose the host, CLI and folder that test this role.')}</span>}
            </div>
            <DeclareRuntimeSection accountId={accountId} initialValue={form.runtime} onResolved={(spec) => patch(form.uid, { runtime: spec })} />
          </div>

          <details style={{ marginTop: 8 }}>
            <summary style={{ fontSize: 12, color: tokens.colors.textSecondary, cursor: 'pointer' }}>{translate('Checkout, environment and instructions')}</summary>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 }}>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <div style={{ flex: 1, minWidth: 150 }}>
                  <Input label={translate('Branch (empty = project default)')} value={form.branch}
                    onChange={(e) => patch(form.uid, { branch: (e.target as HTMLInputElement).value })} />
                </div>
                <div style={{ flex: 1, minWidth: 150 }}>
                  <Select label={translate('Checkout')} value={form.checkoutMode}
                    options={[{ value: 'reuse', label: translate('reuse (fetch + fast-forward)') }, { value: 'fresh', label: translate('fresh (wipe + clone)') }]}
                    onChange={(e) => patch(form.uid, { checkoutMode: e.target.value as CheckoutMode })} />
                </div>
                <div style={{ flex: 1, minWidth: 150 }}>
                  <Select label={translate('Build')} value={form.buildMode}
                    options={[
                      { value: 'cold_then_warm', label: translate('cold, then warm') },
                      { value: 'always_cold', label: translate('always cold') },
                      { value: 'always_warm', label: translate('always warm') },
                    ]}
                    onChange={(e) => patch(form.uid, { buildMode: e.target.value as BuildMode })} />
                </div>
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <div style={{ flex: 1, minWidth: 150 }}>
                  <Input label={translate('Deployment environment')} value={form.environment} placeholder="staging"
                    onChange={(e) => patch(form.uid, { environment: (e.target as HTMLInputElement).value })} />
                </div>
                <div style={{ flex: 1, minWidth: 150 }}>
                  <Input label={translate('Build target')} value={form.buildTarget} placeholder="android/release"
                    onChange={(e) => patch(form.uid, { buildTarget: (e.target as HTMLInputElement).value })} />
                </div>
                <div style={{ flex: 1, minWidth: 150 }}>
                  <Input label={translate('Working folder')} value={form.workspaceFolder} placeholder={translate('default: .awb/qa/<scenario>-<role>')}
                    onChange={(e) => patch(form.uid, { workspaceFolder: (e.target as HTMLInputElement).value })} />
                </div>
              </div>
              <div style={{ fontSize: 11, color: tokens.colors.textMuted }}>
                {translate('With an environment, the run records the commit live there and gives other roles its deployed address.')}
              </div>
              <div>
                <label style={fieldLabel}>{translate('Instructions for this role\'s agent')}</label>
                <textarea style={textarea} value={form.instructions} placeholder={translate('e.g. start the server with docker compose up -d; test account qa@example.com')}
                  onChange={(e) => patch(form.uid, { instructions: e.target.value })} />
              </div>
              <div>
                <label style={fieldLabel}>{translate('Driver config (JSON)')}</label>
                <textarea style={textarea} value={form.driverConfigText} onChange={(e) => patch(form.uid, { driverConfigText: e.target.value })} />
              </div>
            </div>
          </details>
        </div>
      ))}
      <div>
        <Button variant="secondary" size="sm" onClick={() => onChange([...forms, emptyRoleForm(forms)])}>{translate('+ Add role')}</Button>
      </div>
    </div>
  );
}
