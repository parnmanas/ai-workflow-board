import { Injectable } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import { MemoryEntry } from '../../entities/MemoryEntry';
import { MemoryFolder } from '../../entities/MemoryFolder';
import { MemoryIssue } from '../../entities/MemoryIssue';
import { MemoryProposal } from '../../entities/MemoryProposal';
import { MemoryVersion } from '../../entities/MemoryVersion';
import { Project } from '../../entities/Project';
import { RuntimeHost } from '../../entities/RuntimeHost';
import {
  FolderTarget,
  MEMORY_BODY_MAX_BYTES,
  MEMORY_DESCRIPTION_MAX,
  MEMORY_HOOK_MAX,
  MemoryEntryScope,
  MemoryScopeReason,
  ScopedEntry,
  bodyDigest,
  entryAppliesTo,
  fieldsDigest,
  folderKey,
  isMemoryName,
  isMemoryScope,
  normalizeBody,
  normalizeDescription,
  normalizeHook,
  normalizeType,
  rewriteLinks,
} from './memory-format';
import { secretKinds } from './memory-secrets';

export class MemoryError extends Error {
  constructor(public readonly status: number, public readonly code: string, message?: string, public readonly detail?: Record<string, unknown>) {
    super(message || code);
  }
}

/** 누가 어떤 경로로 바꾸는가 — 항목의 `source` · `updated_by` 로 남는다. */
export interface MemoryActor {
  by: string;
  source: 'user' | 'mcp' | 'cli' | 'proposal' | 'restore';
  /** source 가 cli 일 때 그 파일이 있던 호스트. */
  host_id?: string;
}

export interface MemoryTargetInput {
  scope?: unknown;
  project_id?: unknown;
  host_id?: unknown;
  folder?: unknown;
}

export interface MemoryEntryInput extends MemoryTargetInput {
  id?: unknown;
  name?: unknown;
  description?: unknown;
  type?: unknown;
  body?: unknown;
  /** `MEMORY.md` 에 보일 한 줄. 비우면 설명을 쓴다. */
  hook?: unknown;
}

/** 저장에 덧붙는 사실 — 화면과 기록이 보여 준다. */
export interface MemorySaveContext {
  /** 범위를 정한 이유. 주지 않고 범위를 바꾸면 사람(또는 MCP)이 정한 것이다. */
  reason?: MemoryScopeReason;
  detail?: string;
  /** 왜 바꿨는지. */
  note?: string;
  /** 이 글이 쓰인 때와, 이 글이 온 호스트 파일의 본문 해시. */
  content_at?: Date | null;
  raw_digest?: string;
  /** 범위가 닿지 않는데도 사본을 남길 폴더(처음 쓰인 자리). null 이면 비운다. */
  origin?: { host_id: string; folder: string } | null;
  action?: 'restored';
}

/** 호스트 하나의 폴더 하나. */
export interface MemoryFolderRef {
  host_id: string;
  path: string;
}

export function sameFolder(a: MemoryFolderRef, b: MemoryFolderRef): boolean {
  return a.host_id === b.host_id && folderKey(a.path) === folderKey(b.path);
}

/** 자동 복사를 어디까지 하는가. off 가 처음 값이다 — 호스트의 파일을 바꾸는 일이라 계정마다 켠다. */
export interface MemorySyncSetting {
  mode: 'off' | 'projects' | 'all';
  /** mode 가 projects 일 때 — 이 프로젝트의 폴더만 복사하고 받아들인다. */
  project_ids: string[];
  /** mode 가 projects 일 때 — 함께 맞추는, 프로젝트가 아닌 폴더(operator 작업 폴더, 소유자가 더한 폴더). */
  other_folders: MemoryFolderRef[];
  /** 어느 mode 에서든 읽지도 쓰지도 않는 호스트. */
  paused_hosts: string[];
  /** 어느 mode 에서든 읽지도 쓰지도 않는 폴더 — all 로 두면 새 프로젝트는 저절로 들어가고 이 폴더만 빠진다. */
  paused_folders: MemoryFolderRef[];
}

/** 지금 설정에서 이 폴더와 메모리를 주고받는가. 호스트가 멈췄는지는 따로 본다. */
export function folderChosen(setting: MemorySyncSetting, folder: MemoryFolderRef, projectId: string | null): boolean {
  if (setting.mode === 'off' || setting.paused_folders.some((f) => sameFolder(f, folder))) return false;
  if (setting.mode === 'all') return true;
  return projectId ? setting.project_ids.includes(projectId) : setting.other_folders.some((f) => sameFolder(f, folder));
}

/** 기록에 있는 글과 옛 이름 — 호스트 파일이 이미 AWB 가 가진 글인지 판정한다. */
export interface MemoryLedger {
  /** 그 이름의 그 본문이 이 항목의 예전 글인가(합쳐 온 항목의 글을 포함한다). */
  isTextOf(entryId: string, name: string, body: string): boolean;
  /** 이 폴더에 해당하던 항목의 글인데, 그 항목이 이름 · 범위를 옮겼거나 합쳐졌거나 지워졌는가. */
  supersededHere(name: string, body: string, target: FolderTarget): boolean;
  /** 지워진 항목이면 그것을 이은 항목의 id(없으면 ''). 살아 있거나 기록에 없으면 null. */
  removed(entryId: string): string | null;
  /** 그 이름을 쓰던 항목들이 지금 갖는 id — 이름을 바꿨거나 합쳐진 것만. */
  successors(name: string): string[];
  /** 한 번이라도 쓰인 이름인가. */
  knows(name: string): boolean;
}

export interface MemoryTarget {
  scope: MemoryEntryScope;
  project_id: string;
  host_id: string;
  folder: string;
}

/** 기록 한 줄 — 본문은 크기만. */
export type MemoryVersionSummary = Omit<MemoryVersion, 'body'> & { body_bytes: number };

/** 목록에 싣는 항목 — 본문은 크기만. */
export type MemoryEntrySummary = Omit<MemoryEntry, 'body'> & { body_bytes: number };

/** 동기화 서비스가 등록하는 알림 — 항목이나 폴더가 바뀌면 호스트로 다시 복사해야 한다. */
export interface MemoryChangeListener {
  entriesChanged(accountId: string): void;
  hostChanged(accountId: string, hostId: string): void;
}

const FOLDER_PATH_MAX = 1024;
/** 항목 하나에 남기는 기록의 수. */
const VERSIONS_KEEP = 80;
const NOTE_MAX = 500;
const syncSettingKey = (accountId: string) => `memory_sync:${accountId}`;

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function absolutePath(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path);
}

export function summarize(entry: MemoryEntry): MemoryEntrySummary {
  const { body, ...rest } = entry;
  return { ...rest, body_bytes: Buffer.byteLength(body || '', 'utf8') };
}

function summarizeVersion(version: MemoryVersion): MemoryVersionSummary {
  const { body, ...rest } = version;
  return { ...rest, body_bytes: Buffer.byteLength(body || '', 'utf8') };
}

/**
 * AWB 메모리 항목 · 기록 · 폴더 · 제안 · 사람이 정할 것(docs/memory.md). 쓰기 권한은 호출자(REST 는 계정 소유자,
 * MCP 는 소유자의 네이티브 세션)가 확인하고 들어온다 — 여기는 계정 경계와 내용 규칙만 본다.
 */
@Injectable()
export class MemoryService {
  private listener: MemoryChangeListener | null = null;

  constructor(
    @InjectRepository(MemoryEntry) private readonly entries: Repository<MemoryEntry>,
    @InjectRepository(MemoryFolder) private readonly folders: Repository<MemoryFolder>,
    @InjectRepository(MemoryIssue) private readonly issues: Repository<MemoryIssue>,
    @InjectRepository(MemoryProposal) private readonly proposals: Repository<MemoryProposal>,
    @InjectRepository(Project) private readonly projects: Repository<Project>,
    @InjectRepository(RuntimeHost) private readonly hosts: Repository<RuntimeHost>,
    @InjectRepository(MemoryVersion) private readonly versions: Repository<MemoryVersion>,
    @InjectDataSource() private readonly dataSource: DataSource,
  ) {}

  setListener(listener: MemoryChangeListener | null): void {
    this.listener = listener;
  }

  // ─── 자동 복사를 켜고 끄기 ───────────────────────────────────────────────

  async syncSetting(accountId: string): Promise<MemorySyncSetting> {
    const row: any = await this.dataSource.getRepository('SystemSetting').findOne({ where: { key: syncSettingKey(accountId) } });
    try {
      const value = JSON.parse(row?.value || '{}');
      const mode = value.mode === 'all' || value.mode === 'projects' ? value.mode : 'off';
      const ids = (list: unknown): string[] => (Array.isArray(list) ? list.filter((id) => typeof id === 'string') : []);
      const folders = (list: unknown): MemoryFolderRef[] => (Array.isArray(list) ? list : []);
      return { mode, project_ids: ids(value.project_ids), other_folders: folders(value.other_folders), paused_hosts: ids(value.paused_hosts), paused_folders: folders(value.paused_folders) };
    } catch {
      return { mode: 'off', project_ids: [], other_folders: [], paused_hosts: [], paused_folders: [] };
    }
  }

  /** 주지 않은 값은 지금 것을 둔다 — 호스트 하나를 멈추려고 프로젝트 목록을 다시 보낼 필요가 없다. */
  async setSyncSetting(accountId: string, input: { mode?: unknown; project_ids?: unknown; other_folders?: unknown; paused_hosts?: unknown; paused_folders?: unknown }): Promise<MemorySyncSetting> {
    const current = await this.syncSetting(accountId);
    const mode = input.mode === undefined ? current.mode : str(input.mode).toLowerCase();
    if (mode !== 'off' && mode !== 'projects' && mode !== 'all') throw new MemoryError(400, 'mode_invalid', 'mode must be off, projects or all.');
    const chosen = (value: unknown, now: string[]): string[] => (Array.isArray(value) ? Array.from(new Set(value.map(str).filter(Boolean))) : now);
    const folders = (value: unknown, now: MemoryFolderRef[]): MemoryFolderRef[] => {
      if (!Array.isArray(value)) return now;
      const refs = value.map((f: any): MemoryFolderRef => ({ host_id: str(f?.host_id), path: str(f?.path).replace(/[\\/]+$/, '') }));
      if (refs.some((f) => !f.host_id || !absolutePath(f.path) || f.path.length > FOLDER_PATH_MAX)) throw new MemoryError(400, 'folder_invalid', 'Give each folder as an absolute path on its host.');
      return refs.filter((f, i) => refs.findIndex((g) => sameFolder(f, g)) === i);
    };
    const setting: MemorySyncSetting = { mode, project_ids: [], other_folders: [], paused_hosts: [], paused_folders: folders(input.paused_folders, current.paused_folders) };
    if (mode === 'projects') {
      const wanted = chosen(input.project_ids, current.project_ids);
      setting.other_folders = folders(input.other_folders, current.other_folders);
      if (!wanted.length && !setting.other_folders.length) throw new MemoryError(400, 'project_required', 'Choose at least one project.');
      setting.project_ids = wanted.length ? (await this.projects.find({ where: { id: In(wanted), account_id: accountId }, select: ['id'] })).map((p) => p.id) : [];
      // 지금 설정에 남은 지워진 프로젝트는 조용히 빠진다. 이번에 고른 것이면 틀린 것이다.
      if (Array.isArray(input.project_ids) && setting.project_ids.length !== wanted.length) throw new MemoryError(404, 'project_not_found', 'One of those projects is not in this account.');
    }
    const paused = chosen(input.paused_hosts, current.paused_hosts);
    setting.paused_hosts = paused.length ? (await this.hosts.find({ where: { id: In(paused), account_id: accountId }, select: ['id'] })).map((h) => h.id) : [];
    if (Array.isArray(input.paused_hosts) && setting.paused_hosts.length !== paused.length) throw new MemoryError(404, 'host_not_found', 'One of those Runtime Hosts is not in this account.');
    await this.dataSource.getRepository('SystemSetting').save({ key: syncSettingKey(accountId), value: JSON.stringify(setting), description: 'AWB memory: which folders receive copies' });
    this.listener?.entriesChanged(accountId);
    return setting;
  }

  // ─── 범위 ────────────────────────────────────────────────────────────────

  /** 범위와 그 대상을 확인한다 — 프로젝트와 호스트는 이 계정의 것이어야 한다. */
  async resolveTarget(accountId: string, input: MemoryTargetInput): Promise<MemoryTarget> {
    const scope = str(input.scope).toLowerCase() || 'shared';
    if (!isMemoryScope(scope)) throw new MemoryError(400, 'scope_invalid', 'scope must be shared, project, host or local.');
    const projectId = str(input.project_id);
    const hostId = str(input.host_id);
    const folder = str(input.folder).replace(/[\\/]+$/, '');
    const needProject = async () => {
      if (!projectId) throw new MemoryError(400, 'project_required', 'project_id is required for this scope.');
      if (!(await this.projects.existsBy({ id: projectId, account_id: accountId }))) throw new MemoryError(404, 'project_not_found', 'That project is not in this account.');
    };
    const needHost = async () => {
      if (!hostId) throw new MemoryError(400, 'host_required', 'host_id is required for this scope.');
      if (!(await this.hosts.existsBy({ id: hostId, account_id: accountId }))) throw new MemoryError(404, 'host_not_found', 'That Runtime Host is not in this account.');
    };
    switch (scope) {
      case 'shared':
        return { scope, project_id: '', host_id: '', folder: '' };
      case 'project':
        await needProject();
        return { scope, project_id: projectId, host_id: '', folder: '' };
      case 'host':
        await needHost();
        return { scope, project_id: '', host_id: hostId, folder: '' };
      default:
        await needHost();
        if (projectId) {
          await needProject();
          return { scope, project_id: projectId, host_id: hostId, folder: '' };
        }
        if (!folder || folder.length > FOLDER_PATH_MAX || !absolutePath(folder)) {
          throw new MemoryError(400, 'folder_required', 'A local entry needs project_id or an absolute folder path on that host.');
        }
        return { scope, project_id: '', host_id: hostId, folder };
    }
  }

  // ─── 항목 ────────────────────────────────────────────────────────────────

  async list(accountId: string, filter: { scope?: string; project_id?: string; host_id?: string } = {}): Promise<MemoryEntry[]> {
    const where: Record<string, unknown> = { account_id: accountId };
    if (filter.scope) where.scope = filter.scope;
    if (filter.project_id) where.project_id = filter.project_id;
    if (filter.host_id) where.host_id = filter.host_id;
    return this.entries.find({ where, order: { name: 'ASC' } });
  }

  async get(accountId: string, id: string): Promise<MemoryEntry> {
    const entry = id ? await this.entries.findOne({ where: { id, account_id: accountId } }) : null;
    if (!entry) throw new MemoryError(404, 'memory_not_found', 'No such memory entry.');
    return entry;
  }

  /** 범위 대상과 이름으로 찾는다(정확히 그 범위의 항목). */
  async findAt(accountId: string, target: MemoryTarget, name: string): Promise<MemoryEntry | null> {
    const rows = await this.entries.find({ where: { account_id: accountId, scope: target.scope, project_id: target.project_id, host_id: target.host_id, name } });
    return rows.find((row) => folderKey(row.folder) === folderKey(target.folder)) ?? null;
  }

  /** 이름으로 찾는다 — 범위를 주지 않으면 그 이름의 모든 항목. */
  async findByName(accountId: string, name: string): Promise<MemoryEntry[]> {
    return this.entries.find({ where: { account_id: accountId, name }, order: { scope: 'ASC' } });
  }

  private content(input: { description?: unknown; type?: unknown; body?: unknown; hook?: unknown }): { description: string; hook: string; type: string; body: string } {
    const rawDescription = String(input.description ?? '').replace(/\s+/g, ' ').trim();
    if (rawDescription.length > MEMORY_DESCRIPTION_MAX) {
      throw new MemoryError(400, 'description_too_long', `The one-line description is capped at ${MEMORY_DESCRIPTION_MAX} characters.`);
    }
    const body = normalizeBody(input.body);
    if (Buffer.byteLength(body, 'utf8') > MEMORY_BODY_MAX_BYTES) {
      throw new MemoryError(413, 'body_too_large', `A memory entry is capped at ${MEMORY_BODY_MAX_BYTES} bytes.`);
    }
    const description = normalizeDescription(rawDescription);
    const rawHook = String(input.hook ?? '').replace(/\s+/g, ' ').trim();
    if (rawHook.length > MEMORY_HOOK_MAX) throw new MemoryError(400, 'hook_too_long', `The index line is capped at ${MEMORY_HOOK_MAX} characters.`);
    const hook = normalizeHook(rawHook) === description ? '' : normalizeHook(rawHook);
    const kinds = secretKinds(`${description}\n${hook}\n${body}`);
    if (kinds.length) {
      throw new MemoryError(422, 'memory_secret', `This text looks like it holds a secret (${kinds.join(', ')}). Memory is copied to every host it applies to — keep the value in Credentials and write only where it lives.`, { kinds });
    }
    return { description, hook, type: normalizeType(input.type), body };
  }

  /** 항목의 지금 상태를 기록 한 행으로. */
  private async log(manager: EntityManager, entry: MemoryEntry, action: string, extra: Partial<MemoryVersion> = {}): Promise<void> {
    const repo = manager.getRepository(MemoryVersion);
    const last = await repo.findOne({ where: { entry_id: entry.id }, order: { rev: 'DESC' }, select: ['id', 'rev'] });
    const rev = (last?.rev || 0) + 1;
    await repo.insert({
      account_id: entry.account_id, entry_id: entry.id, rev, action,
      scope: entry.scope, project_id: entry.project_id, host_id: entry.host_id, folder: entry.folder,
      origin_host_id: entry.origin_host_id || '', origin_folder: entry.origin_folder || '',
      name: entry.name, description: entry.description, hook: entry.hook || '', type: entry.type, body: entry.body, digest: entry.digest, body_digest: bodyDigest(entry.body),
      scope_reason: entry.scope_reason, scope_detail: entry.scope_detail,
      source: entry.source, source_host_id: entry.source_host_id, by: entry.updated_by, content_at: entry.content_at,
      ...extra,
      note: String(extra.note || '').slice(0, NOTE_MAX),
    });
    if (rev > VERSIONS_KEEP && rev % 10 === 0) {
      const old = await repo.find({ where: { entry_id: entry.id }, order: { rev: 'DESC' }, skip: VERSIONS_KEEP, take: 200, select: ['id'] });
      if (old.length) await repo.delete({ id: In(old.map((v) => v.id)) });
    }
  }

  /**
   * 항목을 만들거나 고친다. `id` 가 있으면 그 항목(이름 · 범위를 바꾸면 옮기기), 없으면 (범위 대상, 이름)으로
   * 찾아 있으면 고치고 없으면 만든다. 고칠 때 빠진 필드는 그대로 둔다. 바뀐 뒤의 상태는 기록에 남는다.
   */
  async save(accountId: string, input: MemoryEntryInput, actor: MemoryActor, context: MemorySaveContext = {}): Promise<{ entry: MemoryEntry; created: boolean; changed: boolean }> {
    const id = str(input.id);
    let entry = id ? await this.get(accountId, id) : null;
    const name = input.name === undefined && entry ? entry.name : str(input.name).replace(/\.md$/i, '');
    if (!isMemoryName(name)) {
      throw new MemoryError(400, 'name_invalid', 'A memory name is 1–100 letters, digits, dots, dashes or underscores (it becomes the file name) and cannot be "MEMORY".');
    }
    const target = input.scope === undefined && entry
      ? { scope: entry.scope, project_id: entry.project_id, host_id: entry.host_id, folder: entry.folder }
      : await this.resolveTarget(accountId, input);
    const existing = await this.findAt(accountId, target, name);
    if (entry && existing && existing.id !== entry.id) {
      throw new MemoryError(409, 'name_taken', `"${name}" already exists in that scope.`);
    }
    if (!entry) entry = existing;
    const content = this.content({
      description: input.description === undefined && entry ? entry.description : input.description,
      hook: input.hook === undefined && entry ? entry.hook : input.hook,
      type: input.type === undefined && entry ? entry.type : input.type,
      body: input.body === undefined && entry ? entry.body : input.body,
    });
    if (!content.body) throw new MemoryError(400, 'body_required', 'A memory entry needs a body.');
    const digest = fieldsDigest({ name, ...content });
    const created = !entry;
    const row = entry ?? this.entries.create({ account_id: accountId });
    const rescoped = !created && (row.scope !== target.scope || row.project_id !== target.project_id || row.host_id !== target.host_id
      || folderKey(row.folder) !== folderKey(target.folder));
    const renamed = !created && row.name !== name;
    if (!created && !rescoped && !renamed && row.digest === digest && (row.hook || '') === content.hook) return { entry: row, created: false, changed: false };
    const previousName = row.name;
    Object.assign(row, target, {
      name, ...content, digest, source: actor.source, source_host_id: actor.source === 'cli' ? actor.host_id || '' : '', updated_by: actor.by,
      content_at: context.content_at ?? new Date(),
    });
    if (created || rescoped || context.reason) {
      row.scope_reason = context.reason || 'chosen';
      row.scope_detail = String(context.detail || '').slice(0, NOTE_MAX);
      row.origin_host_id = context.origin?.host_id || '';
      row.origin_folder = context.origin?.folder || '';
    }
    const saved = await this.dataSource.transaction(async (manager) => {
      const out = await manager.getRepository(MemoryEntry).save(row);
      await this.log(manager, out, context.action || (created ? 'created' : rescoped || renamed ? 'moved' : 'edited'), { note: context.note, raw_digest: context.raw_digest || '' });
      if (renamed) await this.relink(manager, out, previousName, out.name, actor);
      return out;
    });
    this.listener?.entriesChanged(accountId);
    return { entry: saved, created, changed: true };
  }

  /** `[[옛 이름]]` 을 새 이름으로 — 그 이름의 다른 항목이 없을 때만(있으면 어느 쪽을 가리키는지 알 수 없다). */
  private async relink(manager: EntityManager, target: MemoryEntry, from: string, to: string, actor: MemoryActor): Promise<void> {
    if (from === to) return;
    const repo = manager.getRepository(MemoryEntry);
    if (await repo.existsBy({ account_id: target.account_id, name: from })) return;
    for (const entry of await repo.find({ where: { account_id: target.account_id } })) {
      const body = rewriteLinks(entry.body, from, to);
      if (body === entry.body) continue;
      entry.body = body;
      entry.digest = fieldsDigest(entry);
      Object.assign(entry, { source: actor.source, source_host_id: actor.source === 'cli' ? actor.host_id || '' : '', updated_by: actor.by });
      const saved = await repo.save(entry);
      await this.log(manager, saved, 'edited', { note: `link: ${from} → ${to}` });
      if (saved.id === target.id) Object.assign(target, saved);
    }
  }

  /** 다른 호스트에 있던 오래된 글을 쓰지 않고 기록에만 남긴다. 이미 기록에 있으면 그대로다. */
  async recordOlder(entry: MemoryEntry, text: { description: string; type: string; body: string }, from: { host_id: string; by: string; content_at: Date | null; note: string }): Promise<void> {
    const digest = bodyDigest(text.body);
    const same = await this.versions.findOne({ where: [{ entry_id: entry.id, body_digest: digest }, { entry_id: entry.id, raw_digest: digest }], select: ['id'] });
    if (same) return;
    await this.dataSource.transaction((manager) => this.log(manager, entry, 'older', {
      description: normalizeDescription(text.description), hook: '', type: normalizeType(text.type), body: normalizeBody(text.body), body_digest: digest,
      digest: fieldsDigest({ name: entry.name, ...text }),
      source: 'cli', source_host_id: from.host_id, by: from.by, content_at: from.content_at, note: from.note,
    }));
  }

  /**
   * 지운다. 다른 항목에 합쳤으면 `replaced_by` 로 알린다 — 호스트에 남은 옛 파일은 그 항목이 이은 것으로 보고 치우고,
   * 다른 항목의 `[[링크]]` 는 그 항목을 가리키게 고친다.
   */
  async remove(accountId: string, id: string, actor: MemoryActor, opts: { replaced_by?: unknown; note?: string } = {}): Promise<{ entry: MemoryEntry; linked_from: string[] }> {
    const entry = await this.get(accountId, id);
    const by = str(opts.replaced_by);
    const next = by ? await this.get(accountId, by) : null;
    if (next && next.id === entry.id) throw new MemoryError(400, 'replaced_by_invalid', 'An entry cannot replace itself.');
    await this.dataSource.transaction(async (manager) => {
      await manager.getRepository(MemoryEntry).delete({ id: entry.id });
      await this.log(manager, entry, 'deleted', { source: actor.source, source_host_id: actor.source === 'cli' ? actor.host_id || '' : '', by: actor.by, note: opts.note, replaced_by: next?.id || '' });
      if (next) await this.relink(manager, next, entry.name, next.name, actor);
    });
    this.listener?.entriesChanged(accountId);
    const linked = next ? [] : (await this.entries.find({ where: { account_id: accountId } })).filter((e) => rewriteLinks(e.body, entry.name, '-') !== e.body).map((e) => e.name);
    return { entry, linked_from: linked };
  }

  // ─── 기록과 되돌리기 ─────────────────────────────────────────────────────

  /** 항목 하나의 기록, 또는 계정 전체의 최근 기록. 새 것부터, 본문 없이. */
  async history(accountId: string, opts: { entry_id?: string; limit?: number } = {}): Promise<MemoryVersionSummary[]> {
    const rows = await this.versions.find({
      where: { account_id: accountId, ...(opts.entry_id ? { entry_id: opts.entry_id } : {}) },
      order: { created_at: 'DESC', rev: 'DESC' },
      take: Math.min(Math.max(opts.limit || 100, 1), 200),
    });
    return rows.map(summarizeVersion);
  }

  async version(accountId: string, id: string): Promise<MemoryVersion> {
    const row = id ? await this.versions.findOne({ where: { id, account_id: accountId } }) : null;
    if (!row) throw new MemoryError(404, 'version_not_found', 'No such version.');
    return row;
  }

  /** 그 기록의 글과 범위로 되돌린다. 지운 항목이면 같은 id 로 다시 만든다 — 호스트에 남은 사본의 표시가 그대로 맞는다. */
  async restore(accountId: string, versionId: string, actor: MemoryActor): Promise<MemoryEntry> {
    const v = await this.version(accountId, versionId);
    const live = await this.entries.findOne({ where: { id: v.entry_id, account_id: accountId } });
    const reason = (v.scope_reason || 'chosen') as MemoryScopeReason;
    const origin = v.origin_folder ? { host_id: v.origin_host_id, folder: v.origin_folder } : null;
    // `older` 는 이 항목의 자리였던 적이 없는 글이다 — 글만 가져온다.
    const place = v.action === 'older' ? {} : { scope: v.scope, project_id: v.project_id, host_id: v.host_id, folder: v.folder };
    const text = { name: v.name, description: v.description, type: v.type, body: v.body, ...(v.action === 'older' ? {} : { hook: v.hook }) };
    const context: MemorySaveContext = { action: 'restored', ...(v.action === 'older' ? {} : { reason, detail: v.scope_detail, origin }) };
    if (live) return (await this.save(accountId, { id: live.id, ...text, ...place }, { ...actor, source: 'restore' }, context)).entry;
    const target = await this.resolveTarget(accountId, v);
    if (await this.findAt(accountId, target, v.name)) throw new MemoryError(409, 'name_taken', `"${v.name}" already exists in that scope.`);
    const content = this.content(v);
    const row = this.entries.create({
      id: v.entry_id, account_id: accountId, ...target, name: v.name, ...content, digest: fieldsDigest({ name: v.name, ...content }),
      scope_reason: reason, scope_detail: v.scope_detail, origin_host_id: origin?.host_id || '', origin_folder: origin?.folder || '',
      source: 'restore', source_host_id: '', updated_by: actor.by, content_at: new Date(),
    });
    const saved = await this.dataSource.transaction(async (manager) => {
      await manager.getRepository(MemoryEntry).insert(row);
      const out = await manager.getRepository(MemoryEntry).findOneByOrFail({ id: v.entry_id });
      await this.log(manager, out, 'restored');
      return out;
    });
    this.listener?.entriesChanged(accountId);
    return saved;
  }

  /** 동기화가 쓰는 색인 — 기록에 있는 글, 지워진 항목, 옛 이름. */
  async ledger(accountId: string): Promise<MemoryLedger> {
    const rows = await this.versions.find({
      where: { account_id: accountId }, order: { rev: 'ASC' },
      select: ['id', 'entry_id', 'rev', 'action', 'name', 'scope', 'project_id', 'host_id', 'folder', 'origin_host_id', 'origin_folder', 'body_digest', 'raw_digest', 'replaced_by'],
    });
    const live = new Map((await this.entries.find({ where: { account_id: accountId }, select: ['id', 'name'] })).map((e) => [e.id, e.name]));
    const removed = new Map<string, string>();
    const texts = new Map<string, MemoryVersion[]>();
    const names = new Map<string, Set<string>>();
    for (const row of rows) {
      if (row.action === 'deleted') removed.set(row.entry_id, row.replaced_by);
      (names.get(row.name) ?? names.set(row.name, new Set()).get(row.name)!).add(row.entry_id);
      for (const digest of new Set([row.body_digest, row.raw_digest])) {
        if (!digest) continue;
        const key = `${row.name}\n${digest}`;
        (texts.get(key) ?? texts.set(key, []).get(key)!).push(row);
      }
    }
    const follow = (id: string): string => {
      let at = id;
      for (let i = 0; i < 20 && at && !live.has(at); i += 1) at = removed.get(at) || '';
      return live.has(at) ? at : '';
    };
    return {
      isTextOf: (entryId, name, body) => (texts.get(`${name}\n${body}`) || []).some((row) => follow(row.entry_id) === entryId),
      supersededHere: (name, body, target) => (texts.get(`${name}\n${body}`) || []).some((row) => entryAppliesTo(row as ScopedEntry, target)),
      removed: (id) => (live.has(id) || !removed.has(id) ? null : follow(id)),
      successors: (name) => Array.from(new Set(Array.from(names.get(name) ?? [], follow).filter((id) => id && live.get(id) !== name))),
      knows: (name) => names.has(name),
    };
  }

  // ─── 폴더 ────────────────────────────────────────────────────────────────

  listFolders(accountId: string): Promise<MemoryFolder[]> {
    return this.folders.find({ where: { account_id: accountId }, order: { created_at: 'ASC' } });
  }

  async addFolder(accountId: string, input: { host_id?: unknown; path?: unknown; label?: unknown }, by: string): Promise<MemoryFolder> {
    const hostId = str(input.host_id);
    if (!hostId || !(await this.hosts.existsBy({ id: hostId, account_id: accountId }))) throw new MemoryError(404, 'host_not_found', 'That Runtime Host is not in this account.');
    const path = str(input.path).replace(/[\\/]+$/, '');
    if (!path || path.length > FOLDER_PATH_MAX || !absolutePath(path) || path.includes('\0')) {
      throw new MemoryError(400, 'path_invalid', 'Give the absolute path of a work folder on that host.');
    }
    const same = (await this.folders.find({ where: { host_id: hostId } })).find((f) => folderKey(f.path) === folderKey(path));
    if (same) return same;
    const saved = await this.folders.save(this.folders.create({ account_id: accountId, host_id: hostId, path, label: str(input.label).slice(0, 80), created_by: by }));
    this.listener?.hostChanged(accountId, hostId);
    return saved;
  }

  async removeFolder(accountId: string, id: string): Promise<void> {
    const folder = id ? await this.folders.findOne({ where: { id, account_id: accountId } }) : null;
    if (!folder) throw new MemoryError(404, 'folder_not_found', 'No such folder.');
    await this.folders.delete({ id: folder.id });
    this.listener?.hostChanged(accountId, folder.host_id);
  }

  // ─── 사람이 정할 것 ──────────────────────────────────────────────────────

  listIssues(accountId: string, statuses: string[] = ['open', 'resolving']): Promise<MemoryIssue[]> {
    return this.issues.find({ where: { account_id: accountId, status: In(statuses) }, order: { created_at: 'ASC' } });
  }

  /**
   * 어느 쪽을 남길지 정한다. 실제 적용은 그 호스트의 다음 동기화가 한다(호스트 파일의 지금 상태를 다시 보고).
   * `awb` — AWB 의 내용을 남긴다 / `host` — 호스트 파일의 내용을 남긴다 / `ignore` — 알고 있으니 그만 알린다
   * (비밀값이 든 파일처럼 AWB 가 손댈 수 없는 것).
   */
  async resolveIssue(accountId: string, id: string, resolution: unknown, by: string): Promise<MemoryIssue> {
    const issue = id ? await this.issues.findOne({ where: { id, account_id: accountId } }) : null;
    if (!issue || issue.status === 'closed') throw new MemoryError(404, 'issue_not_found', 'That item is already settled.');
    const choice = str(resolution).toLowerCase();
    const informational = issue.kind === 'secret' || issue.kind === 'unreadable';
    if (choice === 'ignore') {
      issue.status = 'ignored';
    } else if (!informational && (choice === 'awb' || choice === 'host')) {
      issue.status = 'resolving';
    } else {
      throw new MemoryError(400, 'resolution_invalid', informational ? 'This file is not copied to AWB; the only choice here is "ignore".' : 'resolution must be "awb", "host" or "ignore".');
    }
    issue.resolution = choice;
    issue.resolved_by = by;
    issue.resolved_at = new Date();
    const saved = await this.issues.save(issue);
    if (saved.status === 'resolving') this.listener?.hostChanged(accountId, issue.host_id);
    return saved;
  }

  // ─── 제안(실행 중인 에이전트 → 소유자 승인) ──────────────────────────────

  async propose(accountId: string, input: MemoryEntryInput & { action?: unknown; reason?: unknown }, source: { agent_id: string; run_id: string }): Promise<MemoryProposal> {
    const action = str(input.action).toLowerCase() === 'delete' ? 'delete' : 'save';
    const name = str(input.name).replace(/\.md$/i, '');
    if (!isMemoryName(name)) throw new MemoryError(400, 'name_invalid', 'A memory name is 1–100 letters, digits, dots, dashes or underscores.');
    const target = await this.resolveTarget(accountId, input);
    const reason = str(input.reason).slice(0, 2000);
    if (!reason) throw new MemoryError(400, 'reason_required', 'Say why this memory should change — the owner reads it before approving.');
    let content = { description: '', type: '', body: '' };
    if (action === 'save') {
      const { hook: _hook, ...text } = this.content(input);
      content = text;
      if (!content.body) throw new MemoryError(400, 'body_required', 'A memory entry needs a body.');
    } else if (!(await this.findAt(accountId, target, name))) {
      throw new MemoryError(404, 'memory_not_found', `"${name}" does not exist in that scope.`);
    }
    return this.proposals.save(this.proposals.create({
      account_id: accountId, action, ...target, name, ...content, reason, status: 'pending',
      source_agent_id: source.agent_id, source_run_id: source.run_id,
    }));
  }

  listProposals(accountId: string, status = 'pending'): Promise<MemoryProposal[]> {
    return this.proposals.find({ where: { account_id: accountId, ...(status === 'all' ? {} : { status: status as MemoryProposal['status'] }) }, order: { created_at: 'DESC' }, take: 200 });
  }

  async reviewProposal(accountId: string, id: string, approve: boolean, by: string, note: unknown): Promise<{ proposal: MemoryProposal; entry: MemoryEntry | null }> {
    const proposal = id ? await this.proposals.findOne({ where: { id, account_id: accountId } }) : null;
    if (!proposal) throw new MemoryError(404, 'proposal_not_found', 'No such proposal.');
    if (proposal.status !== 'pending') throw new MemoryError(409, 'proposal_settled', 'That proposal was already reviewed.');
    let entry: MemoryEntry | null = null;
    if (approve) {
      if (proposal.action === 'delete') {
        const target = await this.resolveTarget(accountId, proposal);
        const found = await this.findAt(accountId, target, proposal.name);
        if (found) entry = (await this.remove(accountId, found.id, { by, source: 'proposal' }, { note: proposal.reason })).entry;
      } else {
        entry = (await this.save(accountId, {
          scope: proposal.scope, project_id: proposal.project_id, host_id: proposal.host_id, folder: proposal.folder,
          name: proposal.name, description: proposal.description, type: proposal.type, body: proposal.body,
        }, { by, source: 'proposal' }, { note: proposal.reason })).entry;
      }
    }
    proposal.status = approve ? 'approved' : 'rejected';
    proposal.reviewed_by = by;
    proposal.review_note = str(note).slice(0, 2000);
    proposal.reviewed_at = new Date();
    return { proposal: await this.proposals.save(proposal), entry };
  }

  /** 열려 있는 것의 수 — 탭의 숫자. */
  async reviewCount(accountId: string): Promise<{ issues: number; proposals: number }> {
    const [issues, proposals] = await Promise.all([
      this.issues.count({ where: { account_id: accountId, status: 'open' } }),
      this.proposals.count({ where: { account_id: accountId, status: 'pending' } }),
    ]);
    return { issues, proposals };
  }
}
