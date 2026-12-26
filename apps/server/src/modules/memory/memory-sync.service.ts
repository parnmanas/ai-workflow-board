import { createHash } from 'node:crypto';
import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { MemoryEntry } from '../../entities/MemoryEntry';
import { MemoryFolder } from '../../entities/MemoryFolder';
import { MemoryCopy, MemoryFolderState, MemoryHostState, MemoryKnownFile } from '../../entities/MemoryHostState';
import { MemoryIssue, MemoryIssueHostSide } from '../../entities/MemoryIssue';
import { Project } from '../../entities/Project';
import { ProjectHostFolder } from '../../entities/ProjectHostFolder';
import { RuntimeHost } from '../../entities/RuntimeHost';
import type { MemoryBatchOp, MemoryInventory, MemoryInventoryFile, MemoryInventoryFolder } from '../../common/types/cli-memory';
import { activityEvents } from '../../services/activity.service';
import { LogService } from '../../services/log.service';
import { InstanceRegistryService } from '../agent-manager/instance-registry.service';
import { CliMemoryService } from '../cli-memory/cli-memory.service';
import { readOperators } from '../voice/operator-config';
import {
  FolderTarget,
  IndexParts,
  MEMORY_DESCRIPTION_MAX,
  MEMORY_INDEX_FILE,
  ProjectRef,
  applicableEntries,
  bodyDigest,
  classifyMemory,
  composeIndex,
  contentHash,
  digestOf,
  dropPointers,
  entryAppliesTo,
  firstBodyLine,
  folderKey,
  indexLineCount,
  isMemoryName,
  normalizeBody,
  parseMemoryFile,
  pointerLines,
  renderIndexZone,
  renderMemoryFile,
  rewriteLinks,
  splitIndex,
  withOriginNote,
} from './memory-format';
import { secretKinds } from './memory-secrets';
import { MemoryActor, MemoryError, MemoryFolderRef, MemoryLedger, MemorySaveContext, MemoryService, sameFolder } from './memory.service';

/** 호스트 RPC 에 싣는 요청자 — 사람이 아니라 서버의 동기화다. */
const SYNC_ACTOR = 'system:memory-sync';
/** 항목이 바뀐 뒤 호스트로 내보내기까지 기다리는 시간 — 연달아 저장하는 것을 한 번에 묶는다. */
const DEBOUNCE_MS = 2_000;
/** 매니저가 붙은 직후에는 SSE 가 아직 안 열렸을 수 있다. */
const CONNECT_DELAY_MS = 8_000;
const TICK_MS = 60_000;
/** 연결된 호스트를 다시 보는 간격 — CLI 가 새로 쓴 메모리를 이때 가져온다. */
const POLL_MS = 2 * 60_000;
/** 실패했거나 덜 끝난 호스트를 다시 해 보는 간격. */
const RETRY_MS = 60_000;
/** 한 번에 보내는 쓰기 수 — 바쁜 매니저가 파일 하나에 몇 초씩 써도 요청 제한 시간 안에 답할 만큼. */
const APPLY_CHUNK = 40;
/** 같은 입력에서 다른 결과를 내게 규칙을 바꾸면 올린다 — 그대로인 호스트도 한 번 다시 맞춘다. */
const PLAN_VERSION = 1;

/**
 * 주기 점검의 이번 눈금에 이 호스트를 다시 볼 차례인가. 맞추기는 눈금보다 조금 늦게 끝나므로 반 눈금을 봐준다 —
 * 그러지 않으면 2분마다 볼 것을 3분마다 본다.
 */
export function syncDue(state: { status: string; attempted_at: Date | string | null } | undefined, now: number): boolean {
  if (!state?.attempted_at) return true;
  const wait = ['synced', 'unsupported', 'off', 'paused'].includes(state.status) ? POLL_MS : RETRY_MS;
  return now - new Date(state.attempted_at).getTime() >= wait - TICK_MS / 2;
}

export interface MemoryHostStatus {
  host_id: string;
  name: string;
  online: boolean;
  /** ok | offline | unsupported — 매니저가 `inventory` 를 아는가. */
  support: string;
  status: string;
  error: string;
  synced_at: Date | null;
  attempted_at: Date | null;
  folders: MemoryFolderState[];
  other_dirs: Array<{ memory_dir: string; folder: string | null; files: number }>;
}

export interface MemorySyncResult {
  host_id: string;
  status: string;
  error: string;
  written: number;
  deleted: number;
  ingested: number;
  issues: number;
}

interface HostFile {
  name: string;
  file: string;
  path: string;
  hash: string | null;
  mtime: string | null;
  secrets: string[];
  unreadable: boolean;
  /** 마지막으로 AWB 가 쓴 바이트 그대로다 — 내용을 다시 볼 필요가 없다. */
  untouched: boolean;
  /** 내용을 받았거나 지난번에 본 그대로면 있다. 없으면 이번에는 판정하지 못한다. */
  facts: MemoryKnownFile | null;
  /** 이번에 내용이 왔을 때만. */
  body: string | null;
}

interface PlannedOp {
  /** 그 파일이 속한 작업 폴더. */
  folder: string;
  op: MemoryBatchOp;
  done: (hash: string | null) => void;
  failed?: () => void;
}

interface FolderRun {
  target: FolderTarget;
  folder: MemoryInventoryFolder;
  key: string;
  copies: Record<string, MemoryCopy>;
  /** 이번 동기화가 끝나면 그 폴더에 파일이 있는 항목. */
  present: Map<string, MemoryEntry>;
  index: MemoryInventoryFile | null;
  parts: IndexParts | null;
  /** 구역 밖에서 파일 하나를 가리키는 줄 — 이름 → 말. */
  pointers: Map<string, string>;
  /** 이번에 치운(또는 이미 없는) 파일의 이름 — 가리키던 줄도 함께 뺀다. */
  gone: Set<string>;
  withheld: number;
}

/** 호스트 하나의 이번 동기화 — 정한 것과 그 결과. */
interface HostPlan {
  result: MemorySyncResult;
  actor: MemoryActor;
  hostName: string;
  ledger: MemoryLedger;
  entries: MemoryEntry[];
  runs: FolderRun[];
  fileOps: PlannedOp[];
  indexOps: PlannedOp[];
  copies: Record<string, Record<string, MemoryCopy>>;
  files: Record<string, MemoryKnownFile>;
  issues: Map<string, MemoryIssue>;
  touched: Set<string>;
  incomplete: boolean;
  failure: string;
}

function issueKey(folder: string, name: string, kind: string): string {
  return `${folderKey(folder)}\n${name}\n${kind}`;
}

function lineHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 8);
}

function absolute(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path);
}

function joinPath(dir: string, name: string): string {
  const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/';
  return `${dir.replace(/[\\/]+$/, '')}${sep}${name}`;
}

function baseName(path: string): string {
  return path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;
}

/**
 * AWB 메모리 → 호스트의 auto memory 복사, 그리고 호스트의 CLI 가 쓴 메모리 → AWB(docs/memory.md "동기화").
 *
 * 한 번의 동기화는 호스트 하나다: `inventory` 로 그 호스트의 지금 파일을 읽고, 폴더마다 항목과 견주어 쓸 것 ·
 * 지울 것 · 받아들일 것 · 사람이 정할 것을 정한 뒤 `batch` 로 쓴다. 상태는 매번 실제 파일에서 다시 계산하므로
 * 오프라인이던 호스트는 다시 붙었을 때 같은 절차로 따라잡는다.
 *
 * 파일 하나의 판정(E = 그 폴더에 그 이름으로 해당하는 항목, F = 호스트 파일, 기준 = AWB 가 마지막으로 쓴 내용):
 *   E 와 F 가 같은 내용          → 원래 파일이면 관리 파일로 바꾼다
 *   F 가 그대로이고 E 가 바뀜    → F 를 E 로 쓴다
 *   E 가 그대로이고 F 가 바뀜    → E 를 F 로 고친다(CLI 가 고친 것을 받아들인다)
 *   둘 다 바뀜                    → 사람이 고른다(both_changed)
 *   쓴 적 없는, 같은 이름의 다른 F → 더 새로운 쪽을 쓰고 다른 쪽은 기록에 남긴다
 *   E 가 있는데 F 가 없음        → 쓴 적 없으면 쓴다 / 썼던 것이면 호스트가 지운 것 — 사람이 고른다(deleted_on_host)
 *   E 가 없고 F 만 있음          → 썼던 것이거나 기록에 있는 글이면 지운다(그 뒤 고쳤으면 사람이 고른다)
 *                                  / 아니면 범위를 정해 새 항목으로 받아들이고 관리 파일로 바꾼다
 * 비밀값이 든 파일은 매니저가 내용을 보내지 않는다 — 위치만 알린다(secret). 매니저가 놓친 것은 받자마자 여기서 버린다.
 *
 * 계정마다 켜야 돈다(`MemorySyncSetting`). `inventory` 를 모르는 매니저의 호스트에는 아무것도 보내지 않는다.
 */
@Injectable()
export class MemorySyncService implements OnModuleInit, OnModuleDestroy {
  /** host_id → account_id. 다음 차례에 동기화할 호스트. */
  private readonly dirty = new Map<string, string>();
  private readonly running = new Set<string>();
  /** 계정마다 정하는 일의 차례. */
  private readonly turns = new Map<string, Promise<unknown>>();
  private pumpTimer: NodeJS.Timeout | null = null;
  private tickTimer: NodeJS.Timeout | null = null;
  private readonly connectTimers = new Set<NodeJS.Timeout>();

  constructor(
    @InjectRepository(MemoryEntry) private readonly entries: Repository<MemoryEntry>,
    @InjectRepository(MemoryFolder) private readonly memoryFolders: Repository<MemoryFolder>,
    @InjectRepository(MemoryHostState) private readonly states: Repository<MemoryHostState>,
    @InjectRepository(MemoryIssue) private readonly issues: Repository<MemoryIssue>,
    @InjectRepository(ProjectHostFolder) private readonly hostFolders: Repository<ProjectHostFolder>,
    @InjectRepository(Project) private readonly projects: Repository<Project>,
    @InjectRepository(RuntimeHost) private readonly hosts: Repository<RuntimeHost>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly memory: MemoryService,
    private readonly cliMemory: CliMemoryService,
    private readonly registry: InstanceRegistryService,
    private readonly logService: LogService,
  ) {}

  // ─── 언제 도는가 ─────────────────────────────────────────────────────────

  onModuleInit(): void {
    this.memory.setListener({
      entriesChanged: (accountId) => { void this.markAccount(accountId); },
      hostChanged: (accountId, hostId) => this.mark(accountId, hostId),
    });
    if (process.env.NODE_ENV === 'test') return;
    activityEvents.on('agent_instance_update', this.onInstanceUpdate);
    this.tickTimer = setInterval(() => { void this.tick(); }, TICK_MS);
    this.tickTimer.unref?.();
  }

  onModuleDestroy(): void {
    this.memory.setListener(null);
    activityEvents.removeListener('agent_instance_update', this.onInstanceUpdate);
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.pumpTimer) clearTimeout(this.pumpTimer);
    for (const timer of this.connectTimers) clearTimeout(timer);
    this.connectTimers.clear();
    this.tickTimer = null;
    this.pumpTimer = null;
  }

  /** 매니저가 (다시) 붙었다 — 서버가 재시작해도 모든 매니저가 다시 등록하므로 이 한 곳으로 따라잡는다. */
  private readonly onInstanceUpdate = (event: any): void => {
    const instance = event?.instance;
    if (event?.action !== 'registered' || instance?.mode !== 'manager' || !instance.agent_id || !instance.account_id) return;
    const timer = setTimeout(() => {
      this.connectTimers.delete(timer);
      this.mark(instance.account_id, instance.agent_id);
    }, CONNECT_DELAY_MS);
    timer.unref?.();
    this.connectTimers.add(timer);
  };

  private connected(): Array<{ host_id: string; account_id: string }> {
    const seen = new Map<string, string>();
    for (const rec of this.registry.list()) {
      if (rec.mode === 'manager' && rec.agent_id && rec.account_id) seen.set(rec.agent_id, rec.account_id);
    }
    return Array.from(seen, ([host_id, account_id]) => ({ host_id, account_id }));
  }

  /** 그 계정의 연결된 호스트를 모두 다시 맞춘다. */
  async markAccount(accountId: string): Promise<void> {
    for (const host of this.connected()) {
      if (host.account_id === accountId) this.mark(accountId, host.host_id);
    }
  }

  mark(accountId: string, hostId: string): void {
    this.dirty.set(hostId, accountId);
    this.schedule();
  }

  private schedule(): void {
    if (process.env.NODE_ENV === 'test' || this.pumpTimer) return;
    this.pumpTimer = setTimeout(() => {
      this.pumpTimer = null;
      void this.pump();
    }, DEBOUNCE_MS);
    this.pumpTimer.unref?.();
  }

  /** 표시된 호스트를 돌린다. 호스트 하나는 한 번에 하나만 — 도는 중에 다시 표시되면 끝난 뒤 한 번 더 돈다. */
  async pump(): Promise<void> {
    const batch = Array.from(this.dirty).filter(([hostId]) => !this.running.has(hostId));
    await Promise.all(batch.map(async ([hostId, accountId]) => {
      this.dirty.delete(hostId);
      await this.syncHost(accountId, hostId).catch((err) => {
        this.logService.warn('Memory', `sync ${hostId.slice(0, 8)} failed: ${err?.message ?? err}`);
      });
    }));
    if (this.dirty.size) this.schedule();
  }

  /** 주기 점검 — 덜 끝난 호스트는 곧, 끝난 호스트는 POLL_MS 마다 다시 본다. */
  private async tick(): Promise<void> {
    try {
      const connected = this.connected();
      if (!connected.length) return;
      const rows = await this.states.find({ where: { host_id: In(connected.map((c) => c.host_id)) }, select: ['host_id', 'status', 'attempted_at'] });
      const byHost = new Map(rows.map((r) => [r.host_id, r]));
      const now = Date.now();
      for (const host of connected) {
        if (syncDue(byHost.get(host.host_id), now)) this.mark(host.account_id, host.host_id);
      }
    } catch (err: any) {
      this.logService.warn('Memory', `sync tick failed: ${err?.message ?? err}`);
    }
  }

  // ─── 폴더 ────────────────────────────────────────────────────────────────

  /**
   * 그 호스트에서 AWB 메모리를 받는 폴더: 프로젝트 폴더(`project_host_folders`), operator 작업 폴더, 소유자가
   * 등록한 폴더. 같은 경로가 여럿이면 프로젝트가 이긴다.
   */
  async targets(accountId: string, hostId: string): Promise<FolderTarget[]> {
    const out = new Map<string, FolderTarget>();
    const add = (folder: string, projectId: string | null, label: string) => {
      const path = String(folder || '').trim().replace(/[\\/]+$/, '');
      if (!path || path.length > 1024 || path.includes('\0') || !absolute(path)) return;
      const key = folderKey(path);
      if (!out.has(key)) out.set(key, { host_id: hostId, folder: path, project_id: projectId, label });
    };
    const rows = await this.hostFolders.find({ where: { host_id: hostId } });
    if (rows.length) {
      const projects = await this.projects.find({ where: { id: In(rows.map((r) => r.project_id)), account_id: accountId }, select: ['id', 'name'] });
      const names = new Map(projects.map((p) => [p.id, p.name]));
      for (const row of rows.sort((a, b) => (names.get(a.project_id) || '').localeCompare(names.get(b.project_id) || ''))) {
        if (names.has(row.project_id)) add(row.path, row.project_id, names.get(row.project_id)!);
      }
    }
    for (const folder of await this.otherFolders(accountId)) if (folder.host_id === hostId) add(folder.path, null, folder.label);
    return Array.from(out.values());
  }

  /** 프로젝트가 아니어도 메모리를 받을 수 있는 폴더 — operator 작업 폴더와 소유자가 더한 폴더. */
  async otherFolders(accountId: string): Promise<Array<MemoryFolderRef & { label: string }>> {
    const [operators, added] = await Promise.all([
      readOperators(this.dataSource).catch(() => []),
      this.memoryFolders.find({ where: { account_id: accountId }, order: { created_at: 'ASC' } }),
    ]);
    const all = [
      ...operators.filter((op) => op.account_id === accountId && op.manager_id && op.cwd).map((op) => ({ host_id: op.manager_id, path: op.cwd, label: `Operator · ${op.name}` })),
      ...added.map((f) => ({ host_id: f.host_id, path: f.path, label: f.label || baseName(f.path) })),
    ];
    return all.filter((f, i) => all.findIndex((g) => sameFolder(f, g)) === i);
  }

  // ─── 상태(화면) ──────────────────────────────────────────────────────────

  async status(accountId: string): Promise<MemoryHostStatus[]> {
    const setting = await this.memory.syncSetting(accountId);
    const off = setting.mode === 'off';
    const hosts = await this.hosts.find({ where: { account_id: accountId, is_active: 1 }, order: { name: 'ASC' } });
    if (!hosts.length) return [];
    const states = new Map((await this.states.find({ where: { host_id: In(hosts.map((h) => h.id)) } })).map((s) => [s.host_id, s]));
    return hosts.map((host) => {
      const state = states.get(host.id);
      const support = this.cliMemory.syncSupport(host.id);
      const paused = setting.paused_hosts.includes(host.id);
      const last = state?.status === 'off' || state?.status === 'paused' ? 'pending' : state?.status || 'pending';
      return {
        host_id: host.id,
        name: host.name || host.hostname,
        online: support !== 'offline',
        support,
        status: support === 'unsupported' ? 'unsupported' : off ? 'off' : paused ? 'paused' : last,
        error: state?.error || '',
        synced_at: state?.synced_at ?? null,
        attempted_at: state?.attempted_at ?? null,
        folders: state?.folders || [],
        other_dirs: state?.other_dirs || [],
      };
    });
  }

  /** 지금 맞춘다(화면의 "Sync now", MCP). 호스트를 주지 않으면 연결된 호스트 전부. */
  async syncNow(accountId: string, hostId?: string): Promise<MemorySyncResult[]> {
    const ids = hostId ? [hostId] : this.connected().filter((c) => c.account_id === accountId).map((c) => c.host_id);
    if (hostId && !(await this.hosts.existsBy({ id: hostId, account_id: accountId }))) throw new MemoryError(404, 'host_not_found', 'That Runtime Host is not in this account.');
    return Promise.all(ids.map((id) => this.syncHost(accountId, id)));
  }

  // ─── 동기화 한 번 ────────────────────────────────────────────────────────

  async syncHost(accountId: string, hostId: string): Promise<MemorySyncResult> {
    if (this.running.has(hostId)) {
      this.dirty.set(hostId, accountId);
      return { host_id: hostId, status: 'pending', error: '', written: 0, deleted: 0, ingested: 0, issues: 0 };
    }
    this.running.add(hostId);
    try {
      return await this.runHost(accountId, hostId);
    } finally {
      this.running.delete(hostId);
      // 도는 동안 다시 표시됐다(받아들인 항목을 이 호스트의 다른 폴더에도 써야 한다 등).
      if (this.dirty.size) this.schedule();
    }
  }

  private async saveState(state: MemoryHostState, patch: Partial<MemoryHostState>): Promise<void> {
    Object.assign(state, patch, { attempted_at: new Date() });
    await this.states.save(state);
  }

  private async runHost(accountId: string, hostId: string): Promise<MemorySyncResult> {
    const result: MemorySyncResult = { host_id: hostId, status: 'synced', error: '', written: 0, deleted: 0, ingested: 0, issues: 0 };
    const support = this.cliMemory.syncSupport(hostId);
    if (support === 'offline') return { ...result, status: 'offline' };
    const state = (await this.states.findOne({ where: { host_id: hostId } }))
      ?? this.states.create({ account_id: accountId, host_id: hostId, status: 'pending', error: '', folders: [], copies: {}, files: {}, other_dirs: [], fingerprint: '', inputs: '' });
    state.account_id = accountId;
    // inventory 를 모르는 매니저에는 아무것도 보내지 않는다 — 화면이 업데이트가 필요하다고 알린다.
    if (support === 'unsupported') {
      await this.saveState(state, { status: 'unsupported', error: '' });
      return { ...result, status: 'unsupported' };
    }
    const setting = await this.memory.syncSetting(accountId);
    const paused = setting.paused_hosts.includes(hostId);
    const targets = paused ? [] : (await this.targets(accountId, hostId))
      .filter((t) => setting.mode === 'all' || (setting.mode === 'projects' && (t.project_id ? setting.project_ids.includes(t.project_id) : setting.other_folders.some((f) => sameFolder(f, { host_id: hostId, path: t.folder })))));
    if (!targets.length) {
      const status = setting.mode === 'off' ? 'off' : paused ? 'paused' : 'synced';
      await this.saveState(state, { status, error: '', folders: [], fingerprint: '', inputs: '' });
      return { ...result, status };
    }
    const folders = targets.map((t) => t.folder);
    const inputs = await this.inputsDigest(accountId, hostId, targets);

    let inventory: MemoryInventory;
    try {
      // 이쪽도 저쪽도 그대로면 끝이다. 주기 점검은 대개 여기서 끝난다.
      if (state.status === 'synced' && state.fingerprint && state.inputs === inputs
        && await this.cliMemory.inventoryUnchanged(hostId, folders, state.fingerprint, SYNC_ACTOR)) {
        await this.saveState(state, { synced_at: new Date() });
        return result;
      }
      inventory = await this.cliMemory.inventory(hostId, folders, this.knownFiles(state), SYNC_ACTOR);
    } catch (err: any) {
      const error = String(err?.message ?? err).slice(0, 500);
      await this.saveState(state, { status: 'error', error });
      return { ...result, status: 'error', error };
    }

    // 정하는 일은 계정에서 한 호스트씩 — 두 호스트가 같은 이름의 새 메모리를 동시에 받아들이면 어느 쪽이 먼저인지 어긋난다.
    const plan = await this.exclusive(accountId, () => this.decide({ accountId, hostId, state, targets, inventory, result }));
    await this.apply(hostId, plan, plan.fileOps);
    const folderStates = await this.exclusive(accountId, () => this.composeIndexes(accountId, plan));
    await this.apply(hostId, plan, plan.indexOps);
    await this.closeSettled(plan);

    result.status = plan.failure ? 'error' : plan.incomplete ? 'pending' : 'synced';
    result.error = plan.failure;
    const idle = !result.written && !result.deleted && !result.ingested && !plan.indexOps.length;
    await this.saveState(state, {
      status: result.status,
      error: plan.failure,
      ...(result.status === 'synced' ? { synced_at: new Date() } : {}),
      folders: folderStates,
      copies: plan.copies,
      files: plan.files,
      // 방금 무언가 썼으면 호스트의 파일이 달라졌다 — 다음 점검이 한 번 더 전체를 보고 나서 기억한다.
      fingerprint: idle && result.status === 'synced' ? inventory.fingerprint || '' : '',
      inputs: idle && result.status === 'synced' ? inputs : '',
      other_dirs: (inventory.other_dirs || []).slice(0, 200).map((d) => ({ memory_dir: d.memory_dir, folder: d.folder, files: d.files })),
    });
    if (result.written || result.deleted || result.ingested) {
      this.logService.info('Memory', `sync ${plan.actor.by}: wrote ${result.written}, deleted ${result.deleted}, took in ${result.ingested}, ${result.issues} to review`);
    }
    return result;
  }

  /** 계정마다 한 번에 하나. */
  private async exclusive<T>(accountId: string, operation: () => Promise<T>): Promise<T> {
    const before = this.turns.get(accountId) ?? Promise.resolve();
    const run = before.catch(() => undefined).then(operation);
    const settled = run.catch(() => undefined);
    this.turns.set(accountId, settled);
    try {
      return await run;
    } finally {
      if (this.turns.get(accountId) === settled) this.turns.delete(accountId);
    }
  }

  /** 이 호스트에 무엇을 쓸지를 정하는 AWB 쪽 입력 전부의 해시. */
  private async inputsDigest(accountId: string, hostId: string, targets: readonly FolderTarget[]): Promise<string> {
    const [entries, projects, host, resolving] = await Promise.all([
      this.entries.find({ where: { account_id: accountId }, order: { id: 'ASC' }, select: ['id', 'scope', 'project_id', 'host_id', 'folder', 'origin_host_id', 'origin_folder', 'name', 'digest', 'hook'] }),
      this.projects.find({ where: { account_id: accountId }, order: { id: 'ASC' }, select: ['id', 'name'] }),
      this.hosts.findOne({ where: { id: hostId }, select: ['id', 'name', 'hostname'] }),
      this.issues.find({ where: { host_id: hostId, status: 'resolving' }, order: { id: 'ASC' }, select: ['id', 'resolution'] }),
    ]);
    const value = JSON.stringify([
      PLAN_VERSION, targets.map((t) => [t.folder, t.project_id]), projects.map((p) => [p.id, p.name]), host?.name, host?.hostname, resolving.map((i) => [i.id, i.resolution]),
      entries.map((e) => [e.id, e.scope, e.project_id, e.host_id, e.folder, e.origin_host_id, e.origin_folder, e.name, e.digest, e.hook]),
    ]);
    return createHash('sha256').update(value).digest('hex').slice(0, 32);
  }

  /** 매니저에게 "이 해시면 내용을 다시 보내지 않아도 된다" 고 알리는 목록. */
  private knownFiles(state: MemoryHostState): Record<string, string> {
    const known: Record<string, string> = {};
    for (const folder of state.folders || []) {
      for (const [name, copy] of Object.entries((state.copies || {})[`${folder.cli}|${folderKey(folder.folder)}`] || {})) {
        known[joinPath(folder.memory_dir, `${name}.md`)] = copy.hash;
      }
    }
    for (const [path, file] of Object.entries(state.files || {})) known[path] = file.hash;
    return known;
  }

  private async decide(input: { accountId: string; hostId: string; state: MemoryHostState; targets: FolderTarget[]; inventory: MemoryInventory; result: MemorySyncResult }): Promise<HostPlan> {
    const { accountId, hostId, state, targets, inventory, result } = input;
    const [entries, projects, host, ledger, issueRows] = await Promise.all([
      this.entries.find({ where: { account_id: accountId } }),
      this.projects.find({ where: { account_id: accountId }, select: ['id', 'name'] }),
      this.hosts.findOne({ where: { id: hostId }, select: ['id', 'name', 'hostname'] }),
      this.memory.ledger(accountId),
      this.issues.find({ where: { host_id: hostId } }),
    ]);
    const hostName = host?.name || host?.hostname || '';
    const actor: MemoryActor = { by: `host:${hostName || hostId.slice(0, 8)}`, source: 'cli', host_id: hostId };
    const plan: HostPlan = {
      result, actor, hostName, ledger, entries, runs: [], fileOps: [], indexOps: [],
      // 이번에 보지 않은 폴더(자동 복사를 잠시 끈 프로젝트)의 기억은 그대로 둔다.
      copies: { ...(state.copies || {}) },
      files: {}, issues: new Map(issueRows.map((row) => [issueKey(row.folder, row.name, row.kind), row])), touched: new Set(), incomplete: false, failure: '',
    };
    const byFolder = new Map(targets.map((t) => [t.folder, t]));
    for (const folder of inventory.folders || []) {
      const target = byFolder.get(folder.folder);
      if (!target) continue;
      const before = result.ingested;
      await this.decideFolder(accountId, hostId, state, plan, projects, folder, target);
      // 방금 받아들인 글을 이 호스트의 다른 폴더도 가졌을 수 있다.
      if (result.ingested !== before) plan.ledger = await this.memory.ledger(accountId);
    }
    return plan;
  }

  /** 사람이 정할 것을 올린다. 이미 고른 것이면 그 선택을 돌려준다('awb' | 'host'), 아니면 null. */
  private async raise(accountId: string, hostId: string, plan: HostPlan, target: FolderTarget, kind: string, name: string, data: { path: string; entry_id?: string; host_side?: MemoryIssueHostSide | null; detail?: string }): Promise<string | null> {
    const key = issueKey(target.folder, name, kind);
    plan.touched.add(key);
    let row = plan.issues.get(key);
    if (row?.status === 'resolving' && (row.resolution === 'awb' || row.resolution === 'host')) {
      // 고른 뒤에 호스트 파일이 또 바뀌었으면 그 선택은 다른 내용에 대한 것이다 — 다시 묻는다.
      if (!data.host_side || !row.host_side || row.host_side.hash === data.host_side.hash) return row.resolution;
    }
    const patch = {
      account_id: accountId, host_id: hostId, folder: target.folder, project_id: target.project_id || '', name, kind,
      path: data.path, entry_id: data.entry_id || '', host_side: data.host_side ?? null, detail: data.detail || '',
    };
    if (!row) {
      row = this.issues.create({ ...patch, status: 'open', resolution: '' });
    } else {
      const ignored = row.status === 'ignored' && (row.host_side?.hash ?? null) === (data.host_side?.hash ?? null) && row.detail === patch.detail;
      const same = ignored || (row.status === 'open' && row.path === patch.path && row.entry_id === patch.entry_id
        && row.detail === patch.detail && JSON.stringify(row.host_side ?? null) === JSON.stringify(patch.host_side));
      if (same) {
        if (row.status === 'open') plan.result.issues += 1;
        return null;
      }
      Object.assign(row, patch, { status: 'open', resolution: '', resolved_by: '', resolved_at: null });
    }
    plan.issues.set(key, await this.issues.save(row));
    plan.result.issues += 1;
    return null;
  }

  private async settle(plan: HostPlan, target: FolderTarget, kind: string, name: string): Promise<void> {
    const key = issueKey(target.folder, name, kind);
    const row = plan.issues.get(key);
    if (!row || row.status === 'closed') return;
    plan.touched.add(key);
    row.status = 'closed';
    plan.issues.set(key, await this.issues.save(row));
  }

  /** 원인이 사라진 것은 닫는다(파일을 고쳤거나, 폴더가 더는 대상이 아니다). */
  private async closeSettled(plan: HostPlan): Promise<void> {
    for (const [key, row] of plan.issues) {
      if (plan.touched.has(key) || row.status === 'closed') continue;
      row.status = 'closed';
      await this.issues.save(row);
    }
  }

  private async decideFolder(accountId: string, hostId: string, state: MemoryHostState, plan: HostPlan, projects: ProjectRef[], folder: MemoryInventoryFolder, target: FolderTarget): Promise<void> {
    const { ledger, entries } = plan;
    const key = `${folder.cli}|${folderKey(target.folder)}`;
    const previous = (state.copies || {})[key] || {};
    const run: FolderRun = { target, folder, key, copies: {}, present: new Map(), index: null, parts: null, pointers: new Map(), gone: new Set(), withheld: 0 };
    plan.runs.push(run);
    plan.copies[key] = run.copies;
    if (folder.truncated) plan.incomplete = true;

    const files = new Map<string, HostFile>();
    for (const file of folder.files || []) {
      if (file.name === MEMORY_INDEX_FILE) {
        const kinds = typeof file.content === 'string' ? secretKinds(file.content) : [];
        run.index = kinds.length ? { ...file, content: null, secrets: kinds } : file;
        continue;
      }
      const name = file.name.replace(/\.md$/i, '');
      let facts: MemoryKnownFile | null = null;
      let body: string | null = null;
      // 매니저가 놓친 비밀값(검사 규칙이 더 오래된 매니저) — 이 뒤로 내용을 들고 가지 않는다. 사람이 정할 것에도 남기지 않는다.
      const kinds = typeof file.content === 'string' ? secretKinds(file.content) : [];
      if (kinds.length && file.hash) {
        facts = { hash: file.hash, entry_id: '', base: '', scope: '', project: '', description: '', type: '', body_digest: '', modified: '', secrets: kinds };
        plan.files[file.path] = facts;
      } else if (typeof file.content === 'string' && file.hash) {
        const parsed = parseMemoryFile(file.content, file.name);
        body = parsed.body;
        facts = {
          hash: file.hash, entry_id: parsed.entryId, base: parsed.baseDigest, scope: parsed.scope, project: parsed.project,
          description: parsed.description, type: parsed.type, body_digest: bodyDigest(parsed.body), modified: parsed.modified,
        };
      } else if (file.unchanged && file.hash && (state.files || {})[file.path]?.hash === file.hash) {
        facts = state.files[file.path];
        if (facts.secrets?.length) plan.files[file.path] = facts;
      }
      files.set(name, {
        name, file: file.name, path: file.path, hash: file.hash, mtime: file.mtime, secrets: file.secrets?.length ? file.secrets : facts?.secrets ?? kinds, unreadable: !!file.unreadable, facts, body,
        untouched: !!file.hash && previous[name]?.hash === file.hash,
      });
    }
    if (run.index && typeof run.index.content === 'string') {
      run.parts = splitIndex(run.index.content);
      run.pointers = pointerLines(run.parts.outside.join('\n'));
    }
    // 메모리 디렉터리가 통째로 없으면(새로 깐 장비, 홈을 지운 경우) "호스트가 지웠다" 를 파일마다 묻지 않고 다시 쓴다.
    // 색인이 남아 있으면 CLI 가 파일을 골라 지운 것이다 — 그때는 묻는다.
    const wiped = !folder.exists || (files.size === 0 && !run.index);
    const applicable = new Map(applicableEntries(entries, target).map((e) => [e.name, e]));

    const raise = (kind: string, name: string, data: Parameters<MemorySyncService['raise']>[6]) => this.raise(accountId, hostId, plan, target, kind, name, data);
    const settle = (kind: string, name: string) => this.settle(plan, target, kind, name);
    const writtenAt = (file: HostFile): Date | null => {
      const at = Date.parse(file.facts?.modified || file.mtime || '');
      // 앞선 시계가 언제나 이기지 않게 지금으로 막는다.
      return Number.isFinite(at) ? new Date(Math.min(at, Date.now())) : null;
    };
    const hostSide = (file: HostFile): MemoryIssueHostSide | null => (file.facts && file.body !== null
      ? { description: file.facts.description, type: file.facts.type, scope: file.facts.scope, project: file.facts.project, body: file.body, hash: file.hash, mtime: file.mtime }
      : null);
    const write = (entry: MemoryEntry, file: HostFile | null, name: string) => {
      const content = renderMemoryFile(entry);
      const placed = (hash: string) => {
        run.copies[name] = { id: entry.id, digest: entry.digest, hash, scope: entry.scope, line: previous[name]?.id === entry.id ? previous[name].line : '' };
      };
      run.present.set(name, entry);
      // 쓰려는 그대로 이미 놓여 있다 — 지난번에 쓰고 답을 받지 못했다.
      if (file?.hash === contentHash(content)) { placed(file.hash); return; }
      plan.fileOps.push({
        folder: target.folder,
        op: { op: 'write', cli: folder.cli, path: file?.path ?? joinPath(folder.memory_dir, `${name}.md`), content, base_hash: file ? file.hash : null, reason: 'awb_sync', ...(entry.content_at ? { mtime: new Date(entry.content_at).toISOString() } : {}) },
        done: (hash) => {
          // 매니저가 쓴 뒤 다시 읽은 해시다 — 보낸 글과 다르면 온전히 복사된 것이 아니다.
          if (hash !== contentHash(content)) { plan.incomplete = true; return; }
          placed(hash);
          plan.result.written += 1;
        },
        failed: () => { if (!file) run.present.delete(name); },
      });
    };
    const erase = (file: HostFile, name: string) => {
      run.present.delete(name);
      run.gone.add(name);
      plan.fileOps.push({
        folder: target.folder,
        op: { op: 'delete', cli: folder.cli, path: file.path, base_hash: file.hash ?? undefined, reason: 'awb_sync' },
        done: () => { plan.result.deleted += 1; },
        failed: () => { run.gone.delete(name); },
      });
    };
    /** 파일을 본 그대로 기억한다 — 다음에는 내용을 다시 받지 않는다. */
    const remember = (file: HostFile) => {
      if (file.facts && file.hash) plan.files[file.path] = file.facts;
    };
    /** `[[옛 이름]]` 을 이은 항목으로 — 이 폴더에 그 이름이 없고 이은 항목이 하나뿐일 때. */
    const currentLinks = (body: string): string => {
      let out = body;
      for (const m of new Set(Array.from(body.matchAll(/\[\[([^\]|\n]+?)(?:\.md)?(?:\||\]\])/g), (x) => x[1]))) {
        if (applicable.has(m) || files.has(m)) continue;
        const next = ledger.successors(m).map((id) => entries.find((e) => e.id === id)).filter(Boolean) as MemoryEntry[];
        if (next.length === 1) out = rewriteLinks(out, m, next[0].name);
      }
      return out;
    };
    /** 범위를 정하고, 그 범위가 이 폴더에 닿지 않으면(operator 폴더에서 쓴 한 프로젝트 이야기) 여기에도 사본을 남기게 한다. */
    const fileUnder = (text: { name: string; description: string; type: string; scope: string; project?: string }) => {
      const filed = classifyMemory(text, target, projects);
      const reaches = entryAppliesTo({ id: '', name: text.name, ...filed.target }, target);
      return { target: filed.target, context: { reason: filed.reason, detail: filed.detail, origin: reaches ? null : { host_id: hostId, folder: target.folder } } };
    };
    /** CLI 가 사본의 `scope:` 를 고쳤으면 그 범위로 옮긴다. 그 자리에 같은 이름이 이미 있으면 그대로 둔다. */
    const rescope = async (entry: MemoryEntry, facts: MemoryKnownFile, copy: MemoryCopy | null): Promise<void> => {
      if (facts.entry_id !== entry.id || !copy || !facts.scope || facts.scope === entry.scope || copy.scope !== entry.scope) return;
      const filed = fileUnder({ name: entry.name, description: entry.description, type: entry.type, scope: facts.scope, project: facts.project });
      if (await this.memory.findAt(accountId, filed.target, entry.name)) return;
      Object.assign(entry, (await this.memory.save(accountId, { id: entry.id, ...filed.target }, plan.actor, { ...filed.context, content_at: entry.content_at })).entry);
      plan.result.ingested += 1;
    };
    /**
     * 호스트 파일의 내용으로 항목을 만들거나 고친다. 새 항목이면 범위를 정한다. 서버의 비밀값 검사에 걸리면 secret 으로
     * 올린다. 저장한 항목이 파일의 글을 온전히 담았을 때만 돌려준다 — 그 뒤에 원래 파일을 관리 파일로 바꾼다.
     */
    const ingest = async (file: HostFile, name: string, base: MemoryEntry | null, side: MemoryIssueHostSide, note = '', separate = !base): Promise<MemoryEntry | null> => {
      const description = side.description || base?.description || (run.pointers.get(name) || '').slice(0, MEMORY_DESCRIPTION_MAX) || firstBodyLine(side.body);
      const filed = base ? null : fileUnder({ name, description, type: side.type, scope: side.scope, project: side.project });
      const place = base ?? filed!.target;
      const spreads = place.scope === 'shared' || place.scope === 'project';
      const body = currentLinks(spreads ? withOriginNote(side.body, separate ? null : base!.body, plan.hostName) : side.body);
      const pointer = run.pointers.get(name);
      const context: MemorySaveContext = { ...(filed?.context ?? {}), content_at: writtenAt(file), raw_digest: bodyDigest(side.body), note };
      try {
        const saved = await this.memory.save(accountId, {
          ...(base ? { id: base.id } : { ...place }), name, description, type: side.type || base?.type || '', body,
          ...(pointer ? { hook: pointer } : {}),
        }, plan.actor, context);
        if (saved.entry.body !== normalizeBody(body)) throw new Error(`"${name}" was not stored in full.`);
        if (!base && !entries.some((e) => e.id === saved.entry.id)) entries.push(saved.entry);
        else if (base) Object.assign(base, saved.entry);
        if (saved.changed) plan.result.ingested += 1;
        return base ?? saved.entry;
      } catch (err: any) {
        if (err instanceof MemoryError && err.code === 'memory_secret') {
          run.withheld += 1;
          await raise('secret', name, { path: file.path, entry_id: base?.id, detail: ((err.detail?.kinds as string[]) || secretKinds(side.body)).join(', ') });
        } else if (err instanceof MemoryError) {
          await raise('unreadable', name, { path: file.path, entry_id: base?.id, detail: err.message.slice(0, 200) });
        } else {
          plan.failure = plan.failure || String(err?.message ?? err).slice(0, 500);
        }
        return null;
      }
    };

    // CLI 가 사본의 이름을 바꿨나 — 표시는 그 항목인데 이름이 다르고, 원래 이름의 파일은 없다.
    const renamed = new Map<string, MemoryEntry>();
    for (const file of files.values()) {
      const entry = file.facts?.entry_id && !file.untouched ? entries.find((e) => e.id === file.facts!.entry_id) : undefined;
      if (entry && entry.name !== file.name && !files.has(entry.name) && !applicable.has(file.name) && isMemoryName(file.name) && entryAppliesTo(entry, target)) renamed.set(entry.id, entry);
    }

    const names = new Set<string>([...files.keys(), ...applicable.keys(), ...Object.keys(previous)]);
    for (const name of Array.from(names).sort()) {
      const file = files.get(name) ?? null;
      const entry = applicable.get(name) ?? null;
      const copy: MemoryCopy | null = wiped ? null : previous[name] ?? null;
      const keep = () => { if (copy) run.copies[name] = copy; };

      if (file?.secrets.length) {
        run.withheld += 1;
        keep();
        await raise('secret', name, { path: file.path, entry_id: entry?.id, detail: file.secrets.join(', ') });
        continue;
      }
      if (file?.unreadable) {
        keep();
        await raise('unreadable', name, { path: file.path, entry_id: entry?.id, detail: 'too large or not text' });
        continue;
      }
      if (file && !file.facts && !file.untouched) {
        // 응답 상한에 걸렸거나 기억이 없다 — 다음 번에 내용이 온다.
        keep();
        plan.incomplete = true;
        continue;
      }

      // ── 항목도 파일도 있다 ──
      if (entry && file) {
        run.present.set(name, entry);
        if (file.untouched && copy) {
          // 우리가 쓴 그대로다. 항목이 바뀌었으면 다시 쓴다.
          if (copy.id === entry.id && copy.digest === entry.digest && copy.scope === entry.scope) run.copies[name] = copy;
          else write(entry, file, name);
          continue;
        }
        const facts = file.facts!;
        const marked = facts.entry_id === entry.id;
        const mine = copy && copy.id === entry.id ? copy : null;
        const hostDigest = digestOf({ name, description: facts.description || entry.description, type: facts.type || entry.type, body_digest: facts.body_digest });
        const base = marked && facts.base ? facts.base : mine?.digest ?? null;
        if (hostDigest === entry.digest) {
          await settle('both_changed', name);
          await rescope(entry, facts, mine);
          // 내용이 AWB 의 것과 같다 — 원래 파일이면 관리 파일로 바꾼다.
          write(entry, file, name);
          continue;
        }
        // 표시가 없는데 이 항목의 지난 글이면 되살린 원본이다(백업, 다른 동기화 도구). 예전 글이 지금 글을 되돌리지 않는다.
        if (!facts.entry_id && facts.body_digest !== bodyDigest(entry.body) && ledger.isTextOf(entry.id, name, facts.body_digest)) {
          await settle('both_changed', name);
          write(entry, file, name);
          continue;
        }
        const side = hostSide(file);
        if (base === null) {
          // AWB 가 쓴 적 없는, 같은 이름의 다른 글. 이미 기록에 있는 글이면 지금 글로 바꾸고, 아니면 더 새로운 쪽을 쓴다.
          // 진 쪽도 기록에 남는다.
          // 손대지 않은 다른 항목의 사본(더 좁은 범위의 같은 이름이 생겼다)도 그대로 바꾼다.
          const own = digestOf({ name, description: facts.description, type: facts.type, body_digest: facts.body_digest });
          const copied = !!facts.entry_id && !!facts.base && own === facts.base;
          if (!copied && !ledger.isTextOf(entry.id, name, facts.body_digest)) {
            if (!side) { plan.incomplete = true; continue; }
            const at = writtenAt(file);
            const current = entry.content_at ?? entry.updated_at;
            if (at && current && at.getTime() > new Date(current).getTime()) {
              const updated = await ingest(file, name, entry, side, `newer than the text AWB had; the earlier one is kept in this history`, true);
              if (updated) write(updated, file, name);
              else run.present.delete(name);
              continue;
            }
            await this.memory.recordOlder(entry, side, { host_id: hostId, by: plan.actor.by, content_at: at, note: `an older text of the same name on ${plan.hostName || 'this host'}` });
          }
          write(entry, file, name);
          continue;
        }
        if (hostDigest === base) {
          write(entry, file, name);
          continue;
        }
        if (entry.digest === base) {
          // CLI 가 사본을 고쳤다 — 받아들인다.
          if (!side) { plan.incomplete = true; keep(); continue; }
          const updated = await ingest(file, name, entry, side);
          if (updated) {
            await rescope(updated, facts, mine);
            write(updated, file, name);
          } else {
            keep();
            run.present.delete(name);
          }
          continue;
        }
        // 양쪽이 다르게 바뀌었다. 호스트의 글이 이미 기록에 있으면 잃을 것이 없다.
        if (ledger.isTextOf(entry.id, name, facts.body_digest)) {
          write(entry, file, name);
          await settle('both_changed', name);
          continue;
        }
        const stored = plan.issues.get(issueKey(target.folder, name, 'both_changed'))?.host_side ?? null;
        const seen = side ?? (stored?.hash === file.hash ? stored : null);
        keep();
        if (!seen) { plan.incomplete = true; continue; }
        const choice = await raise('both_changed', name, { path: file.path, entry_id: entry.id, host_side: seen });
        if (choice === 'awb') {
          await this.memory.recordOlder(entry, seen, { host_id: hostId, by: plan.actor.by, content_at: writtenAt(file), note: `the text on ${plan.hostName || 'this host'}; AWB's text was kept` });
          write(entry, file, name);
          await settle('both_changed', name);
        } else if (choice === 'host') {
          const updated = await ingest(file, name, entry, seen);
          if (updated) {
            write(updated, file, name);
            await settle('both_changed', name);
          }
        } else {
          remember(file);
        }
        continue;
      }

      // ── 항목은 있는데 파일이 없다 ──
      if (entry && !file) {
        if (renamed.has(entry.id)) continue; // 새 이름의 차례에서 다룬다.
        if (!copy || copy.id !== entry.id) {
          write(entry, null, name);
          continue;
        }
        const choice = await raise('deleted_on_host', name, { path: joinPath(folder.memory_dir, `${name}.md`), entry_id: entry.id });
        if (choice === 'awb') {
          write(entry, null, name);
          await settle('deleted_on_host', name);
        } else if (choice === 'host') {
          await this.memory.remove(accountId, entry.id, plan.actor, { note: `deleted on ${plan.hostName || 'a host'}` }).catch(() => undefined);
          const at = entries.indexOf(entry);
          if (at >= 0) entries.splice(at, 1);
          run.gone.add(name);
          await settle('deleted_on_host', name);
        } else {
          run.copies[name] = copy;
        }
        continue;
      }

      // ── 파일만 있다 ──
      if (!entry && file) {
        if (file.untouched) {
          // AWB 가 쓴 그대로인데 항목이 없어졌다(지웠거나, 이름 · 범위를 옮겼거나, 합쳤다).
          erase(file, name);
          await settle('kept_after_removal', name);
          continue;
        }
        const facts = file.facts!;
        const side = hostSide(file);
        const own = digestOf({ name, description: facts.description, type: facts.type, body_digest: facts.body_digest });
        const from = facts.entry_id ? entries.find((e) => e.id === facts.entry_id) : undefined;
        if (from && renamed.has(from.id)) {
          if (!side) { plan.incomplete = true; continue; }
          const updated = await ingest(file, name, from, side, `renamed on ${plan.hostName || 'a host'}`);
          if (updated) { applicable.set(name, updated); write(updated, file, name); }
          continue;
        }
        // 우리 표시가 있거나 쓴 기억이 있는 파일의 항목이 이 폴더에서 없어졌다. 원래 이름의 파일이 따로 있으면 CLI 가
        // 사본을 베껴 새 파일을 만든 것이므로 새 메모리로 본다.
        const removed = copy ? copy.id : facts.entry_id && (from ? !entryAppliesTo(from, target) : ledger.removed(facts.entry_id) !== null) ? facts.entry_id : '';
        const superseded = ledger.supersededHere(name, facts.body_digest, target);
        if (superseded || (removed && facts.base && own === facts.base)) {
          // 이미 AWB 의 기록에 있는 글이다 — 백업은 매니저가 남긴다.
          erase(file, name);
          await settle('kept_after_removal', name);
          continue;
        }
        if (removed) {
          const stored = plan.issues.get(issueKey(target.folder, name, 'kept_after_removal'))?.host_side ?? null;
          const seen = side ?? (stored?.hash === file.hash ? stored : null);
          keep();
          if (!seen) { plan.incomplete = true; continue; }
          const choice = await raise('kept_after_removal', name, { path: file.path, entry_id: removed, host_side: seen });
          if (choice === 'awb') {
            erase(file, name);
            await settle('kept_after_removal', name);
          } else if (choice === 'host') {
            const added = await ingest(file, name, null, { ...seen, scope: '', project: '' });
            if (added) {
              write(added, file, name);
              await settle('kept_after_removal', name);
            }
          } else {
            remember(file);
          }
          continue;
        }
        // CLI 가 새로 쓴 메모리 — 범위를 정해 AWB 항목으로 받아들이고, 그 파일을 관리 파일로 바꾼다.
        if (!isMemoryName(name)) {
          await raise('unreadable', name, { path: file.path, detail: 'the file name cannot be used as a memory name' });
          remember(file);
          continue;
        }
        if (!side) { plan.incomplete = true; continue; }
        if (!side.body) { remember(file); continue; }
        const added = await ingest(file, name, null, side);
        if (added) {
          applicable.set(name, added);
          write(added, file, name);
        }
      }
      // 항목도 파일도 없으면 지난 기록만 남아 있던 것이다. 버린다.
      if (!entry && !file) run.gone.add(name);
    }
  }

  /**
   * 정한 쓰기와 지우기를 호스트에 나눠 보낸다. 그 사이 호스트에서 바뀐 파일은 건드리지 않고 다음 번에 다시 본다.
   * 중간에 끊기면 끝난 만큼은 기억하고 나머지는 다음 번에 잇는다.
   */
  private async apply(hostId: string, plan: HostPlan, ops: PlannedOp[]): Promise<void> {
    for (let from = 0; from < ops.length; from += APPLY_CHUNK) {
      const part = ops.slice(from, from + APPLY_CHUNK);
      try {
        const results = await this.cliMemory.syncBatch(hostId, Array.from(new Set(part.map((o) => o.folder))), part.map((o) => o.op), SYNC_ACTOR);
        part.forEach((planned, i) => {
          const res = results[i];
          if (res?.ok) {
            planned.done(planned.op.op === 'write' ? res.file?.hash ?? null : null);
            return;
          }
          planned.failed?.();
          if (res?.code === 'conflict') plan.incomplete = true;
          else plan.failure = plan.failure || String(res?.error || 'The Runtime Host did not apply a memory change.').slice(0, 500);
        });
      } catch (err: any) {
        for (const planned of ops.slice(from)) planned.failed?.();
        plan.failure = plan.failure || String(err?.message ?? err).slice(0, 500);
        return;
      }
    }
  }

  /**
   * 색인의 AWB 구역 — 실제로 있는 파일만 적는다. 그 파일들을 가리키던 바깥의 줄은 구역이 이어받는다(말은 항목의
   * `hook` 이 된다). 치운 파일을 가리키던 줄은 뺀다. 그 밖의 줄은 건드리지 않는다.
   */
  private async composeIndexes(accountId: string, plan: HostPlan): Promise<MemoryFolderState[]> {
    const states: MemoryFolderState[] = [];
    for (const run of plan.runs) {
      const { target, folder, index } = run;
      const summary: MemoryFolderState = {
        cli: folder.cli, folder: target.folder, project_id: target.project_id, label: target.label, memory_dir: folder.memory_dir,
        entries: run.present.size, index_lines: 0, index_bytes: 0, managed_lines: 0, withheld: run.withheld,
      };
      states.push(summary);
      if (index && (index.secrets?.length || index.unreadable)) {
        await this.raise(accountId, plan.actor.host_id!, plan, target, index.secrets?.length ? 'secret' : 'unreadable', 'MEMORY',
          { path: index.path, detail: index.secrets?.length ? index.secrets.join(', ') : 'too large or not text' });
        continue;
      }
      if (index && !run.parts) { plan.incomplete = true; continue; }
      const parts = run.parts ?? { outside: [], zone: '', eol: '\n' as const };
      const present = Array.from(run.present.values()).sort((a, b) => a.name.localeCompare(b.name));
      const inZone = pointerLines(parts.zone);
      for (const entry of present) {
        const copy = run.copies[entry.name];
        const edited = inZone.get(entry.name);
        const outside = run.pointers.get(entry.name);
        // CLI 가 색인의 줄을 고쳤으면(구역 안의 줄, 또는 이미 맡은 파일을 가리키는 새 줄) 그 말을 쓴다.
        const hook = copy?.line && outside ? outside : copy?.line && edited && lineHash(edited) !== copy.line ? edited : !entry.hook && outside ? outside : '';
        if (!hook || hook === (entry.hook || entry.description)) continue;
        try {
          Object.assign(entry, (await this.memory.save(accountId, { id: entry.id, hook }, plan.actor, { content_at: entry.content_at, note: 'index line' })).entry);
          plan.result.ingested += 1;
        } catch (err: any) {
          this.logService.warn('Memory', `index line of ${entry.name} not kept: ${err?.message ?? err}`);
        }
      }
      const files = new Set((folder.files || []).map((f) => f.name.replace(/\.md$/i, '')));
      const names = new Set([
        ...present.map((e) => e.name),
        ...run.gone,
        ...Array.from(run.pointers.keys()).filter((n) => !files.has(n) && !run.present.has(n) && plan.ledger.knows(n)),
      ]);
      const outside = dropPointers(parts.outside, names).outside;
      const zone = present.length
        ? renderIndexZone(present.map((e) => ({ name: e.name, text: e.hook || e.description })), {
          project: !!target.project_id, total: present.length, host: plan.hostName, otherBytes: Buffer.byteLength(outside.join('\n'), 'utf8'),
        })
        : '';
      const lines = pointerLines(zone);
      for (const entry of present) {
        if (run.copies[entry.name]) run.copies[entry.name] = { ...run.copies[entry.name], line: lineHash(lines.get(entry.name) || '') };
      }
      const composed = composeIndex({ outside, eol: parts.eol }, zone);
      summary.managed_lines = composed.managed_lines;
      // 구역도 바깥도 그대로면 파일을 다시 쓰지 않는다 — 바깥의 공백 하나도 우리가 고칠 것이 아니다.
      if (zone === parts.zone && outside.length === parts.outside.length) {
        const current = typeof index?.content === 'string' ? index.content : '';
        summary.index_lines = indexLineCount(current);
        summary.index_bytes = Buffer.byteLength(current, 'utf8');
        continue;
      }
      summary.index_lines = composed.total_lines;
      summary.index_bytes = composed.bytes;
      plan.indexOps.push({
        folder: target.folder,
        op: { op: 'write', cli: folder.cli, path: index?.path ?? joinPath(folder.memory_dir, MEMORY_INDEX_FILE), content: composed.content, base_hash: index ? index.hash : null, reason: 'awb_sync' },
        // 색인을 못 썼으면 줄의 기억도 무효다 — 다음 번에 CLI 가 고친 것으로 잘못 보지 않게.
        done: () => undefined,
        failed: () => { for (const entry of present) if (run.copies[entry.name]) run.copies[entry.name] = { ...run.copies[entry.name], line: '' }; },
      });
    }
    return states;
  }
}
