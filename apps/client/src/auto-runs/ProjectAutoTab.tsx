import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { ErrorRows, LoadingRows } from '../components/workspace/WorkspacePage';
import { useToast } from '../contexts/ToastContext';
import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import type { Project, ProjectInput } from '../types';
import { autoRunsApi } from './api';
import { MAX_DAYS, RUN_KINDS, activeRun, agentsOf, chosenLabel, daysOf, errorText, hoursOf, isActive, isCommon, kindLabel, manualLine, mergeRuns, namesOf, projectState, skipLine } from './autoRuns.logic';
import { LastCommit, LastRun, Names, RunRow, SessionLink, Setting, StateText, Switch } from './parts';
import ProjectAgents, { projectAgentsHelp } from './ProjectAgents';
import type { AutoProjectDetail, AutoRun, AutoRunKind } from './types';
import { usePolled } from './usePolled';

const PAGE = 10;
const moving = (detail: AutoProjectDetail) => {
  const { running, manual } = detail.project;
  return !!manual?.checking || running?.status === 'starting' || !!running?.stopping;
};

/** 이 프로젝트를 누가 맡는지 — 공통 에이전트를 따르면 그것이 누구인지까지. */
function agentsText({ project, agents }: AutoProjectDetail): string {
  const common = agents.filter(isCommon);
  return !project.agents && common.length ? `${t('Common')} · ${namesOf(common)}` : chosenLabel(project);
}

/** 프로젝트 화면의 "자동 실행" — 두 옵션과 맡을 에이전트, 최소 기간, 지금 상태, 지난 실행(docs/auto-runs.md). 누르면 바로 저장된다. */
export default function ProjectAutoTab({ project, onSaved }: { project: Project; onSaved(project: Project): void }) {
  useLocale();
  const { showToast } = useToast();
  const load = useCallback(() => autoRunsApi.project(project.id), [project.id]);
  const { data, error, reload } = usePolled(load, moving);
  const [saving, setSaving] = useState<ProjectInput | null>(null);
  const [days, setDays] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [older, setOlder] = useState<{ runs: AutoRun[]; done: boolean }>({ runs: [], done: false });

  useEffect(() => { setOlder({ runs: [], done: false }); setChoosing(false); }, [project.id]);

  const shown: Project = { ...project, ...saving } as Project;
  const save = async (patch: ProjectInput, done?: string) => {
    setSaving(patch);
    try {
      onSaved(await api.updateProject(project.id, patch));
      if (done) showToast(done, 'success');
      await reload();
    } catch (err) {
      showToast(errorText(err), 'error');
    } finally {
      setSaving(null);
    }
  };

  const own = project.auto_min_interval_hours;
  const daysText = days ?? (own ? daysOf(own) : '');
  const daysOk = !daysText.trim() || hoursOf(daysText) !== null;
  const saveDays = () => {
    if (days === null || !daysOk) return;
    const hours = hoursOf(days);
    setDays(null);
    if (hours !== (own ?? null)) void save({ auto_min_interval_hours: hours }, t('Saved'));
  };

  const act = async (work: () => Promise<unknown>) => {
    setAsking(true);
    try {
      await work();
    } catch (err) {
      showToast(errorText(err), 'error');
    } finally {
      setAsking(false);
      await reload();
    }
  };
  const runNow = (kind: AutoRunKind) => act(() => autoRunsApi.runNow(project.id, kind));
  const stop = (run: AutoRun) => act(() => autoRunsApi.stopRun(run.id));

  // 새로 읽은 것이 앞이라 같은 실행은 새 것이 남는다. 더 본 뒤에 새 실행이 생겨도 사이가 비지 않게 본 것을 모두 들고 있는다.
  const runs = mergeRuns(data?.runs ?? [], older.runs);
  const showMore = async () => {
    try {
      const page = await autoRunsApi.history({ projectId: project.id, limit: PAGE, before: runs[runs.length - 1].created_at });
      setOlder({ runs: mergeRuns(runs, page.runs), done: !page.next_before });
    } catch (err) {
      showToast(errorText(err), 'error');
    }
  };

  const state = data && projectState(data.project);
  const manual = data && manualLine(data.project);
  const running = data && activeRun(data.project);
  const chosen = data?.project.agents;
  const nobody = !!data && !agentsOf(data.project, data.agents).some((agent) => agent.enabled);
  // 옵션이 켜져 있으면 고른 에이전트가 왜 맡지 못하는지를 "지금" 이 이미 말한다.
  const tellNobody = nobody && !(chosen && (data.project.auto_improve || data.project.auto_qa));
  // 도는 실행은 "지금" 에 있으므로 아래 목록에는 끝난 것만 둔다.
  const history = runs.filter((run) => !isActive(run));

  return (
    <div className="ar-root ar-tab" data-testid="project-auto-tab">
      {data?.settings.paused && <div className="ui-callout" data-tone="warn">{t('All auto runs are stopped.')} <Link className="ui-link" to="/auto-runs">{t('Auto runs')}</Link></div>}
      {tellNobody && (
        <div className="ui-callout" data-tone="warn">
          {chosen ? <>{skipLine(chosen.length ? { code: 'chosen_off', agent: namesOf(chosen) } : { code: 'chosen_gone' }).text} <button type="button" className="ui-link" onClick={() => setChoosing(true)}>{t('Choose agents')}</button></>
            : <>{t('No agent does this work yet.')} <Link className="ui-link" to="/auto-runs">{t('Choose common agents')}</Link></>}
        </div>
      )}

      <div className="ar-settings">
        <Setting label={t('Auto improvement')} htmlFor="project-auto-improve"
          help={t('An agent looks for improvements you would notice, builds and checks them, and commits. How far it goes follows the completion setting of the project.')}>
          <Switch id="project-auto-improve" checked={!!shown.auto_improve} disabled={!!saving} onChange={(next) => void save({ auto_improve: next })} />
        </Setting>
        <Setting label={t('Auto QA')} htmlFor="project-auto-qa"
          help={t('An agent runs the tests and QA scenarios, tries the project out, and fixes the defects it finds. With both on, one run does QA first and then the improvement.')}>
          <Switch id="project-auto-qa" checked={!!shown.auto_qa} disabled={!!saving} onChange={(next) => void save({ auto_qa: next })} />
        </Setting>
        <Setting label={t('Agents')} htmlFor="project-auto-agents" help={projectAgentsHelp()}>
          <button id="project-auto-agents" type="button" className="ui-btn ar-small ar-agents-button" aria-haspopup="dialog" disabled={!data}
            aria-label={data ? `${t('Agents')}: ${agentsText(data)}` : undefined} onClick={() => setChoosing(true)}>{data ? <Names text={agentsText(data)} /> : '…'}</button>
        </Setting>
        <Setting label={t('Minimum interval (days)')} htmlFor="project-auto-days" problem={daysOk ? '' : t('Enter a number of days up to {0}.', { 0: MAX_DAYS })}
          help={t('The project is skipped until this long has passed since its last commit and its last run. Leave it empty to use the common setting.')}>
          <input id="project-auto-days" className="ui-input ar-number" inputMode="decimal" value={daysText} aria-invalid={!daysOk} disabled={!!saving}
            placeholder={data ? daysOf(data.settings.min_interval_hours) : ''} onChange={(event) => setDays(event.target.value)} onBlur={saveDays}
            onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); if (event.key === 'Escape') setDays(null); }} />
        </Setting>
      </div>

      {!data ? (error ? <ErrorRows message={errorText(error)} onRetry={() => void reload()} /> : <LoadingRows />) : (
        <>
          <dl className="ar-facts">
            <div>
              <dt>{t('Now')}</dt>
              <dd>
                {state ? <StateText line={state} /> : <span className="ar-dim">{t('Off')}</span>}
                {running && <SessionLink run={running} />}
                {running && <button type="button" className="ui-btn ar-small" disabled={asking || running.stopping} onClick={() => void stop(running)}>{t('Stop')}</button>}
              </dd>
            </div>
            <div><dt>{t('Last commit')}</dt><dd><LastCommit commit={data.project.last_commit} /></dd></div>
            <div><dt>{t('Last run')}</dt><dd><LastRun run={data.project.last_run} /></dd></div>
          </dl>

          {!running && (
            <div className="ar-run-now" role="group" aria-label={t('Run now')}>
              <span>{t('Run now')}</span>
              {RUN_KINDS.map((kind) => (
                <button key={kind} type="button" className="ui-btn ar-small" onClick={() => void runNow(kind)}
                  disabled={asking || !!data.project.manual?.checking || data.settings.paused || nobody}>{kindLabel(kind)}</button>
              ))}
              {(asking || manual) && <div className="ar-run-now-result" role="status"><StateText line={asking || !manual ? { tone: 'plan', text: t('Checking the hosts') } : manual} /></div>}
            </div>
          )}

          <section aria-label={t('Past runs')}>
            <h3 className="ar-heading">{t('Past runs')}</h3>
            {history.length ? <ul className="ar-runs">{history.map((run) => <RunRow key={run.id} run={run} />)}</ul> : <p className="ar-dim">{t('None yet')}</p>}
            {data.runs.length >= PAGE && !older.done && <button type="button" className="ui-btn ar-small" onClick={() => void showMore()}>{t('Show more')}</button>}
          </section>
        </>
      )}
      {choosing && data && <ProjectAgents project={data.project} agents={data.agents} templates={data.templates} reload={reload} onClose={() => setChoosing(false)} />}
    </div>
  );
}
