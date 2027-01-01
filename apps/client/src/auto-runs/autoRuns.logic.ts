import { getLocaleTag, t } from '../i18n/core';
import type { StatusTone } from '../components/workspace/WorkspacePage';
import type { AutoAgent, AutoProject, AutoRun, AutoRunKind, AutoSkip } from './types';

/**
 * 자동 실행 화면의 문장과 계산(docs/auto-runs.md) — React 없이 시험한다. 서버는 코드와 재료만 보내고 문장은 여기서 고른 언어로
 * 만든다. operator 에게 가는 보고의 문장은 서버의 `auto-run-text.ts` 가 따로 만든다.
 */

export interface StateLine {
  tone: StatusTone;
  text: string;
  /** 더 자세한 것(파일 이름 · 오류 문장) — 마우스를 올리거나 아래 줄에서 본다. */
  hint?: string;
  /** 누르면 갈 곳(그 폴더를 쓰는 세션 · 티켓). */
  path?: string;
}

/** 오늘이면 시각만, 아니면 날짜와 시각. */
export function clock(iso: string | null | undefined, now = Date.now()): string {
  const at = iso ? new Date(iso) : null;
  if (!at || Number.isNaN(at.getTime())) return '';
  const time: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
  const today = at.toDateString() === new Date(now).toDateString();
  return new Intl.DateTimeFormat(getLocaleTag(), today ? time : { month: 'short', day: 'numeric', ...time }).format(at);
}

// ─── 실행 ─────────────────────────────────────────────────────────────────

export function kindLabel(kind: string): string {
  if (kind === 'improve') return t('Improvement');
  if (kind === 'qa') return t('QA');
  return t('QA and improvement');
}

/** 이 프로젝트에 켜진 것 — 목록의 작은 표시. 둘 다 꺼져 있으면 ''. */
export function optionsLabel(project: { auto_improve?: boolean; auto_qa?: boolean }): string {
  if (project.auto_improve && project.auto_qa) return t('Auto improvement and QA');
  if (project.auto_improve) return t('Auto improvement');
  return project.auto_qa ? t('Auto QA') : '';
}

export const isActive = (run: AutoRun): boolean => !run.finished_at;
/** 아직 끝나지 않은 실행만. */
export const activeRun = (project: AutoProject): AutoRun | null => (project.running && isActive(project.running) ? project.running : null);

export function runState(run: AutoRun): StateLine {
  if (isActive(run)) {
    if (run.stopping) return { tone: 'wait', text: t('Stopping') };
    if (run.status === 'waiting') return { tone: 'wait', text: t('Waiting') };
    return { tone: 'run', text: run.status === 'starting' ? t('Starting') : t('Running') };
  }
  if (run.status === 'failed') return { tone: 'fail', text: t('Failed') };
  if (run.status === 'stopped') return { tone: 'plan', text: t('Stopped') };
  if (run.outcome === 'committed') return { tone: 'done', text: t('Committed') };
  if (run.outcome === 'blocked') return { tone: 'alert', text: t('Blocked') };
  return { tone: 'plan', text: t('Nothing to change') };
}

export function runErrorText(code: string): string {
  switch (code) {
    case 'cancelled_in_session': return t('Stopped in the session');
    case 'too_long': return t('Stopped after running too long');
    case 'left_changes': return t('Uncommitted changes were left in the folder');
    case 'no_commit': return t('It reported a commit, but there is no new one');
    case 'no_report': return t('The session left no result');
    case 'limit': return t('Usage limit reached');
    case 'login': return t('Login problem');
    case 'error': return t('Cut off by an error');
    case 'interrupted': return t('Cut off by a restart');
    case 'turn_failed': return t('Errors kept it from finishing');
    case 'host_gone': return t('The host did not come back for a day');
    case 'gave_up': return t('Given up after waiting too long');
    case 'project_gone': return t('The project no longer exists');
    case 'start_failed': return t('The session did not open');
    case 'low_disk': return t('Not enough disk space');
    case 'agent_gone': return t('The agent no longer exists');
    case 'agent_off': return t('The agent was turned off');
    case 'option_off': return t('The option was turned off');
    case 'paused': return t('All auto runs were stopped');
    case 'folder_busy': return t('Another session started using the folder');
    case 'host_offline': return t('The host was disconnected');
    case 'server_restarted': return t('AWB was restarted');
    default: return code;
  }
}

/** 이 실행에서 덧붙일 문제 한 줄. 없으면 ''. */
export function runProblem(run: AutoRun): string {
  if (!run.error_code) return '';
  const text = runErrorText(run.error_code);
  return run.error ? `${text}: ${run.error}` : text;
}

/** 걸린 시간(ms) — 도는 중이면 지금까지. 시작하지 못했으면 null. */
export function runDuration(run: AutoRun, now = Date.now()): number | null {
  const from = run.started_at ? Date.parse(run.started_at) : NaN;
  const to = run.finished_at ? Date.parse(run.finished_at) : now;
  return Number.isFinite(from) && to >= from ? to - from : null;
}

/** 새로 읽은 목록 뒤에 앞서 본 목록을 잇는다. 같은 실행은 새로 읽은 것을 쓴다. */
export function mergeRuns(fresh: readonly AutoRun[], seen: readonly AutoRun[]): AutoRun[] {
  const known = new Set(fresh.map((run) => run.id));
  return [...fresh, ...seen.filter((run) => !known.has(run.id))];
}

// ─── 지금 상태 ────────────────────────────────────────────────────────────

export function restReason(code: string | undefined): string {
  switch (code) {
    case 'login': return t('login problem');
    case 'start_failed': return t('sessions do not open');
    case 'low_disk': return t('disk nearly full');
    default: return t('usage limit');
  }
}

function inUse(skip: AutoSkip): string {
  const where = [skip.title, skip.host].filter(Boolean).join(' · ');
  switch (skip.what) {
    case 'recent_session': return t('A session used it just now: {0}', { 0: where });
    case 'ticket': return t('Ticket in progress: {0}', { 0: where });
    case 'mission': return t('Mission in progress: {0}', { 0: where });
    case 'qa': return t('QA is running: {0}', { 0: where });
    case 'security': return t('Security check is running: {0}', { 0: where });
    case 'action': return t('Action is running: {0}', { 0: where });
    case 'auto_run': return t('Auto run of the same repository: {0}', { 0: where });
    default: return t('In use by a session: {0}', { 0: where });
  }
}

function repositoryState(skip: AutoSkip): string {
  const host = { 0: skip.host };
  switch (skip.detail) {
    case 'not_git': return t('The folder on {0} is not a git repository', host);
    case 'bare': return t('The repository on {0} has no working folder', host);
    case 'unreadable': return t('The repository on {0} could not be read', host);
    case 'operation': return t('A git operation is unfinished on {0}', host);
    case 'detached': return t('No branch is checked out on {0}', host);
    case 'other_branch': return t('Another branch is checked out on {0}: {1}', { 0: skip.host, 1: skip.branch });
    case 'diverged': return t('The branch on {0} has diverged from the remote', host);
    default: return t('There is no repository in the folder on {0}', host);
  }
}

/** 한 호스트에서 동시에 돌 수가 찼다 — 새로 시작할 프로젝트도, 이어서 할 실행도 같은 것을 기다린다. */
const hostFull = (host: string | undefined) => t('Waiting for another run on {0} to finish', { 0: host });

/** 지금 시작하지 않는 까닭. 건너뛰지 않으면(`null`) 다음 확인 때 시작한다. */
export function skipLine(skip: AutoSkip | null, now = Date.now()): StateLine {
  if (!skip) return { tone: 'plan', text: t('Starts at the next check') };
  const until = clock(skip.until, now);
  const path = skip.path ? { path: skip.path } : {};
  switch (skip.code) {
    case 'running': return { tone: 'run', text: t('Running') };
    case 'run_waiting': return { tone: 'wait', text: skip.host ? hostFull(skip.host) : until ? t('Waiting · goes on at {0}', { 0: until }) : t('Waiting') };
    case 'paused': return { tone: 'plan', text: t('All auto runs are stopped') };
    case 'no_agent': return { tone: 'alert', text: t('No agent yet') };
    case 'base_branch': return { tone: 'alert', text: t('Base branch is not main or master: {0}', { 0: skip.branch }) };
    case 'no_folder': return { tone: 'alert', text: t('No project folder on the host of an agent') };
    case 'recent_commit': return { tone: 'plan', text: t('Waiting after the last commit · until {0}', { 0: until }) };
    case 'recent_run': return { tone: 'plan', text: t('Waiting after the last run · until {0}', { 0: until }) };
    case 'in_use': return { tone: 'wait', text: inUse(skip), ...path };
    case 'agent_resting': return { tone: 'wait', text: t('{0} rests until {1}: {2}', { 0: skip.agent, 1: until, 2: restReason(skip.what) }), ...(skip.detail ? { hint: skip.detail } : {}) };
    case 'no_slot': return { tone: 'plan', text: t('Waiting for a free place at the agent') };
    case 'host_full': return { tone: 'plan', text: hostFull(skip.host) };
    case 'remote_unreadable': return { tone: 'alert', text: t('The remote repository could not be read'), ...(skip.detail ? { hint: skip.detail } : {}) };
    case 'host_silent': return { tone: 'wait', text: t('{0} does not answer, so work may be running there', { 0: skip.host }) };
    case 'host_offline': return { tone: 'wait', text: t('{0} is off', { 0: skip.host }) };
    case 'repo_state': return { tone: 'alert', text: repositoryState(skip), ...(skip.detail === 'operation' && skip.title ? { hint: skip.title } : {}) };
    case 'dirty': return { tone: 'alert', text: t('Uncommitted changes on {0}: {1}', { 0: skip.host, 1: skip.count }), ...(skip.files?.length ? { hint: skip.files.join(', ') } : {}) };
    case 'unpushed_elsewhere': return { tone: 'alert', text: t('Unpushed commits on {0}: {1}', { 0: skip.host, 1: skip.count }) };
    case 'low_disk': return { tone: 'alert', text: t('Free disk space on {0}: {1} GB', { 0: skip.host, 1: skip.count }) };
    case 'checking': return { tone: 'plan', text: t('Checking the hosts') };
    default: return { tone: 'plan', text: skip.code };
  }
}

/** 화면의 "지금" 칸 — 도는 실행이 있으면 그 실행, 없으면 건너뛰는 까닭. 옵션이 꺼져 있으면 null. */
export function projectState(project: AutoProject, now = Date.now()): StateLine | null {
  const running = activeRun(project);
  if (running) {
    const state = runState(running);
    if (running.status !== 'waiting' || running.stopping) return state;
    if (running.waits_for_host) return { ...state, text: hostFull(running.host_name) };
    const until = clock(running.resume_at, now);
    return { ...state, text: until ? t('Waiting · goes on at {0}', { 0: until }) : state.text, ...(running.error_code ? { hint: runProblem(running) } : {}) };
  }
  return project.auto_improve || project.auto_qa ? skipLine(project.skip, now) : null;
}

/** 방금 누른 "지금 실행" 의 결과 한 줄. */
export function manualLine(project: AutoProject, now = Date.now()): StateLine | null {
  const { manual } = project;
  if (!manual || activeRun(project)) return null;
  if (manual.checking) return { tone: 'plan', text: t('Checking the hosts') };
  if (manual.error) return { tone: 'fail', text: t('Not started'), hint: manual.error };
  if (manual.skip) {
    const line = skipLine(manual.skip, now);
    return { ...line, text: t('Not started: {0}', { 0: line.text }) };
  }
  return null;
}

/** 켜진 프로젝트 — 도는 것, 손봐야 하는 것, 나머지 순이다. 끄자마자라도 도는 실행이 있으면 끝날 때까지 남긴다. */
export function enabledProjects(projects: readonly AutoProject[], now = Date.now()): AutoProject[] {
  const rank = (project: AutoProject) => {
    if (activeRun(project)) return 0;
    return projectState(project, now)?.tone === 'alert' ? 1 : 2;
  };
  return projects.filter((project) => project.auto_improve || project.auto_qa || activeRun(project))
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

// ─── 간격 ─────────────────────────────────────────────────────────────────

/** 서버의 `AUTO_INTERVAL_MAX_HOURS` 와 같다. */
export const MAX_DAYS = 365;

/** 시간 → 화면의 일수. 하루가 안 되면 소수로 쓴다. */
export const daysOf = (hours: number): string => String(Number((hours / 24).toFixed(2)));

/** 적은 일수 → 시간. 쓸 수 없는 값이면 null. */
export function hoursOf(days: string): number | null {
  const value = Number(days.trim().replace(',', '.'));
  if (!days.trim() || !Number.isFinite(value) || value <= 0 || value > MAX_DAYS) return null;
  return Math.max(1, Math.round(value * 24));
}

// ─── 에이전트 ─────────────────────────────────────────────────────────────

export function agentStateLine(agent: AutoAgent, now = Date.now()): StateLine {
  if (!agent.enabled) return { tone: 'plan', text: t('Off') };
  if (agent.rest) return { tone: 'wait', text: t('Resting until {0}: {1}', { 0: clock(agent.rest.until, now), 1: restReason(agent.rest.code) }), hint: agent.rest.reason };
  if (!agent.host_name) return { tone: 'alert', text: t('Its host was removed') };
  if (!agent.host_online) return { tone: 'wait', text: t('{0} is off', { 0: agent.host_name }) };
  const places = { 0: agent.active, 1: agent.max_concurrent };
  if (agent.active && agent.waiting === agent.active) return { tone: 'wait', text: t('Waiting on {0} of {1}', places) };
  return { tone: agent.active ? 'run' : 'plan', text: t('Working on {0} of {1}', places) };
}

/** 서버가 돌려준 오류를 고른 언어로 — 모르는 것은 서버의 문장을 그대로 쓴다. */
export function errorText(error: unknown): string {
  const { code, message } = (error ?? {}) as { code?: string; message?: string };
  switch (code) {
    case 'host_not_found': return t('Choose a host.');
    case 'cli_not_unattended': return t('This CLI always asks for approval, so it cannot work while nobody is there.');
    case 'cli_not_on_host': return t('This host cannot open sessions with that CLI right now.');
    case 'manager_too_old': return t('Update the Agent Manager on this host first.');
    case 'agent_name_taken': return t('Another agent already has this name.');
    case 'agent_not_found': return t('The agent no longer exists');
    case 'agent_busy': return t('This agent is working. Stop its runs first.');
    case 'run_finished':
    case 'run_not_found': return t('That run has already ended.');
    case 'project_not_found': return t('The project no longer exists');
    case 'auto_run_active': return t('An auto run is working on this project. Stop it first.');
    case 'quiesced': return t('AWB is paused while its data is moved.');
    default: return message || t('Something went wrong. Try again.');
  }
}

export const RUN_KINDS: readonly AutoRunKind[] = ['improve', 'qa', 'both'];
