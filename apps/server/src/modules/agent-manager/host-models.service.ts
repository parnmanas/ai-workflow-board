import { effortCatalogFromConfigOptions, type HostEffortCatalog } from './host-effort-options';
import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { RuntimeHost } from '../../entities/RuntimeHost';
import { ApiKey } from '../../entities/ApiKey';
import { AgentSessionCliSetting } from '../../entities/AgentSessionCliSetting';
import { AgentManagerCommandService } from './agent-manager-command.service';
import { CommandLedgerService } from './command-ledger.service';
import { InstanceRecord, InstanceRegistryService } from './instance-registry.service';
import { activityEvents } from '../../services/activity.service';

/**
 * Runtime Host 별 "이 CLI 로 새 세션을 열면 고를 수 있는 모델" — 모델이 보이는 모든 화면
 * (새 세션 · CLI 설정 · Agent 다이얼로그 · 팀 슬롯 · Runtime Hosts · MCP 선택지)의 **단일 출처**.
 *
 * ## 목록은 어디서 오는가 (2026-12-12)
 *
 * 매니저가 세션을 띄우는 것과 **같은 경로**(같은 ACP 어댑터 · 같은 코어 · 같은 로그인/credential ·
 * 같은 backend profile)로 어댑터에 ACP `session/options` 를 묻는다(op `session_options`). 세션은
 * 만들지 않는다. 그 답이 곧 새 세션이 내놓을 선택지이고, `agent_session_cli_settings.known_config_options`
 * 에 출처·시각·지문(`known_config_meta`)과 함께 저장된다.
 *
 * 다시 묻는 때: Refresh 버튼(강제), 그리고 저장된 목록이
 *   - 다른 어댑터/CLI/매니저 버전으로 만들어졌거나(지문 = 하트비트의 `acp_adapters` · `cli_versions` ·
 *     `plugin_version`) — 업데이트하면 다음 조회·주기 점검에서 바로 다시 묻는다,
 *   - 다른 credential·backend 로 만들어졌거나,
 *   - CATALOG_TTL_MS 보다 오래됐을 때(제공자 쪽 출시는 지문을 바꾸지 않는다).
 * 화면 조회는 기다리지 않고 뒤에서 다시 묻게 하고, 5분마다 연결된 호스트를 점검한다.
 *
 * ## 왜 이렇게 바꿨나
 *
 * 예전 우선순위는 "살아 있는 세션의 보고 → 마지막 세션이 남긴 보고 → 하트비트 열거" 였다.
 *   - Refresh 와 15분 재열거는 **하트비트 목록만** 바꿨는데, 세션을 한 번이라도 연 host×cli 는 세션
 *     보고가 이겨서 화면이 바뀌지 않았다(새로고침 시각만 갱신됐다).
 *   - 세션 보고는 그 세션이 **뜰 때의** 어댑터·코어·로그인의 목록이다. 어댑터를 올린 뒤에도 오래 살아 있는
 *     세션이 옛 목록을 24시간 동안 계속 덮어썼다.
 *   - 하트비트 열거는 바이너리 문자열 스캔·캐시 파일처럼 세션과 다른 방법이라 id 형식·내용이 달랐다.
 * 그래서 새 모델(Fable 5.1, gpt-6.3-astra …)이 나올 때마다 다른 이유로 안 보였다.
 *
 * `session_options` 를 지원하지 않는 매니저(구버전, `manager_capabilities` 에 없음)는 예전 경로를 그대로
 * 쓴다. 살아 있는 세션의 선택지는 **그 세션의 것**이고(세션 화면 드롭다운), 호스트 목록을 바꾸지 않는다.
 */
export interface HostModelsView {
  manager_agent_id: string;
  manager_name: string;
  is_online: boolean;
  instance_id: string | null;
  /** 매니저가 마지막으로 하트비트 목록을 재열거한 시각. 구버전 매니저는 null. */
  refreshed_at: string | null;
  /** cli → 모델 id. 열거에 실패했거나 모델 개념이 없는 CLI 는 키가 없다. */
  models: Record<string, string[]>;
  /**
   * cli → (모델 id → 표시 이름). ACP 어댑터가 보고한 이름(`opus` → `Opus 5.5`)이다. 이름을 아는
   * id 만 들어 있고, 나머지는 화면이 id 를 그대로 쓴다.
   */
  labels: Record<string, Record<string, string>>;
  /** cli → 그 목록이 어디서 언제 왔는가. 목록이 왜 그런지 화면이 설명할 수 있게. */
  catalogs: Record<string, HostCatalogInfo>;
  /**
   * cli → 모델마다 고를 수 있는 effort(host-effort-options.ts). 모델 목록과 같은 답에서 만든다 — effort 피커와 MCP 가
   * 모두 이 값을 본다. effort 를 아무도 알려 주지 않은 CLI 는 키가 없다.
   */
  efforts: Record<string, HostEffortCatalog>;
}

export interface HostCatalogInfo {
  /** probe: 매니저가 어댑터에 물은 새 세션 선택지 / session: 세션이 보고한 것(구버전 매니저) / heartbeat: CLI 열거. */
  source: 'probe' | 'session' | 'heartbeat';
  at: string | null;
  adapter: CatalogAdapter | null;
  /** 마지막 자동 갱신이 실패한 이유. 목록은 그 전 것을 그대로 쓴다. */
  error: string | null;
  /**
   * 이 목록을 매니저에 다시 묻는 중이거나 물어야 한다(실행 파일·로그인이 바뀌었거나 오래됐다). 화면은 그러면
   * Refresh 를 부르고(서버가 그 probe 를 기다려 새 목록을 준다) 지금 목록은 그동안만 보여 준다.
   */
  stale: boolean;
  /** 이 CLI 의 어댑터가 session/options 를 모른다 — 목록은 세션 보고에서 온다(그 실행 파일인 동안). */
  unsupported: boolean;
}

export interface CatalogAdapter {
  package: string | null;
  version: string | null;
  source: string | null;
  /** 어댑터가 실제로 띄운 CLI 코어(설치본을 쓸 때만, 예: codex 의 CODEX_PATH). */
  core: string | null;
}

/** `agent_session_cli_settings.known_config_meta`. */
export interface KnownConfigMeta {
  source?: 'probe' | 'session';
  at?: string;
  /** 성공한 probe 가 본 지문. */
  fingerprint?: string;
  /** 마지막 probe 시도(성공·실패)의 지문 — 실패 재시도·미지원 판정은 이 지문 안에서만 유효하다. */
  attempt_fingerprint?: string;
  credential_id?: string | null;
  backend_profile_id?: string | null;
  adapter?: CatalogAdapter | null;
  unsupported?: boolean;
  error?: string | null;
  error_at?: string | null;
}

/** 매니저가 이 빌드부터 `session_options` op 에 답한다(agent-manager runtime-profiles.ts). */
export const SESSION_OPTIONS_CAPABILITY = 'session_options';
/** 지문이 그대로여도 이만큼 지나면 다시 묻는다 — 제공자가 계정에 새 모델을 여는 것은 지문을 바꾸지 않는다. */
export const CATALOG_TTL_MS = 6 * 60 * 60 * 1000;
/** 자동 갱신이 실패한 뒤 같은 지문으로 다시 묻기까지. Refresh 버튼은 기다리지 않는다. */
export const CATALOG_RETRY_MS = 10 * 60 * 1000;
/** 연결된 호스트의 목록을 점검하는 주기. 업데이트 직후 아무도 화면을 열지 않아도 따라오게. */
const CATALOG_SWEEP_MS = 5 * 60 * 1000;

export interface CatalogProbeRequest {
  accountId: string;
  managerId: string;
  cli: string;
  fingerprint: string;
  reason: string;
  /** 하트비트가 알린, 지금 이 CLI 세션을 띄우는 어댑터(지문과 같은 값). */
  adapter: Pick<CatalogAdapter, 'package' | 'version' | 'source'> | null;
}

/** AgentSessionsService 가 등록한다(RPC 와 실행 설정은 그쪽에 있다 — 모듈 순환을 피해 콜백으로 잇는다). */
export type CatalogProber = (request: CatalogProbeRequest) => Promise<void>;

export class HostModelsError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const REFRESH_ACK_INTERVAL_MS = 800;
const REFRESH_ACK_ATTEMPTS = 15;

/**
 * 살아 있는 세션이 알려 준 모델 id 를 얼마나 오래 인정하는가 — `session_options` 를 모르는 구버전
 * 매니저에서만 쓰인다.
 */
const OBSERVED_MODELS_TTL_MS = 24 * 60 * 60 * 1000;

/** 영속된 목록을 다시 읽는 최소 간격(스냅샷 조회 시). */
const REPORTED_RELOAD_MS = 60 * 1000;

/**
 * `known_config_options`(ACP 가 보고한 선택지 JSON)에서 model 후보 id 만 뽑는다.
 * 파싱 실패·모양 변화는 빈 배열로 접는다 — 목록 하나가 화면을 막지 않는다.
 */
export function modelIdsFromConfigOptions(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const option of parsed) {
      if (!option || typeof option !== 'object' || (option as any).category !== 'model') continue;
      for (const choice of (option as any).options ?? []) {
        const value = choice && typeof choice === 'object' ? (choice as any).value : null;
        if (typeof value !== 'string' || !value || seen.has(value)) continue;
        seen.add(value);
        out.push(value);
      }
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * `known_config_options` 에서 model 선택지의 id → 표시 이름. 이름이 id 와 같거나 없으면 넣지 않는다.
 * 파싱 실패는 빈 맵으로 접는다.
 */
export function modelLabelsFromConfigOptions(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    return modelLabelsFromOptions(JSON.parse(raw));
  } catch {
    return {};
  }
}

/** 파싱된 선택지 배열에서 id → 이름. 라이브 세션 상태(config_options)에도 같은 규칙을 쓴다. */
export function modelLabelsFromOptions(parsed: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(parsed)) return out;
  for (const option of parsed) {
    if (!option || typeof option !== 'object' || (option as any).category !== 'model') continue;
    for (const choice of (option as any).options ?? []) {
      const value = choice && typeof choice === 'object' ? (choice as any).value : null;
      const name = choice && typeof choice === 'object' ? (choice as any).name : null;
      if (typeof value !== 'string' || !value || typeof name !== 'string') continue;
      const trimmed = name.trim();
      if (trimmed && trimmed !== value && !(value in out)) out[value] = trimmed.slice(0, 120);
    }
  }
  return out;
}

export function parseKnownConfigMeta(raw: string | null | undefined): KnownConfigMeta {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as KnownConfigMeta : {};
  } catch {
    return {};
  }
}

/**
 * 이 호스트×CLI 의 새 세션을 정하는 실행 파일들의 지문. 매니저·어댑터·CLI 중 하나라도 바뀌면 달라진다
 * (codex 세션의 코어는 어댑터 번들과 설치된 codex 중 새 것이라 두 버전이 함께 들어간다).
 */
export function catalogFingerprint(rec: InstanceRecord | null, cli: string): string {
  if (!rec) return '';
  const adapter = rec.acp_adapters?.find((a) => a.cli === cli) ?? null;
  return JSON.stringify([
    rec.plugin_version ?? null,
    adapter ? [adapter.package ?? null, adapter.version ?? null, adapter.source ?? null] : null,
    rec.cli_versions?.[cli] ?? null,
  ]);
}

/** 저장된 목록을 다시 물어야 하면 그 이유, 아니면 null. */
export function catalogProbeReason(
  rec: InstanceRecord | null,
  row: Pick<AgentSessionCliSetting, 'known_config_options' | 'known_config_meta' | 'credential_id' | 'backend_profile_id'> | null,
  cli: string,
  now = Date.now(),
): string | null {
  if (!rec) return null;
  const fingerprint = catalogFingerprint(rec, cli);
  const meta = parseKnownConfigMeta(row?.known_config_meta);
  const sameAttempt = meta.attempt_fingerprint === fingerprint;
  if (meta.unsupported && sameAttempt) return null;
  if (meta.error_at && sameAttempt && now - Date.parse(meta.error_at) < CATALOG_RETRY_MS) return null;
  if (!row || !modelIdsFromConfigOptions(row.known_config_options).length) return 'missing';
  if (meta.source !== 'probe') return 'unprobed';
  if (meta.fingerprint !== fingerprint) return 'executor_changed';
  if ((meta.credential_id ?? null) !== (row.credential_id ?? null)) return 'login_changed';
  if ((meta.backend_profile_id ?? null) !== (row.backend_profile_id ?? null)) return 'backend_changed';
  const at = meta.at ? Date.parse(meta.at) : NaN;
  if (!Number.isFinite(at) || now - at > CATALOG_TTL_MS) return 'expired';
  return null;
}

interface ReportedCatalog {
  models: string[];
  labels: Record<string, string>;
  meta: KnownConfigMeta;
  updatedAt: Date;
  /** 그 목록을 가진 행 — 다시 물어야 하는지(catalogProbeReason) 화면 조회 때 판단한다. */
  row: Pick<AgentSessionCliSetting, 'known_config_options' | 'known_config_meta' | 'credential_id' | 'backend_profile_id'>;
}

@Injectable()
export class HostModelsService implements OnModuleInit, OnModuleDestroy {
  constructor(
    @InjectRepository(RuntimeHost) private readonly hostRepo: Repository<RuntimeHost>,
    @InjectRepository(ApiKey) private readonly apiKeyRepo: Repository<ApiKey>,
    @InjectRepository(AgentSessionCliSetting) private readonly cliSettings: Repository<AgentSessionCliSetting>,
    private readonly registry: InstanceRegistryService,
    private readonly commands: AgentManagerCommandService,
    private readonly commandLedger: CommandLedgerService,
  ) {}

  #prober: CatalogProber | null = null;
  /** 계정×호스트×CLI → 진행 중인 점검(이유가 없으면 곧 끝난다). */
  #probes = new Map<string, Promise<void>>();
  /** host×cli → 지금 매니저에 묻고 있는 중. */
  #probing = new Set<string>();
  #sweepTimer: NodeJS.Timeout | null = null;

  /** host → 마지막으로 본 매니저 프로세스·실행 파일 지문. 바뀌면(업데이트·재시작) 바로 점검한다. */
  #instanceSignatures = new Map<string, string>();

  /**
   * 매니저가 붙거나 실행 파일이 바뀐 하트비트 — 어댑터·CLI·매니저를 올린 직후 아무도 화면을 열지 않아도
   * 그 호스트의 목록을 바로 다시 묻는다(나머지는 5분 점검과 화면 조회가 맡는다).
   */
  readonly #onInstanceUpdate = (event: any) => {
    const instance = event?.instance as InstanceRecord | undefined;
    if (!instance || instance.mode !== 'manager' || event?.action === 'removed') return;
    const hostId = instance.host_id || instance.agent_id;
    if (!hostId) return;
    const signature = JSON.stringify([
      instance.instance_id,
      !!instance.manager_capabilities?.includes(SESSION_OPTIONS_CAPABILITY),
      ...this.sessionClis(instance).map((cli) => [cli, catalogFingerprint(instance, cli)]),
    ]);
    if (this.#instanceSignatures.get(hostId) === signature) return;
    this.#instanceSignatures.set(hostId, signature);
    void this.revalidateHost(hostId).catch(() => undefined);
  };

  /** 영속된 목록을 부팅 때 읽고, 연결된 호스트의 목록을 주기적으로 점검한다. */
  async onModuleInit(): Promise<void> {
    await this.reloadReportedModels();
    activityEvents.on('agent_instance_update', this.#onInstanceUpdate);
    this.#sweepTimer = setInterval(() => { void this.sweep(); }, CATALOG_SWEEP_MS);
    this.#sweepTimer.unref?.();
  }

  onModuleDestroy(): void {
    activityEvents.removeListener('agent_instance_update', this.#onInstanceUpdate);
    if (this.#sweepTimer) clearInterval(this.#sweepTimer);
    this.#sweepTimer = null;
  }

  registerCatalogProber(prober: CatalogProber): void {
    this.#prober = prober;
  }

  /**
   * 이 host×cli 의 목록을 매니저의 `session_options` probe 가 만든다 — 그러면 세션 보고는 호스트 목록을
   * 바꾸지 않는다. 구버전 매니저, 또는 어댑터가 `session/options` 를 모른다고 답한 CLI(지금의 실행 파일
   * 그대로인 동안)는 예전처럼 세션 보고를 쓴다.
   */
  listsFromProbes(managerAgentId: string, cli: string): boolean {
    const rec = this.liveRecord(managerAgentId);
    if (!rec?.manager_capabilities?.includes(SESSION_OPTIONS_CAPABILITY)) return false;
    const meta = this.#attempts.get(this.observedKey(managerAgentId, cli));
    return !(meta?.unsupported && meta.attempt_fingerprint === catalogFingerprint(rec, cli));
  }

  /** 영속된 목록을 다시 읽는다(부팅·스냅샷 조회·probe 저장 뒤). 실패는 조용히 접는다. */
  async reloadReportedModels(): Promise<void> {
    try {
      // 같은 host×cli 행이 계정마다 있을 수 있다. **가장 최근에 만들어진 목록**을 쓴다 —
      // 행의 updated_at 은 기본값만 바꿔도 움직이므로 목록 자체의 시각(meta.at)을 먼저 본다.
      const rows = (await this.cliSettings.find()).map((row) => {
        const meta = parseKnownConfigMeta(row.known_config_meta);
        const at = meta.at ? Date.parse(meta.at) : NaN;
        return { row, meta, time: Number.isFinite(at) ? at : new Date(row.updated_at).getTime() || 0 };
      }).sort((a, b) => b.time - a.time);
      const effortConfigIds = new Map<string, string>();
      const byKey = new Map<string, ReportedCatalog>();
      for (const { row, meta } of rows) {
        // 목록에 effort 설정이 없는 행(지금 모델이 effort 를 안 받는다)도 있다 — 그 CLI 의 config id 는 다른 행에서 안다.
        const configId = effortCatalogFromConfigOptions(row.known_config_options)?.config_id;
        const idKey = this.observedKey(row.manager_id, row.cli);
        if (configId && !effortConfigIds.has(idKey)) effortConfigIds.set(idKey, configId);
        const models = modelIdsFromConfigOptions(row.known_config_options);
        if (!models.length) continue;
        const key = this.observedKey(row.manager_id, row.cli);
        if (byKey.has(key)) continue;
        byKey.set(key, {
          models, labels: modelLabelsFromConfigOptions(row.known_config_options), meta, updatedAt: new Date(row.updated_at),
          row: { known_config_options: row.known_config_options, known_config_meta: row.known_config_meta, credential_id: row.credential_id, backend_profile_id: row.backend_profile_id },
        });
      }
      // probe 시도 결과(미지원 판정)는 목록이 없는 행에도 남는다 — 가장 최근에 고쳐진 행의 것.
      const attempts = new Map<string, KnownConfigMeta>();
      for (const { row, meta } of [...rows].sort((a, b) => (new Date(b.row.updated_at).getTime() || 0) - (new Date(a.row.updated_at).getTime() || 0))) {
        const key = this.observedKey(row.manager_id, row.cli);
        if (!attempts.has(key)) attempts.set(key, meta);
      }
      this.#effortConfigIds = effortConfigIds;
      this.#reported = byKey;
      this.#attempts = attempts;
      this.#reportedAt = Date.now();
    } catch {
      /* 목록 조회 실패가 화면을 막지는 않는다 — 하트비트 목록만으로 답한다. */
    }
  }

  /** 영속된 목록. host×cli → 목록·이름·출처. */
  #reported = new Map<string, ReportedCatalog>();
  /** host×cli → 마지막 probe 시도의 meta(미지원 판정용). */
  #attempts = new Map<string, KnownConfigMeta>();
  #reportedAt = 0;
  /** host×cli → 어느 행에선가 본 effort 설정의 config id(하트비트로만 effort 를 아는 CLI 용). */
  #effortConfigIds = new Map<string, string>();
  /** host×cli → 구버전 매니저의 살아 있는 세션이 보고한 선택지 전체(effort 는 그 세션 모델의 것만 있다). */
  #observedConfig = new Map<string, { options: unknown; at: number }>();

  /** 구버전 매니저의 살아 있는 세션이 보고한 선택지 — 모델 목록(noteObservedModels)과 같은 출처로 effort 를 만든다. */
  noteObservedConfigOptions(hostId: string, cli: string, options: unknown): void {
    if (this.listsFromProbes(hostId, cli)) return;
    if (!Array.isArray(options) || !options.length) return;
    this.#observedConfig.set(this.observedKey(hostId, cli), { options, at: Date.now() });
  }

  /**
   * 이 host×cli 의 effort 선택지 — **effort 를 보여 주거나 검사하는 모든 곳이 이 값을 본다**(모든 effort 피커,
   * MCP open_session · update_session_settings). 모델 목록(modelsFor)과 같은 답에서 만든다: 구버전 매니저의
   * 살아 있는 세션 → 저장된 새 세션 선택지(probe) 순, 그 답이 모르는 모델은 하트비트의 CLI 열거(opencode variants).
   */
  effortsFor(managerAgentId: string, cli: string): HostEffortCatalog | null {
    const key = this.observedKey(managerAgentId, cli);
    const heartbeat = this.liveRecord(managerAgentId)?.available_model_efforts?.[cli] ?? null;
    const observed = this.observedModels(managerAgentId, cli).length ? this.#observedConfig.get(key) : undefined;
    if (observed && Date.now() - observed.at > OBSERVED_MODELS_TTL_MS) this.#observedConfig.delete(key);
    const source = observed && Date.now() - observed.at <= OBSERVED_MODELS_TTL_MS
      ? observed.options
      : this.#reported.get(key)?.row.known_config_options ?? null;
    const catalog = effortCatalogFromConfigOptions(source, heartbeat);
    if (catalog && !catalog.config_id) catalog.config_id = this.#effortConfigIds.get(key) ?? null;
    return catalog;
  }

  /** 이 호스트의 CLI 별 effort 선택지(화면 조회용). */
  effortsByCli(managerAgentId: string, clis: Iterable<string>): Record<string, HostEffortCatalog> {
    const out: Record<string, HostEffortCatalog> = {};
    for (const cli of clis) {
      const catalog = this.effortsFor(managerAgentId, cli);
      if (catalog) out[cli] = catalog;
    }
    return out;
  }

  /** 구버전 매니저의 라이브 ACP 세션이 보고한 모델 id — host×cli 별 관측. */
  #observed = new Map<string, { models: string[]; labels: Record<string, string>; at: number }>();

  private observedKey(managerAgentId: string, cli: string): string {
    return `${managerAgentId}::${cli}`;
  }

  /** 구버전 매니저의 라이브 세션이 보고한 목록을 기록한다(같은 host×cli 의 이전 관측을 대체). */
  noteObservedModels(
    managerAgentId: string,
    cli: string,
    models: readonly string[],
    labels: Record<string, string> = {},
  ): void {
    if (this.listsFromProbes(managerAgentId, cli)) return;
    const clean = Array.from(new Set(models.filter((m) => typeof m === 'string' && !!m.trim()).map((m) => m.trim())));
    const key = this.observedKey(managerAgentId, cli);
    if (!clean.length) {
      this.#observed.delete(key);
      return;
    }
    this.#observed.set(key, { models: clean, labels: { ...labels }, at: Date.now() });
  }

  /** 이 host×cli 의 모델 이름(id → 이름). 목록(modelsFor)과 같은 출처에서만 낸다. */
  labelsFor(managerAgentId: string, cli: string): Record<string, string> {
    const key = this.observedKey(managerAgentId, cli);
    if (this.observedModels(managerAgentId, cli).length) return this.#observed.get(key)?.labels ?? {};
    return this.#reported.get(key)?.labels ?? {};
  }

  private observedModels(managerAgentId: string, cli: string): string[] {
    if (this.listsFromProbes(managerAgentId, cli)) return [];
    const entry = this.#observed.get(this.observedKey(managerAgentId, cli));
    if (!entry) return [];
    if (Date.now() - entry.at > OBSERVED_MODELS_TTL_MS) {
      this.#observed.delete(this.observedKey(managerAgentId, cli));
      return [];
    }
    return entry.models;
  }

  /**
   * 최종 목록 = 저장된 새 세션 선택지(probe — 구버전 매니저는 살아 있는 세션의 관측이 먼저)가 있으면
   * **그것만**, 없을 때만 하트비트 열거. 합치지 않는다(운영 보고 2026-10-02 ragnar: 합집합이면 새 세션·팀
   * 슬롯에는 하트비트 스캔의 id 가 있고 세션 안에는 없었다).
   */
  private mergeModels(managerAgentId: string, cli: string, heartbeat: readonly string[]): string[] {
    const live = this.observedModels(managerAgentId, cli);
    const persisted = this.#reported.get(this.observedKey(managerAgentId, cli))?.models ?? [];
    const source = live.length ? live : persisted.length ? persisted : heartbeat;
    return Array.from(new Set(source.filter((m): m is string => typeof m === 'string' && !!m)));
  }

  private catalogInfo(managerAgentId: string, cli: string, rec: InstanceRecord | null): HostCatalogInfo {
    const attempt = this.#attempts.get(this.observedKey(managerAgentId, cli));
    const unsupported = !!(rec && attempt?.unsupported && attempt.attempt_fingerprint === catalogFingerprint(rec, cli));
    if (this.observedModels(managerAgentId, cli).length) {
      const entry = this.#observed.get(this.observedKey(managerAgentId, cli));
      return { source: 'session', at: entry ? new Date(entry.at).toISOString() : null, adapter: null, error: null, stale: false, unsupported };
    }
    const reported = this.#reported.get(this.observedKey(managerAgentId, cli));
    const stale = this.catalogStale(managerAgentId, cli, rec, reported ?? null);
    if (reported) {
      return {
        source: reported.meta.source === 'probe' ? 'probe' : 'session',
        at: reported.meta.at ?? (Number.isFinite(reported.updatedAt.getTime()) ? reported.updatedAt.toISOString() : null),
        adapter: reported.meta.adapter ?? null,
        error: reported.meta.error ?? null,
        stale,
        unsupported,
      };
    }
    return { source: 'heartbeat', at: rec?.available_models_at ?? null, adapter: null, error: null, stale, unsupported };
  }

  /** 이 host×cli 목록을 지금 다시 묻는 중이거나 물어야 하는가(probe 를 쓰는 호스트에서만). */
  private catalogStale(managerAgentId: string, cli: string, rec: InstanceRecord | null, reported: ReportedCatalog | null): boolean {
    if (!rec || !this.sessionClis(rec).includes(cli) || !this.listsFromProbes(managerAgentId, cli)) return false;
    if (this.#probing.has(this.observedKey(managerAgentId, cli))) return true;
    const attempt = this.#attempts.get(this.observedKey(managerAgentId, cli));
    const row = reported?.row ?? (attempt ? { known_config_options: '[]', known_config_meta: JSON.stringify(attempt), credential_id: attempt.credential_id ?? null, backend_profile_id: attempt.backend_profile_id ?? null } : null);
    return catalogProbeReason(rec, row, cli) !== null;
  }

  private liveRecord(managerAgentId: string): InstanceRecord | null {
    let best: InstanceRecord | null = null;
    for (const rec of this.registry.list()) {
      if (rec.mode !== 'manager') continue;
      // P4: view 키가 host id 일 수 있다 — agent 바인딩과 host 바인딩 둘 다 본다.
      if (rec.agent_id !== managerAgentId && rec.host_id !== managerAgentId) continue;
      if (!best || rec.last_seen_at > best.last_seen_at) best = rec;
    }
    return best;
  }

  // P4c-4: RuntimeHost 행 직접 조회 후 api_keys 페어링 링크 (Agent 테이블 없음).
  private async requireManager(managerAgentId: string): Promise<Pick<RuntimeHost, 'id' | 'name'>> {
    const id = (managerAgentId || '').trim();
    if (!id) throw new HostModelsError(400, 'manager_agent_id is required');
    const direct = await this.hostRepo.findOne({ where: { id } });
    if (direct) return direct;
    throw new HostModelsError(404, 'Runtime Host not found');
  }

  /** 최신 하트비트 기준 목록. 오래된 목록은 기다리지 않고 뒤에서 다시 묻는다. */
  async snapshot(managerAgentId: string): Promise<HostModelsView> {
    const manager = await this.requireManager(managerAgentId);
    // 다른 화면이 세션을 열어 새 목록을 영속했을 수 있다 — 조회 때 싸게 다시 읽는다.
    if (Date.now() - this.#reportedAt > REPORTED_RELOAD_MS) await this.reloadReportedModels();
    void this.revalidateHost(manager.id);
    return this.viewOf(manager, this.liveRecord(manager.id));
  }

  /**
   * 이 host×cli 의 모델 목록 — **모델을 보여주는 모든 화면이 이 값을 본다**
   * (Agent 다이얼로그·팀 슬롯·세션 설정·새 세션·Runtime Hosts·오케스트레이션 로스터·MCP).
   * 자기만의 합집합을 따로 만들지 말 것 — 그렇게 갈라진 목록이 화면마다 달랐다.
   */
  modelsFor(managerAgentId: string, cli: string): string[] {
    const models = this.liveRecord(managerAgentId)?.available_models?.[cli];
    return this.mergeModels(managerAgentId, cli, Array.isArray(models) ? models : []);
  }

  /** 이 호스트가 아는 모든 CLI 의 목록(로스터·카탈로그용). */
  modelsByCli(managerAgentId: string): Record<string, string[]> {
    const heartbeat = this.liveRecord(managerAgentId)?.available_models ?? {};
    const clis = new Set<string>(Object.keys(heartbeat));
    for (const key of [...this.#observed.keys(), ...this.#reported.keys()]) {
      const [id, cli] = key.split('::');
      if (id === managerAgentId && cli) clis.add(cli);
    }
    const out: Record<string, string[]> = {};
    for (const cli of clis) {
      const list = this.modelsFor(managerAgentId, cli);
      if (list.length) out[cli] = list;
    }
    return out;
  }

  /**
   * 저장된 새 세션 선택지가 지금 이 호스트의 실행 파일·로그인과 맞는지 보고, 아니면(또는 `force`)
   * 매니저에 다시 묻는다. 같은 계정×호스트×CLI 의 동시 요청은 한 번의 probe 를 나눈다.
   */
  async ensureCatalog(accountId: string, managerAgentId: string, cli: string, force = false): Promise<void> {
    if (!this.#prober || !accountId) return;
    const rec = this.liveRecord(managerAgentId);
    if (!rec || !rec.manager_capabilities?.includes(SESSION_OPTIONS_CAPABILITY) || !this.sessionClis(rec).includes(cli)) return;
    const key = JSON.stringify([accountId, managerAgentId, cli]);
    const running = this.#probes.get(key);
    if (running) return running;
    const hostKey = this.observedKey(managerAgentId, cli);
    const probe = (async () => {
      const row = await this.cliSettings.findOne({ where: { account_id: accountId, manager_id: managerAgentId, cli } });
      const reason = force ? 'refresh' : catalogProbeReason(rec, row, cli);
      if (!reason) return;
      const adapter = rec.acp_adapters?.find((a) => a.cli === cli) ?? null;
      this.#probing.add(hostKey);
      try {
        await this.#prober!({
          accountId, managerId: managerAgentId, cli, fingerprint: catalogFingerprint(rec, cli), reason,
          adapter: adapter ? { package: adapter.package ?? null, version: adapter.version ?? null, source: adapter.source ?? null } : null,
        });
      } finally {
        this.#probing.delete(hostKey);
      }
      await this.reloadReportedModels();
    })().catch(() => undefined).finally(() => { this.#probes.delete(key); });
    this.#probes.set(key, probe);
    return probe;
  }

  /** 이 호스트에서 세션을 열 수 있는 CLI 들 — probe 대상. */
  private sessionClis(rec: InstanceRecord | null): string[] {
    return Array.isArray(rec?.acp_session_clis) ? rec!.acp_session_clis.filter((cli) => typeof cli === 'string' && !!cli) : [];
  }

  private revalidateHost(managerAgentId: string, force = false): Promise<void> {
    const rec = this.liveRecord(managerAgentId);
    const accountId = rec?.account_id;
    if (!rec || !accountId) return Promise.resolve();
    return Promise.all(this.sessionClis(rec).map((cli) => this.ensureCatalog(accountId, managerAgentId, cli, force))).then(() => undefined);
  }

  /** 연결된 모든 호스트의 목록 점검 — 오래되거나 실행 파일이 바뀐 것만 다시 묻는다. 한 호스트씩. */
  async sweep(): Promise<void> {
    const seen = new Set<string>();
    for (const rec of this.registry.list()) {
      if (rec.mode !== 'manager') continue;
      const hostId = rec.host_id || rec.agent_id;
      if (!hostId || seen.has(hostId)) continue;
      seen.add(hostId);
      await this.revalidateHost(hostId).catch(() => undefined);
    }
  }

  /**
   * Refresh 버튼 · 화면의 자동 갱신. 하트비트 목록을 재열거시키고(구버전 매니저와 세션 없는 CLI 용),
   * 새 세션 선택지를 다시 묻는다 — `force` 면 무조건, 아니면 오래됐거나 실행 파일이 바뀐 것만.
   * ack 를 창 안에 못 받아도 실패가 아니다: 커맨드는 이미 나갔고 다음 하트비트에 실린다.
   */
  async refresh(managerAgentId: string, issuedBy: string, options: { force?: boolean } = {}): Promise<HostModelsView> {
    const manager = await this.requireManager(managerAgentId);
    const inst = this.commands.resolveLiveManagerInstance(manager.id);
    if (!inst) {
      throw new HostModelsError(409, `Runtime Host "${manager.name}" is offline — it can only re-list its models while connected.`);
    }
    const probes = this.revalidateHost(manager.id, options.force === true);
    const { command_id } = await this.commands.issue(inst, 'refresh_available_models', {}, issuedBy);
    await Promise.all([this.awaitAck(command_id), probes]);
    await this.reloadReportedModels();
    return this.viewOf(manager, this.liveRecord(manager.id));
  }

  private async awaitAck(commandId: string): Promise<void> {
    for (let attempt = 0; attempt < REFRESH_ACK_ATTEMPTS; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, REFRESH_ACK_INTERVAL_MS));
      if (this.commandLedger.getOutcome(commandId)) return;
      if (!this.commandLedger.get(commandId)) return; // expired without an ack
    }
  }

  private viewOf(manager: Pick<RuntimeHost, 'id' | 'name'>, rec: InstanceRecord | null): HostModelsView {
    const models = this.modelsByCli(manager.id);
    const labels: Record<string, Record<string, string>> = {};
    const catalogs: Record<string, HostCatalogInfo> = {};
    for (const cli of Object.keys(models)) {
      const forCli = this.labelsFor(manager.id, cli);
      // 목록에 있는 id 의 이름만 싣는다 — 목록에서 빠진 모델의 이름이 화면에 남지 않게.
      const picked = Object.fromEntries(models[cli].filter((id) => forCli[id]).map((id) => [id, forCli[id]]));
      if (Object.keys(picked).length) labels[cli] = picked;
      catalogs[cli] = this.catalogInfo(manager.id, cli, rec);
    }
    const effortClis = new Set([...Object.keys(models), ...Object.keys(rec?.available_model_efforts ?? {})]);
    return {
      manager_agent_id: manager.id,
      manager_name: manager.name,
      is_online: !!rec,
      instance_id: rec?.instance_id ?? null,
      refreshed_at: rec?.available_models_at ?? null,
      models,
      labels,
      catalogs,
      efforts: this.effortsByCli(manager.id, effortClis),
    };
  }
}
