import { cliLabel } from '../cli/catalog';
import { getLocaleTag, t } from '../i18n/core';
import type { StatusTone } from '../components/workspace/WorkspacePage';
import type { AutoAgent, AutoProject, AutoRun, AutoRunKind, AutoSkip, AutoTemplate } from './types';

/**
 * 자동 실행 화면의 문장과 계산(docs/auto-runs.md) — React 없이 시험한다. 서버는 코드와 재료만 보내고 문장은 여기서 고른 언어로
 * 만든다. operator 에게 가는 보고의 문장은 서버의 `auto-run-text.ts` 가 따로 만든다.
 */

export interface StateLine {
  tone: StatusTone;
  /** tone 의 표시 대신 쓸 것. */
  icon?: string;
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
    case 'agent_changed': return t('The agents of the project were changed');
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

/** 이 호스트와 CLI 로는 사람 없이 일할 수 없는 까닭. 모르는 코드면 ''. */
export function problemText(code: string | null | undefined): string {
  switch (code) {
    case 'cli_not_unattended': return t('This CLI has no mode that works without asking.');
    case 'cli_not_on_host': return t('This host cannot open sessions with that CLI right now.');
    case 'manager_too_old': return t('Update the Agent Manager on this host first.');
    default: return '';
  }
}

const noFolder = (host: string) => t('No folder of this project on {0}', { 0: host });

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
    case 'chosen_gone': return { tone: 'alert', text: t('The agents chosen for this project were deleted') };
    case 'chosen_off': return { tone: 'alert', text: t('The agents chosen for this project are off: {0}', { 0: skip.agent }) };
    case 'base_branch': return { tone: 'alert', text: t('Base branch is not main or master: {0}', { 0: skip.branch }) };
    case 'no_folder': return { tone: 'alert', text: skip.host ? noFolder(skip.host) : t('No project folder on the host of an agent') };
    case 'agent_unusable': return { tone: 'alert', text: t('{0} cannot do it', { 0: skip.agent }), hint: problemText(skip.what) };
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

type Place = Pick<AutoAgent, 'host_id' | 'host_name' | 'host_online' | 'problem'>;

/** 일할 곳의 문제 — 맡길 수 없는 까닭이나, 호스트가 꺼져 있다는 것. 없으면 null. `folders` 는 맡길 프로젝트의 폴더가 있는 호스트다. */
export function placeLine({ host_id, host_name, host_online, problem }: Place, folders?: readonly string[]): StateLine | null {
  if (!host_name) return { tone: 'alert', text: t('Its host was removed') };
  if (problem) return { tone: 'alert', text: problemText(problem) || problem };
  if (folders && !folders.includes(host_id)) return { tone: 'alert', text: noFolder(host_name) };
  return host_online ? null : { tone: 'wait', text: t('{0} is off', { 0: host_name }) };
}

/** 일을 맡길 수 있는 곳이다 — 호스트가 잠시 꺼져 있는 것은 괜찮다. */
export const canWork = (place: Place, folders?: readonly string[]): boolean => placeLine(place, folders)?.tone !== 'alert';

/** CLI · 호스트, 모델, effort. 이름을 적지 않은 에이전트는 이름이 곧 CLI 와 호스트라 되풀이하지 않는다. */
export function factsOf({ name, cli, host_name, model, effort }: Pick<AutoAgent | AutoTemplate, 'name' | 'cli' | 'host_name' | 'model' | 'effort'>): string[] {
  const place = [cliLabel(cli), host_name].filter(Boolean).join(' · ');
  return [name === place ? '' : place, model, effort].filter(Boolean);
}

/** 공통 에이전트로 일하고 있다. */
export const isCommon = ({ common, enabled }: Pick<AutoAgent, 'common' | 'enabled'>): boolean => common && enabled;

/** 이 프로젝트를 맡는 에이전트 — 따로 고른 것이 있으면 그것, 없으면 공통 에이전트다. 꺼진 것도 있다. */
export function agentsOf({ agents: own }: Pick<AutoProject, 'agents'>, agents: readonly AutoAgent[]): AutoAgent[] {
  return own ? own.flatMap(({ id }) => agents.find((agent) => agent.id === id) ?? []) : agents.filter((agent) => agent.common);
}

const taking = (text: string): StateLine => ({ tone: 'info', icon: '⇄', text });

/** 공통 에이전트가 어떻게 맡는지 한 줄 — 맡을 수 있는 것이 둘 이상 켜져 있으면 번갈아 맡는다. 에이전트가 하나도 없으면 null. */
export function turnsLine(agents: readonly AutoAgent[], maxPerHost: number | null): StateLine | null {
  if (!agents.length) return null;
  const takers = agents.filter((agent) => agent.enabled && canWork(agent));
  const common = takers.filter(isCommon).length;
  if (!takers.length) return { tone: 'alert', text: t('No agent can take work, so nothing starts.') };
  if (!common) return { tone: 'plan', text: t('No common agent is on. Only projects with agents of their own start.') };
  if (common === 1) return { tone: 'plan', text: t('One common agent takes the work. Turn on another and they take turns.') };
  const limit = maxPerHost === null ? '' : ` · ${t('at most {0} at once per host', { 0: maxPerHost })}`;
  return taking(`${t('{0} common agents take turns', { 0: common })}${limit}`);
}

/** 한 프로젝트를 맡을 수 있는 에이전트가 몇인지 한 줄. */
export function projectTurnsLine(able: number): StateLine {
  if (!able) return { tone: 'alert', text: t('No agent can take this project, so nothing starts.') };
  return able === 1 ? { tone: 'plan', text: t('One agent takes this project every time.') } : taking(t('{0} agents take turns', { 0: able }));
}

/** 공통 에이전트 가운데 이 프로젝트의 폴더가 없는 호스트의 것이 있으면 그 호스트. 모두 그러면 이 프로젝트는 시작하지 않는다. */
export function missingFoldersLine(common: readonly AutoAgent[], folders: readonly string[]): StateLine | null {
  const without = common.filter((agent) => agent.host_name && !folders.includes(agent.host_id));
  if (!without.length) return null;
  return { tone: without.length === common.length ? 'alert' : 'plan', text: noFolder([...new Set(without.map((agent) => agent.host_name))].join(', ')) };
}

/** 이름을 이만큼만 늘어놓고 나머지는 수로 적는다. */
const NAMES_SHOWN = 2;

export function namesOf(items: ReadonlyArray<{ name: string }>): string {
  const names = items.map((item) => item.name);
  // 하나만 남으면 수로 적는 것보다 이름이 낫다.
  if (names.length <= NAMES_SHOWN + 1) return names.join(', ');
  return t('{0} and {1} more', { 0: names.slice(0, NAMES_SHOWN).join(', '), 1: names.length - NAMES_SHOWN });
}

/** 프로젝트를 누가 맡는지 — 따로 고른 에이전트의 이름이나 "공통 에이전트". */
export function chosenLabel({ agents }: Pick<AutoProject, 'agents'>): string {
  if (!agents) return t('Common agents');
  return agents.length ? namesOf(agents) : t('Choose agents');
}

/** 고른 프로젝트만 맡는 에이전트면 어느 프로젝트인지. 공통 에이전트거나 아무도 고르지 않았으면 ''. */
export const onlyFor = ({ common, projects }: Pick<AutoAgent, 'common' | 'projects'>): string => (common || !projects.length ? '' : t('Only for {0}', { 0: namesOf(projects) }));

/** 이 에이전트만 고른 프로젝트의 이름. */
export const choseOnly = (agentId: string, projects: readonly AutoProject[]): string[] =>
  projects.filter(({ agents }) => agents?.length === 1 && agents[0].id === agentId).map((project) => project.name);

/** 에이전트를 지우면 맡을 에이전트가 하나도 남지 않는 프로젝트를 미리 알리는 문장. 없으면 ''. */
export const leftAlone = (projects: readonly string[]): string => (projects.length ? t('Projects that chose only this agent will not start until you choose again: {0}', { 0: projects.join(', ') }) : '');

export function agentStateLine(agent: AutoAgent, now = Date.now()): StateLine {
  const place = placeLine(agent);
  if (!agent.enabled) return { tone: 'plan', text: t('Off'), ...(place?.tone === 'alert' ? { hint: place.text } : {}) };
  if (place?.tone === 'alert') return place;
  if (agent.rest) return { tone: 'wait', text: t('Resting until {0}: {1}', { 0: clock(agent.rest.until, now), 1: restReason(agent.rest.code) }), hint: agent.rest.reason };
  if (place) return place;
  const places = { 0: agent.active, 1: agent.max_concurrent };
  if (agent.active && agent.waiting === agent.active) return { tone: 'wait', text: t('Waiting on {0} of {1}', places) };
  return { tone: agent.active ? 'run' : 'plan', text: t('Working on {0} of {1}', places) };
}

/** 서버가 돌려준 오류를 고른 언어로 — 모르는 것은 서버의 문장을 그대로 쓴다. */
export function errorText(error: unknown): string {
  const { code, message } = (error ?? {}) as { code?: string; message?: string };
  switch (code) {
    case 'host_not_found': return t('Choose a host.');
    case 'config_value_invalid':
    case 'setting_unsupported': return t('That model or effort is not available on the host.');
    case 'template_not_found': return t('That template no longer exists.');
    case 'template_changed': return t('The template was just changed. Try again.');
    case 'template_taken': return t('Another agent already follows that template.');
    case 'follows_template': return t('This agent follows a template. Change the template.');
    case 'no_project_folder': return t('The host of that agent has no folder of this project.');
    case 'agent_name_taken': return t('Another agent already has this name.');
    case 'agent_not_found': return t('The agent no longer exists');
    case 'agent_busy': return t('This agent is working. Stop its runs first.');
    case 'run_finished':
    case 'run_not_found': return t('That run has already ended.');
    case 'project_not_found': return t('The project no longer exists');
    case 'auto_run_active': return t('An auto run is working on this project. Stop it first.');
    case 'quiesced': return t('AWB is paused while its data is moved.');
    default: return problemText(code) || message || t('Something went wrong. Try again.');
  }
}

export const RUN_KINDS: readonly AutoRunKind[] = ['improve', 'qa', 'both'];
