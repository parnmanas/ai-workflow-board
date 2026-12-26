// AWB memory — 화면의 순수 로직(docs/memory.md). 테스트: test/awb-memory-logic.test.mjs.
import { t as translate } from '../../i18n/core';
import type {
  AwbMemoryCopying, AwbMemoryEntry, AwbMemoryFolderRef, AwbMemoryFolderState, AwbMemoryHostStatus, AwbMemoryIssue, AwbMemoryLimits, AwbMemoryOverview, AwbMemoryProposal, AwbMemoryScope, AwbMemoryVersion,
} from '../../types';

/** 서버 MEMORY_NAME_RE 와 같은 규칙 — 이름이 호스트의 파일 이름이 된다. */
const NAME_RE = /^[A-Za-z0-9가-힣][A-Za-z0-9가-힣._-]{0,99}$/;

export function memoryNameError(name: string): string | null {
  const value = name.trim();
  if (!value) return translate('Give the entry a name.');
  if (!NAME_RE.test(value) || value.toLowerCase() === 'memory') {
    return translate('Use letters, digits, dots, dashes or underscores — the name becomes the file name on each host.');
  }
  return null;
}

// ─── 응답 다듬기 ─────────────────────────────────────────────────────────────
// 화면은 서버가 준 모양을 믿지 않는다. 배포 직후의 옛 서버, 옛 매니저가 채운 상태, 프록시가 돌려준 엉뚱한 본문에도
// 페이지 전체가 깨지지 않고 빈 칸으로 보이게 여기서 한 번 채운다.

const list = <T>(value: unknown): T[] => (Array.isArray(value) ? value as T[] : []);
const record = (value: unknown): Record<string, any> => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {});
const num = (value: unknown, fallback: number): number => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);

/** 서버 memory-format.ts 의 값. 응답에 없을 때만 쓴다. */
export const DEFAULT_MEMORY_LIMITS: AwbMemoryLimits = {
  description: 300, hook: 500, body_bytes: 64 * 1024, index_lines: 200, index_warn_lines: 170, index_bytes: 25_000, index_warn_bytes: 23_000, types: [],
};

const folderRefs = (raw: unknown) => list<Record<string, any>>(raw).filter((f) => f && typeof f.host_id === 'string' && typeof f.path === 'string')
  .map((f) => ({ host_id: f.host_id as string, path: f.path as string }));

/** 호스트 하나의 폴더 하나를 가리키는 키 — 서버의 folderKey 와 같이 Windows 경로는 대소문자와 빗금 방향을 가리지 않는다. */
export function folderRefKey(f: AwbMemoryFolderRef): string {
  const path = f.path.trim().replace(/[\\/]+$/, '');
  return `${f.host_id}|${/^[A-Za-z]:[\\/]/.test(path) || path.includes('\\') ? path.replace(/\\/g, '/').toLowerCase() : path}`;
}

export function normalizeCopying(raw: unknown): AwbMemoryCopying {
  const v = record(raw);
  const mode = v.mode === 'all' || v.mode === 'projects' ? v.mode : 'off';
  const ids = (value: unknown) => list<unknown>(value).filter((id): id is string => typeof id === 'string');
  return { mode, project_ids: ids(v.project_ids), other_folders: folderRefs(v.other_folders), paused_hosts: ids(v.paused_hosts), paused_folders: folderRefs(v.paused_folders) };
}

function normalizeHost(raw: unknown): AwbMemoryHostStatus | null {
  const h = record(raw);
  if (typeof h.host_id !== 'string' || !h.host_id) return null;
  return {
    host_id: h.host_id,
    name: typeof h.name === 'string' && h.name ? h.name : h.host_id.slice(0, 8),
    online: h.online === true,
    support: typeof h.support === 'string' ? h.support : 'unsupported',
    status: typeof h.status === 'string' ? h.status : 'pending',
    error: typeof h.error === 'string' ? h.error : '',
    synced_at: typeof h.synced_at === 'string' ? h.synced_at : null,
    attempted_at: typeof h.attempted_at === 'string' ? h.attempted_at : null,
    folders: list<Record<string, any>>(h.folders).filter((f) => f && typeof f.folder === 'string').map((f) => ({
      folder: f.folder, project_id: typeof f.project_id === 'string' && f.project_id ? f.project_id : null, label: typeof f.label === 'string' && f.label ? f.label : folderTail(f.folder),
      memory_dir: typeof f.memory_dir === 'string' ? f.memory_dir : '', entries: num(f.entries, 0), index_lines: num(f.index_lines, 0),
      ...(typeof f.index_bytes === 'number' ? { index_bytes: f.index_bytes } : {}), managed_lines: num(f.managed_lines, 0), withheld: num(f.withheld, 0),
    })),
    other_dirs: list<Record<string, any>>(h.other_dirs).filter((d) => d && typeof d.memory_dir === 'string').map((d) => ({ memory_dir: d.memory_dir, folder: typeof d.folder === 'string' ? d.folder : null, files: num(d.files, 0) })),
  };
}

function normalizeEntry<T extends Pick<AwbMemoryEntry, 'id' | 'name'>>(raw: unknown): T | null {
  const e = record(raw);
  if (typeof e.id !== 'string' || typeof e.name !== 'string') return null;
  const text = (key: string) => (typeof e[key] === 'string' ? e[key] : '');
  return {
    ...e,
    scope: (['shared', 'project', 'host', 'local'] as const).includes(e.scope) ? e.scope : 'shared',
    project_id: text('project_id'), host_id: text('host_id'), folder: text('folder'), description: text('description'), hook: text('hook'), type: text('type'),
    scope_reason: text('scope_reason'), scope_detail: text('scope_detail'), origin_host_id: text('origin_host_id'), origin_folder: text('origin_folder'),
    source: text('source'), source_host_id: text('source_host_id'), updated_at: text('updated_at'), created_at: text('created_at'),
  } as unknown as T;
}

/** `GET /accounts/:id/memory` 의 답 — 빠진 칸은 비우고, 모양이 틀린 항목은 버린다. */
export function normalizeOverview(raw: unknown): AwbMemoryOverview {
  const o = record(raw);
  const limits = record(o.limits);
  const review = record(o.review);
  return {
    copying: normalizeCopying(o.copying),
    other_folders: list<Record<string, any>>(o.other_folders).filter((f) => f && typeof f.host_id === 'string' && typeof f.path === 'string')
      .map((f) => ({ host_id: f.host_id, path: f.path, label: typeof f.label === 'string' && f.label ? f.label : folderTail(f.path) })),
    entries: list<unknown>(o.entries).map((e) => normalizeEntry<AwbMemoryEntry>(e)).filter((e): e is AwbMemoryEntry => !!e),
    folders: list<Record<string, any>>(o.folders).filter((f) => f && typeof f.id === 'string' && typeof f.path === 'string')
      .map((f) => ({ id: f.id, host_id: typeof f.host_id === 'string' ? f.host_id : '', path: f.path, label: typeof f.label === 'string' ? f.label : '' })),
    hosts: list<unknown>(o.hosts).map(normalizeHost).filter((h): h is AwbMemoryHostStatus => !!h),
    review: { issues: num(review.issues, 0), proposals: num(review.proposals, 0) },
    limits: {
      description: num(limits.description, DEFAULT_MEMORY_LIMITS.description), hook: num(limits.hook, DEFAULT_MEMORY_LIMITS.hook),
      body_bytes: num(limits.body_bytes, DEFAULT_MEMORY_LIMITS.body_bytes), index_lines: num(limits.index_lines, DEFAULT_MEMORY_LIMITS.index_lines),
      index_warn_lines: num(limits.index_warn_lines, DEFAULT_MEMORY_LIMITS.index_warn_lines), index_bytes: num(limits.index_bytes, DEFAULT_MEMORY_LIMITS.index_bytes),
      index_warn_bytes: num(limits.index_warn_bytes, DEFAULT_MEMORY_LIMITS.index_warn_bytes), types: list<unknown>(limits.types).filter((t): t is string => typeof t === 'string'),
    },
  };
}

/** `GET …/review` 의 답. 고를 것이 없는 모양의 항목은 버린다. */
export function normalizeReview(raw: unknown): { issues: AwbMemoryIssue[]; proposals: AwbMemoryProposal[] } {
  const r = record(raw);
  return {
    issues: list<Record<string, any>>(r.issues).filter((i) => i && typeof i.id === 'string' && typeof i.kind === 'string')
      .map((i) => ({ ...i, name: typeof i.name === 'string' ? i.name : '', path: typeof i.path === 'string' ? i.path : '', host_id: typeof i.host_id === 'string' ? i.host_id : '', status: typeof i.status === 'string' ? i.status : 'open', detail: typeof i.detail === 'string' ? i.detail : '', host_side: i.host_side && typeof i.host_side === 'object' ? i.host_side : null }) as AwbMemoryIssue),
    proposals: list<unknown>(r.proposals).map((p) => normalizeEntry<AwbMemoryProposal>(p)).filter((p): p is AwbMemoryProposal => !!p)
      .map((p) => ({ ...p, body: typeof p.body === 'string' ? p.body : '', reason: typeof p.reason === 'string' ? p.reason : '', action: typeof p.action === 'string' ? p.action : 'save' })),
  };
}

/** `GET …/versions` 의 답. */
export function normalizeVersions(raw: unknown): AwbMemoryVersion[] {
  return list<unknown>(record(raw).versions).map((v) => {
    const row = normalizeEntry<AwbMemoryVersion & { name: string }>(v);
    if (!row) return null;
    const r = record(v);
    return { ...row, entry_id: typeof r.entry_id === 'string' ? r.entry_id : '', action: typeof r.action === 'string' ? r.action : 'edited', note: typeof r.note === 'string' ? r.note : '', replaced_by: typeof r.replaced_by === 'string' ? r.replaced_by : '', rev: num(r.rev, 0), content_at: typeof r.content_at === 'string' ? r.content_at : null };
  }).filter((v): v is AwbMemoryVersion => !!v && !!v.entry_id);
}

export interface MemoryNames {
  projects: Map<string, string>;
  hosts: Map<string, string>;
}

/** 폴더 경로의 마지막 마디 — 좁은 화면에서 전체 경로 대신 보인다. */
export function folderTail(path: string): string {
  return path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;
}

/** 항목이 어디에 적용되는지 한 줄로. */
export function scopeText(entry: Pick<AwbMemoryEntry, 'scope' | 'project_id' | 'host_id' | 'folder'>, names: MemoryNames): string {
  const project = entry.project_id ? names.projects.get(entry.project_id) || translate('a removed project') : '';
  const host = entry.host_id ? names.hosts.get(entry.host_id) || translate('a removed host') : '';
  switch (entry.scope) {
    case 'shared': return translate('Every host and project');
    case 'project': return translate('{0} on every host', { 0: project });
    case 'host': return translate('Every folder on {0}', { 0: host });
    default: return entry.project_id
      ? translate('{0} on {1} only', { 0: project, 1: host })
      : translate('{0} on {1} only', { 0: folderTail(entry.folder), 1: host });
  }
}

export type MemoryView =
  | { kind: 'shared' }
  | { kind: 'project'; projectId: string }
  | { kind: 'host'; hostId: string };

/** 그 탭에 보이는 항목 — 프로젝트 탭은 그 프로젝트에 묶인 것, 호스트 탭은 그 호스트에 묶인 것(폴더 한정 포함). */
export function entriesIn(entries: readonly AwbMemoryEntry[], view: MemoryView): AwbMemoryEntry[] {
  const rows = entries.filter((e) => {
    if (view.kind === 'shared') return e.scope === 'shared';
    if (view.kind === 'project') return e.project_id === view.projectId && (e.scope === 'project' || e.scope === 'local');
    return e.host_id === view.hostId && (e.scope === 'host' || (e.scope === 'local' && !e.project_id));
  });
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}

export function searchEntries(entries: readonly AwbMemoryEntry[], query: string): AwbMemoryEntry[] {
  const q = query.trim().toLowerCase();
  return q ? entries.filter((e) => e.name.toLowerCase().includes(q) || e.description.toLowerCase().includes(q)) : entries.slice();
}

/** 새 항목의 기본 범위 — 지금 보고 있는 탭. */
export function draftFor(view: MemoryView): Pick<AwbMemoryEntry, 'scope' | 'project_id' | 'host_id' | 'folder'> {
  if (view.kind === 'project') return { scope: 'project', project_id: view.projectId, host_id: '', folder: '' };
  if (view.kind === 'host') return { scope: 'host', project_id: '', host_id: view.hostId, folder: '' };
  return { scope: 'shared', project_id: '', host_id: '', folder: '' };
}

/** 범위에 필요한 대상만 남긴다 — 서버가 받는 모양. */
export function targetOf(scope: AwbMemoryScope, draft: { project_id: string; host_id: string; folder: string }): { scope: AwbMemoryScope; project_id: string; host_id: string; folder: string } {
  if (scope === 'shared') return { scope, project_id: '', host_id: '', folder: '' };
  if (scope === 'project') return { scope, project_id: draft.project_id, host_id: '', folder: '' };
  if (scope === 'host') return { scope, project_id: '', host_id: draft.host_id, folder: '' };
  return { scope, project_id: draft.project_id, host_id: draft.host_id, folder: draft.project_id ? '' : draft.folder.trim() };
}

export function targetError(target: { scope: AwbMemoryScope; project_id: string; host_id: string; folder: string }): string | null {
  if (target.scope === 'project' && !target.project_id) return translate('Choose the project.');
  if ((target.scope === 'host' || target.scope === 'local') && !target.host_id) return translate('Choose the host.');
  if (target.scope === 'local' && !target.project_id && !target.folder) return translate('Choose a project folder or type a folder path on that host.');
  return null;
}

/** Claude 는 MEMORY.md 의 앞 200줄 또는 25KB 중 먼저 닿는 데까지만 읽는다 — 둘 중 나쁜 쪽으로 알린다. */
export type IndexLevel = 'ok' | 'near' | 'over';
type IndexSize = Pick<AwbMemoryFolderState, 'index_lines' | 'index_bytes'>;
type IndexLimits = Pick<AwbMemoryLimits, 'index_lines' | 'index_warn_lines' | 'index_bytes' | 'index_warn_bytes'>;

export function indexLevel(size: IndexSize, limits: IndexLimits): IndexLevel {
  const bytes = size.index_bytes ?? 0;
  if (size.index_lines > limits.index_lines || bytes > limits.index_bytes) return 'over';
  return size.index_lines >= limits.index_warn_lines || bytes >= limits.index_warn_bytes ? 'near' : 'ok';
}

const kb = (bytes: number) => (bytes < 1000 ? '<1' : String(Math.round(bytes / 1000)));

export function indexSizeText(size: IndexSize, limits: IndexLimits): string {
  const lines = translate('{0} / {1} lines', { 0: size.index_lines, 1: limits.index_lines });
  return size.index_bytes ? `${lines} · ${kb(size.index_bytes)} / ${kb(limits.index_bytes)} KB` : lines;
}

const folderName = (f: AwbMemoryFolderRef, names: MemoryNames) => `${folderTail(f.path)} (${names.hosts.get(f.host_id) || translate('a removed host')})`;

/** 복사하는 폴더 — 고른 프로젝트의 이름과, 고른 다른 폴더(호스트와 함께). */
export function copyingFolders(copying: AwbMemoryCopying, names: MemoryNames): string {
  const chosen = copying.project_ids.map((id) => names.projects.get(id) || translate('a removed project'));
  return Array.from(new Set([...chosen, ...copying.other_folders.map((f) => folderName(f, names))])).join(', ');
}

/** 빼 둔 폴더의 이름 — 전부 복사할 때 무엇이 빠지는지 보인다. */
export function foldersLeftOut(copying: AwbMemoryCopying, names: MemoryNames): string {
  return copying.paused_folders.map((f) => folderName(f, names)).join(', ');
}

/** 화면에서 고른 것. `others` 와 `leftOut` 은 folderRefKey 의 모음이다. */
export interface CopyingPick {
  mode: AwbMemoryCopying['mode'];
  projects: ReadonlySet<string>;
  /** mode projects — 함께 복사할, 프로젝트가 아닌 폴더. */
  others: ReadonlySet<string>;
  /** mode all — 빼 둘 폴더. */
  leftOut: ReadonlySet<string>;
}

/** 고른 것을 서버가 받는 설정으로. 목록에 없는 빼 둔 폴더(MCP 로 뺀 프로젝트 폴더 등)는 그대로 두고, 이번에 고른 폴더는 다시 넣는다. */
export function copyingInput(overview: Pick<AwbMemoryOverview, 'copying' | 'other_folders'>, pick: CopyingPick): Omit<AwbMemoryCopying, 'paused_hosts'> {
  const ref = ({ host_id, path }: AwbMemoryFolderRef): AwbMemoryFolderRef => ({ host_id, path });
  const listed = new Set(overview.other_folders.map(folderRefKey));
  const chosen = pick.mode === 'projects' ? overview.other_folders.filter((f) => pick.others.has(folderRefKey(f))) : [];
  const included = new Set(chosen.map(folderRefKey));
  const paused = [
    ...overview.copying.paused_folders.filter((f) => !listed.has(folderRefKey(f))),
    ...overview.other_folders.filter((f) => pick.leftOut.has(folderRefKey(f)) && !included.has(folderRefKey(f))),
  ];
  return { mode: pick.mode, project_ids: pick.mode === 'projects' ? [...pick.projects] : [], other_folders: chosen.map(ref), paused_folders: paused.map(ref) };
}

/** 고른 폴더가 이보다 많으면 이름 대신 수로 알린다. 어떤 것인지는 호스트 탭과 프로젝트 목록에 있다. */
const NOTICE_NAMES_MAX = 4;

/** 자동 복사가 어디까지 켜졌는지 — 모두 켜져 있으면 알릴 것이 없다. */
export function copyingNotice(copying: AwbMemoryCopying, names: MemoryNames): string | null {
  const paused = [...copying.paused_hosts.map((id) => names.hosts.get(id)), foldersLeftOut(copying, names)].filter(Boolean).join(', ');
  const paused_text = paused ? translate('Copying is paused on {0}.', { 0: paused }) : '';
  if (copying.mode === 'all') return paused_text || null;
  if (copying.mode === 'off') return translate('Copying to hosts is off. Agents AWB starts read these entries, but the CLI memory on your hosts is neither read nor changed.');
  const chosen = copying.project_ids.length, others = copying.other_folders.length;
  const text = chosen + others <= NOTICE_NAMES_MAX
    ? translate('Copying to hosts is on for {0} only. Other folders are neither read nor changed.', { 0: copyingFolders(copying, names) })
    : translate('Copying to hosts is on for the chosen folders only (projects: {0}, others: {1}). The rest is neither read nor changed.', { 0: chosen, 1: others });
  return paused_text ? `${text} ${paused_text}` : text;
}

/** 고른 프로젝트만 복사할 때, 이 프로젝트가 빠져 있나. */
export function projectLeftOut(copying: AwbMemoryCopying, projectId: string): boolean {
  return copying.mode === 'projects' && !copying.project_ids.includes(projectId);
}

/** 호스트 탭을 열면 먼저 보일 호스트 — 메모리를 받고 있는 곳. 모두 멈췄으면 붙어 있는 첫 호스트. */
export function firstHost(hosts: readonly AwbMemoryHostStatus[]): AwbMemoryHostStatus | null {
  return hosts.find((h) => h.online && h.status !== 'paused') ?? hosts.find((h) => h.online) ?? hosts[0] ?? null;
}

/** 업데이트해야 메모리를 주고받을 수 있는 호스트 — 붙어 있는 것만 안다. */
export function hostsNeedingUpdate(hosts: readonly AwbMemoryHostStatus[]): string[] {
  return hosts.filter((h) => h.online && (h.support === 'unsupported' || h.status === 'unsupported')).map((h) => h.name);
}

export type Tone = 'success' | 'warning' | 'danger' | 'neutral';

/** 호스트 한 줄 상태 — 사람이 다음에 할 일을 알 수 있게. */
export function hostState(host: AwbMemoryHostStatus): { text: string; tone: Tone } {
  if (!host.online) return { text: translate('Offline — catches up when it reconnects'), tone: 'neutral' };
  if (host.support === 'unsupported' || host.status === 'unsupported') return { text: translate('Update its agent-manager to sync memory'), tone: 'warning' };
  if (host.status === 'off') return { text: translate('Copying is off'), tone: 'neutral' };
  if (host.status === 'paused') return { text: translate('Copying is paused'), tone: 'neutral' };
  if (host.status === 'error') return { text: host.error || translate('The last sync failed'), tone: 'danger' };
  if (host.status === 'synced') return { text: translate('In sync'), tone: 'success' };
  return { text: host.attempted_at ? translate('Syncing — changes are still being applied') : translate('Waiting for the first sync'), tone: 'neutral' };
}

export interface IssueChoice {
  resolution: 'awb' | 'host' | 'ignore';
  label: string;
  danger?: boolean;
}

/** 사람이 정할 것 하나를 쉬운 말로 — 제목, 설명, 고를 수 있는 것. */
export function issueText(issue: AwbMemoryIssue, hostName: string): { title: string; body: string; choices: IssueChoice[] } {
  const ignore: IssueChoice = { resolution: 'ignore', label: translate('Leave as is') };
  switch (issue.kind) {
    case 'both_changed':
      return {
        title: translate('Changed in AWB and on {0}', { 0: hostName }),
        body: translate('The entry was edited in AWB and its copy was edited on the host. Choose which text to use; the other stays in the entry\'s history.'),
        choices: [{ resolution: 'awb', label: translate('Keep AWB\'s text') }, { resolution: 'host', label: translate('Keep the host\'s text') }, ignore],
      };
    case 'deleted_on_host':
      return {
        title: translate('Deleted on {0}', { 0: hostName }),
        body: translate('The copy AWB wrote was removed on the host. Write it again, or delete the entry from AWB — that removes it from every host. A deleted entry can be restored.'),
        choices: [{ resolution: 'awb', label: translate('Write it again') }, { resolution: 'host', label: translate('Delete the entry everywhere'), danger: true }, ignore],
      };
    case 'kept_after_removal':
      return {
        title: translate('Removed from AWB, but edited on {0}', { 0: hostName }),
        body: translate('The entry no longer applies to this folder, but its copy was edited on the host after AWB wrote it. Delete the file, or keep its text as a new entry.'),
        choices: [{ resolution: 'host', label: translate('Keep it as a new entry') }, { resolution: 'awb', label: translate('Delete the file'), danger: true }, ignore],
      };
    case 'secret':
      return {
        title: translate('Not copied — it holds a secret'),
        body: translate('This file on {0} looks like it contains a password, token or key ({1}), so its text never left the host. Move the value to Credentials and the file is picked up on the next sync.', { 0: hostName, 1: issue.detail || translate('unknown kind') }),
        choices: [ignore],
      };
    default:
      return {
        title: translate('Not copied — AWB could not read it'),
        body: issue.detail || translate('The file is too large or is not text.'),
        choices: [ignore],
      };
  }
}

/** 이 종류는 양쪽 글을 견줘 볼 수 있다. */
export function issueHasDiff(issue: AwbMemoryIssue): boolean {
  return issue.kind === 'both_changed' && !!issue.host_side;
}

/** 누가 마지막으로 바꿨나 — CLI 가 쓴 것은 어느 호스트인지. */
export function sourceText(entry: Pick<AwbMemoryEntry, 'source' | 'source_host_id'>, names: MemoryNames): string {
  if (entry.source === 'cli') return translate('written by a CLI on {0}', { 0: names.hosts.get(entry.source_host_id) || translate('a removed host') });
  if (entry.source === 'mcp') return translate('saved through MCP');
  if (entry.source === 'proposal') return translate('approved proposal');
  if (entry.source === 'restore') return translate('restored here');
  return translate('edited here');
}

/** 왜 그 범위에 있는지 — 자동으로 정한 것은 근거를, 사람이 정한 것은 그렇다고 말한다(docs/memory.md "자동 분류"). */
export function filedBecause(row: Pick<AwbMemoryEntry, 'scope_reason' | 'scope_detail'>): string {
  switch (row.scope_reason) {
    case 'marked': return translate('The CLI that wrote it marked it this way.');
    case 'project_folder': return translate('It was written in this project\'s folder and not marked otherwise.');
    case 'names_project': return translate('It was written outside a project folder, and its name or description mentions {0}.', { 0: row.scope_detail || translate('this project') });
    case 'work_habit': return translate('It was written outside a project folder as a note on how to work.');
    case 'folder_only': return translate('It was written outside a project folder, and nothing ties it to one project.');
    default: return translate('Someone chose this.');
  }
}

/** 기록 한 줄 — 무엇이 어떻게 됐는지. `target` 은 합쳐진 항목의 이름. */
export function versionText(v: Pick<AwbMemoryVersion, 'action' | 'source' | 'source_host_id' | 'scope' | 'project_id' | 'host_id' | 'folder' | 'replaced_by'>, names: MemoryNames, target = ''): string {
  switch (v.action) {
    case 'created': return v.source === 'cli' ? translate('Filed under: {0}', { 0: scopeText(v, names) }) : translate('Added for: {0}', { 0: scopeText(v, names) });
    case 'moved': return translate('Renamed or moved — now: {0}', { 0: scopeText(v, names) });
    case 'restored': return translate('Restored');
    case 'older': return translate('Older text found on {0} — not used', { 0: names.hosts.get(v.source_host_id) || translate('a removed host') });
    case 'deleted':
      if (!v.replaced_by) return translate('Deleted');
      return target ? translate('Merged into {0}', { 0: target }) : translate('Merged into another entry');
    default: return translate('Edited');
  }
}
