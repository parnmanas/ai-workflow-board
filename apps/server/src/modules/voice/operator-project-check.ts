import { createHash } from 'node:crypto';
import type { AccountProjectCheck, CheckedRepository, CheckedSessionRef, CheckedWorktree, HostProjectCheck } from '../agent-sessions/project-check';
import type { AnnouncementLanguage } from './announcement-text';

/**
 * 정기 프로젝트 점검의 순수 규칙(docs/project-check.md "operator 의 정기 점검"): 언제 도는가, 무엇을 보고에서
 * 빼는가, 지난 점검과 무엇이 달라졌는가, operator 에게 보내는 글. 시간과 저장은 `OperatorProjectCheckService` 가 맡는다.
 */

const HOUR_MS = 60 * 60_000;
/** 한 호스트도 확인하지 못했을 때 다시 해 보는 간격. */
export const PROJECT_CHECK_RETRY_MS = 30 * 60_000;
/** 보고 한 건에 자세히 싣는 저장소 수 — 나머지는 개수만. */
export const PROJECT_CHECK_REPORTED_REPOS = 15;
/** 보고 본문의 상한. */
export const PROJECT_CHECK_DETAIL_CHARS = 7000;
const MAX_STAMP_ENTRIES = 400;
const MAX_SUB_ITEMS = 4;
const MAX_FILE_EXAMPLES = 3;

export interface ProjectCheckStamp {
  /** 마지막으로 점검을 마친 시각(ms). 아직 없으면 0. */
  last_run_at: number;
  /** 마지막으로 시도한 시각(ms) — 한 호스트도 확인하지 못한 시도는 이것만 바꾼다. */
  last_attempt_at: number;
  /** 지난 점검에서 정리 안 된 채 남아 있던 저장소 → 그때의 상태 지문. */
  reported: Record<string, string>;
}

export function parseProjectCheckStamp(raw: string | null | undefined): ProjectCheckStamp | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    if (!Number.isFinite(value?.last_run_at) || !Number.isFinite(value?.last_attempt_at)) return null;
    const reported: Record<string, string> = {};
    if (value.reported && typeof value.reported === 'object') {
      for (const [key, print] of Object.entries(value.reported)) {
        if (typeof print === 'string') reported[key] = print;
      }
    }
    return { last_run_at: value.last_run_at, last_attempt_at: value.last_attempt_at, reported };
  } catch {
    return null;
  }
}

/**
 * 지금 점검할 때인가. 처음 켜면 곧바로 한 번 돌고, 그 뒤로는 마지막으로 마친 때부터 `intervalHours` 가 지나야 한다.
 * 마치지 못한 시도(호스트가 모두 꺼져 있었다) 뒤에는 `PROJECT_CHECK_RETRY_MS` 를 기다린다.
 */
export function projectCheckDue(stamp: ProjectCheckStamp | null, intervalHours: number, now: number): boolean {
  if (!stamp) return true;
  // 시계가 뒤로 갔으면 기록을 믿지 않는다 — 다음 점검이 끝없이 밀리지 않게.
  if (stamp.last_run_at > now || stamp.last_attempt_at > now) return true;
  if (stamp.last_attempt_at > stamp.last_run_at && now - stamp.last_attempt_at < PROJECT_CHECK_RETRY_MS) return false;
  return now - stamp.last_run_at >= intervalHours * HOUR_MS;
}

const repoKey = (managerId: string, path: string) => `${managerId}\n${path}`;

function treeHasLeftover(tree: CheckedWorktree): boolean {
  if (tree.prunable) return false;
  return tree.staged + tree.unstaged + tree.untracked + tree.conflicted > 0
    || (tree.ahead ?? 0) > 0 || (tree.unpushed_commits ?? 0) > 0 || !!tree.operation;
}

const treePrint = (tree: CheckedWorktree) => [
  tree.path, tree.branch, tree.head, tree.staged, tree.unstaged, tree.untracked, tree.conflicted,
  tree.ahead, tree.unpushed_commits, tree.operation,
];

/** 저장소 상태의 지문 — 지난 점검과 같으면 "그대로", 다르면 "달라짐". `behind` 는 넣지 않는다(원격이 움직인 것은 이 저장소의 일이 아니다). */
export function repositoryFingerprint(repo: CheckedRepository): string {
  const state = [
    repo.leftovers.filter((code) => code !== 'behind'),
    treePrint(repo.main),
    repo.stash_count,
    repo.worktrees.filter(treeHasLeftover).map(treePrint),
    repo.branches.map((branch) => [branch.name, branch.unpushed_commits]),
  ];
  return createHash('sha256').update(JSON.stringify(state)).digest('hex').slice(0, 16);
}

export type RepositoryChange = 'new' | 'changed' | 'same';

export interface ReportedRepository {
  manager_id: string;
  host: string;
  repo: CheckedRepository;
  change: RepositoryChange;
}

export interface ProjectCheckFindings {
  /** 보고할 저장소 — 끝나지 않은 것이 있고, 지금 작업 중인 세션이 없다. 새로 생긴 것 · 달라진 것이 먼저다. */
  repositories: ReportedRepository[];
  /** 끝나지 않은 것이 있지만 세션이 작업 중이라 뺀 저장소 수. */
  in_use: number;
  /** 호스트별, pull 만 하면 되는 저장소 수(0 은 뺀다). */
  behind_only: Array<{ host: string; count: number }>;
  /** 확인하지 못한 호스트. */
  unchecked: HostProjectCheck[];
  checked_hosts: number;
  /** 시간·개수 한도로 일부 저장소를 검사하지 못한 호스트 이름. */
  truncated: string[];
  /** 다음 점검이 견줄 지문. */
  fingerprints: Record<string, string>;
}

const CHANGE_ORDER: Record<RepositoryChange, number> = { new: 0, changed: 1, same: 2 };

/**
 * 점검 결과에서 보고할 것을 고른다. **빼는 것**: 그 저장소(또는 그 하위 폴더 · worktree)에서 지금 턴 중인 세션이 있는
 * 저장소(`in_use`), 남은 것이 없거나 pull 만 하면 되는 저장소. `previous` 는 지난 점검의 지문이다.
 */
export function projectCheckFindings(check: AccountProjectCheck, previous: Record<string, string> = {}): ProjectCheckFindings {
  const repositories: ReportedRepository[] = [];
  const fingerprints: Record<string, string> = {};
  const behindOnly: Array<{ host: string; count: number }> = [];
  const truncated: string[] = [];
  const unchecked: HostProjectCheck[] = [];
  const keep = (key: string) => {
    if (previous[key] !== undefined) fingerprints[key] = previous[key];
  };
  let inUse = 0;
  for (const host of check.hosts) {
    if (host.status !== 'checked') {
      unchecked.push(host);
      // 이번에 못 본 호스트의 기록은 남긴다 — 다음에 볼 때 "새로 생김" 으로 다시 세지 않게.
      for (const key of Object.keys(previous)) if (key.startsWith(`${host.manager_id}\n`)) keep(key);
      continue;
    }
    if (host.truncated) truncated.push(host.host);
    let behind = 0;
    for (const repo of host.repositories) {
      const key = repoKey(host.manager_id, repo.path);
      if (!repo.unfinished) {
        if (repo.leftovers.includes('behind')) behind += 1;
        continue;
      }
      if (repo.in_use) {
        inUse += 1;
        keep(key);
        continue;
      }
      const print = repositoryFingerprint(repo);
      fingerprints[key] = print;
      const before = previous[key];
      repositories.push({ manager_id: host.manager_id, host: host.host, repo, change: before === undefined ? 'new' : before === print ? 'same' : 'changed' });
    }
    if (behind) behindOnly.push({ host: host.host, count: behind });
  }
  repositories.sort((a, b) => CHANGE_ORDER[a.change] - CHANGE_ORDER[b.change] || a.host.localeCompare(b.host) || a.repo.path.localeCompare(b.repo.path));
  const kept = Object.entries(fingerprints).slice(0, MAX_STAMP_ENTRIES);
  return {
    repositories,
    in_use: inUse,
    behind_only: behindOnly,
    unchecked,
    checked_hosts: check.hosts.length - unchecked.length,
    truncated,
    fingerprints: Object.fromEntries(kept),
  };
}

// ─── 보고 글 ──────────────────────────────────────────────────────────────

type Lang = AnnouncementLanguage;

function perHost(findings: ProjectCheckFindings): Array<{ host: string; count: number }> {
  const counts = new Map<string, number>();
  for (const item of findings.repositories) counts.set(item.host, (counts.get(item.host) ?? 0) + 1);
  return [...counts].map(([host, count]) => ({ host, count })).sort((a, b) => b.count - a.count || a.host.localeCompare(b.host));
}

/** 한 줄 요약 — 보고 항목의 제목이자, operator 에게 닿지 못했을 때 그대로 나가는 알림 문장. */
export function projectCheckHeadline(findings: ProjectCheckFindings, lang: Lang): string {
  const total = findings.repositories.length;
  const hosts = perHost(findings);
  if (lang === 'ko') {
    return `프로젝트 점검: 정리 안 된 저장소 ${total}곳 (${hosts.map((h) => `${h.host} ${h.count}곳`).join(', ')})`;
  }
  return `Project check: ${total} ${total === 1 ? 'repository' : 'repositories'} with unfinished work (${hosts.map((h) => `${h.host} ${h.count}`).join(', ')})`;
}

const examples = (files: readonly string[]) => files.slice(0, MAX_FILE_EXAMPLES).join(', ');

/** 한 worktree 에 남은 것들 — "커밋 안 된 변경 3개(staged 1 · 수정 2; 예: a.ts), 푸시 안 된 커밋 2개". */
function treeItems(tree: CheckedWorktree, lang: Lang): string[] {
  const ko = lang === 'ko';
  const items: string[] = [];
  if (tree.error) items.push(ko ? `상태를 읽지 못함(${tree.error})` : `state could not be read (${tree.error})`);
  const changed = tree.staged + tree.unstaged + tree.conflicted;
  if (changed) {
    const parts = [
      tree.staged ? `staged ${tree.staged}` : '',
      tree.unstaged ? (ko ? `수정 ${tree.unstaged}` : `modified ${tree.unstaged}`) : '',
      tree.conflicted ? (ko ? `충돌 ${tree.conflicted}` : `conflicted ${tree.conflicted}`) : '',
    ].filter(Boolean).join(' · ');
    const sample = examples([...tree.staged_files, ...tree.unstaged_files]);
    items.push(ko
      ? `커밋 안 된 변경 ${changed}개(${parts}${sample ? `; 예: ${sample}` : ''})`
      : `${changed} uncommitted change(s) (${parts}${sample ? `; e.g. ${sample}` : ''})`);
  }
  if (tree.untracked) {
    const sample = examples(tree.untracked_files);
    items.push(ko
      ? `추적 안 되는 파일 ${tree.untracked}개${sample ? `(예: ${sample})` : ''}`
      : `${tree.untracked} untracked file(s)${sample ? ` (e.g. ${sample})` : ''}`);
  }
  if ((tree.ahead ?? 0) > 0) items.push(ko ? `푸시 안 된 커밋 ${tree.ahead}개` : `${tree.ahead} unpushed commit(s)`);
  if ((tree.unpushed_commits ?? 0) > 0) {
    const why = tree.detached
      ? (ko ? '어느 브랜치에도 없음' : 'on no branch')
      : tree.upstream_gone ? (ko ? 'upstream 이 사라짐' : 'upstream is gone') : (ko ? 'upstream 없음' : 'no upstream');
    items.push(ko ? `어느 원격에도 없는 커밋 ${tree.unpushed_commits}개(${why})` : `${tree.unpushed_commits} commit(s) on no remote (${why})`);
  }
  if (tree.operation) items.push(ko ? `${tree.operation} 진행 중` : `${tree.operation} in progress`);
  return items;
}

function ago(iso: string | null, now: number, lang: Lang): string {
  const at = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(at) || at > now) return '';
  const hours = Math.floor((now - at) / HOUR_MS);
  if (hours < 1) return lang === 'ko' ? '1시간 이내' : 'within the hour';
  if (hours < 48) return lang === 'ko' ? `${hours}시간 전` : `${hours} h ago`;
  return lang === 'ko' ? `${Math.floor(hours / 24)}일 전` : `${Math.floor(hours / 24)} d ago`;
}

function sessionLine(ref: CheckedSessionRef, managerId: string, now: number, lang: Lang): string {
  const title = ref.title ? (lang === 'ko' ? ` '${ref.title}'` : ` "${ref.title}"`) : '';
  const when = ago(ref.last_used_at, now, lang);
  return `${lang === 'ko' ? '마지막 세션' : 'Last session'}: ${ref.cli}${title}${when ? ` · ${when}` : ''} — manager_id="${managerId}", cli="${ref.cli}", session_id="${ref.session_id}"`;
}

const CHANGE_LABEL: Record<Lang, Record<RepositoryChange, string>> = {
  ko: { new: '새로 발견', changed: '지난 점검 뒤 달라짐', same: '지난 점검과 같음' },
  en: { new: 'new', changed: 'changed since the last check', same: 'same as the last check' },
};

/** 저장소 하나 — 첫 줄(호스트 · 경로 · 브랜치 · 지난 점검과의 차이)과 남은 것들. */
export function repositoryLines(item: ReportedRepository, now: number, lang: Lang): string[] {
  const ko = lang === 'ko';
  const { repo } = item;
  const branch = repo.main.detached ? 'detached HEAD' : (repo.main.branch || '?');
  const lines = [`[${item.host}] ${repo.path}${repo.project ? ` — ${repo.project}` : ''} · ${branch} · ${CHANGE_LABEL[lang][item.change]}`];
  const push = (text: string) => lines.push(`- ${text}`);
  for (const text of treeItems(repo.main, lang)) push(text);
  if (repo.main.detached) push(ko ? 'HEAD 가 브랜치에 붙어 있지 않음(detached)' : 'HEAD is detached');
  if (repo.lfs.unpushed_files) push(ko ? `푸시 안 된 커밋에 LFS 파일 ${repo.lfs.unpushed_files}개` : `${repo.lfs.unpushed_files} LFS file(s) in the unpushed commits`);
  if (repo.stash_count) push(`stash ${ko ? `${repo.stash_count}개` : `× ${repo.stash_count}`}${repo.stashes[0] ? ` (${repo.stashes[0]})` : ''}`);
  const trees = repo.worktrees.filter(treeHasLeftover);
  for (const tree of trees.slice(0, MAX_SUB_ITEMS)) {
    push(`worktree ${tree.path} [${tree.detached ? 'detached' : (tree.branch || '?')}]: ${treeItems(tree, lang).join(', ')}`);
  }
  if (trees.length > MAX_SUB_ITEMS) push(ko ? `그 밖의 worktree ${trees.length - MAX_SUB_ITEMS}개에도 남은 것 있음` : `${trees.length - MAX_SUB_ITEMS} more worktree(s) with leftovers`);
  for (const b of repo.branches.slice(0, MAX_SUB_ITEMS)) {
    push(ko
      ? `브랜치 ${b.name}: 푸시 안 된 커밋 ${b.unpushed_commits}개${b.upstream ? '' : ' (upstream 없음)'}`
      : `branch ${b.name}: ${b.unpushed_commits} unpushed commit(s)${b.upstream ? '' : ' (no upstream)'}`);
  }
  const moreBranches = repo.branches.length - Math.min(repo.branches.length, MAX_SUB_ITEMS) + repo.branches_omitted;
  if (moreBranches > 0) push(ko ? `그 밖의 브랜치 ${moreBranches}개에도 푸시 안 된 커밋 있음` : `${moreBranches} more branch(es) with unpushed commits`);
  if ((repo.main.behind ?? 0) > 0) push(ko ? `원격보다 ${repo.main.behind}커밋 뒤처짐` : `${repo.main.behind} commit(s) behind the remote`);
  else if (repo.main.remote_unfetched) push(ko ? '원격에 아직 받지 않은 커밋 있음' : 'the remote has commits not fetched yet');
  if (repo.remote_check.attempted && !repo.remote_check.ok) {
    push(ko
      ? `원격에 묻지 못함(${repo.remote_check.reason || 'failed'}) — 앞섬·뒤처짐은 마지막 fetch 기준`
      : `remote not reached (${repo.remote_check.reason || 'failed'}) — ahead/behind is as of the last fetch`);
  }
  if (repo.last_session) push(sessionLine(repo.last_session, item.manager_id, now, lang));
  return lines;
}

const UNCHECKED_LABEL: Record<Lang, Record<string, string>> = {
  ko: { offline: '꺼져 있음', unsupported: 'Agent Manager 업데이트 필요', timeout: '시간 초과', failed: '오류' },
  en: { offline: 'offline', unsupported: 'Agent Manager update needed', timeout: 'timed out', failed: 'error' },
};

/** 보고 본문 — 저장소별로 남은 것, 그리고 덧붙이는 줄(확인 못 한 호스트 · 작업 중이라 뺀 수 · pull 만 필요한 수). */
export function composeProjectCheckDetail(findings: ProjectCheckFindings, now: number, lang: Lang): string {
  const ko = lang === 'ko';
  const lines: string[] = [];
  const shown = findings.repositories.slice(0, PROJECT_CHECK_REPORTED_REPOS);
  for (const item of shown) {
    if (lines.length) lines.push('');
    lines.push(...repositoryLines(item, now, lang));
  }
  const rest = findings.repositories.length - shown.length;
  const notes: string[] = [];
  if (rest > 0) notes.push(ko ? `그 밖에 ${rest}곳 더 있음 — check_host_projects 로 전체를 본다.` : `${rest} more — see all of them with check_host_projects.`);
  if (findings.unchecked.length) {
    const list = findings.unchecked.map((host) => `${host.host}(${UNCHECKED_LABEL[lang][host.status] || host.status})`).join(', ');
    notes.push(ko ? `확인 못 한 호스트: ${list}` : `Hosts not checked: ${list}`);
  }
  if (findings.truncated.length) {
    notes.push(ko ? `시간 한도로 일부 저장소를 보지 못한 호스트: ${findings.truncated.join(', ')}` : `Hosts where the time budget left some repositories unchecked: ${findings.truncated.join(', ')}`);
  }
  if (findings.in_use) notes.push(ko ? `세션이 작업 중이라 뺀 저장소: ${findings.in_use}곳` : `Left out because a session is working there: ${findings.in_use}`);
  if (findings.behind_only.length) {
    const list = findings.behind_only.map((h) => (ko ? `${h.host} ${h.count}곳` : `${h.host} ${h.count}`)).join(', ');
    notes.push(ko ? `pull 만 하면 되는 저장소: ${list}` : `Only need a pull: ${list}`);
  }
  if (notes.length) lines.push('', ...notes);
  const text = lines.join('\n');
  return text.length <= PROJECT_CHECK_DETAIL_CHARS ? text : `${text.slice(0, PROJECT_CHECK_DETAIL_CHARS).trimEnd()}\n…(${ko ? '생략 — check_host_projects 로 전체를 본다' : 'truncated — see check_host_projects'})`;
}
