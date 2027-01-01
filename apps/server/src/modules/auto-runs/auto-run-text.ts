import type { AutoSkipReason } from '../../entities/AutoProjectState';
import type { AutoRun } from '../../entities/AutoRun';
import { formatLocal } from '../reports/report-schedule';
import type { AnnouncementLanguage } from '../voice/announcement-text';
import { PROJECT_CHECK_REPORT_CHARS } from '../voice/operator-report';
import { sessionPath } from './auto-run-rules';
import { autoRunKindName, autoRunResultName, clipText } from './auto-run-prompts';

/**
 * 자동 실행의 상태와 결과를 글로 — operator 에게 가는 보고와 MCP 가 쓴다(한국어 · 영어). 화면은 네 언어의 자기 문장을 쓴다
 * (`apps/client/src/auto-runs/autoRuns.logic.ts`). 순수 함수다.
 */

type SkipWriter = (skip: AutoSkipReason, when: string) => string;

const quoted = (title: string | undefined, lang: AnnouncementLanguage) => (title ? (lang === 'ko' ? `: '${title}'` : `: "${title}"`) : '');

const IN_USE: Record<AnnouncementLanguage, Record<string, string>> = {
  ko: { ticket: '진행 중인 티켓이 있습니다', mission: '진행 중인 미션이 있습니다', qa: 'QA 가 돌고 있습니다', security: '보안 점검이 돌고 있습니다', action: '액션이 돌고 있습니다', auto_run: '같은 저장소에서 다른 자동 실행이 돌고 있습니다' },
  en: { ticket: 'A ticket is in progress', mission: 'A mission is in progress', qa: 'QA is running', security: 'A security check is running', action: 'An action is running', auto_run: 'Another auto run is working in the same repository' },
};

const REPO_STATE: Record<AnnouncementLanguage, Record<string, string>> = {
  ko: { missing: '프로젝트 폴더에 저장소가 없습니다', not_git: '프로젝트 폴더가 git 저장소가 아닙니다', bare: '작업 폴더가 없는 저장소입니다', unreadable: '저장소 상태를 읽지 못했습니다', operation: '끝나지 않은 git 작업이 있습니다', detached: '브랜치가 아닌 커밋이 체크아웃돼 있습니다', other_branch: '다른 브랜치가 체크아웃돼 있습니다', diverged: '원격과 갈라져 있습니다' },
  en: { missing: 'There is no repository in the project folder', not_git: 'The project folder is not a git repository', bare: 'The repository has no working folder', unreadable: 'The state of the repository could not be read', operation: 'A git operation is not finished', detached: 'A commit is checked out instead of a branch', other_branch: 'Another branch is checked out', diverged: 'The branch has diverged from the remote' },
};

const REST: Record<AnnouncementLanguage, Record<string, string>> = {
  ko: { limit: '사용 한도', login: '로그인 문제', start_failed: '세션을 열지 못함', low_disk: '디스크 부족' },
  en: { limit: 'usage limit', login: 'login problem', start_failed: 'sessions did not open', low_disk: 'not enough disk space' },
};

/** 그 호스트와 CLI 로는 사람 없이 일할 수 없는 까닭(`UnattendedProblem`). */
const UNUSABLE: Record<AnnouncementLanguage, Record<string, (host: string) => string>> = {
  ko: {
    cli_not_unattended: () => '이 CLI 에는 묻지 않고 일하는 모드가 없어, 사람이 없을 때 일할 수 없습니다',
    cli_not_on_host: (host) => `${host} 에서 이 CLI 의 세션을 열 수 없습니다`,
    manager_too_old: (host) => `${host} 의 Agent Manager 가 오래돼, 묻지 않고 일하는 세션을 열 수 없습니다`,
  },
  en: {
    cli_not_unattended: () => 'This CLI has no permission mode that runs without asking, so it cannot work while nobody is there',
    cli_not_on_host: (host) => `${host} cannot open sessions of this CLI right now`,
    manager_too_old: (host) => `The Agent Manager on ${host} is too old to open sessions that never ask; update it first`,
  },
};

export const unusableText = (problem: string, host: string, lang: AnnouncementLanguage): string => UNUSABLE[lang][problem]?.(host) ?? problem;

const SKIP: Record<AnnouncementLanguage, Record<string, SkipWriter>> = {
  ko: {
    running: () => '자동 실행이 돌고 있습니다',
    run_waiting: (skip, when) => (skip.host ? `자동 실행이 이어서 하려고 ${skip.host} 에서 다른 자동 실행이 끝나기를 기다리고 있습니다` : `자동 실행이 기다리고 있습니다${when && ` (${when} 에 이어서)`}`),
    paused: () => '자동 실행을 모두 멈춰 두었습니다',
    no_agent: () => '맡을 에이전트가 없습니다',
    chosen_gone: () => '이 프로젝트가 고른 에이전트가 모두 삭제됐습니다 — 다시 고르거나 공통 에이전트로 되돌려야 합니다',
    chosen_off: (skip) => `이 프로젝트가 고른 에이전트가 꺼져 있습니다: ${skip.agent}`,
    base_branch: (skip) => `기준 브랜치가 ${skip.branch} 입니다 — AWB 세션은 main 이나 master 에서만 일합니다`,
    no_folder: (skip) => (skip.host ? `${skip.host} 에 이 프로젝트의 폴더가 없습니다` : '에이전트의 호스트에 이 프로젝트의 폴더가 없습니다'),
    agent_unusable: (skip) => `'${skip.agent}' 에이전트에 맡길 수 없습니다 — ${unusableText(skip.what ?? '', skip.host ?? '', 'ko')}`,
    recent_commit: (skip, when) => `마지막 커밋이 최소 기간 안입니다${when && ` (${when} 까지)`}${skip.host ? ` · ${skip.host} 에 있는 푸시하지 않은 커밋` : ''}`,
    recent_run: (_, when) => `마지막 실행이 최소 기간 안입니다${when && ` (${when} 까지)`}`,
    in_use: (skip) => (skip.what === 'recent_session' ? `${skip.host} 에서 방금까지 쓰던 세션이 있습니다${quoted(skip.title, 'ko')}`
      : `${IN_USE.ko[skip.what ?? ''] ?? `${skip.host ? `${skip.host} 의 ` : ''}세션이 쓰고 있습니다`}${quoted(skip.title, 'ko')}`),
    agent_resting: (skip, when) => `'${skip.agent}' 에이전트가 쉬고 있습니다 — ${REST.ko[skip.what ?? ''] ?? skip.what}${when && ` (${when} 까지)`}`,
    no_slot: () => '에이전트에 빈자리가 없습니다',
    host_full: (skip) => `${skip.host} 에서 다른 자동 실행이 끝나기를 기다립니다 — 한 호스트에서 한 번에 ${skip.count}개까지 돕니다`,
    remote_unreadable: (skip) => `원격 저장소를 읽지 못했습니다: ${skip.detail ?? ''}`,
    host_silent: (skip) => `${skip.host} 호스트가 답하지 않아 거기서 돌고 있는지 알 수 없습니다`,
    host_offline: (skip) => `${skip.host} 호스트가 꺼져 있습니다`,
    repo_state: (skip) => `${skip.host} — ${REPO_STATE.ko[skip.detail ?? ''] ?? skip.detail}${skip.branch ? ` (${skip.branch})` : ''}`,
    dirty: (skip) => `${skip.host} 의 폴더에 커밋하지 않은 변경이 ${skip.count}개 있습니다${skip.files?.length ? `: ${skip.files.join(', ')}` : ''}`,
    unpushed_elsewhere: (skip) => `${skip.host} 에 푸시하지 않은 커밋이 ${skip.count}개 있습니다`,
    low_disk: (skip) => `${skip.host} 의 빈 디스크가 ${skip.count}GB 뿐입니다`,
    checking: () => '호스트를 확인하는 중입니다',
  },
  en: {
    running: () => 'An auto run is working on it',
    run_waiting: (skip, when) => (skip.host ? `Its auto run goes on when another auto run on ${skip.host} finishes` : `Its auto run is waiting${when && ` (goes on at ${when})`}`),
    paused: () => 'All auto runs are paused',
    no_agent: () => 'No agent is designated',
    chosen_gone: () => 'Every agent chosen for this project was deleted; choose again or go back to the common agents (save_project auto_agents)',
    chosen_off: (skip) => `The agents chosen for this project are off: ${skip.agent}`,
    base_branch: (skip) => `Its base branch is ${skip.branch}; AWB sessions work only on main or master`,
    no_folder: (skip) => `The project has no folder on ${skip.host ?? 'the host of any agent'}`,
    agent_unusable: (skip) => `Agent "${skip.agent}" cannot take it: ${unusableText(skip.what ?? '', skip.host ?? '', 'en')}`,
    recent_commit: (skip, when) => `The last commit is within the minimum interval${when && ` (until ${when})`}${skip.host ? `; it is an unpushed commit on ${skip.host}` : ''}`,
    recent_run: (_, when) => `The last run is within the minimum interval${when && ` (until ${when})`}`,
    in_use: (skip) => (skip.what === 'recent_session' ? `A session was in use on ${skip.host} until just now${quoted(skip.title, 'en')}`
      : `${IN_USE.en[skip.what ?? ''] ?? `A session is working in it${skip.host ? ` on ${skip.host}` : ''}`}${quoted(skip.title, 'en')}`),
    agent_resting: (skip, when) => `Agent "${skip.agent}" is resting: ${REST.en[skip.what ?? ''] ?? skip.what}${when && ` (until ${when})`}`,
    no_slot: () => 'Every agent slot is taken',
    host_full: (skip) => `Waiting for another auto run on ${skip.host} to finish; the limit is ${skip.count} at once on one host (max_per_host)`,
    remote_unreadable: (skip) => `The remote repository could not be read: ${skip.detail ?? ''}`,
    host_silent: (skip) => `Host ${skip.host} is connected but did not answer, so work may be running there`,
    host_offline: (skip) => `Host ${skip.host} is off`,
    repo_state: (skip) => `${skip.host}: ${REPO_STATE.en[skip.detail ?? ''] ?? skip.detail}${skip.branch ? ` (${skip.branch})` : ''}`,
    dirty: (skip) => `The folder on ${skip.host} has ${skip.count} uncommitted change(s)${skip.files?.length ? `: ${skip.files.join(', ')}` : ''}`,
    unpushed_elsewhere: (skip) => `${skip.host} has ${skip.count} unpushed commit(s)`,
    low_disk: (skip) => `${skip.host} has only ${skip.count} GB of free disk space`,
    checking: () => 'The hosts are being checked',
  },
};

/** 건너뛰는 까닭 한 문장. */
export function skipText(skip: AutoSkipReason, lang: AnnouncementLanguage, zone: string): string {
  const write = SKIP[lang][skip.code];
  return write ? write(skip, skip.until ? formatLocal(new Date(skip.until), zone) : '') : skip.code;
}

const ERROR: Record<AnnouncementLanguage, Record<string, string>> = {
  ko: {
    cancelled_in_session: '세션에서 멈췄습니다', too_long: '너무 오래 돌아 멈췄습니다', left_changes: '커밋하지 않은 변경이 폴더에 남았습니다', no_commit: '커밋했다고 했지만 새 커밋이 없습니다', no_report: '세션이 결과를 남기지 않았습니다',
    limit: '사용 한도에 걸렸습니다', login: '로그인에 문제가 있습니다', error: '오류로 끊겼습니다', interrupted: '중간에 끊겼습니다', turn_failed: '오류가 이어져 끝내지 못했습니다',
    host_gone: '호스트가 하루 넘게 돌아오지 않았습니다', gave_up: '너무 오래 기다려 그만두었습니다', project_gone: '프로젝트가 없어졌습니다', start_failed: '세션을 열지 못했습니다',
    low_disk: '디스크가 모자라 시작하지 않았습니다', agent_gone: '에이전트가 없어졌습니다', agent_off: '에이전트가 꺼졌습니다', agent_changed: '그 사이 이 프로젝트를 맡을 에이전트가 바뀌었습니다', option_off: '옵션이 꺼졌습니다', paused: '자동 실행을 멈춰 두었습니다',
    folder_busy: '그 사이 다른 세션이 폴더를 쓰기 시작했습니다', host_offline: '호스트의 연결이 끊겼습니다', server_restarted: 'AWB 가 다시 시작됐습니다',
  },
  en: {
    cancelled_in_session: 'It was stopped in the session', too_long: 'It ran too long and was stopped', left_changes: 'Uncommitted changes were left in the folder', no_commit: 'It reported a commit, but there is no new one', no_report: 'The session left no result',
    limit: 'It hit a usage limit', login: 'There is a login problem', error: 'An error cut it off', interrupted: 'It was cut off', turn_failed: 'Errors kept it from finishing',
    host_gone: 'The host did not come back for a day', gave_up: 'It waited too long and was given up', project_gone: 'The project no longer exists', start_failed: 'The session could not be opened',
    low_disk: 'It was not started because the disk is nearly full', agent_gone: 'The agent no longer exists', agent_off: 'The agent was turned off', agent_changed: 'The agents of this project were changed meanwhile', option_off: 'The option was turned off', paused: 'Auto runs were paused',
    folder_busy: 'Another session started using the folder', host_offline: 'The host was disconnected', server_restarted: 'AWB was restarted',
  },
};

export const runErrorText = (code: string, lang: AnnouncementLanguage): string => ERROR[lang][code] ?? code;

const ERROR_CHARS = 300;

/** 실행 하나를 얼마나 자세히 싣나 — 요약의 글자 수, 제안의 수와 글자 수, 세션의 주소. */
interface BlockSize {
  summary: number;
  notes: number;
  note: number;
  session: boolean;
}

const FULL: BlockSize = { summary: 700, notes: 5, note: 300, session: true };
/** 하루 보고는 실행이 많을수록 짧게 싣는다. 뺀 것은 operator 가 `list_auto_runs` 로 본다. */
const DIGEST_SIZES: readonly BlockSize[] = [
  FULL,
  { summary: 300, notes: 3, note: 150, session: true },
  { summary: 120, notes: 0, note: 0, session: false },
  { summary: 0, notes: 0, note: 0, session: false },
];

function notes(label: string, items: readonly string[] | null, lang: AnnouncementLanguage, size: BlockSize): string[] {
  if (!items?.length) return [];
  if (!size.notes) return [lang === 'ko' ? `${label} ${items.length}건` : `${label}: ${items.length}`];
  const more = items.length - size.notes;
  return [`${label}:`, ...items.slice(0, size.notes).map((item) => `- ${clipText(item.replace(/\s+/g, ' '), size.note)}`),
    ...(more > 0 ? [lang === 'ko' ? `- 그 밖에 ${more}건` : `- ${more} more`] : [])];
}

/** 보고에 싣는 실행 하나. */
export function runBlock(run: AutoRun, lang: AnnouncementLanguage, size: BlockSize = FULL): string {
  const ko = lang === 'ko';
  const minutes = run.started_at && run.finished_at ? Math.max(1, Math.round((new Date(run.finished_at).getTime() - new Date(run.started_at).getTime()) / 60_000)) : null;
  const head = [
    run.project_name, autoRunKindName(run.kind, lang), run.finished_at ? autoRunResultName(run, lang) : ko ? '기다리는 중' : 'waiting',
    `${run.agent_name} (${run.host_name})`, ...(minutes === null ? [] : [ko ? `${minutes}분` : `${minutes} min`]),
  ].join(' · ');
  const error = run.error && size.summary ? `: ${clipText(run.error.replace(/\s+/g, ' '), Math.min(ERROR_CHARS, size.summary))}` : '';
  const problem = run.error_code ? `${runErrorText(run.error_code, lang)}${error}` : '';
  return [
    head,
    ...(run.summary && size.summary ? [clipText(run.summary, size.summary)] : []),
    ...(problem ? [`${ko ? '문제' : 'Problem'}: ${problem}`] : []),
    ...notes(ko ? '사용자가 정할 것' : 'For the user to decide', run.decisions, lang, size),
    ...notes(ko ? '제안' : 'Proposals', run.proposals, lang, size),
    ...(run.session_id && size.session ? [`${ko ? '세션' : 'Session'}: ${sessionPath(run.manager_id, run.cli, run.session_id)} (manager_id="${run.manager_id}", cli="${run.cli}", session_id="${run.session_id}")`] : []),
  ].join('\n');
}

/** 바로 알리는 실행의 한 줄. */
export function noticeHeadline(run: AutoRun, lang: AnnouncementLanguage): string {
  const kind = autoRunKindName(run.kind, lang);
  if (lang === 'ko') {
    if (run.error_code === 'login') return `자동 실행 에이전트 '${run.agent_name}' 의 로그인에 문제가 있어 쉬고 있습니다.`;
    if (run.error_code === 'start_failed') return `자동 실행 에이전트 '${run.agent_name}' 의 세션이 여러 번 이어서 열리지 않아 쉬고 있습니다.`;
    if (run.decisions?.length) return `'${run.project_name}' 프로젝트의 ${kind}에서 정해 주실 것이 ${run.decisions.length}건 있습니다.`;
    return `'${run.project_name}' 프로젝트에서 ${kind} 실행이 이어서 ${run.outcome === 'blocked' ? '막혔습니다' : '실패했습니다'}.`;
  }
  if (run.error_code === 'login') return `Auto-run agent "${run.agent_name}" is resting because of a login problem.`;
  if (run.error_code === 'start_failed') return `Auto-run agent "${run.agent_name}" is resting because its sessions keep failing to open.`;
  if (run.decisions?.length) return `${kind} of "${run.project_name}" needs ${run.decisions.length} decision(s) from you.`;
  return `${kind} of "${run.project_name}" ${run.outcome === 'blocked' ? 'was blocked' : 'failed'} again.`;
}

export interface BlockedProject {
  name: string;
  skip: AutoSkipReason;
}

/** 하루 보고의 한 줄. */
export function digestHeadline(runs: readonly AutoRun[], blocked: readonly BlockedProject[], lang: AnnouncementLanguage): string {
  const count = new Map<string, number>();
  for (const run of runs) {
    const name = autoRunResultName(run, lang);
    count.set(name, (count.get(name) ?? 0) + 1);
  }
  const results = [...count].map(([name, n]) => (lang === 'ko' ? `${name} ${n}건` : `${n} ${name}`)).join(', ');
  const stuck = blocked.length ? (lang === 'ko' ? `막혀 있는 프로젝트 ${blocked.length}곳` : `${blocked.length} project(s) blocked`) : '';
  if (lang === 'ko') return `자동 실행 하루 보고: ${[runs.length ? `${runs.length}건 (${results})` : '', stuck].filter(Boolean).join(', ')}.`;
  return `Daily auto-run report: ${[runs.length ? `${runs.length} run(s) (${results})` : '', stuck].filter(Boolean).join(', ')}.`;
}

/** 하루 보고의 내용. 보고 한 건의 상한을 넘으면 뒤가 잘려 어느 실행은 아예 빠지므로, 다 들어갈 때까지 저마다 짧게 줄인다. */
export function digestDetail(runs: readonly AutoRun[], blocked: readonly BlockedProject[], lang: AnnouncementLanguage, zone: string): string {
  const stuck = blocked.length ? [[
    lang === 'ko' ? '사람이 풀어야 시작할 수 있는 프로젝트:' : 'Projects a person has to unblock:',
    ...blocked.map((item) => `- ${item.name}: ${skipText(item.skip, lang, zone)}`),
  ].join('\n')] : [];
  const written = (size: BlockSize) => [...stuck, ...runs.map((run) => runBlock(run, lang, size))].join('\n\n');
  const fitting = DIGEST_SIZES.find((size) => written(size).length <= PROJECT_CHECK_REPORT_CHARS);
  return written(fitting ?? DIGEST_SIZES[DIGEST_SIZES.length - 1]);
}
