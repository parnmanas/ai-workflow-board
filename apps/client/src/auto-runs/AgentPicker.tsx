import React, { useId } from 'react';
import { Link } from 'react-router-dom';
import { Button, Modal } from '../components/common';
import { EmptyRows } from '../components/workspace/WorkspacePage';
import { useAuth } from '../contexts/AuthContext';
import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import { factsOf, isCommon, onlyFor, placeLine, type StateLine } from './autoRuns.logic';
import { StateText, Switch, templatesLink } from './parts';
import type { AutoAgent, AutoTemplate } from './types';

/**
 * 공통 에이전트를 등록해 둔 Agent 템플릿에서 고른다(docs/auto-runs.md "맡을 에이전트"). 누르는 대로 저장한다. 맡길 수 없는 템플릿은
 * 까닭과 함께 두고 켜지만 못하게 한다. 직접 설정한 에이전트도 아래에 있어, 번갈아 맡을 것을 이 창에서 모두 정한다.
 */
export default function AgentPicker({ agents, templates, turns, onTemplate, onAgent, onManual, onClose }: {
  /** 방금 누른 값이 들어 있다 — 저장이 끝나기를 기다리지 않는다. */
  agents: AutoAgent[];
  templates: Array<AutoTemplate & { chosen: boolean }>;
  turns: StateLine | null;
  onTemplate(template: AutoTemplate, next: boolean): void;
  onAgent(agent: AutoAgent, next: boolean): void;
  onManual(): void;
  onClose(): void;
}) {
  useLocale();
  const byHand = agents.filter((agent) => !agent.template_id);
  const noteOf = (agent: AutoAgent | undefined) => (agent ? onlyFor(agent) : '');
  return (
    <Modal isOpen onClose={onClose} title={t('Choose common agents')} maxWidth={520} scrollBody
      footer={<>
        <button type="button" className="ui-link ar-dialog-left" onClick={onManual}>{t('Set up without a template')}</button>
        <Button variant="secondary" onClick={onClose}>{t('Close')}</Button>
      </>}>
      <div className="ar-picker ar-agent-picker" data-testid="agent-picker">
        {turns && <p className="ar-turns" role="status"><StateText line={turns} /></p>}
        <TemplateRows templates={templates} row={(template) => (
          <Candidate key={template.id} item={template} chosen={template.chosen} line={placeLine(template)} note={noteOf(agents.find((agent) => agent.id === template.agent_id))}
            locked={!template.chosen && !!template.problem} onChange={(next) => onTemplate(template, next)} />
        )} />
        {!!byHand.length && (
          <section aria-labelledby="agents-by-hand">
            <h3 id="agents-by-hand" className="ar-heading">{t('Set up by hand')}</h3>
            <ul>{byHand.map((agent) => (
              <Candidate key={agent.id} item={agent} chosen={isCommon(agent)} line={placeLine(agent)} note={noteOf(agent)} locked={!isCommon(agent) && !!agent.problem} onChange={(next) => onAgent(agent, next)} />
            ))}</ul>
          </section>
        )}
      </div>
    </Modal>
  );
}

/** 등록된 템플릿의 줄들과 템플릿을 등록하는 화면으로 가는 길. 관리자가 아니면 누가 할 수 있는지 알린다. */
export function TemplateRows<T extends AutoTemplate>({ templates, row, children }: { templates: T[]; row(template: T): React.ReactNode; children?: React.ReactNode }) {
  const canRegister = useAuth().hasPermission('admin.access');
  const askAdmin = <small>{t('관리자는 Hosts → Agent 템플릿에서 템플릿을 등록할 수 있습니다.')}</small>;
  if (!templates.length) {
    return <EmptyRows title={t('등록된 Agent 템플릿이 없습니다.')} action={canRegister ? <Link className="ui-btn ui-btn-primary" to={templatesLink()}>{t('템플릿 등록')}</Link> : askAdmin} />;
  }
  return (
    <>
      <ul>{templates.map(row)}</ul>
      <p className="ar-picker-more">{children}{canRegister ? <Link className="ui-link" to={templatesLink()}>{t('Register or edit templates')}</Link> : askAdmin}</p>
    </>
  );
}

/** 고를 수 있는 것 한 줄. 고를 수 없으면(`locked`) 까닭만 보인다. 이미 고른 것은 쓸 수 없게 됐어도 뺄 수 있다. */
export function Candidate({ item, chosen, line, note, locked, onChange, children }: {
  item: AutoTemplate | AutoAgent; chosen: boolean; line: StateLine | null; note?: string; locked: boolean; onChange(next: boolean): void; children?: React.ReactNode;
}) {
  const aboutId = useId();
  const facts = [...factsOf(item), note].filter(Boolean).join(' · ');
  return (
    <li data-testid="agent-candidate">
      <div>
        <strong>{item.name}</strong>
        <div id={aboutId}>
          {facts && <small>{facts}</small>}
          {line && <StateText line={line} />}
        </div>
        {children}
      </div>
      <Switch checked={chosen} disabled={locked} label={item.name} describedBy={aboutId} onChange={onChange} />
    </li>
  );
}
