import React, { useId } from 'react';
import { Link } from 'react-router-dom';
import { Button, Modal } from '../components/common';
import { EmptyRows } from '../components/workspace/WorkspacePage';
import { useAuth } from '../contexts/AuthContext';
import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import { factsOf, placeLine, type StateLine } from './autoRuns.logic';
import { StateText, Switch, templatesLink } from './parts';
import type { AutoAgent, AutoTemplate } from './types';

/**
 * 일을 맡을 에이전트를 등록해 둔 Agent 템플릿에서 고른다(docs/auto-runs.md "맡을 에이전트"). 누르는 대로 저장한다. 맡길 수 없는 템플릿은
 * 까닭과 함께 두고 켜지만 못하게 한다. 직접 설정한 에이전트도 아래에 있어, 번갈아 맡을 것을 이 창에서 모두 정한다.
 */
export default function AgentPicker({ agents, templates, turns, onTemplate, onAgent, onManual, onClose }: {
  /** `enabled` 는 방금 누른 값이다 — 저장이 끝나기를 기다리지 않는다. */
  agents: AutoAgent[];
  templates: Array<AutoTemplate & { enabled: boolean }>;
  turns: StateLine | null;
  onTemplate(template: AutoTemplate, next: boolean): void;
  onAgent(agent: AutoAgent, next: boolean): void;
  onManual(): void;
  onClose(): void;
}) {
  useLocale();
  const { hasPermission } = useAuth();
  const canRegister = hasPermission('admin.access');
  const byHand = agents.filter((agent) => !agent.template_id);
  const askAdmin = <small>{t('관리자는 Hosts → Agent 템플릿에서 템플릿을 등록할 수 있습니다.')}</small>;
  return (
    <Modal isOpen onClose={onClose} title={t('Choose agents')} maxWidth={520} scrollBody
      footer={<>
        <button type="button" className="ui-link ar-dialog-left" onClick={onManual}>{t('Set up without a template')}</button>
        <Button variant="secondary" onClick={onClose}>{t('Close')}</Button>
      </>}>
      <div className="ar-picker ar-agent-picker" data-testid="agent-picker">
        {turns && <p className="ar-turns" role="status"><StateText line={turns} /></p>}
        {templates.length ? (
          <>
            <ul>{templates.map((template) => <Candidate key={template.id} item={template} onChange={(next) => onTemplate(template, next)} />)}</ul>
            <p className="ar-picker-more">{canRegister ? <Link className="ui-link" to={templatesLink()}>{t('Register or edit templates')}</Link> : askAdmin}</p>
          </>
        ) : (
          <EmptyRows title={t('등록된 Agent 템플릿이 없습니다.')} action={canRegister ? <Link className="ui-btn ui-btn-primary" to={templatesLink()}>{t('템플릿 등록')}</Link> : askAdmin} />
        )}
        {!!byHand.length && (
          <section aria-labelledby="agents-by-hand">
            <h3 id="agents-by-hand" className="ar-heading">{t('Set up by hand')}</h3>
            <ul>{byHand.map((agent) => <Candidate key={agent.id} item={agent} onChange={(next) => onAgent(agent, next)} />)}</ul>
          </section>
        )}
      </div>
    </Modal>
  );
}

function Candidate({ item, onChange }: { item: (AutoTemplate & { enabled: boolean }) | AutoAgent; onChange(next: boolean): void }) {
  const aboutId = useId();
  const facts = factsOf(item).join(' · ');
  const line = placeLine(item);
  return (
    <li data-testid="agent-candidate">
      <div>
        <strong>{item.name}</strong>
        <div id={aboutId}>
          {facts && <small>{facts}</small>}
          {line && <StateText line={line} />}
        </div>
      </div>
      <Switch checked={item.enabled} disabled={!item.enabled && !!item.problem} label={item.name} describedBy={aboutId} onChange={onChange} />
    </li>
  );
}
