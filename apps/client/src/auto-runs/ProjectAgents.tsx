import React, { useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button, Modal } from '../components/common';
import { useToast } from '../contexts/ToastContext';
import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import { Candidate, TemplateRows } from './AgentPicker';
import { autoRunsApi } from './api';
import { activeRun, agentsOf, canWork, errorText, isCommon, missingFoldersLine, placeLine, projectTurnsLine, type StateLine } from './autoRuns.logic';
import { HelpButton, StateText, Switch, foldersLink } from './parts';
import type { AutoAgent, AutoProject, AutoTemplate } from './types';

/** 이 프로젝트가 고른 것 — 템플릿이나 직접 설정한 에이전트의 id. null = 공통 에이전트. */
type Choice = string[] | null;

/**
 * 한 프로젝트를 맡을 에이전트를 고른다(docs/auto-runs.md "프로젝트마다 다르게") — 자동 실행 화면의 목록과 프로젝트의 자동 실행 탭이 함께
 * 쓴다. 공통 에이전트를 따르거나 따로 고르거나 둘 중 하나이고, 누르는 대로 저장한다. 그 호스트에 이 프로젝트의 폴더가 없는 것은 고르기
 * 전에 그렇다고 보인다.
 */
export default function ProjectAgents({ project, agents, templates, reload, onClose }: {
  project: AutoProject;
  agents: AutoAgent[];
  templates: AutoTemplate[];
  /** 저장한 것을 화면에 새로 읽는다. */
  reload(): Promise<void>;
  onClose(): void;
}) {
  useLocale();
  const { showToast } = useToast();
  const [about, setAbout] = useState(false);
  const aboutId = useId();
  const commonId = useId();
  const ownId = useId();
  /** 저장하는 중인 선택. undefined = 저장된 것을 보인다. */
  const [wanted, setWanted] = useState<Choice>();
  const latest = useRef<Choice>(null);
  const saving = useRef(false);

  const folders = project.folder_hosts;
  const templateOf = (agent: AutoAgent) => templates.find((template) => template.id === agent.template_id);
  const keyOf = (agent: AutoAgent) => templateOf(agent)?.id ?? agent.id;
  const saved: Choice = project.agents && agentsOf(project, agents).map(keyOf);
  const own = wanted === undefined ? saved : wanted;
  const byHand = agents.filter((agent) => !templateOf(agent) && (!agent.template_id || !!own?.includes(agent.id)));
  const common = agents.filter(isCommon);
  /** 골라 두었지만 꺼진 에이전트. 막 고른 것은 저장하면서 켜진다. */
  const offAgent = (key: string) => (saved?.includes(key) ? agents.find((agent) => keyOf(agent) === key && !agent.enabled) : undefined);
  const able = own ? [...templates, ...byHand].filter((item) => own.includes(item.id) && !offAgent(item.id) && canWork(item, folders)).length
    : common.filter((agent) => canWork(agent, folders)).length;
  /** 공통 에이전트를 따르지 않기로 하면 이것으로 시작한다. */
  const copied = common.filter((agent) => canWork(agent, folders)).map(keyOf);
  const running = activeRun(project);
  const missing = missingFoldersLine(common, folders);

  /** 누르는 대로 보낸다. 보내는 동안 더 누르면 마지막 것만 이어서 보낸다 — 선택은 통째로 저장된다. */
  const choose = async (keys: string[]) => {
    latest.current = keys.length ? keys : null;
    setWanted(latest.current);
    if (saving.current) return;
    saving.current = true;
    for (let sent: Choice | undefined; sent !== latest.current;) {
      sent = latest.current;
      try {
        await autoRunsApi.saveProjectAgents(project.project_id, sent);
      } catch (err) {
        // 거절된 선택 위에 더 누른 것도 함께 거둔다 — 화면은 저장된 것으로 돌아간다.
        latest.current = sent;
        setWanted(undefined);
        showToast(errorText(err), 'error');
      }
      if (sent === latest.current) await reload();
    }
    saving.current = false;
    setWanted(undefined);
  };
  const turnOn = async (agent: AutoAgent) => {
    try {
      await autoRunsApi.updateAgent(agent.id, { enabled: true });
    } catch (err) {
      showToast(errorText(err), 'error');
    }
    await reload();
  };

  const row = (item: AutoTemplate | AutoAgent) => {
    const chosen = !!own?.includes(item.id);
    const place = placeLine(item, folders);
    const off = offAgent(item.id);
    // 고르지 않은 것의 까닭은 이 프로젝트의 문제가 아니다.
    const line: StateLine | null = off && canWork(item, folders) ? { tone: 'wait', text: t('It is off, so it takes no work.') } : place && { ...place, tone: chosen ? place.tone : 'plan' };
    return (
      <Candidate key={item.id} item={item} chosen={chosen} line={line} locked={!chosen && !canWork(item, folders)}
        onChange={(next) => void choose(next ? [...own ?? [], item.id] : (own ?? []).filter((id) => id !== item.id))}>
        {off && <button type="button" className="ui-link" aria-label={`${item.name}: ${t('Turn on')}`} onClick={() => void turnOn(off)}>{t('Turn on')}</button>}
      </Candidate>
    );
  };

  return (
    <Modal isOpen onClose={onClose} title={`${t('Choose agents')} · ${project.name}`} maxWidth={520} scrollBody footer={<Button variant="secondary" onClick={onClose}>{t('Close')}</Button>}>
      <div className="ar-picker ar-agent-picker" data-testid="project-agents">
        <p className="ar-turns" role="status"><StateText line={projectTurnsLine(able)} /></p>
        {running && running.status !== 'starting' && <p className="ar-dim">{t('{0} finishes the run in progress. A change counts from the next run.', { 0: running.agent_name })}</p>}
        <ul>
          <li data-testid="common-agents">
            <div>
              <span className="ar-candidate-name">
                <strong>{t('Common agents')}</strong>
                <HelpButton label={t('Common agents')} help={projectAgentsHelp()} open={about} controls={aboutId} onToggle={() => setAbout(!about)} />
              </span>
              <div id={commonId}>
                <small>{common.map((agent) => agent.name).join(', ') || t('None')}</small>
                {missing && <StateText line={{ ...missing, tone: own ? 'plan' : missing.tone }} />}
              </div>
              <p id={aboutId} className="ar-help-text" hidden={!about}>{projectAgentsHelp()}</p>
            </div>
            <Switch checked={!own} disabled={!own && !copied.length} label={t('Common agents')} describedBy={commonId} onChange={(next) => void choose(next ? [] : copied)} />
          </li>
        </ul>
        <section aria-labelledby={ownId}>
          <h3 id={ownId} className="ar-heading">{t('Only for this project')}</h3>
          <TemplateRows templates={templates} row={row}>
            {[...templates, ...common].some((item) => !folders.includes(item.host_id)) && <Link className="ui-link" to={foldersLink(project.project_id)}>{t('Register a folder for this project')}</Link>}
          </TemplateRows>
          {!!byHand.length && <><h4 className="ar-dim">{t('Set up by hand')}</h4><ul>{byHand.map(row)}</ul></>}
        </section>
      </div>
    </Modal>
  );
}

export const projectAgentsHelp = () => t('The common agents take this project unless you choose its own. Then only those take turns at it, and one chosen only here takes no other project. A change counts from the next run.');
