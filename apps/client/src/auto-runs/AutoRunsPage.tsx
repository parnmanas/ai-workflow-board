import React, { useCallback, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { Button, Input, Modal } from '../components/common';
import { EmptyRows, ErrorRows, LoadingRows, NoPermissionRows, Section, WorkspacePage } from '../components/workspace/WorkspacePage';
import { useAuth } from '../contexts/AuthContext';
import { useConfirm } from '../contexts/ConfirmContext';
import { useToast } from '../contexts/ToastContext';
import { useMobileInput } from '../hooks/useMobileInput';
import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import { notifyProjectsChanged } from '../projects/useProjects';
import AgentDialog from './AgentDialog';
import AgentPicker from './AgentPicker';
import ProjectAgents from './ProjectAgents';
import { autoRunsApi } from './api';
import {
  MAX_DAYS, activeRun, agentStateLine, choseOnly, chosenLabel, daysOf, enabledProjects, errorText, factsOf, hoursOf, isActive, isCommon, leftAlone, mergeRuns, onlyFor, optionsLabel, projectState, turnsLine,
} from './autoRuns.logic';
import { HelpButton, LastCommit, LastRun, Names, RunRow, SessionLink, Setting, StateText, Switch, projectLink } from './parts';
import type { AutoAgent, AutoOverview, AutoProject, AutoRun, AutoSettings, AutoTemplate } from './types';
import { usePolled } from './usePolled';

const PAGE = 20;
type Option = 'auto_improve' | 'auto_qa';
/** 하고 있는 일의 이름 — 그 줄의 버튼만 잠근다. */
type Doing = string | null;
type Turned = Pick<AutoAgent, 'enabled' | 'common'>;

const moving = (overview: AutoOverview) => overview.checking || overview.projects.some(({ running }) => running?.status === 'starting' || !!running?.stopping);

/** 자동 개선 · 자동 QA 를 한곳에서 다룬다 — 에이전트, 켜진 프로젝트, 지난 실행, 공통 설정(docs/auto-runs.md). */
export default function AutoRunsPage() {
  useLocale();
  const { currentAccountId, hasPermission } = useAuth();
  if (!hasPermission('agent_sessions.use')) {
    return <WorkspacePage workspace="dev" title={t('Auto runs')}><NoPermissionRows /></WorkspacePage>;
  }
  return <AutoRuns key={currentAccountId} />;
}

function AutoRuns() {
  const { showToast } = useToast();
  const confirm = useConfirm();
  const { data, error, reload, put } = usePolled(autoRunsApi.overview, moving);
  const [doing, setDoing] = useState<Doing>(null);
  /** 켜거나 끄는 중인 에이전트와 템플릿의 id → 바라는 값. 여러 개를 이어 눌러도 서로의 답을 기다리지 않는다. */
  const [turning, setTurning] = useState<Record<string, Turned>>({});
  const [editing, setEditing] = useState<AutoAgent | 'new' | null>(null);
  const [aboutAgents, setAboutAgents] = useState(false);
  const [choosing, setChoosing] = useState<'agents' | 'projects' | null>(null);
  /** 맡을 에이전트를 고르고 있는 프로젝트의 id. */
  const [assigning, setAssigning] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const [older, setOlder] = useState<{ runs: AutoRun[]; done: boolean }>({ runs: [], done: false });

  /** 서버에 맡기고 화면을 새로 읽는다. 성공했으면 true. */
  const act = useCallback(async (name: string, work: () => Promise<unknown>, done?: string) => {
    setDoing(name);
    try {
      await work();
      if (done) showToast(done, 'success');
      return true;
    } catch (err) {
      showToast(errorText(err), 'error');
      return false;
    } finally {
      await reload();
      setDoing(null);
    }
  }, [reload, showToast]);

  if (!data) {
    return (
      <WorkspacePage workspace="dev" title={t('Auto runs')}>
        {error ? <ErrorRows message={errorText(error)} onRetry={() => void reload()} /> : <LoadingRows />}
      </WorkspacePage>
    );
  }

  const { settings, projects } = data;
  const agents = data.agents.map((agent) => ({ ...agent, ...turning[agent.template_id ?? ''], ...turning[agent.id] }));
  const agentOf = (template: AutoTemplate) => agents.find((agent) => agent.id === template.agent_id);
  const templates = data.templates.map((template) => {
    const turned = turning[template.id] ?? agentOf(template);
    return { ...template, chosen: !!turned && isCommon(turned) };
  });
  const turns = turnsLine(agents, settings.max_per_host);
  const on = enabledProjects(projects);
  const active = projects.map(activeRun).filter((run): run is AutoRun => !!run);
  const working = active.filter((run) => run.status !== 'waiting');
  const runs = mergeRuns(data.runs, older.runs).filter((run) => !isActive(run));
  const assigned = projects.find((project) => project.project_id === assigning);
  const agentsHelp = t('Common agents take turns at every project that has no agents of its own. A different one than last time goes first; if it is off, resting or busy, another takes the project at once. To change it for one project, press the agents under its name. A changed Agent template counts from the next run.');

  const toggle = (project: AutoProject, option: Option, next: boolean) => act(`${project.project_id}:${option}`, async () => {
    put({ ...data, projects: projects.map((item) => (item.project_id === project.project_id ? { ...item, [option]: next } : item)) });
    await api.updateProject(project.project_id, { [option]: next });
    notifyProjectsChanged();
  });
  const turn = async (id: string, next: Turned, work: () => Promise<unknown>) => {
    // 아직 저장하는 중이다 — 지금 보이는 것이 저장될 값이다.
    if (id in turning) return;
    setTurning((now) => ({ ...now, [id]: next }));
    try {
      await work();
    } catch (err) {
      showToast(errorText(err), 'error');
    } finally {
      await reload();
      setTurning(({ [id]: _done, ...rest }) => rest);
    }
  };
  /** 에이전트를 통째로 켜고 끈다. 고른 프로젝트가 없는 것은 켜면 공통 에이전트가 된다. */
  const turnAgent = (agent: AutoAgent, enabled: boolean) => void turn(agent.id, { enabled, common: agent.common || (enabled && !agent.projects.length) }, () => autoRunsApi.updateAgent(agent.id, { enabled }));
  /** 공통 에이전트에 넣거나 뺀 뒤의 값. 빼도 이 에이전트를 고른 프로젝트는 계속 맡는다. */
  const shared = (agent: AutoAgent | undefined, common: boolean): Turned => ({ common, enabled: common || (!!agent?.enabled && !!agent.projects.length) });
  const shareAgent = (agent: AutoAgent, common: boolean) => void turn(agent.id, shared(agent, common), () => autoRunsApi.updateAgent(agent.id, { common }));
  const shareTemplate = (template: AutoTemplate, common: boolean) => void turn(template.id, shared(agentOf(template), common), async () => {
    if (common) await autoRunsApi.createAgent({ template: template.id });
    else if (template.agent_id) await autoRunsApi.updateAgent(template.agent_id, { common });
  });
  const saveSettings = (patch: Partial<AutoSettings>, done?: string) => act('settings', () => autoRunsApi.saveSettings(patch), done);
  const pause = async (stopRuns: boolean) => {
    setStopping(false);
    if (stopRuns) await act('pause', autoRunsApi.stopAll, t('Stopped. Nothing new starts.'));
    else await saveSettings({ paused: true }, t('Stopped. Nothing new starts.'));
  };
  const removeAgent = async (agent: AutoAgent) => {
    setEditing(null);
    const message = [t('{0} will take no more work. Its past runs stay in the list.', { 0: agent.name }), leftAlone(choseOnly(agent.id, projects))].filter(Boolean).join('\n\n');
    const yes = await confirm({ title: t('Delete this agent?'), message, confirmLabel: t('Delete'), danger: true });
    if (yes) await act(agent.id, () => autoRunsApi.deleteAgent(agent.id));
  };
  const showMore = async () => {
    try {
      const page = await autoRunsApi.history({ limit: PAGE, before: runs[runs.length - 1].created_at });
      setOlder({ runs: mergeRuns(runs, page.runs), done: !page.next_before });
    } catch (err) {
      showToast(errorText(err), 'error');
    }
  };

  return (
    <WorkspacePage workspace="dev" title={t('Auto runs')} testId="auto-runs-page"
      description={t('Agents go through the projects you turn on, look for something to improve or fix, and commit it.')}
      actions={<>
        <button type="button" className="ui-btn" disabled={data.checking || doing === 'check' || !on.length} onClick={() => void act('check', autoRunsApi.check)}>
          {data.checking ? t('Checking the hosts') : t('Check now')}
        </button>
        {settings.paused
          ? <button type="button" className="ui-btn ui-btn-primary" disabled={doing === 'settings'} onClick={() => void saveSettings({ paused: false })}>{t('Start again')}</button>
          : <button type="button" className="ui-btn ar-stop-all" disabled={doing === 'pause' || doing === 'settings'} onClick={() => (active.length ? setStopping(true) : void pause(false))}>{t('Stop all')}</button>}
      </>}>
      <div className="ar-root">
        {settings.paused && (
          <div className="ui-callout" data-tone="warn" role="status">
            {working.length ? t('All auto runs are stopped. Still finishing: {0}', { 0: working.map((run) => run.project_name).join(', ') }) : t('All auto runs are stopped.')}
          </div>
        )}

        <Section title={t('Agents')} count={agents.length} testId="auto-agents" note={aboutAgents && <p id="auto-agents-help">{agentsHelp}</p>}
          action={<>
            <HelpButton label={t('Agents')} help={agentsHelp} open={aboutAgents} controls="auto-agents-help" onToggle={() => setAboutAgents(!aboutAgents)} />
            <button type="button" className="ui-link" onClick={() => setChoosing('agents')}>{t('Choose common agents')}</button>
          </>}>
          {turns && <p className="ar-turns" data-testid="agents-turns"><StateText line={turns} /></p>}
          {agents.length ? (
            <ul className="ar-agents">
              {agents.map((agent) => (
                <AgentRow key={agent.id} agent={agent} busy={doing === agent.id} onEdit={() => setEditing(agent)} onToggle={(next) => turnAgent(agent, next)}
                  onWake={() => void act(agent.id, () => autoRunsApi.wakeAgent(agent.id))} />
              ))}
            </ul>
          ) : <EmptyRows title={t('No agent yet. Choose who does the work from your Agent templates.')} action={<button type="button" className="ui-btn ui-btn-primary" onClick={() => setChoosing('agents')}>{t('Choose common agents')}</button>} />}
        </Section>

        <Section title={t('Projects')} count={on.length} testId="auto-projects"
          action={<button type="button" className="ui-link" onClick={() => setChoosing('projects')}>{t('Choose projects')}</button>}>
          {on.length ? (
            <>
              <div className="ar-projects-head" aria-hidden="true">
                <span>{t('Project')}</span><span>{t('Now')}</span><span>{t('Last commit')}</span><span>{t('Last run')}</span>
              </div>
              <ul className="ar-projects">
                {on.map((project) => (
                  <ProjectRow key={project.project_id} project={project} showAgent={agents.length > 1} doing={doing} onStop={(run) => void act(run.id, () => autoRunsApi.stopRun(run.id))}
                    onAgents={() => setAssigning(project.project_id)} />
                ))}
              </ul>
            </>
          ) : <EmptyRows title={t('No project is turned on yet.')} action={<button type="button" className="ui-btn" onClick={() => setChoosing('projects')}>{t('Choose projects')}</button>} />}
        </Section>

        <Section title={t('Past runs')} testId="auto-history">
          {runs.length ? <ul className="ar-runs">{runs.map((run) => <RunRow key={run.id} run={run} showProject />)}</ul> : <EmptyRows title={t('None yet')} />}
          {data.runs.length >= PAGE && !older.done && <div className="ar-more"><button type="button" className="ui-btn ar-small" onClick={() => void showMore()}>{t('Show more')}</button></div>}
        </Section>

        <Section title={t('Settings')} testId="auto-settings">
          <CommonSettings settings={settings} busy={doing === 'settings'} onSave={(patch) => void saveSettings(patch, t('Saved'))} />
        </Section>
      </div>

      {editing && (
        <AgentDialog agent={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onDelete={(agent) => void removeAgent(agent)}
          onSaved={() => { setEditing(null); showToast(t('Saved'), 'success'); void reload(); }} />
      )}
      {choosing === 'agents' && (
        <AgentPicker agents={agents} templates={templates} turns={turns} onTemplate={shareTemplate} onAgent={shareAgent} onClose={() => setChoosing(null)}
          onManual={() => { setChoosing(null); setEditing('new'); }} />
      )}
      {choosing === 'projects' && <ProjectPicker projects={projects} doing={doing} onToggle={toggle} onClose={() => setChoosing(null)} />}
      {assigned && <ProjectAgents project={assigned} agents={data.agents} templates={data.templates} reload={reload} onClose={() => setAssigning(null)} />}
      <Modal isOpen={stopping} onClose={() => setStopping(false)} title={t('Stop all auto runs?')} maxWidth={440}
        footer={<>
          <Button variant="secondary" onClick={() => setStopping(false)}>{t('Cancel')}</Button>
          <Button variant="secondary" onClick={() => void pause(false)}>{t('Let them finish')}</Button>
          <Button variant="danger" onClick={() => void pause(true)}>{t('Stop now')}</Button>
        </>}>
        <p className="ar-dialog-text">{t('Nothing new starts. Working now: {0}', { 0: active.map((run) => run.project_name).join(', ') })}</p>
      </Modal>
    </WorkspacePage>
  );
}

function AgentRow({ agent, busy, onEdit, onToggle, onWake }: { agent: AutoAgent; busy: boolean; onEdit(): void; onToggle(enabled: boolean): void; onWake(): void }) {
  const login = agent.credential_name ?? (agent.credential_id ? t('A login that no longer exists') : '');
  const facts = [...factsOf(agent), login, agent.template_id ? '' : t('Set up by hand')].filter(Boolean).join(' · ');
  const only = onlyFor(agent);
  return (
    <li className="ar-agent" data-testid="auto-agent">
      <div className="ar-agent-text">
        <strong>{agent.name}</strong>
        {facts && <span className="ar-dim">{facts}</span>}
        {only && <span>{only}</span>}
        <StateText line={agentStateLine(agent)} />
        {agent.enabled && agent.rest && <button type="button" className="ui-link" disabled={busy} onClick={onWake}>{t('Use it again now')}</button>}
      </div>
      <button type="button" className="ui-btn ar-small" onClick={onEdit}>{t('Edit')}</button>
      <Switch checked={agent.enabled} disabled={busy || (!agent.enabled && !!agent.problem)} label={agent.name} onChange={onToggle} />
    </li>
  );
}

/** 에이전트가 여럿이면 누가 하는지, 지난번에는 누가 했는지도 적는다 — 번갈아 맡는 것이 보인다. 이름 아래의 에이전트를 누르면 이 프로젝트만 다르게 고른다. */
function ProjectRow({ project, showAgent, doing, onStop, onAgents }: { project: AutoProject; showAgent: boolean; doing: Doing; onStop(run: AutoRun): void; onAgents(): void }) {
  const state = projectState(project);
  const running = activeRun(project);
  const cells: Array<[string, React.ReactNode]> = [
    [t('Now'), <>
      {state ? <StateText line={state} /> : <span className="ar-dim">{t('Off')}</span>}
      {running && <SessionLink run={running} />}
      {running && <button type="button" className="ui-btn ar-small" disabled={running.stopping || doing === running.id} onClick={() => onStop(running)}>{t('Stop')}</button>}
      {running && showAgent && <small>{running.agent_name}</small>}
    </>],
    [t('Last commit'), <LastCommit commit={project.last_commit} />],
    [t('Last run'), <LastRun run={project.last_run} showAgent={showAgent} />],
  ];
  return (
    <li className="ar-project" data-testid="auto-project">
      <div className="ar-project-name">
        <Link to={projectLink(project.project_id)}>{project.name}</Link>
        <small>
          <span>{[optionsLabel(project), project.own_interval_hours === null ? '' : t('every {0} days', { 0: daysOf(project.own_interval_hours) })].filter(Boolean).join(' · ')}</span>
          <button type="button" className="ar-agents-link" data-own={!!project.agents} aria-haspopup="dialog" title={project.agents?.map((agent) => agent.name).join(', ')}
            aria-label={`${project.name} · ${t('Agents')}: ${chosenLabel(project)}`} onClick={onAgents}><Names text={chosenLabel(project)} /></button>
        </small>
      </div>
      {cells.map(([label, content]) => <div key={label} className="ar-cell"><span className="ar-cell-label">{label}</span><div>{content}</div></div>)}
    </li>
  );
}

/** 이름이 이보다 많으면 찾는 칸을 둔다. */
const SEARCH_FROM = 9;

/** 모든 프로젝트의 두 스위치. 누르는 대로 저장하고, 켜도 줄이 움직이지 않는다 — 여러 개를 이어서 고르는 자리다. */
function ProjectPicker({ projects, doing, onToggle, onClose }: { projects: AutoProject[]; doing: Doing; onToggle(project: AutoProject, option: Option, next: boolean): void; onClose(): void }) {
  const mobile = useMobileInput();
  const [query, setQuery] = useState('');
  const wanted = query.trim().toLocaleLowerCase();
  const rows = [...projects].sort((a, b) => a.name.localeCompare(b.name)).filter((project) => project.name.toLocaleLowerCase().includes(wanted));
  const options: Array<[Option, string]> = [['auto_improve', t('Improvement')], ['auto_qa', t('QA')]];
  return (
    <Modal isOpen onClose={onClose} title={t('Choose projects')} maxWidth={520} scrollBody footer={<Button variant="secondary" onClick={onClose}>{t('Close')}</Button>}>
      <div className="ar-picker" data-testid="auto-picker">
        <div className="ar-picker-head">
          {/* 창은 첫 칸에 커서를 둔다. 휴대폰에서는 그러면 자판이 목록을 가리므로 건너뛰게 한다. */}
          {projects.length >= SEARCH_FROM ? <Input type="search" tabIndex={mobile ? -1 : undefined} aria-label={t('Search')} placeholder={t('Search')} value={query} onChange={(event) => setQuery(event.target.value)} /> : <span />}
          {options.map(([option, label]) => <span key={option} aria-hidden="true">{label}</span>)}
        </div>
        {projects.length ? (
          <ul>
            {rows.map((project) => (
              <li key={project.project_id}>
                <span>{project.name}</span>
                {options.map(([option, label]) => (
                  <Switch key={option} checked={project[option]} disabled={doing === `${project.project_id}:${option}`} label={`${project.name}: ${label}`} onChange={(next) => onToggle(project, option, next)} />
                ))}
              </li>
            ))}
          </ul>
        ) : <EmptyRows title={t('No projects yet.')} action={<Link className="ui-link" to="/projects">{t('Projects')}</Link>} />}
      </div>
    </Modal>
  );
}

/** 숫자를 적는 설정 — 칸을 떠나거나 Enter 를 누르면 저장한다. */
function NumberSetting({ id, label, help, value, parse, problem, empty, onSave, disabled }: {
  id: string; label: string; help: string; value: string; disabled: boolean;
  parse(text: string): number | null;
  /** 쓸 수 없는 값일 때의 안내. */
  problem: string;
  /** 비워도 되는 칸이면, 빈 칸의 뜻과 비웠을 때 할 일. */
  empty?: { means: string; save(): void };
  onSave(next: number): void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? value;
  const emptied = !!empty && !text.trim();
  const valid = draft === null || emptied || parse(draft) !== null;
  const save = () => {
    if (draft === null || !valid) return;
    const next = parse(draft);
    setDraft(null);
    if (draft.trim() === value) return;
    if (next === null) empty?.save();
    else onSave(next);
  };
  return (
    <Setting label={label} help={help} htmlFor={id} problem={valid ? '' : problem}>
      <input id={id} className="ui-input ar-number" inputMode="decimal" value={text} placeholder={empty?.means} aria-invalid={!valid} disabled={disabled} onChange={(event) => setDraft(event.target.value)} onBlur={save}
        onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); if (event.key === 'Escape') setDraft(null); }} />
    </Setting>
  );
}

const whole = (min: number, max: number) => (text: string): number | null => {
  const value = Number(text.trim());
  return text.trim() && Number.isInteger(value) && value >= min && value <= max ? value : null;
};
/** 서버의 `AUTO_MIN_FREE_GB_MAX` 와 같다. */
const MAX_FREE_GB = 10_000;
const freeSpace = whole(0, MAX_FREE_GB);
/** 서버의 `AUTO_MAX_PER_HOST_LIMIT` 와 같다. */
const MAX_PER_HOST = 32;
const perHost = whole(1, MAX_PER_HOST);

function CommonSettings({ settings, busy, onSave }: { settings: AutoSettings; busy: boolean; onSave(patch: Partial<AutoSettings>): void }) {
  const hours = Array.from({ length: 24 }, (_, hour) => hour);
  return (
    <div className="ar-settings">
      <NumberSetting id="auto-days" label={t('Minimum interval (days)')} value={daysOf(settings.min_interval_hours)} parse={hoursOf} disabled={busy}
        help={t('A project is skipped until this long has passed since its last commit and its last run. A project can have its own value.')}
        problem={t('Enter a number of days up to {0}.', { 0: MAX_DAYS })} onSave={(next) => onSave({ min_interval_hours: next })} />
      <NumberSetting id="auto-per-host" label={t('Runs at once per host')} value={String(settings.max_per_host ?? '')} parse={perHost} disabled={busy}
        help={t('At most this many auto runs work on one host, whichever agents they belong to. Runs that wait for a usage limit are not counted. Leave it empty for no limit.')}
        problem={t('Enter a whole number from {0} to {1}.', { 0: 1, 1: MAX_PER_HOST })} empty={{ means: t('No limit'), save: () => onSave({ max_per_host: null }) }} onSave={(next) => onSave({ max_per_host: next })} />
      <NumberSetting id="auto-disk" label={t('Free disk space needed (GB)')} value={String(settings.min_free_gb)} parse={freeSpace} disabled={busy}
        help={t('No run starts on a host that has less free space than this.')}
        problem={t('Enter a whole number from {0} to {1}.', { 0: 0, 1: MAX_FREE_GB })} onSave={(next) => onSave({ min_free_gb: next })} />
      <Setting label={t('Daily report')} htmlFor="auto-report"
        help={t('Finished runs make no sound. The operator tells you about them once a day at this time ({0}). Decisions for you and repeated failures are told at once.', { 0: settings.digest_timezone })}>
        <select id="auto-report" className="ui-select ar-hour" value={settings.digest_hour} disabled={busy} onChange={(event) => onSave({ digest_hour: Number(event.target.value) })}>
          {hours.map((hour) => <option key={hour} value={hour}>{`${String(hour).padStart(2, '0')}:00`}</option>)}
        </select>
      </Setting>
    </div>
  );
}
