import { sanitizeSessionLaunchOptions } from '../../common/session-launch-options';
import { ApiBearerAuth, ApiSecurity, ApiTags, ApiOperation } from '@nestjs/swagger';
import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { Request, Response } from 'express';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { randomBytes } from 'crypto';
import { RuntimeHost } from '../../entities/RuntimeHost';
import { Credential } from '../../entities/Credential';
import { normalizeCredentialFields } from '../../common/credential-fields';
import { Ticket } from '../../entities/Ticket';
import { Project } from '../../entities/Project';
import { isAbsoluteHostPath } from '../../common/orchestration-member-spec';
import { parseTags, storedTags } from '../../common/tags';
import { Account } from '../../entities/Account';
import { ActivityLog } from '../../entities/ActivityLog';
import { decrypt, encrypt } from '../../services/encryption.service';
import { evaluateRotatedLogin } from '../../common/rotating-login';
import { AgentStatusService } from '../agents/agent-status.service';
import { TicketDispatchService } from '../agents/ticket-dispatch.service';
import { RunSkillSnapshotService } from '../skills/run-skill-snapshot.service';
import { ChildRunService } from '../agents/child-run.service';
import { AgentAuthGuard } from '../../common/guards/agent-auth.guard';
import { resolveCallerIdentityRow } from '../mcp/shared/authz';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { CurrentUser, CurrentUserData } from '../../common/decorators/current-user.decorator';
import { CurrentAccountId } from '../../common/decorators/current-account.decorator';
import { PERMISSIONS } from '../../common/types/permissions';
import { LogService } from '../../services/log.service';
import { ApiKeyService } from '../../services/api-key.service';
import { SubagentMonitorService } from '../../services/subagent-monitor.service';
import { activityEvents } from '../../services/activity.service';
import {
  AGENT_MANAGER_RESTART_RESUME_EVENT,
  parseInterruptedSessions,
  type RestartResumeEvent,
} from '../voice/interrupted-sessions';
import {
  InstanceRegistryService,
  type InstanceRecord,
  type RuntimeCapabilityDescriptor,
  type RuntimePermissionTierSupport,
  type RuntimeCapabilityReport,
  type AgentLaunchSpecEntry,
  type CliInstallEntry,
} from './instance-registry.service';
import { SudoTicketService, type SudoTicketScope } from './sudo-ticket.service';
import { sanitizeModelEfforts } from './host-effort-options';
import { PrivilegedCommandService } from './privileged-command.service';
import { HostSudoService } from './host-sudo.service';
import { PairingService } from './pairing.service';
import { CommandLedgerService } from './command-ledger.service';
import { AgentManagerCommandService } from './agent-manager-command.service';
import type { AgentManagerCommand, AgentManagerCommandPayload } from '../../common/types/stream-events';
import { DEFAULT_CLI_ID } from '../../common/cli-catalog';
import { agentIsVisibleInAccount, normalizeAgentAccountId } from '../../common/agent-account-scope';
import { globalRuntimeProfiles } from '../../common/claude-backend-registry';
import {
  resolveSlotCredentialSources,
  type SlotCredentialSource,
} from './slot-credential-resolver';

const ALLOWED_COMMANDS: ReadonlySet<AgentManagerCommand> = new Set([
  'spawn_agent',
  'stop_agent',
  'restart_agent',
  'restart_all_agents',
  'reload_config',
  'update_plugins',
  'refresh_mcp_config',
  'update_manager',
  'restart_manager',
  // ticket 40110b64 — CLI 모델 목록 재열거. 매니저 재시작 없이 끝나는 읽기성
  // 작업이라 restart_manager 와 달리 파괴적이지 않다.
  'refresh_available_models',
  // 호스트의 CLI 자체를 올린다. 매니저 프로세스는 재시작되지 않지만 설치가
  // 끝난 뒤 spawn 되는 CLI 는 새 버전이다 — 장비 전역 영향이라 관리자 전용
  // 경로(다른 verb 와 같은 가드)로만 들어온다.
  'update_cli',
  // 같은 호스트의 올릴 수 있는 설치본을 전부 올린다. update_cli 를 설치본마다
  // 보내는 것과 영향 범위가 같아 같은 가드를 쓴다 — 다만 한 번에 여러 벌이
  // 움직이므로 ack 는 설치본 단위 성패를 요약해서 돌려준다.
  'update_all_clis',
  // ACP 어댑터를 올린다(args.cli 생략 시 전부). 매니저 홈에 설치하므로 권한 상승이 필요 없고
  // 프로세스도 재시작하지 않지만, 그 장비의 새 세션 전부가 새 어댑터를 쓰므로 같은 관리자 가드.
  'update_acp_adapter',
  // 운영자가 화면에서 승인한 권한 상승 명령 하나. 승인 흐름이 발급하는 경로
  // (approve 엔드포인트)에서만 디스패치되지만, 다른 verb 와 같은 관리자 가드를
  // 통과하므로 허용목록에도 명시한다.
  'run_privileged_command',
] as const);

/** 세 등급이 모두 알려진 support 값일 때만 `permission_tiers` 를 남긴다.
 *  하나라도 빠지거나 미지의 값이면 필드 자체를 생략해 "이 Host 는 보고하지
 *  않았다"와 같은 상태로 만든다 (ticket 5851e435). */
function sanitizePermissionTiers(
  input: unknown,
): { permission_tiers?: RuntimeCapabilityDescriptor['permission_tiers'] } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const raw = input as Record<string, unknown>;
  const tiers = {} as NonNullable<RuntimeCapabilityDescriptor['permission_tiers']>;
  for (const name of ['strict', 'approve', 'trusted'] as const) {
    const value = raw[name];
    if (typeof value !== 'string' || !PERMISSION_TIER_SUPPORTS.has(value)) return {};
    tiers[name] = value as RuntimePermissionTierSupport;
  }
  return { permission_tiers: tiers };
}

const PERMISSION_TIER_SUPPORTS = new Set(['native', 'approximated', 'unsupported']);

/** 매니저가 보고한 실효 실행 사양을 안전한 형태로 좁힌다 (ticket 20fff298).
 *
 *  마스킹은 **매니저 쪽에서 이미 끝나 있다** — 서버는 원문을 받지 않으므로 여기서
 *  다시 가릴 것이 없고, 대신 신뢰할 수 없는 크기/모양으로부터 저장소와 관리자
 *  화면을 보호한다. 상한을 넘는 부분은 조용히 잘라낸다(하트비트는 best-effort 라
 *  한 행이 이상하다고 전체를 버리면 그게 더 나쁜 실패다).
 *
 *  `undefined` 반환은 "매니저가 이 필드를 보고하지 않음"을 그대로 보존한다 —
 *  빈 배열(보고했지만 대상 없음)로 접으면 UI 가 두 상태를 구분할 수 없다. */
function sanitizeAgentLaunchSpecs(input: unknown): AgentLaunchSpecEntry[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const MAX_ROWS = 200;
  const MAX_MODES = 4;
  const MAX_ARGS = 200;
  const MAX_ENV = 100;
  const MAX_TOKEN = 500;
  const str = (v: unknown, max = MAX_TOKEN): string => String(v ?? '').slice(0, max);
  const strOrNull = (v: unknown): string | null =>
    typeof v === 'string' && v ? v.slice(0, MAX_TOKEN) : null;
  // `harness`/`effort`/`prompt` 는 실제 spawn 기록에서만 나오는 출처다 (리뷰 3R) —
  // 여기 빠뜨리면 그 토큰들이 조용히 'unattributed' 로 접혀, 화면이 귀속에
  // 성공한 인자를 출처 불명으로 표시한다.
  const ARG_SOURCES = new Set([
    'adapter', 'model', 'permission', 'mcp', 'session',
    'harness', 'effort', 'prompt',
    'runtime_profile', 'unattributed',
  ]);
  const ENV_SOURCES = new Set(['cli_home', 'credential', 'runtime_profile']);
  const MODES = new Set(['session', 'oneshot']);
  const narrowEnv = (raw: unknown): AgentLaunchSpecEntry['env'] =>
    (Array.isArray(raw) ? raw : [])
      .slice(0, MAX_ENV)
      .filter((e: any) => e && typeof e === 'object' && typeof e.key === 'string' && e.key)
      .map((e: any) => ({
        key: str(e.key, 120),
        value: str(e.value),
        source: ENV_SOURCES.has(e.source) ? e.source : 'credential',
      }));
  const narrowArgs = (raw: unknown): AgentLaunchSpecEntry['modes'][number]['args'] =>
    (Array.isArray(raw) ? raw : [])
      .slice(0, MAX_ARGS)
      .filter((a: any) => a && typeof a === 'object')
      .map((a: any) => ({
        value: str(a.value),
        source: ARG_SOURCES.has(a.source) ? a.source : 'unattributed',
        ...(a.placeholder === true ? { placeholder: true as const } : {}),
      }));
  return input
    .filter((row: any) => row && typeof row === 'object' && typeof row.agent_id === 'string' && row.agent_id)
    .slice(0, MAX_ROWS)
    .map((row: any) => ({
      agent_id: str(row.agent_id, 64),
      cli: typeof row.cli === 'string' && row.cli ? str(row.cli, 40) : 'unknown',
      bin: strOrNull(row.bin),
      bin_error: strOrNull(row.bin_error),
      // 모드 순서는 보존한다 — 첫 항목이 "실제로 도는 경로"라는 의미를 지니므로
      // 정렬하거나 재배치하면 UI 가 기본 경로를 잘못 고른다.
      modes: (Array.isArray(row.modes) ? row.modes : [])
        .filter((m: any) => m && typeof m === 'object' && MODES.has(m.mode))
        .slice(0, MAX_MODES)
        .map((m: any) => ({
          mode: m.mode,
          args: narrowArgs(m.args),
          notes: (Array.isArray(m.notes) ? m.notes : []).slice(0, 10).map((n: any) => str(n, 400)),
        })),
      cwd: strOrNull(row.cwd),
      // 모르는 값이면 더 보수적인 'base' 로 접는다 — 기준 경로를 실제 프로세스
      // cwd 라고 주장하는 쪽이 그 반대보다 나쁜 오표시다.
      cwd_kind: row.cwd_kind === 'exact' ? 'exact' : 'base',
      mcp_config_path: strOrNull(row.mcp_config_path),
      model: strOrNull(row.model),
      permission: {
        tier: str(row?.permission?.tier, 40) || 'unknown',
        source: str(row?.permission?.source, 40) || 'unknown',
        harness_mode: strOrNull(row?.permission?.harness_mode),
      },
      runtime_profile:
        row.runtime_profile && typeof row.runtime_profile === 'object'
          ? {
              id: str(row.runtime_profile.id, 120),
              protocol: str(row.runtime_profile.protocol, 40),
              model: strOrNull(row.runtime_profile.model),
              arg_count: Number.isFinite(row.runtime_profile.arg_count)
                ? Math.max(0, Math.trunc(Number(row.runtime_profile.arg_count)))
                : 0,
            }
          : null,
      // 마지막 실제 spawn 기록 (ticket 20fff298 리뷰 2R). 추정과 달리 이 값은
      // 실제 실행의 ground truth 이므로, 모양이 깨졌으면 지어내지 않고 null 로
      // 접는다 — 잘못된 ground truth 는 없는 것보다 나쁘다.
      last_spawn: (() => {
        const raw = row.last_spawn;
        if (!raw || typeof raw !== 'object' || !MODES.has(raw.mode)) return null;
        return {
          mode: raw.mode,
          bin: strOrNull(raw.bin),
          args: narrowArgs(raw.args),
          // 모르는 값은 false 로 접는다 — 귀속됐다고 잘못 주장하는 쪽이 그
          // 반대보다 나쁜 오표시다(구버전 매니저는 이 필드를 안 보낸다).
          args_attributed: raw.args_attributed === true,
          cwd: strOrNull(raw.cwd),
          env: narrowEnv(raw.env),
          context: {
            ticket_id: strOrNull(raw?.context?.ticket_id),
            role: strOrNull(raw?.context?.role),
            harness_keys: (Array.isArray(raw?.context?.harness_keys) ? raw.context.harness_keys : [])
              .slice(0, 20)
              .map((k: any) => str(k, 60)),
            effort: strOrNull(raw?.context?.effort),
            runtime_profile_id: strOrNull(raw?.context?.runtime_profile_id),
          },
          recorded_at: str(raw.recorded_at, 40),
        };
      })(),
      env: narrowEnv(row.env),
      varies_per_dispatch: (Array.isArray(row.varies_per_dispatch) ? row.varies_per_dispatch : [])
        .slice(0, 20)
        .map((v: any) => str(v, 200)),
      computed_at: str(row.computed_at, 40),
    }));
}

function sanitizeRuntimeCapabilities(input: unknown): RuntimeCapabilityReport | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const report: RuntimeCapabilityReport = {};
  const protocols = new Set(['stream-json', 'jsonl', 'acp']);
  const sessions = new Set(['oneshot', 'persistent', 'resumable']);
  const usageModes = new Set(['none', 'tokens', 'tokens-and-cost']);
  const collaborations = new Set(['delegated', 'swarm']);
  const skillDelivery = new Set(['prompt', 'filesystem', 'native']);
  // Hermes 자체의 프로파일 이름 규칙(agent-manager 쪽 hermes-command.ts의
  // PROFILE_NAME_RE와 동일). 이 범위를 벗어나는 값은 Host가 실제로 보유한
  // 프로파일일 수 없으므로 잘라내지 않고 항목째 버린다 — slice()로 잘라내면
  // Host가 보고한 적 없는 새 이름을 만들어내 존재하지 않는 프로파일을
  // 선택 가능하게 만든다.
  const profileNamePattern = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

  for (const [rawRuntimeId, rawStatus] of Object.entries(input as Record<string, unknown>)) {
    const runtimeId = rawRuntimeId.trim().toLowerCase();
    if (!runtimeId || runtimeId.length > 64 || !rawStatus || typeof rawStatus !== 'object' || Array.isArray(rawStatus)) {
      continue;
    }
    const status = rawStatus as Record<string, unknown>;
    const rawCapabilities = status.capabilities;
    if (!rawCapabilities || typeof rawCapabilities !== 'object' || Array.isArray(rawCapabilities)) {
      continue;
    }
    const capabilities = rawCapabilities as Record<string, unknown>;
    if (
      !protocols.has(String(capabilities.protocol))
      || !sessions.has(String(capabilities.session))
      || !usageModes.has(String(capabilities.usage))
    ) {
      continue;
    }
    const descriptor: RuntimeCapabilityDescriptor = {
      protocol: capabilities.protocol as RuntimeCapabilityDescriptor['protocol'],
      session: capabilities.session as RuntimeCapabilityDescriptor['session'],
      native_mcp: capabilities.native_mcp === true,
      native_approvals: capabilities.native_approvals === true,
      steering: capabilities.steering === true,
      cancellation: capabilities.cancellation === true,
      usage: capabilities.usage as RuntimeCapabilityDescriptor['usage'],
      collaboration: Array.isArray(capabilities.collaboration)
        ? capabilities.collaboration
            .map(String)
            .filter((value): value is 'delegated' | 'swarm' => collaborations.has(value))
        : [],
      skill_delivery: Array.isArray(capabilities.skill_delivery)
        ? capabilities.skill_delivery
            .map(String)
            .filter((value): value is 'prompt' | 'filesystem' | 'native' => skillDelivery.has(value))
        : [],
      ...sanitizePermissionTiers(capabilities.permission_tiers),
    };
    report[runtimeId] = {
      installed: status.installed === true,
      healthy: status.healthy === true,
      version: typeof status.version === 'string' ? status.version.slice(0, 160) : null,
      reason: typeof status.reason === 'string' ? status.reason.slice(0, 160) : null,
      capabilities: descriptor,
      ...(Array.isArray(status.profiles)
        ? {
            profiles: Array.from(
              new Set(
                status.profiles.filter(
                  (value): value is string => typeof value === 'string' && profileNamePattern.test(value),
                ),
              ),
            ).slice(0, 200),
          }
        : {}),
    };
  }
  return Object.keys(report).length > 0 ? report : undefined;
}

/**
 * Runtime Host dashboard, pairing, capability heartbeat, and control flow.
 *
 * Three audiences:
 *   - Runtime Host (X-Agent-Key): POST `/api/agent/instance-heartbeat`
 *     to register and refresh per-process presence. The heartbeat adds
 *     agent_ids[]/working_dirs[]/paired_at to the InstanceRecord.
 *   - Admin user: GET `/api/admin/agent-manager/instances` etc. for the
  *     runtime dashboard embedded in the account AI Agents page. ST-4 adds pairing/command endpoints.
 *   - awb-agent-manager bootstrap: POST `/api/agent-manager/pair/redeem`
 *     swaps a one-time pairing token for an API key + agent identity.
 *   - awb-agent-manager runtime: POST `/api/agent-manager/command/ack`
 *     reports back the result of a control command.
 */
@ApiTags('agent-manager')
@Controller()
export class AgentManagerController {
  constructor(
    private readonly registry: InstanceRegistryService,
    private readonly pairing: PairingService,
    private readonly apiKeyService: ApiKeyService,
    private readonly subagentMonitor: SubagentMonitorService,
    private readonly logService: LogService,
    private readonly commandLedger: CommandLedgerService,
    private readonly sudoTickets: SudoTicketService,
    private readonly privileged: PrivilegedCommandService,
    private readonly commands: AgentManagerCommandService,
    private readonly agentStatus: AgentStatusService,
    // Durable dispatch outbox ack sink (ticket e7c87517). From AgentsModule
    // (exported), reachable here via the existing forwardRef(AgentsModule).
    private readonly dispatcher: TicketDispatchService,
    private readonly runSkillSnapshots: RunSkillSnapshotService,
    private readonly childRuns: ChildRunService,
    @InjectRepository(RuntimeHost) private readonly hostRepo: Repository<RuntimeHost>,
    @InjectRepository(Credential) private readonly credentialRepo: Repository<Credential>,
    @InjectRepository(Ticket) private readonly ticketRepo: Repository<Ticket>,
    @InjectRepository(Account) private readonly accountRepo: Repository<Account>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly hostSudo: HostSudoService,
  ) {}

  /**
   * ticket 9408b308 — 직전 하트비트가 광고하던 승인 대기 버전.
   *
   * 같은 instance_id 를 먼저 보고, 없으면 같은 (agent_id, hostname) 의 살아있는
   * manager 인스턴스를 본다. 매니저가 재기동하면 instance_id 가 새로 발급되는데
   * (upsert 가 그 전임자를 supersede 한다), 그때마다 "새 요청"으로 읽으면 재기동
   * 한 번에 감사행이 하나씩 늘어난다 — 승인이 안 된 채 매니저가 몇 번 돌면
   * 같은 버전에 대한 요청이 로그를 뒤덮는다.
   */
  private _previousApprovalPendingVersion(
    instanceId: string,
    agentId: string,
    hostname: string,
  ): string | null {
    const direct = this.registry.get(instanceId);
    if (direct) return direct.update_approval_pending_version ?? null;
    for (const prev of this.registry.list()) {
      if (prev.mode === 'manager' && prev.agent_id === agentId && prev.hostname === hostname) {
        return prev.update_approval_pending_version ?? null;
      }
    }
    return null;
  }

  /**
   * ticket 9408b308 — 승인 요청을 운영자에게 표면화한다.
   *
   * WARN 로그(고신호) + `activity_logs` 감사행. ManagerDriftMonitorService 와
   * 같은 계약을 의도적으로 따른다: ActivityService 가 아니라 repository 로 직접
   * 저장해 Discord/SSE 팬아웃을 일으키지 않는다. 이 요청은 "지금 사람을 깨우는
   * 알림"이 아니라 "관리자 페이지를 열지 않아도 남아 있는 기록"이 목적이다.
   *
   * best-effort — DB 가 흔들려도 하트비트 처리를 실패시키지 않는다.
   */
  private _surfaceUpdateApprovalRequest(rec: InstanceRecord, targetVersion: string): void {
    const who = `${rec.hostname} (agent ${rec.agent_id.slice(0, 8)})`;
    const message =
      `agent-manager update approval requested: ${who} running v${rec.plugin_version} is asking an ` +
      `operator to approve v${targetVersion} before installing it ` +
      `(AWB_AGENT_MANAGER_UPDATE_POLICY=scheduled). Nothing installs until an update_manager ` +
      `command is issued for this host — the request re-surfaces every maintenance window.`;
    this.logService.warn('AgentManager', message, {
      kind: 'update_approval_requested',
      agent_id: rec.agent_id,
      instance_id: rec.instance_id,
      hostname: rec.hostname,
      current_version: rec.plugin_version,
      target_version: targetVersion,
      update_channel: rec.update_channel ?? null,
    });
    try {
      const repo = this.dataSource.getRepository(ActivityLog);
      void repo
        .save(
          repo.create({
            entity_type: 'agent_manager',
            entity_id: rec.agent_id,
            action: 'agent_manager_update_approval_requested',
            field_changed: 'update_approval_pending_version',
            old_value: String(rec.plugin_version || ''),
            new_value: JSON.stringify({
              instance_id: rec.instance_id,
              hostname: rec.hostname,
              current_version: rec.plugin_version,
              target_version: targetVersion,
              update_channel: rec.update_channel ?? null,
            }),
            actor_id: 'system',
            actor_name: 'AgentManagerHeartbeat',
            trigger_source: 'system',
          }),
        )
        .catch?.((e: unknown) => {
          this.logService.warn('AgentManager', 'update-approval audit-row write failed (continuing)', {
            err: String(e), agent_id: rec.agent_id, target_version: targetVersion,
          });
        });
    } catch (e) {
      this.logService.warn('AgentManager', 'update-approval audit-row write threw (continuing)', {
        err: String(e), agent_id: rec.agent_id, target_version: targetVersion,
      });
    }
  }

  // ─── Agent Manager → Server ──────────────────────────────────────────────

  @ApiSecurity('agent-api-key')
  @Post('api/agent/instance-heartbeat')
  @UseGuards(AgentAuthGuard)
  @ApiOperation({
    summary: 'awb-agent-manager → server: register / refresh a process instance',
  })
  async heartbeat(@Body() body: any, @Req() req: Request, @Res() res: Response) {
    const auth = (req as any).apiKey;
    const instance_id = typeof body?.instance_id === 'string' ? body.instance_id.trim() : '';
    if (!instance_id) return res.status(400).json({ error: 'instance_id is required' });
    if (body?.mode !== 'manager') return res.status(400).json({ error: 'runtime_host_mode_required' });

    const bodyAgentId = typeof body?.agent_id === 'string' ? body.agent_id : null;
    const bodyHostId = typeof body?.host_id === 'string' ? body.host_id : null;
    const keyHostId = typeof auth?.host_id === 'string' ? auth.host_id : null;
    const accountId = (req as any).currentAccountId;
    if (accountId && !keyHostId) return res.status(403).json({ error: 'runtime_host_identity_required' });
    if (keyHostId && ((bodyHostId && bodyHostId !== keyHostId) || (bodyAgentId && bodyAgentId !== keyHostId))) {
      return res.status(403).json({ error: 'runtime_host_identity_mismatch' });
    }
    // Only the explicit local-development bypass can resolve a host without a
    // bound key. Neither path recreates a deleted/unowned Host from a heartbeat.
    const host_id = keyHostId || bodyHostId || bodyAgentId;
    const host = host_id ? await this.hostRepo.findOneBy({ id: host_id }) : null;
    if (!host?.is_active || !host.account_id || (accountId && host.account_id !== accountId)) {
      return res.status(403).json({ error: 'runtime_host_identity_required' });
    }
    const agent_id = host.id;
    const registered = this.registry.get(instance_id);
    if (registered && (registered.host_id || registered.agent_id) !== host.id) {
      return res.status(403).json({ error: 'runtime_host_identity_mismatch' });
    }
    try {
      await this.hostRepo.update({ id: host.id }, { last_seen_at: new Date() });
    } catch { /* presence is best-effort */ }

    const mode: 'manager' = 'manager';
    const cli_adapters = Array.isArray(body?.cli_adapters)
      ? body.cli_adapters.filter((s: unknown): s is string => typeof s === 'string' && !!s)
      : [];
    const runtime_capabilities = sanitizeRuntimeCapabilities(body?.runtime_capabilities);
    // ticket c3b767c6 — dispatch-gated feature flags this manager build
    // declares (e.g. 'context_window_clamp'). `undefined` (not `[]`) when the
    // field is absent/malformed so the capability gate can tell "manager
    // never reported" apart from "reported, has none" — both currently
    // resolve to the same "unsupported" verdict, but the distinction is
    // preserved on the wire for future diagnostics.
    const manager_capabilities = Array.isArray(body?.manager_capabilities)
      ? body.manager_capabilities.filter((s: unknown): s is string => typeof s === 'string' && !!s)
      : undefined;

    // Agent Session(CLI 직접 세션) — 이 장비에서 세션을 열 수 있는 CLI 목록.
    const acp_session_clis = Array.isArray(body?.acp_session_clis)
      ? body.acp_session_clis.filter((s: unknown): s is string => typeof s === 'string' && !!s)
      : undefined;
    // 이 장비가 쓰는 ACP 어댑터와 버전. 어댑터 버전이 세션의 모델 목록을 정하므로
    // 뒤처짐이 화면에 보여야 한다. 들어온 값은 길이를 자르고 source 는 알려진 값만 받는다.
    const ACP_SOURCES = new Set(['override', 'managed', 'bundled', 'path', 'npx', 'builtin']);
    const acp_adapters = Array.isArray(body?.acp_adapters)
      ? body.acp_adapters
        .filter((e: any) => e && typeof e === 'object' && typeof e.cli === 'string' && ACP_SOURCES.has(e.source))
        .slice(0, 32)
        .map((e: any) => ({
          cli: String(e.cli).slice(0, 32),
          package: typeof e.package === 'string' ? e.package.slice(0, 200) : null,
          version: typeof e.version === 'string' ? e.version.slice(0, 64) : null,
          source: e.source as 'override' | 'managed' | 'bundled' | 'path' | 'npx' | 'builtin',
        }))
      : undefined;
    const acp_adapter_latest_versions =
      body?.acp_adapter_latest_versions && typeof body.acp_adapter_latest_versions === 'object'
        ? Object.fromEntries(
            Object.entries(body.acp_adapter_latest_versions as Record<string, unknown>)
              .filter(([, v]) => typeof v === 'string' && !!v)
              .slice(0, 32)
              .map(([k, v]) => [String(k).slice(0, 200), String(v).slice(0, 64)]),
          )
        : undefined;
    // Agent Session — 지금 살아 있는 세션 프로세스와 상태(전체 목록). 구버전 매니저는 undefined.
    const agent_sessions = Array.isArray(body?.agent_sessions)
      ? body.agent_sessions
        .filter((e: any) => e && typeof e === 'object' && typeof e.cli === 'string' && typeof e.session_id === 'string' && typeof e.status === 'string')
        .slice(0, 500)
        .map((e: any) => ({
          cli: String(e.cli).slice(0, 32),
          session_id: String(e.session_id).slice(0, 200),
          status: String(e.status).slice(0, 32),
          ...(typeof e.state_id === 'string' && e.state_id && Number.isSafeInteger(e.state_seq) && e.state_seq >= 0
            ? { state_id: e.state_id.slice(0, 100), state_seq: e.state_seq } : {}),
          ...(typeof e.turn_id === 'string' ? { turn_id: e.turn_id.slice(0, 200) } : {}),
          // 새로 만든 세션의 MCP 연결 참조값(그 연결이 어느 세션인지 — AgentSessionsService.resolveMcpSessionRef).
          ...(typeof e.mcp_session_ref === 'string' && e.mcp_session_ref ? { mcp_session_ref: String(e.mcp_session_ref).slice(0, 200) } : {}),
        }))
      : undefined;

    // Terminal(Runtime Host 셸) — 이 장비에서 띄울 수 있는 셸. 비어 있으면 터미널을 못 여는 장비다.
    const terminal_shells = Array.isArray(body?.terminal_shells)
      ? body.terminal_shells
        .filter((e: any) => e && typeof e === 'object' && typeof e.id === 'string' && e.id)
        .slice(0, 32)
        .map((e: any) => ({
          id: String(e.id).slice(0, 64),
          label: typeof e.label === 'string' && e.label ? String(e.label).slice(0, 100) : String(e.id).slice(0, 64),
          path: typeof e.path === 'string' ? String(e.path).slice(0, 1024) : '',
          ...(e.default ? { default: true } : {}),
        }))
      : undefined;
    // Terminal — 지금 살아 있는 PTY 와 상태(전체 목록). 구버전 매니저는 undefined.
    const terminals = Array.isArray(body?.terminals)
      ? body.terminals
        .filter((e: any) => e && typeof e === 'object' && typeof e.terminal_id === 'string' && typeof e.status === 'string')
        .slice(0, 200)
        .map((e: any) => ({ terminal_id: String(e.terminal_id).slice(0, 64), status: String(e.status).slice(0, 32) }))
      : undefined;
    const platform = typeof body?.platform === 'string' && body.platform ? String(body.platform).slice(0, 32) : undefined;
    // 채팅 전용 작업 폴더 루트 — 새 채팅에서 폴더를 비우면 화면이 이 아래 경로를 채운다(절대 경로만).
    const chatRoot = typeof body?.chat_workdir_root === 'string' ? body.chat_workdir_root.trim() : '';
    const chat_workdir_root = chatRoot && chatRoot.length <= 1024 && isAbsoluteHostPath(chatRoot) ? chatRoot : undefined;

    // Runtime Host supervision metadata.
    const agent_ids = Array.isArray(body?.agent_ids)
      ? body.agent_ids.filter((s: unknown): s is string => typeof s === 'string' && !!s)
      : undefined;
    const working_dirs = Array.isArray(body?.working_dirs)
      ? body.working_dirs.filter((s: unknown): s is string => typeof s === 'string' && !!s)
      : undefined;
    const paired_at = typeof body?.paired_at === 'string' && body.paired_at ? body.paired_at : undefined;

    // Per-CLI model lists the manager's installed CLIs accept (cliType →
    // string[]), gathered via each adapter's listModels(). Validated leniently
    // — drop non-string entries and non-array values — and stored on the
    // instance record so the admin UI can offer a per-agent model dropdown.
    let available_models: Record<string, string[]> | undefined;
    if (body?.available_models && typeof body.available_models === 'object' && !Array.isArray(body.available_models)) {
      const out: Record<string, string[]> = {};
      for (const [cli, list] of Object.entries(body.available_models)) {
        if (!Array.isArray(list)) continue;
        const models = list.filter((s: unknown): s is string => typeof s === 'string' && !!s);
        if (models.length) out[cli] = models;
      }
      if (Object.keys(out).length) available_models = out;
    }
    // 같은 열거가 본 모델별 effort 단계(cliType → 모델 id → 단계). 모양이 어긋난 칸만 버린다.
    const available_model_efforts = sanitizeModelEfforts(body?.available_model_efforts);
    const available_models_at =
      typeof body?.available_models_at === 'string' && !Number.isNaN(Date.parse(body.available_models_at))
        ? new Date(body.available_models_at).toISOString()
        : undefined;

    // 이 장비에 설치된 CLI 들의 버전(cliType → `--version`). available_models 와 같은
    // 관대한 검증 — 문자열 아닌 값은 버린다. `update_cli` 가 CLI 를 올린 직후 매니저가
    // 즉시 하트비트를 한 번 더 보내므로, 관리자 UI 는 정기 tick 을 기다리지 않고
    // 새 버전을 본다.
    let cli_versions: Record<string, string> | undefined;
    if (body?.cli_versions && typeof body.cli_versions === 'object' && !Array.isArray(body.cli_versions)) {
      const out: Record<string, string> = {};
      for (const [cli, version] of Object.entries(body.cli_versions)) {
        if (typeof version === 'string' && version) out[cli] = version;
      }
      if (Object.keys(out).length) cli_versions = out;
    }

    // 설치본 단위 목록. `cli_versions` 는 CLI 당 한 줄이라 같은 CLI 가 여러 벌
    // 깔린 호스트(vLLM 백엔드용 두 번째 claude)를 표현하지 못한다 — 화면이 어느
    // 설치본을 올릴지 고르려면 경로가 필요하다. 행 단위로 검증하고, 모양이
    // 어긋난 행만 버린다(하트비트는 best-effort).
    let cli_installs: CliInstallEntry[] | undefined;
    if (Array.isArray(body?.cli_installs)) {
      const out: CliInstallEntry[] = [];
      for (const row of body.cli_installs) {
        if (!row || typeof row !== 'object') continue;
        const cli = typeof row.cli === 'string' ? row.cli : '';
        const path = typeof row.path === 'string' ? row.path : '';
        if (!cli || !path) continue;
        out.push({
          cli,
          path,
          version: typeof row.version === 'string' && row.version ? row.version : null,
          method: typeof row.method === 'string' ? row.method : '',
          updatable: row.updatable === true,
          needs_sudo: row.needs_sudo === true,
          // undefined(구버전 매니저가 안 보냄) 와 null(보냈고 "모른다") 을 구분해
          // 그대로 나른다 — 화면의 판정이 그 둘에서 달라진다.
          ...(row.latest_version === undefined
            ? {}
            : { latest_version: typeof row.latest_version === 'string' && row.latest_version ? row.latest_version : null }),
          active: row.active === true,
        });
      }
      if (out.length) cli_installs = out;
    }

    // 같은 CLI 들의 **최신 배포 버전**(npm 레지스트리). cli_versions 와 짝이며 같은
    // 관대한 검증을 쓴다. 이 둘이 함께 있어야 UI 가 "올릴 게 있는가" 를 판정할 수
    // 있다 — 없으면 Update 버튼은 영원히 활성이다. 조회에 실패한 CLI 는 키가 빠져
    // 오므로, 키 부재를 "최신" 으로 해석하면 안 된다(화면 쪽 계약).
    let cli_latest_versions: Record<string, string> | undefined;
    if (
      body?.cli_latest_versions &&
      typeof body.cli_latest_versions === 'object' &&
      !Array.isArray(body.cli_latest_versions)
    ) {
      const out: Record<string, string> = {};
      for (const [cli, version] of Object.entries(body.cli_latest_versions)) {
        if (typeof version === 'string' && version) out[cli] = version;
      }
      if (Object.keys(out).length) cli_latest_versions = out;
    }

    // Per-managed-agent credential metadata (manager-mode only). Each row
    // is opportunistically validated — bad shapes are dropped silently
    // because the heartbeat is best-effort and a rolling-out manager
    // version is the more likely cause than malice. The token itself is
    // NEVER on the wire, so the worst-case server-side mistake here is
    // showing a stale badge until the next heartbeat.
    // 실효 실행 사양 (ticket 20fff298). REST-only 텔레메트리다 — active_worktrees
    // / agent_credentials 와 같은 계약이라 SSE payload 에는 싣지 않는다.
    // upsert 는 whole-record replace 라 `undefined` 는 다음 하트비트에서 필드가
    // 레코드에서 사라진다는 뜻이 된다. 그게 맞는 의미론이다 — 매니저가 다운그레이드
    // 되면 UI 도 즉시 "보고하지 않음"으로 돌아가야지, 옛 사양을 계속 보여주면 안 된다.
    const agent_launch_specs = sanitizeAgentLaunchSpecs(body?.agent_launch_specs);

    const agent_credentials = Array.isArray(body?.agent_credentials)
      ? body.agent_credentials
          .filter((row: any) => row && typeof row === 'object' && typeof row.agent_id === 'string' && row.agent_id)
          .map((row: any) => ({
            agent_id: String(row.agent_id),
            cli: typeof row.cli === 'string' && row.cli ? row.cli : 'unknown',
            kind:
              row.kind === 'subscription' || row.kind === 'api_key' ||
              row.kind === 'operator_home' || row.kind === 'unknown' || row.kind === 'missing'
                ? row.kind
                : 'unknown',
            expires_at_ms:
              typeof row.expires_at_ms === 'number' && Number.isFinite(row.expires_at_ms)
                ? row.expires_at_ms
                : null,
            refresh_token_present: row.refresh_token_present === true,
          }))
      : undefined;

    // Live worktrees + pool-lease state (ticket 72fc244f). Manager-mode only;
    // best-effort like the credential rows — bad shapes are dropped silently
    // (a rolling-out manager version is the likely cause). A row needs at least
    // a path + slot to be renderable; other fields are narrowed defensively.
    const active_worktrees = Array.isArray(body?.active_worktrees)
      ? body.active_worktrees
          .filter(
            (row: any) =>
              row &&
              typeof row === 'object' &&
              typeof row.path === 'string' && row.path &&
              typeof row.slot === 'string' && row.slot,
          )
          .map((row: any) => ({
            working_dir: typeof row.working_dir === 'string' ? row.working_dir : '',
            path: String(row.path),
            slot: String(row.slot),
            mode: row.mode === 'shared' ? 'shared' : 'per_ticket',
            ticket_id: typeof row.ticket_id === 'string' && row.ticket_id ? row.ticket_id : null,
            branch: typeof row.branch === 'string' && row.branch ? row.branch : null,
            state:
              row.state === 'allocated' || row.state === 'idle' || row.state === 'orphaned'
                ? row.state
                : 'idle',
            live: row.live === true,
          }))
      : undefined;

    // 라이브 Action-Run / 채팅방 워크스페이스(티켓 9fd27487). 위 active_worktrees와
    // 동일한 best-effort 축소 방식을 적용한다. 여기서는 티켓 범위가 아니므로
    // ticket_id 조인이 필요 없다 — 그래서 active_worktrees와 달리 아래 enriched
    // 응답에서는 `...inst` 스프레드를 통해 그대로 전달하기만 한다.
    const active_run_workspaces = Array.isArray(body?.active_run_workspaces)
      ? body.active_run_workspaces
          .filter(
            (row: any) =>
              row &&
              typeof row === 'object' &&
              typeof row.path === 'string' && row.path &&
              (row.kind === 'action' || row.kind === 'chat'),
          )
          .map((row: any) => ({
            working_dir: typeof row.working_dir === 'string' ? row.working_dir : '',
            path: String(row.path),
            kind: row.kind === 'action' ? 'action' : 'chat',
            leaf: typeof row.leaf === 'string' ? row.leaf : '',
            last_used_at: typeof row.last_used_at === 'string' && row.last_used_at ? row.last_used_at : null,
            live: row.live === true,
          }))
      : undefined;

    // Self-update fields — manager fills these via its UpdateChecker. Older
    // managers omit them and we leave the registry record's fields undefined.
    // `null` here is a meaningful "checker has run but couldn't read the
    // remote ref"; preserve it so the UI can distinguish "not yet checked"
    // from "checked, no update".
    const hasField = (k: string): boolean => Object.prototype.hasOwnProperty.call(body || {}, k);
    const latest_version = hasField('latest_version')
      ? (typeof body.latest_version === 'string' ? body.latest_version : null)
      : undefined;
    const update_available = hasField('update_available') ? Boolean(body.update_available) : undefined;
    const installed_version = hasField('installed_version')
      ? (typeof body.installed_version === 'string' ? body.installed_version.slice(0, 64) : null)
      : undefined;
    const restart_required = hasField('restart_required') ? Boolean(body.restart_required) : undefined;
    // Install mode ('npm-global' | 'unknown'). Passed through verbatim (string)
    // so a mode this server doesn't enumerate — including the retired 'git' from
    // a not-yet-updated manager — still round-trips to the UI. Omitted by
    // managers that predate it.
    const install_mode = hasField('install_mode')
      ? (typeof body.install_mode === 'string' ? body.install_mode : null)
      : undefined;
    const update_channel = hasField('update_channel')
      ? (typeof body.update_channel === 'string' ? body.update_channel : null)
      : undefined;
    const update_last_checked_at = hasField('update_last_checked_at')
      ? (typeof body.update_last_checked_at === 'string' ? body.update_last_checked_at : null)
      : undefined;
    const update_last_error = hasField('update_last_error')
      ? (typeof body.update_last_error === 'string' ? body.update_last_error : null)
      : undefined;
    // ticket 9408b308 — `scheduled` 정책의 승인 대기 대상 버전. 위 update_* 와
    // 같은 absent-vs-null 규율: `null` 은 "이 매니저는 이 필드를 알고 있고 지금은
    // 대기 없음"이고, undefined 는 "필드를 모르는 구버전 매니저"다. 둘을 섞으면
    // 구버전 매니저의 침묵이 "요청이 해소됐다"로 읽힌다.
    const update_approval_pending_version = hasField('update_approval_pending_version')
      ? (typeof body.update_approval_pending_version === 'string'
          ? body.update_approval_pending_version.slice(0, 64)
          : null)
      : undefined;
    // 업데이트 실패 버전·사유 — 매니저가 핀·부팅 기록에서 투영한다. 같은
    // absent-vs-null 규율: `null` 은 "실패 없음", undefined 는 "모르는 구버전".
    // 실패한 버전만 스킵하고 새 버전 오퍼는 막지 않는다.
    const update_skipped_version = hasField('update_skipped_version')
      ? (typeof body.update_skipped_version === 'string' ? body.update_skipped_version.slice(0, 64) : null)
      : undefined;
    const update_failed_version = hasField('update_failed_version')
      ? (typeof body.update_failed_version === 'string' ? body.update_failed_version.slice(0, 64) : null)
      : undefined;
    const update_failure_reason = hasField('update_failure_reason')
      ? (typeof body.update_failure_reason === 'string' ? body.update_failure_reason.slice(0, 500) : null)
      : undefined;
    const open_breaker_count = hasField('open_breaker_count') && Number.isFinite(body.open_breaker_count)
      ? Math.max(0, Math.trunc(Number(body.open_breaker_count)))
      : undefined;
    // ticket e299c6b3 — CLI spawn-failure telemetry. update_last_error 와 동일한
    // absent-vs-null 규율: `null` 은 "다시 정상"(마지막 에러 해소)이라는 의미이므로
    // 보존하고, 진짜로 없는 필드만 undefined 로 남겨 upsert 의 whole-record replace
    // 가 슬롯을 비우게 한다.
    const spawn_failure_count = hasField('spawn_failure_count') && Number.isFinite(body.spawn_failure_count)
      ? Math.max(0, Math.trunc(Number(body.spawn_failure_count)))
      : undefined;
    const last_spawn_error = hasField('last_spawn_error')
      ? (typeof body.last_spawn_error === 'string' ? body.last_spawn_error.slice(0, 500) : null)
      : undefined;
    const last_spawn_error_cli = hasField('last_spawn_error_cli')
      ? (typeof body.last_spawn_error_cli === 'string' ? body.last_spawn_error_cli.slice(0, 64) : null)
      : undefined;
    const last_spawn_error_at = hasField('last_spawn_error_at')
      ? (typeof body.last_spawn_error_at === 'string' ? body.last_spawn_error_at.slice(0, 40) : null)
      : undefined;
    // ticket 3d180f85 — per-reason dispatch-suppression counts (provision-
    // spanning twin guard). Defensive: coerce a plain {reason: count} object to
    // non-negative ints; ignore non-objects / arrays so a malformed heartbeat
    // never poisons the record. When the field is absent (nothing suppressed)
    // this stays undefined and upsert's whole-record replace (registry {...input})
    // clears it — benign because the manager counter is cumulative (never reset),
    // so once non-zero every heartbeat re-sends it and only a manager restart
    // zeroes it. Same replace-not-merge semantics as open_breaker_count.
    let dispatch_suppression_counts: Record<string, number> | undefined;
    if (
      hasField('dispatch_suppression_counts') &&
      body.dispatch_suppression_counts &&
      typeof body.dispatch_suppression_counts === 'object' &&
      !Array.isArray(body.dispatch_suppression_counts)
    ) {
      const out: Record<string, number> = {};
      for (const [k, v] of Object.entries(body.dispatch_suppression_counts as Record<string, unknown>)) {
        const n = Math.max(0, Math.trunc(Number(v) || 0));
        if (n > 0) out[k] = n;
      }
      dispatch_suppression_counts = out;
    }
    // ticket d34075b5 — per-reason dispatch-BLOCK counts (worktree / push-credential
    // preflight aborts, incl. shared-pool `pool_exhausted`). Same defensive coercion
    // + replace-not-merge semantics as dispatch_suppression_counts above: the manager
    // counter is cumulative (never reset), so once non-zero every heartbeat re-sends
    // it and only a manager restart zeroes it.
    let dispatch_block_counts: Record<string, number> | undefined;
    if (
      hasField('dispatch_block_counts') &&
      body.dispatch_block_counts &&
      typeof body.dispatch_block_counts === 'object' &&
      !Array.isArray(body.dispatch_block_counts)
    ) {
      const out: Record<string, number> = {};
      for (const [k, v] of Object.entries(body.dispatch_block_counts as Record<string, unknown>)) {
        const n = Math.max(0, Math.trunc(Number(v) || 0));
        if (n > 0) out[k] = n;
      }
      dispatch_block_counts = out;
    }

    // ticket 9408b308 — 승인 요청이 "운영자에게 도달"하려면 관리자가 대시보드를
    // 열지 않아도 남는 신호가 필요하다. upsert 전에 직전 값을 집어 두고, 대상
    // 버전이 새로 대기 상태로 바뀌는 **전이에서만** 경보 + 감사행을 남긴다
    // (하트비트는 30초마다 오므로 값이 같은 동안 다시 쓰면 안 된다).
    const hostname = typeof body?.hostname === 'string' && body.hostname ? body.hostname : 'unknown';
    const previousApprovalPending = this._previousApprovalPendingVersion(instance_id, agent_id, hostname);

    const rec = this.registry.upsert({
      instance_id,
      agent_id,
      // P4: 어느 Host 에서 온 하트비트인지. fan-out host-affinity 와
      // Host 기준 presence 집계가 이 필드로 붙는다.
      host_id: host?.id ?? host_id ?? null,
      account_id: host?.account_id || auth?.account_id || null,
      mode,
      hostname,
      plugin_version: typeof body?.plugin_version === 'string' && body.plugin_version ? body.plugin_version : 'unknown',
      cli: typeof body?.cli === 'string' && body.cli ? body.cli : DEFAULT_CLI_ID,
      cli_adapters,
      runtime_capabilities,
      manager_capabilities,
      acp_session_clis,
      web_preview_ports: Array.isArray(body?.web_preview_ports)
        ? [...new Set<number>(body.web_preview_ports.slice(0, 32).filter((p: unknown) => typeof p === 'number' && Number.isInteger(p) && p >= 1 && p <= 65535))]
        : undefined,
      session_launch_options: sanitizeSessionLaunchOptions(body?.session_launch_options),
      acp_adapters,
      acp_adapter_latest_versions,
      ...(agent_sessions !== undefined ? { agent_sessions } : {}),
      ...(platform !== undefined ? { platform } : {}),
      ...(chat_workdir_root !== undefined ? { chat_workdir_root } : {}),
      ...(terminal_shells !== undefined ? { terminal_shells } : {}),
      ...(terminals !== undefined ? { terminals } : {}),
      pid: Number.isFinite(body?.pid) ? Number(body.pid) : 0,
      started_at: typeof body?.started_at === 'string' && body.started_at ? body.started_at : new Date().toISOString(),
      agent_ids,
      working_dirs,
      paired_at,
      agent_credentials,
      agent_launch_specs,
      active_worktrees,
      active_run_workspaces,
      available_models,
      available_model_efforts,
      available_models_at,
      cli_versions,
      cli_installs,
      cli_latest_versions,
      latest_version,
      update_available,
      installed_version,
      restart_required,
      install_mode,
      update_channel,
      update_last_checked_at,
      update_last_error,
      update_approval_pending_version,
      update_skipped_version,
      update_failed_version,
      update_failure_reason,
      open_breaker_count,
      dispatch_suppression_counts,
      dispatch_block_counts,
      spawn_failure_count,
      last_spawn_error,
      last_spawn_error_cli,
      last_spawn_error_at,
    });

    if (
      typeof update_approval_pending_version === 'string' &&
      update_approval_pending_version &&
      update_approval_pending_version !== previousApprovalPending
    ) {
      this._surfaceUpdateApprovalRequest(rec, update_approval_pending_version);
    }

    // P4c-4: managed-agent presence 마킹 제거 (Agent 테이블 없음 — presence 는
    // Host heartbeat + 레지스트리에서만 읽는다).

    return res.json({ ok: true, instance_id: rec.instance_id, last_seen_at: rec.last_seen_at });
  }

  // ─── ST-4 awb-agent-manager bootstrap (pairing redeem) ──────────────────

  /**
   * Manager-side: exchange a pairing token (issued by an admin via the AWB
   * UI) for an API key, agent identity, and account binding. The token is
   * the only auth — the handler is intentionally guard-less because the
   * caller has nothing else yet. Single-shot: a redeemed token is consumed.
   */
  @Post('api/agent-manager/pair/redeem')
  @ApiOperation({ summary: 'Manager bootstrap — redeem a pairing token for an API key + agent identity' })
  async pairRedeem(@Body() body: any, @Res() res: Response) {
    const token = typeof body?.token === 'string' ? body.token.trim() : '';
    const code = typeof body?.code === 'string' ? body.code.trim().toUpperCase() : '';
    const instance_id = typeof body?.instance_id === 'string' ? body.instance_id.trim() : '';
    const hostname = typeof body?.hostname === 'string' ? body.hostname.trim() : 'unknown';
    if (!token && !code) {
      return res.status(400).json({ error: 'token or code is required' });
    }
    if (!instance_id) {
      return res.status(400).json({ error: 'instance_id is required' });
    }

    // Resolve a code → token if the user typed in the short display code.
    let resolvedToken = token;
    if (!resolvedToken && code) {
      // PairingService doesn't expose a code lookup directly (the token is
      // the bearer, not the code). Iterate the account-scoped list of any
      // known account to find a match — small fan-out, in-memory map.
      // We don't know the account here, so do an unscoped scan via the
      // service's internal map. Add a thin helper for this.
      const found = (this.pairing as any).findByCode?.(code);
      if (found && typeof found.token === 'string') resolvedToken = found.token;
    }
    if (!resolvedToken) return res.status(401).json({ error: 'Invalid or expired pairing token' });

    const rec = this.pairing.redeem(resolvedToken, instance_id);
    if (!rec) return res.status(401).json({ error: 'Invalid or expired pairing token' });

    // P4 (manager identity → RuntimeHost): redeem은 RuntimeHost 행만 만든다.
    // manager Agent 행은 더 이상 만들지 않는다. 매니저가 agent.json에 저장하는
    // agent_id 자리에는 Host id 가 그대로 들어간다 — heartbeat/SSE scope/
    // fan-out/currentAgentId 가 전부 이 문자열을 키로 쓰므로 wire 호환이다.
    // 각 redeem은 새 Host 행을 받는다 (한 Host 를 revoke 해도 다른 Host 에
    // 영향 없음 — 예전 "redemption마다 새 Agent 행" 계약과 동일).
    //
    // The pairing account owns both the host and its manager key.
    const agentName = (rec.agent_name || `awb-agent-manager (${hostname})`).slice(0, 200);
    const host = await this.hostRepo.save(
      this.hostRepo.create({
        name: agentName,
        hostname,
        account_id: rec.account_id,
        is_active: 1,
      }),
    );

    const apiKey = await this.apiKeyService.createApiKey({
      name: `agent-manager:${hostname}:${rec.id}`,
      host_id: host.id,
      scope: 'full',
      account_id: rec.account_id,
    });

    this.logService.info('AgentManager', `Pairing redeemed id=${rec.id} account=${rec.account_id} host=${host.id}`);

    // Audit: each redeem mints a *new* Host row. If the operator re-paired a
    // host that already had an operator-set name (e.g. "Ralf"), the new row
    // carries the hostname-derived fallback unless rec.agent_name was
    // supplied — a frequent source of "all my agents got renamed" reports.
    // Log so the trail is in /admin/logs.
    this.logService.info(
      'AgentIdentity',
      `Runtime Host created via pair/redeem: name="${host.name}" (id=${host.id.slice(0, 8)} hostname=${hostname} account=${rec.account_id} pairing=${rec.id})`,
      {
        host_id: host.id,
        agent_name: host.name,
        agent_type: 'manager',
        hostname,
        account_id: rec.account_id,
        pairing_id: rec.id,
        rec_agent_name: rec.agent_name || null,
        via: 'POST /api/agent-manager/pair/redeem',
      },
    );

    return res.status(201).json({
      ok: true,
      api_key: apiKey.raw_key,
      agent_id: host.id,
      agent_name: host.name,
      host_id: host.id,
      account_id: rec.account_id,
      paired_at: rec.redeemed_at,
    });
  }

  // ─── ST-4 awb-agent-manager runtime — command ack ───────────────────────

  /**
   * Manager-side: report back the outcome of an agent_manager_command SSE
   * dispatch. Arrives via REST (not SSE) so failure on the bidirectional
   * stream doesn't strand the response. Requires the manager's API key
   * (AgentAuthGuard) so a hostile client can't fake an ack for somebody
   * else's command.
   */
  @ApiSecurity('agent-api-key')
  @Post('api/agent-manager/command/ack')
  @UseGuards(AgentAuthGuard)
  @ApiOperation({ summary: 'Manager → server: ack the outcome of a control command' })
  async commandAck(@Body() body: any, @Req() req: Request, @Res() res: Response) {
    const callerAgentId = (req as any).currentAgentId || (req as any).apiKey?.host_id || null;
    const command_id = typeof body?.command_id === 'string' ? body.command_id : '';
    const status = body?.status === 'ok' ? 'ok' : body?.status === 'error' ? 'error' : null;
    if (!command_id || !status) {
      return res.status(400).json({ error: 'command_id and status (ok|error) are required' });
    }

    // Ledger lookup verifies (a) the command was actually dispatched and
    // hasn't been acked yet, and (b) the API key acking it belongs to the
    // same manager Agent identity that the dispatch was scoped to.
    const record = this.commandLedger.consume(command_id);
    if (!record) {
      this.logService.warn(
        'AgentManager',
        `Command ack rejected — no pending dispatch (id=${command_id}, caller=${callerAgentId})`,
        { command_id, caller_agent_id: callerAgentId, status },
      );
      return res.status(410).json({ error: 'command_id is unknown or its ack window has expired' });
    }
    if (callerAgentId && callerAgentId !== record.agent_id) {
      // Re-record so the legitimate manager can still ack within the TTL.
      this.commandLedger.record(record);
      this.logService.warn(
        'AgentManager',
        `Command ack rejected — caller mismatch (id=${command_id}, caller=${callerAgentId}, expected=${record.agent_id})`,
        { command_id, caller_agent_id: callerAgentId, expected_agent_id: record.agent_id, status },
      );
      return res.status(403).json({ error: 'caller does not own this command_id' });
    }

    const detail = typeof body?.detail === 'string' ? body.detail.slice(0, 2000) : '';
    const code = typeof body?.code === 'string' && /^[a-z][a-z_]{0,39}$/.test(body.code) ? body.code : null;

    // ticket 40110b64 — 이 커맨드의 종단 결과를 조회 가능하게 남긴다. `consume()`
    // 이 원장 레코드를 지운 직후의 **같은 동기 구간**이어야 한다: 사이에 await 가
    // 끼면 폴링 중인 클라이언트가 "레코드도 결과도 없는" 찰나를 만나 만료로 오판한다.
    this.commandLedger.recordOutcome(record, status, detail, code);

    // Spawn-failure closed loop (ticket 1f750878). The manager already acks a
    // failed spawn_agent (working_dir empty / apiKey provisioning / codex prep /
    // pool exhausted …) with status='error' + the thrown message as `detail` —
    // it just wasn't consumed here, so the badge silently reverted 시작 중→미시작
    // once the 3-min starting marker expired and the ticket-feedback debounce
    // (sig='ok') suppressed re-surfacing for 10 min. Route the failure to the
    // SPAWN TARGET (record.target_agent_id — NOT the manager agent_id the ack is
    // signed with) so its lifecycle flips to `error` with the concrete reason
    // for the 5-min start-error window, and the reason ships as lifecycle_detail.
    if (status === 'error' && record.command === 'spawn_agent' && record.target_agent_id) {
      this.agentStatus.markStartError(record.target_agent_id, detail || 'spawn 실패 (사유 미상)');
    }

    this.logService.info(
      'AgentManager',
      `Command ack id=${command_id} status=${status} command=${record.command} agent=${callerAgentId}`,
      { command_id, status, detail, code, command: record.command, agent_id: callerAgentId, target_agent_id: record.target_agent_id },
    );
    return res.json({ ok: true });
  }

  // ─── agent_trigger ack ────────────────────────────────────────────────────

  /**
   * Manager → server: the outcome of an `agent_trigger` dispatch. `processed`
   * = the subagent was spawned; `nack` = the spawn was aborted (worktree pool
   * exhausted, CLI not ready, …) and TicketDispatchService retries it with
   * backoff from its sweep; `suppressed` = a twin dispatch the manager folded
   * into an existing reservation. Reason `inflight_live_process` means the
   * manager checked a live OS PID; `inflight_dispatch` gives no such guarantee.
   * Live-process ACKs grant a bounded quiet grace, never output progress.
   * Every outcome is recorded on the ticket's activity log.
   *
   * Auth: AgentAuthGuard (X-Agent-Key). A bogus ack can at most schedule an
   * extra retry of an in-progress ticket — the dispatcher re-checks every gate.
   */
  @ApiSecurity('agent-api-key')
  @Post('api/agent-manager/dispatch/ack')
  @UseGuards(AgentAuthGuard)
  @ApiOperation({ summary: 'Manager → server: agent_trigger 결과 보고 (processed|nack|suppressed)' })
  async dispatchAck(@Body() body: any, @Req() req: Request, @Res() res: Response) {
    const callerAgentId = (req as any).currentAgentId || (req as any).apiKey?.host_id || null;
    const ticket_id = String(body?.ticket_id || '').trim();
    const role = String(body?.role || '').trim();
    const trigger_id = String(body?.trigger_id || '').trim();
    const outcome = body?.outcome === 'processed'
      ? 'processed'
      : body?.outcome === 'nack'
        ? 'nack'
        : body?.outcome === 'suppressed'
          ? 'suppressed'
          : null;
    const reason = typeof body?.reason === 'string' ? body.reason.slice(0, 500) : '';
    const skillSnapshotRunId = String(body?.skill_snapshot_run_id || '').trim();
    if (!ticket_id || !role || !outcome) {
      return res.status(400).json({ error: 'ticket_id, role and outcome (processed|nack|suppressed) are required' });
    }
    if (outcome === 'suppressed' && reason === 'inflight_live_process' && role !== 'assignee') {
      return res.status(400).json({ error: 'live-process outcome requires assignee role' });
    }
    if (outcome === 'suppressed' && !trigger_id) {
      return res.status(400).json({ error: 'suppressed outcome requires trigger_id' });
    }
    if (!await this.canReportTicket(req, ticket_id)) {
      return res.status(403).json({ error: 'account_access_denied' });
    }
    // P4c-4: suppressed 결과는 Host 키(매니저 세션)에서만 온다.
    if (outcome === 'suppressed') {
      const callerHost = (req as any).currentHostId
        ?? (req as any).apiKey?.host_id
        ?? null;
      if (!callerHost || (req as any).currentRuntimeKey) {
        return res.status(403).json({ error: 'suppressed outcome requires a manager agent' });
      }
    }

    const result = await this.dispatcher.applyManagerAck({
      ticketId: ticket_id, triggerId: trigger_id, outcome, reason,
      managerAgentId: String(callerAgentId || ''),
    });
    if (outcome === 'processed' && skillSnapshotRunId) {
      const ticket = await this.ticketRepo.findOne({ where: { id: ticket_id } });
      if (ticket?.account_id) {
        await this.runSkillSnapshots.lock(ticket.account_id, skillSnapshotRunId);
      }
    }
    this.logService.info(
      'AgentManager',
      `Dispatch ack ticket=${ticket_id.slice(0, 8)} role=${role} outcome=${outcome} applied=${result.applied} agent=${callerAgentId}`,
      { ticket_id, role, outcome, trigger_id, reason, applied: result.applied, agent_id: callerAgentId },
    );
    // 200 even when unmatched — a stale/duplicate ack is a no-op, not a client
    // error the manager should retry. The body reports whether it applied.
    return res.status(200).json({ ok: true, applied: result.applied });
  }

  private async canReportTicket(req: any, ticketId: string, agentId?: string): Promise<boolean> {
    if (!req.currentAccountId || !req.currentHostId || !/^[0-9a-f-]{36}$/i.test(ticketId)) return false;
    const ticket = await this.ticketRepo.findOneBy({ id: ticketId });
    return !!ticket && ticket.account_id === req.currentAccountId
      && ticket.assignee?.manager_agent_id === req.currentHostId
      && (!req.currentRuntimeKey || ticket.assignee_key === req.currentRuntimeKey)
      && (!agentId || agentId === req.currentHostId || agentId === ticket.assignee_key);
  }

  /**
   * Manager → server per-(agent,ticket,role) OUTPUT-LIVENESS heartbeat
   * (ticket fdc69c13). agent-manager POSTs this (throttled) whenever a ticket
   * subagent emits model output, so TicketSupervisorService can tell a worker
   * that's actively producing tokens (but hasn't written to the ticket yet)
   * from a genuinely wedged one — and NOT force-respawn the former into the
   * exit-143 deathloop. Fire-and-forget on the manager side; we just stamp the
   * server-receipt time in-memory via AgentStatusService.recordOutputLiveness.
   * NO DB write / SSE emit here → recording liveness can never re-enter the
   * trigger loop (self-echo guard, DoD#4).
   *
   * Auth: the key's Account and Host must match the ticket's assigned runtime.
   * Accepts one record or a batch under `items`.
   */
  @ApiSecurity('agent-api-key')
  @Post('api/agent-manager/output-liveness')
  @UseGuards(AgentAuthGuard)
  @ApiOperation({ summary: 'Manager → server: per-(agent,ticket,role) output-liveness heartbeat' })
  async reportOutputLiveness(@Body() body: any, @Req() req: Request, @Res() res: Response) {
    const callerAgentId = (req as any).currentAgentId || (req as any).apiKey?.host_id || null;
    const items: any[] = Array.isArray(body?.items) ? body.items : [body];
    let recorded = 0;
    for (const it of items) {
      const agentId = String(it?.agent_id || callerAgentId || '').trim();
      const ticketId = String(it?.ticket_id || '').trim();
      const role = String(it?.role || '').trim();
      if (!agentId || !ticketId) continue;
      if (!await this.canReportTicket(req, ticketId, agentId)) continue;
      this.agentStatus.recordOutputLiveness(agentId, ticketId, role);
      recorded++;
    }
    return res.json({ ok: true, recorded });
  }

  /**
   * Manager → server per-(agent,ticket) graph_ vs native tool-call sample
   * (ticket d35b7b7d, Ontology Graph 6/7, 완료조건 4 — reporter 결정).
   * ticket-session-manager.ts가 Claude CLI stream-json 경로에서 한 턴 동안
   * 관측한 graph_ MCP 툴 호출 수와 네이티브 Grep/Read/Bash 호출 수를 턴
   * 종료마다 이걸로 보고한다. 서버는 호출당 로그 라인이 아니라 이 집계값
   * 하나만 LogService에 기록한다(ring 2000-cap 보호, reporter 결정 범위 3) —
   * ontology-tools.ts의 graph_ 툴 호출 로깅(개별 호출당 1줄, 저빈도라 무관)과
   * 는 별개의, 더 낮은 빈도(턴당 1줄)의 집계 신호다. Codex/Gemini 등
   * 비-JSON 어댑터는 이 표본에 절대 나타나지 않는다 — 데이터 부재이지
   * 버그가 아니다(postToolCallTelemetry 코멘트 참고).
   *
   * Auth: output-liveness와 같은 Account·Host·담당 runtime 검사를 거친다.
   */
  @ApiSecurity('agent-api-key')
  @Post('api/agent-manager/tool-call-telemetry')
  @UseGuards(AgentAuthGuard)
  @ApiOperation({ summary: 'Manager → server: per-(agent,ticket) graph_ vs native tool-call sample' })
  async reportToolCallTelemetry(@Body() body: any, @Req() req: Request, @Res() res: Response) {
    const callerAgentId = (req as any).currentAgentId || (req as any).apiKey?.host_id || null;
    const agentId = String(body?.agent_id || callerAgentId || '').trim();
    const ticketId = String(body?.ticket_id || '').trim();
    const role = String(body?.role || '').trim();
    const graphCalls = Number.isFinite(body?.graph_calls) ? Math.max(0, Math.trunc(body.graph_calls)) : 0;
    const nativeCalls = Number.isFinite(body?.native_calls) ? Math.max(0, Math.trunc(body.native_calls)) : 0;
    if (!agentId || !ticketId || (graphCalls === 0 && nativeCalls === 0)) {
      return res.json({ ok: true, recorded: false });
    }
    if (!await this.canReportTicket(req, ticketId, agentId)) {
      return res.status(403).json({ error: 'account_access_denied' });
    }
    this.logService.info(
      'Ontology',
      `graph vs native tool-call sample agent=${agentId.slice(0, 8)} ticket=${ticketId.slice(0, 8)} graph=${graphCalls} native=${nativeCalls}`,
      { agent_id: agentId, ticket_id: ticketId, role, graph_calls: graphCalls, native_calls: nativeCalls, source: 'claude_stream_json' },
    );
    return res.json({ ok: true, recorded: true });
  }

  // ─── Admin → Server (instances) ──────────────────────────────────────────

  @ApiBearerAuth('user-session')
  @Patch('api/admin/agent-manager/hosts/:id')
  @UseGuards(PermissionGuard)
  @RequirePermission(PERMISSIONS.ADMIN_ACCESS)
  @ApiOperation({ summary: 'Change the display name or the tags of a Runtime Host' })
  async updateHost(@Param('id') id: string, @Body() body: any, @Res() res: Response) {
    const { name: rawName, tags, ...other } = body && typeof body === 'object' && !Array.isArray(body) ? body : ({} as any);
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    if (Object.keys(other).length || (rawName === undefined && tags === undefined)
      || (rawName !== undefined && (!name || name.length > 200)) || (tags !== undefined && !Array.isArray(tags))) {
      return res.status(400).json({ error: 'Only the Host name (1–200 characters) and its tags (a list) may be changed.' });
    }
    // Nothing else is written: pairing identity, hostname and ownership stay pinned.
    const patch = { ...(rawName === undefined ? {} : { name }), ...(tags === undefined ? {} : { tags: storedTags(tags) }) };
    if (!(await this.hostRepo.update({ id }, patch)).affected) {
      return res.status(404).json({ error: 'Runtime Host not found' });
    }
    if (patch.name) this.logService.info('System', `Runtime Host renamed to "${name}"`, { host_id: id });
    return res.json({ id, ...patch, ...(patch.tags ? { tags: parseTags(patch.tags) } : {}) });
  }

  @ApiBearerAuth('user-session')
  @Get('api/admin/agent-manager/instances')
  @UseGuards(PermissionGuard)
  @RequirePermission(PERMISSIONS.ADMIN_ACCESS)
  @ApiOperation({ summary: 'List currently-heartbeating Runtime Host instances' })
  async list(@Query('account_id') accountId: string, @Res() res: Response, @Req() req: Request) {
    const requested = (req as any).requestedAccountId;
    const accessible = new Set<string>((req as any).accessibleAccountIds || []);
    const data = (requested ? this.registry.listForAccount(requested) : this.registry.list())
      .filter(instance => instance.account_id && accessible.has(instance.account_id));
    // Enrich each instance with the RuntimeHost name and tags so the admin list can
    // render the configured identity instead of the OS hostname. Fallback to
    // hostname when the Host row is missing — keeps the previous default
    // behavior for stale rows.
    const agentIds = Array.from(new Set(data.map((i) => i.host_id || i.agent_id).filter(Boolean)));
    const hostMap = new Map((agentIds.length ? await this.hostRepo.find({ where: { id: In(agentIds) } }) : []).map((h) => [h.id, h]));
    // Join each worktree entry's ticket_id → title so the admin "Live worktrees"
    // panel can show "slot → #ticket8 <title>" (ticket 72fc244f). Same enrich
    // pattern as agent_name above: one In() query, missing rows fall back to null.
    const ticketIds = Array.from(
      new Set(
        data.flatMap((i) =>
          (i.active_worktrees ?? [])
            .map((w) => w.ticket_id)
            .filter((x): x is string => !!x),
        ),
      ),
    );
    const titleMap = new Map<string, string>();
    if (ticketIds.length > 0) {
      const tickets = await this.ticketRepo.find({
        where: { id: In(ticketIds) },
        select: ['id', 'title'],
      });
      for (const t of tickets) titleMap.set(t.id, t.title);
    }
    const enriched = data.map((inst) => ({
      ...inst,
      agent_name: hostMap.get(inst.host_id || inst.agent_id)?.name || null,
      tags: parseTags(hostMap.get(inst.host_id || inst.agent_id)?.tags),
      // P4c-4: last_error_upload_at 는 Agent 행과 함께 제거 (에러 로그 본문은
      // agent-logs 표면에 남아 있다).
      last_error_upload_at: null,
      ...(inst.active_worktrees
        ? {
            active_worktrees: inst.active_worktrees.map((w) => ({
              ...w,
              ticket_title: w.ticket_id ? titleMap.get(w.ticket_id) ?? null : null,
            })),
          }
        : {}),
    }));
    return res.json(enriched);
  }

  @ApiBearerAuth('user-session')
  @Get('api/admin/agent-manager/instances/:id/subagents')
  @UseGuards(PermissionGuard)
  @RequirePermission(PERMISSIONS.ADMIN_ACCESS)
  @ApiOperation({ summary: 'Subagents currently tracked for the agent backing this instance' })
  async subagents(@Param('id') id: string, @Res() res: Response, @Req() req: Request) {
    const inst = this.registry.get(id);
    if (!inst) return res.status(404).json({ error: 'Instance not found or expired' });
    if (!inst.account_id || !(req as any).accessibleAccountIds?.includes(inst.account_id)) return res.status(403).json({ error: 'account_access_denied' });
    if (!inst.account_id) {
      return res.json([]);
    }
    const all = await this.subagentMonitor.listForAccount(inst.account_id);
    return res.json(all.filter((s) => s.agent_id === inst.agent_id));
  }

  @ApiBearerAuth('user-session')
  @Get('api/admin/agent-manager/instances/:id/logs')
  @UseGuards(PermissionGuard)
  @RequirePermission(PERMISSIONS.ADMIN_ACCESS)
  @ApiOperation({ summary: 'Recent server-side log entries that mention this instance / its agent' })
  logs(@Param('id') id: string, @Query('limit') limitRaw: string, @Res() res: Response, @Req() req: Request) {
    const inst = this.registry.get(id);
    if (!inst) return res.status(404).json({ error: 'Instance not found or expired' });
    if (!inst.account_id || !(req as any).accessibleAccountIds?.includes(inst.account_id)) return res.status(403).json({ error: 'account_access_denied' });

    const limit = Math.min(Math.max(parseInt(limitRaw) || 100, 1), 500);
    const candidates = this.logService.query({ limit: 2000 });
    const agentIdLower = inst.agent_id.toLowerCase();
    const shortId = inst.agent_id.slice(0, 8).toLowerCase();
    const instanceIdLower = inst.instance_id.toLowerCase();
    const matched = candidates.filter((entry) => {
      const haystack = `${entry.message} ${JSON.stringify(entry.meta || {})}`.toLowerCase();
      return haystack.includes(agentIdLower) || haystack.includes(shortId) || haystack.includes(instanceIdLower);
    });
    return res.json(matched.slice(0, limit));
  }

  // Trigger an in-place restart of a manager instance.
  //
  // Dispatches `restart_manager` over the agent_manager_command SSE channel
  // — the manager re-execs itself (no git pull / install / build), so the
  // new process takes over the agent lockfile from the dying parent.
  //
  // user-session auth is mandatory because the dispatch carries `issued_by` —
  // we read it through @CurrentUser and 401 on the unauthenticated case
  // even though PermissionGuard typically catches it.
  @ApiBearerAuth('user-session')
  @Post('api/admin/agent-manager/instances/:id/restart')
  @UseGuards(PermissionGuard)
  @RequirePermission(PERMISSIONS.ADMIN_ACCESS)
  @ApiOperation({
    summary: 'Dispatch restart_manager to a manager instance (re-exec in place)',
  })
  restart(
    @Param('id') id: string,
    @CurrentUser() user: CurrentUserData | undefined,
    @Res() res: Response,
    @Req() req: Request,
  ) {
    if (!user) return res.status(401).json({ error: 'unauthenticated' });
    const inst = this.registry.get(id);
    if (!inst) return res.status(404).json({ error: 'Instance not found or expired' });
    if (!inst.account_id || !(req as any).accessibleAccountIds?.includes(inst.account_id)) return res.status(403).json({ error: 'account_access_denied' });
    const command_id = randomBytes(8).toString('hex');
    const issued_at = new Date().toISOString();
    const payload: AgentManagerCommandPayload = {
      command_id,
      instance_id: inst.instance_id,
      agent_id: inst.agent_id,
      command: 'restart_manager',
      args: {},
      issued_by: user.id,
      issued_at,
    };
    // Ledger first, then emit — same ordering as sendCommand: a fast manager
    // could ack before our local write commits and the ack handler would
    // then 410 a legitimate response.
    this.commandLedger.record({
      command_id,
      instance_id: inst.instance_id,
      agent_id: inst.agent_id,
      command: 'restart_manager',
      issued_at,
    });
    activityEvents.emit('agent_manager_command', { ...payload, timestamp: issued_at });
    this.logService.info(
      'AgentManager',
      `Sent command restart_manager to instance ${inst.instance_id} (agent=${inst.agent_id})`,
      { command_id, issued_by: user.id },
    );
    return res.status(202).json({
      ok: true,
      command_id,
      issued_at,
      message: 'restart_manager dispatched — manager will re-exec in place',
    });
  }

  // ─── ST-4 admin → server: pairing tokens ────────────────────────────────

  @ApiBearerAuth('user-session')
  @Post('api/admin/agent-manager/pair')
  @UseGuards(PermissionGuard)
  @RequirePermission(PERMISSIONS.ADMIN_ACCESS)
  @ApiOperation({ summary: 'Mint a one-time pairing token for an awb-agent-manager bootstrap' })
  pairMint(
    @Body() body: any,
    @CurrentUser() user: CurrentUserData | undefined,
    @CurrentAccountId() accountId: string | null,
    @Res() res: Response,
  ) {
    if (!user) return res.status(401).json({ error: 'unauthenticated' });
    if (!accountId) return res.status(400).json({ error: 'account_id is required' });
    const agent_name = typeof body?.agent_name === 'string' && body.agent_name.trim()
      ? body.agent_name.trim().slice(0, 200)
      : undefined;
    const rec = this.pairing.mint({
      account_id: accountId,
      created_by_user_id: user.id,
      agent_name,
    });
    // Raw token is returned ONCE — caller must hand it (or the display code)
    // to the manager CLI immediately. Subsequent listings only show the code.
    return res.status(201).json(rec);
  }

  @ApiBearerAuth('user-session')
  @Get('api/admin/agent-manager/pair')
  @UseGuards(PermissionGuard)
  @RequirePermission(PERMISSIONS.ADMIN_ACCESS)
  @ApiOperation({ summary: 'List active pairing tokens for the current account' })
  pairList(@CurrentAccountId() accountId: string | null, @Res() res: Response) {
    if (!accountId) return res.json([]);
    return res.json(this.pairing.listForAccount(accountId));
  }

  @ApiBearerAuth('user-session')
  @Delete('api/admin/agent-manager/pair/:id')
  @UseGuards(PermissionGuard)
  @RequirePermission(PERMISSIONS.ADMIN_ACCESS)
  @ApiOperation({ summary: 'Revoke an unredeemed pairing token' })
  pairRevoke(
    @Param('id') id: string,
    @CurrentAccountId() accountId: string | null,
    @Res() res: Response,
  ) {
    if (!accountId) return res.status(400).json({ error: 'account_id is required' });
    const ok = this.pairing.revoke(id, accountId);
    if (!ok) return res.status(404).json({ error: 'Pairing token not found' });
    return res.json({ ok: true });
  }

  // ─── ST-4 admin → server: control commands ──────────────────────────────

  @ApiBearerAuth('user-session')
  @Post('api/admin/agent-manager/instances/:id/command')
  @UseGuards(PermissionGuard)
  @RequirePermission(PERMISSIONS.ADMIN_ACCESS)
  @ApiOperation({
    summary: 'Send a control command (spawn/stop/restart/reload_config) to a manager instance',
  })
  async sendCommand(
    @Param('id') id: string,
    @Body() body: any,
    @CurrentUser() user: CurrentUserData | undefined,
    @CurrentAccountId() accountId: string | null,
    @Res() res: Response,
    @Req() req: Request,
  ) {
    if (!user) return res.status(401).json({ error: 'unauthenticated' });
    const inst = this.registry.get(id);
    if (!inst) return res.status(404).json({ error: 'Instance not found or expired' });
    if (!inst.account_id || !(req as any).accessibleAccountIds?.includes(inst.account_id)) return res.status(403).json({ error: 'account_access_denied' });
    const command = String(body?.command || '') as AgentManagerCommand;
    if (!ALLOWED_COMMANDS.has(command)) {
      return res.status(400).json({ error: `unknown command "${command}"` });
    }
    const args: Record<string, any> = typeof body?.args === 'object' && body.args ? { ...body.args } : {};
    if (command === 'spawn_agent' && args.account_id === undefined) {
      args.account_id = inst.account_id;
    }

    // Emit + spawn_agent arg hydration + ledger-record all live in
    // AgentManagerCommandService now, shared with server-side auto-start
    // (ticket bfdd80b7) so both paths hydrate identically and record the
    // ledger before emitting (ack-race safety).
    const { command_id, issued_at } = await this.commands.issue(inst, command, args, user.id);
    return res.status(202).json({ ok: true, command_id, issued_at });
  }

  // ─── 권한 상승 명령 승인 (세션/채팅 경로) ──────────────────────────────
  //
  // agent 는 `request_privileged_command` MCP 툴로 요청한다. 소유자가 비밀번호
  // 관리자에서 그 호스트의 sudo 비밀번호를 에이전트에게 허용했으면 바로 돌고
  // (HostSudoService), 아니면 **운영자가 화면에서 명령을 읽고 승인할 때만** 돈다.
  // 승인에는 직접 입력한 비밀번호나 저장된 비밀번호를 쓴다. 기본값은 거부다 —
  // 승인 없이 창이 지나면 만료된다.

  @ApiBearerAuth('user-session')
  @Get('api/admin/agent-manager/privileged-commands')
  @UseGuards(PermissionGuard)
  @RequirePermission(PERMISSIONS.ADMIN_ACCESS)
  @ApiOperation({ summary: '승인 대기 중인 권한 상승 명령 목록' })
  async listPrivilegedCommands(
    @CurrentUser() user: CurrentUserData | undefined,
    @CurrentAccountId() accountId: string | null,
    @Res() res: Response,
    @Req() req: Request,
  ) {
    if (!user) return res.status(401).json({ error: 'unauthenticated' });
    const pending = this.privileged.listPending((req as any).requestedAccountId).filter(p => p.account_id && (req as any).accessibleAccountIds?.includes(p.account_id));
    const saved = await this.hostSudo.savedHosts(user.id, [...new Set(pending.flatMap(p => p.account_id ?? []))]);
    return res.json(pending.map(({ saved_login, ...request }) => ({ ...request, saved_password: !!request.host_id && saved.has(request.host_id) })));
  }

  @ApiBearerAuth('user-session')
  @Get('api/admin/agent-manager/saved-sudo-hosts')
  @UseGuards(PermissionGuard)
  @RequirePermission(PERMISSIONS.ADMIN_ACCESS)
  @ApiOperation({ summary: '내가 비밀번호 관리자에 sudo 비밀번호를 저장해 둔 호스트 (값은 없다)' })
  async savedSudoHosts(@CurrentUser() user: CurrentUserData | undefined, @Req() req: Request, @Res() res: Response) {
    if (!user) return res.status(401).json({ error: 'unauthenticated' });
    return res.json({ host_ids: [...await this.hostSudo.savedHosts(user.id, (req as any).accessibleAccountIds ?? [])] });
  }

  @ApiBearerAuth('user-session')
  @Post('api/admin/agent-manager/privileged-commands/:id/approve')
  @UseGuards(PermissionGuard)
  @RequirePermission(PERMISSIONS.ADMIN_ACCESS)
  @ApiOperation({ summary: '권한 상승 명령을 승인한다 — 입력한 비밀번호(password)나 저장된 비밀번호(use_saved_password)로' })
  async approvePrivilegedCommand(
    @Param('id') id: string,
    @Body() body: any,
    @CurrentUser() user: CurrentUserData | undefined,
    @Res() res: Response,
    @Req() req: Request,
  ) {
    if (!user) return res.status(401).json({ error: 'unauthenticated' });
    const useSaved = body?.use_saved_password === true;
    const password = typeof body?.password === 'string' ? body.password : '';
    if (!password && !useSaved) return res.status(400).json({ error: 'password is required' });

    const pending = this.privileged.get(String(id || ''));
    if (!pending) return res.status(404).json({ error: 'request not found or expired' });
    if (!pending.account_id || !(req as any).accessibleAccountIds?.includes(pending.account_id)) return res.status(403).json({ error: 'account_access_denied' });
    if (pending.status !== 'pending') {
      return res.status(409).json({ error: `request is already ${pending.status}` });
    }
    const inst = this.registry.get(pending.instance_id);
    if (!inst) return res.status(410).json({ error: 'the requesting manager is no longer online' });

    const issued = useSaved
      ? await this.hostSudo.approveWithSaved({ userId: user.id, accountId: pending.account_id }, inst, pending)
      : await this.hostSudo.dispatch(inst, pending, password, user.id);
    if (!issued) return res.status(409).json({ error: 'request is no longer pending' });
    return res.status(202).json({ ok: true, ...issued, request_id: pending.request_id });
  }

  @ApiBearerAuth('user-session')
  @Post('api/admin/agent-manager/privileged-commands/:id/deny')
  @UseGuards(PermissionGuard)
  @RequirePermission(PERMISSIONS.ADMIN_ACCESS)
  @ApiOperation({ summary: '권한 상승 명령을 거부한다' })
  async denyPrivilegedCommand(
    @Param('id') id: string,
    @CurrentUser() user: CurrentUserData | undefined,
    @Res() res: Response,
    @Req() req: Request,
  ) {
    if (!user) return res.status(401).json({ error: 'unauthenticated' });
    const pending = this.privileged.get(String(id || ''));
    if (!pending?.account_id || !(req as any).accessibleAccountIds?.includes(pending.account_id)) return res.status(403).json({ error: 'account_access_denied' });
    const denied = this.privileged.deny(String(id || ''), user.id);
    if (!denied) return res.status(404).json({ error: 'request not found, expired, or already decided' });
    // 거부는 아무것도 만들지 않는다 — @Post 의 기본 201 을 그대로 두면 "생성됨" 으로
    // 읽힌다. 명시적으로 200 을 쓴다.
    return res.status(200).json({ ok: true, request_id: denied.request_id, status: denied.status });
  }

  @ApiSecurity('agent-key')
  @Get('api/agent/privileged-command/:id')
  @UseGuards(AgentAuthGuard)
  @ApiOperation({
    summary: '매니저 → 서버: 운영자가 승인한 **정본** argv 를 받아 간다 (실행 직전)',
  })
  async claimPrivilegedCommand(
    @Param('id') id: string,
    @Query('instance_id') instanceId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const guard = this.requireManagerInstance(req, instanceId);
    if ('error' in guard) return res.status(guard.status).json({ error: guard.error });

    const claimed = this.privileged.claim(String(id || ''), guard.instance_id);
    if (!claimed.ok) {
      const status = claimed.reason === 'wrong_instance' ? 403 : claimed.reason === 'unknown' ? 404 : 409;
      return res.status(status).json({ error: claimed.reason });
    }
    const { request } = claimed;
    // 매니저가 실행에 필요한 것만 준다. 승인자·이유 같은 것은 여기서 쓸모가 없다.
    return res.json({
      request_id: request.request_id,
      command: request.command,
      args: request.args,
      cwd: request.cwd,
    });
  }

  @ApiSecurity('agent-key')
  @Post('api/agent/privileged-command/:id/result')
  @UseGuards(AgentAuthGuard)
  @ApiOperation({ summary: '매니저 → 서버: 권한 상승 명령의 실행 결과' })
  async reportPrivilegedCommandResult(
    @Param('id') id: string,
    @Body() body: any,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const instanceId = typeof body?.instance_id === 'string' ? body.instance_id : '';
    const guard = this.requireManagerInstance(req, instanceId);
    if ('error' in guard) return res.status(guard.status).json({ error: guard.error });

    const done = await this.hostSudo.finish(String(id || ''), guard.instance_id, {
      ok: body?.ok === true,
      output: typeof body?.output === 'string' ? body.output : '',
      failure: typeof body?.failure === 'string' ? body.failure : null,
    });
    if (!done) return res.status(404).json({ error: 'request not found or not awaiting a result' });
    return res.status(201).json({ ok: true });
  }

  /** 매니저 전용 엔드포인트의 공통 신원 확인 — 이 API 키가 그 인스턴스를
   *  소유한 매니저의 것인가. 비밀·정본을 내주기 전에 반드시 통과해야 한다. */
  private requireManagerInstance(
    req: Request,
    instanceId: string,
  ): { instance_id: string } | { error: string; status: number } {
    const callerAgentId = (req as any).currentAgentId || (req as any).apiKey?.host_id || null;
    if (!callerAgentId) return { error: 'unauthenticated', status: 401 };
    const id = String(instanceId || '').trim();
    if (!id) return { error: 'instance_id is required', status: 400 };
    const inst = this.registry.get(id);
    if (!inst) return { error: 'instance not found or expired', status: 404 };
    if (inst.agent_id !== callerAgentId) return { error: 'caller does not own this instance', status: 403 };
    return { instance_id: inst.instance_id };
  }

  // ─── 일회용 sudo 티켓 ───────────────────────────────────────────────────
  //
  // 운영자가 방금 입력한 비밀번호나 비밀번호 관리자에 저장된 비밀번호를 매니저에게
  // 한 번만 건넨다. 입력한 비밀번호는 저장하지 않는다. 비밀번호는 **이 요청의 바디**
  // 와 **매니저가 직접 당겨 가는 응답** 두 곳에만 존재하고, SSE 페이로드·커맨드 원장·활동 로그·ack 어디에도 들어가지 않는다.
  // 자세한 근거는 SudoTicketService 의 docstring 참고.

  @ApiBearerAuth('user-session')
  @Post('api/admin/agent-manager/instances/:id/sudo-ticket')
  @UseGuards(PermissionGuard)
  @RequirePermission(PERMISSIONS.ADMIN_ACCESS)
  @ApiOperation({
    summary: '권한 상승이 필요한 작업 하나에 쓸 일회용 sudo 티켓을 발급한다 (TTL 120초, 1회용)',
  })
  async mintSudoTicket(
    @Param('id') id: string,
    @Body() body: any,
    @CurrentUser() user: CurrentUserData | undefined,
    @Res() res: Response,
    @Req() req: Request,
  ) {
    if (!user) return res.status(401).json({ error: 'unauthenticated' });
    const inst = this.registry.get(id);
    if (!inst) return res.status(404).json({ error: 'Instance not found or expired' });
    if (!inst.account_id || !(req as any).accessibleAccountIds?.includes(inst.account_id)) return res.status(403).json({ error: 'account_access_denied' });

    const useSaved = body?.use_saved_password === true;
    const password = typeof body?.password === 'string' ? body.password : '';
    if (!password && !useSaved) return res.status(400).json({ error: 'password is required' });

    // scope 는 발급 시점에 고정된다 — 티켓 id 가 새더라도 다른 대상에 쓸 수 없다.
    const scope = this.parseSudoScope(body?.scope);
    if (!scope) return res.status(400).json({ error: 'scope is required and must name what the ticket may do' });
    // agent 의 명령은 approve 로만 저장된 비밀번호를 쓴다 — 명령 전체가 기록되는 경로가 하나여야 한다.
    if (useSaved && scope.kind !== 'cli_update') return res.status(400).json({ error: 'approve the request to run it with the saved password' });

    const minted = useSaved && scope.kind === 'cli_update'
      ? await this.hostSudo.mintWithSaved({ userId: user.id, accountId: inst.account_id }, inst, scope)
      : this.sudoTickets.mint({ instance_id: inst.instance_id, agent_id: inst.agent_id, scope, password, issued_by: user.id });
    // 응답에 비밀번호를 되돌려주지 않는다 — 브라우저는 자기가 보낸 값을 이미 안다.
    return res.status(201).json(minted);
  }

  @ApiBearerAuth('user-session')
  @Delete('api/admin/agent-manager/sudo-ticket/:ticketId')
  @UseGuards(PermissionGuard)
  @RequirePermission(PERMISSIONS.ADMIN_ACCESS)
  @ApiOperation({ summary: '쓰이지 않은 sudo 티켓을 즉시 폐기한다 (모달을 닫는 등)' })
  async revokeSudoTicket(
    @Param('ticketId') ticketId: string,
    @CurrentUser() user: CurrentUserData | undefined,
    @Res() res: Response,
  ) {
    if (!user) return res.status(401).json({ error: 'unauthenticated' });
    this.sudoTickets.revoke(String(ticketId || ''), user.id);
    // 있었는지 없었는지 알려주지 않는다 — 티켓 id 존재 여부는 정보다.
    return res.json({ ok: true });
  }

  @ApiSecurity('agent-key')
  @Get('api/agent/sudo-ticket/:ticketId')
  @UseGuards(AgentAuthGuard)
  @ApiOperation({
    summary: '매니저 → 서버: sudo 티켓의 비밀번호를 1회 받아 간다 (받는 즉시 서버에서 삭제)',
  })
  async consumeSudoTicket(
    @Param('ticketId') ticketId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const callerAgentId = (req as any).currentAgentId || (req as any).apiKey?.host_id || null;
    // 신원 없는 호출은 여기서만 거부한다 — `/command/ack` 등 다른 매니저 엔드포인트는
    // identity 가 없으면 소유권 검사를 건너뛰는데(AGENT_DEV_MODE 에서 가드가 아예
    // 붙이지 않는다), 이 엔드포인트가 내주는 값은 **root 비밀번호**다. "누가
    // 집어가는지 모르지만 일단 준다" 는 이 하나에 대해서는 성립하지 않는다.
    // 대가: AGENT_DEV_MODE=true 로 띄운 개발 환경에서는 sudo 티켓이 동작하지 않는다
    // (매니저는 "다시 누르세요" 로 보고한다). 의도한 절충이다.
    if (!callerAgentId) return res.status(401).json({ error: 'unauthenticated' });

    const result = this.sudoTickets.consume(String(ticketId || ''), String(callerAgentId));
    if (!result.ok) {
      // 사유를 구분해 돌려준다 — 매니저가 운영자에게 "다시 누르세요"(expired) 와
      // "이 티켓은 당신 것이 아닙니다"(wrong_manager) 를 다르게 알려야 한다.
      const status = result.reason === 'wrong_manager' ? 403 : 404;
      return res.status(status).json({ error: result.reason });
    }
    // 이 응답이 비밀번호가 존재하는 마지막 순간이다. 서버 쪽 복사본은 consume()
    // 이 이미 지웠다.
    return res.json({ password: result.password, scope: result.scope });
  }

  /** 티켓 scope 파싱. 알 수 없는 모양은 거부한다 — "무엇에 쓸지 모르는 티켓" 은
   *  곧 "무엇에든 쓸 수 있는 티켓" 이다. */
  private parseSudoScope(raw: any): SudoTicketScope | null {
    if (!raw || typeof raw !== 'object') return null;
    if (raw.kind === 'cli_update') {
      const cli = typeof raw.cli === 'string' ? raw.cli.trim() : '';
      const bin = typeof raw.bin === 'string' ? raw.bin.trim() : '';
      return cli && bin ? { kind: 'cli_update', cli, bin } : null;
    }
    if (raw.kind === 'privileged_command') {
      const request_id = typeof raw.request_id === 'string' ? raw.request_id.trim() : '';
      return request_id ? { kind: 'privileged_command', request_id } : null;
    }
    return null;
  }

  /**
   * 위 디스패치가 돌려준 `command_id` 의 종단 결과를 조회한다 (ticket 40110b64).
   *
   * 202 는 "SSE 로 실어 보냈다" 는 수락 신호일 뿐이라, 화면이 완료를 판정하려면
   * 그 커맨드의 ack 를 명시적으로 봐야 한다. 하트비트 도착 같은 간접 신호로
   * 대신하면 커맨드와 무관한 정기 하트비트(30초 주기)가 조건을 충족시켜, 매니저가
   * 아직 처리도 안 했는데 "완료" 와 예전 값을 보여주게 된다.
   *
   * 상태 3종:
   *   - `pending`  원장에 레코드가 살아 있고 ack 가 아직 안 왔다
   *   - `ok`/`error`  매니저가 ack 했다. `detail` 은 매니저가 보고한 결과 문자열
   *   - `unknown`  그런 command_id 를 모른다(오타) 또는 ack 없이 TTL 이 지났다
   *
   * `unknown` 도 200 으로 돌려준다 — 폴링하는 쪽이 "만료" 와 "네트워크 실패" 를
   * 구분할 수 있어야 하기 때문이다.
   */
  @ApiBearerAuth('user-session')
  @Get('api/admin/agent-manager/commands/:commandId')
  @UseGuards(PermissionGuard)
  @RequirePermission(PERMISSIONS.ADMIN_ACCESS)
  @ApiOperation({ summary: '디스패치한 제어 커맨드의 ack 결과 조회 (pending|ok|error|unknown)' })
  async getCommandOutcome(
    @Param('commandId') commandId: string,
    @CurrentUser() user: CurrentUserData | undefined,
    @Res() res: Response,
    @Req() req: Request,
  ) {
    if (!user) return res.status(401).json({ error: 'unauthenticated' });
    const outcome = this.commandLedger.getOutcome(commandId);
    const record = outcome || this.commandLedger.get(commandId);
    if (record) {
      const host = await this.hostRepo.findOneBy({ id: record.agent_id });
      if (!host?.account_id || !(req as any).accessibleAccountIds?.includes(host.account_id)) return res.status(403).json({ error: 'account_access_denied' });
    }
    if (outcome) {
      return res.json({
        state: outcome.status,
        command_id: outcome.command_id,
        instance_id: outcome.instance_id,
        command: outcome.command,
        detail: outcome.detail,
        code: outcome.code,
        issued_at: outcome.issued_at,
        acked_at: outcome.acked_at,
      });
    }
    const pending = this.commandLedger.get(commandId);
    if (pending) {
      return res.json({
        state: 'pending',
        command_id: pending.command_id,
        instance_id: pending.instance_id,
        command: pending.command,
        detail: '',
        issued_at: pending.issued_at,
        acked_at: null,
      });
    }
    return res.json({ state: 'unknown', command_id: commandId, detail: '', acked_at: null });
  }
  // ─── Managed-agent creation removed (P4c-3b) ────────────────────────
  // POST api/admin/agent-manager/agents (createManagedAgent) no longer exists —
  // execution is declared as RuntimeSpec, not Agent rows.


  // ─── ST-6 manager → server: per-managed-agent API key provisioning ──────
  //
  // The manager calls this with its OWN apiKey to rotate-and-fetch an apiKey
  // scoped to a managed agent it owns. The returned raw key is delivered
  // exactly once and persisted by the manager into
  // `<MANAGER_HOME>/agents/<agent_id>/apikey`. Subagents spawned for that
  // agent then use it via `claude --mcp-config` so MCP-side attribution
  // lands on the managed agent (not the manager).
  //
  // Auth model: AgentAuthGuard validates the manager's apiKey. The owning
  // check (`Agent[target].manager_agent_id === manager_agent_id`) ensures
  // a manager can only provision keys for agents it actually owns. An admin
  // user-session route exists too (below) so an operator can rotate without
  // a live manager.

  @ApiSecurity('agent-api-key')
  @Get('api/agent-manager/runtime-keys/validate')
  @UseGuards(AgentAuthGuard)
  @ApiOperation({ summary: 'Validate a runtime API key and return its authenticated ownership' })
  validateRuntimeKey(@Req() req: Request, @Res() res: Response) {
    const { currentRuntimeKey, currentHostId, currentAccountId } = req as any;
    if (!currentRuntimeKey || !currentHostId || !currentAccountId) {
      return res.status(403).json({ error: 'runtime_key_required' });
    }
    // Identity comes only from the guard's validated key, never request fields.
    return res.status(200).json({
      account_id: currentAccountId,
      runtime_key: currentRuntimeKey,
      host_id: currentHostId,
    });
  }

  // ─── P4c-2a manager → server: runtime-tuple key provisioning ─────────────
  //
  // Issues a account-scoped apiKey bound to a runtime identity
  // (`rt-<hex16>`, no Agent row) instead of a managed agent. The key row
  // carries host_id (this host, resolved from the caller's own pairing-time
  // key) so a host can only ever provision keys for itself, and MCP-side
  // attribution degrades to the `runtime:<key>` synthetic identity until
  // P4c-4 reworks display. Same rotation hygiene as the managed-agent path:
  // prior provisioning rows for (host, key, account) are hard-deleted.
  //
  // Auth model: AgentAuthGuard validates the manager's apiKey. Callers whose
  // key predates the P0 host stamp (no host_id, legacy manager agent) are
  // rejected with runtime_repair_required — re-pairing once mints a host-bound
  // key and unblocks this path.
  @ApiSecurity('agent-api-key')
  @Post('api/agent-manager/runtime-keys/provision')
  @UseGuards(AgentAuthGuard)
  @ApiOperation({
    summary: 'Manager → server: rotate and fetch an apiKey for a runtime tuple it owns',
  })
  async provisionRuntimeKey(@Body() body: any, @Req() req: Request, @Res() res: Response) {
    const key = String(body?.key || '').trim();
    if (!/^rt-[0-9a-f]{16}$/.test(key)) {
      return res.status(400).json({ error: 'runtime_key_invalid' });
    }
    const accountId = String(body?.account_id || '').trim();
    if (!accountId) {
      return res.status(400).json({ error: 'runtime_key_account_required' });
    }
    if ((req as any).currentAccountId !== accountId) {
      return res.status(403).json({ error: 'runtime_key_account_mismatch' });
    }
    const hostId = String((req as any).apiKey?.host_id || '').trim();
    if (!hostId) {
      return res.status(403).json({
        error: 'runtime_repair_required',
        message: 'this manager key predates host binding — re-pair once to mint a host-bound key',
      });
    }
    // P4c-4: key 이름에 표시용 라벨을 함께 저장한다 (`runtime:<label>:<key>`).
    // MCP author 표시 + 세션 who 로그가 사람이 읽을 이름이 된다. 라벨은
    // 표시 전용이라 검증하지 않고 길이만 자른다 (키는 suffix 매칭으로 파싱).
    const label = String((body as any)?.label || '').trim().slice(0, 80).replace(/:/g, ' ') || 'runtime';
    const removed = await this.apiKeyService.deleteApiKeysByHostAndNamePrefix(
      hostId, key, accountId,
    );
    if (removed > 0) {
      this.logService.info(
        'AgentManager',
        `Rotated runtime apiKey for ${key} — deleted ${removed} superseded provisioning row(s)`,
        { host_id: hostId, removed },
      );
    }
    const issued = await this.apiKeyService.createApiKey({
      name: `runtime:${label}:${key}`,
      host_id: hostId,
      scope: 'full',
      account_id: accountId,
      expires_at: null,
    });
    this.logService.info(
      'AgentManager',
      `Provisioned runtime apiKey ${key} (host=${hostId.slice(0, 8)} account=${accountId.slice(0, 8)})`,
      { key_id: issued.apiKey.id, masked: issued.apiKey.key_masked },
    );
    return res.status(201).json({
      raw_key: issued.raw_key,
      key_id: issued.apiKey.id,
      key,
      account_id: accountId,
    });
  }

  // ─── manager → server: repository clone credential ─────────────────────
  //
  // The manager clones/pushes a ticket's project (`agent_trigger.base_repo`)
  // and asks here for the project's Credential token. Repositories are
  // Projects now (docs/tickets.md); repository Resources were migrated with
  // the SAME id, so the old `/resources/:id/git-credential` path is kept as an
  // alias and resolves a project by that id. Older managers only know the
  // alias; current ones ask `/projects/` first and fall back on 404.
  //
  // Auth: a Runtime Host key (manager or runtime-tuple key). A paired Host
  // and runtime keys must belong to the project's account. An explicit
  // `account_id` must match it, and the credential must
  // be global or of that account. `agent_id` is the runtime identity the
  // clone is for — a runtime key may only ask for itself.
  @ApiSecurity('agent-api-key')
  @Get(['api/agent-manager/projects/:projectId/git-credential', 'api/agent-manager/resources/:resourceId/git-credential'])
  @UseGuards(AgentAuthGuard)
  @ApiOperation({ summary: "Manager → server: a project's repository clone credential (username + token)" })
  async getProjectGitCredential(
    @Param('projectId') projectIdParam: string | undefined,
    @Param('resourceId') resourceIdParam: string | undefined,
    @Query('agent_id') targetAgentId: string | undefined,
    @Query('account_id') requestedAccountId: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const callerHostId = String((req as any).currentHostId || '').trim();
    if (!callerHostId) return res.status(403).json({ error: 'a Runtime Host API key is required' });
    const callerRuntimeKey = String((req as any).currentRuntimeKey || '').trim();
    const agentId = String(targetAgentId || '').trim();
    if (callerRuntimeKey && agentId && agentId !== callerRuntimeKey) {
      return res.status(403).json({ error: 'caller is not the runtime identity named by agent_id' });
    }

    const projectId = String(projectIdParam || resourceIdParam || '').trim();
    const project = projectId ? await this.dataSource.getRepository(Project).findOne({ where: { id: projectId } }) : null;
    const requestedAccount = String(requestedAccountId || '').trim();
    if (!project || (requestedAccount && requestedAccount !== project.account_id)) {
      return res.status(404).json({ error: 'project not found in agent account' });
    }
    const keyAccountId = String((req as any).currentAccountId || '').trim();
    if (!keyAccountId || keyAccountId !== project.account_id) {
      return res.status(403).json({ error: 'project is outside the API key account' });
    }
    if (!project.credential_id) return res.status(204).send();
    const cred = await this.credentialRepo.findOne({ where: { id: project.credential_id } });
    if (!cred || (cred.account_id !== null && cred.account_id !== project.account_id)) {
      return res.status(403).json({ error: 'repository credential is outside the project account' });
    }
    const plaintext = decrypt(cred.encrypted_data || '');
    if (!plaintext) return res.status(503).json({ error: 'credential_decrypt_failed' });
    try {
      const fields = normalizeCredentialFields(JSON.parse(plaintext));
      const token = fields.token || fields.api_key || '';
    if (!token) return res.status(422).json({ error: 'repository credential has no token/api_key' });
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ username: fields.username || 'x-access-token', token });
    } catch {
      return res.status(503).json({ error: 'credential_payload_invalid' });
    }
  }

  /**
   * Manager → server: read the decrypted CLI credential for a runtime
   * identity the manager owns. Same auth model as the git-credential route
   * (AgentAuthGuard + Runtime Host ownership).
   *
   * P4c-4 deleted this route together with the Agent table
   * (`GET api/agent-manager/managed-agents/:id/credential` resolved through
   * the Agent row) while the manager kept calling it from `spawn_agent` /
   * `restart_agent` — so since then every such fetch 404s and every
   * slot-declared credential silently degrades to the operator-HOME fallback.
   * This restores it with slot resolution instead of the Agent row
   * (`slot-credential-resolver.ts`): the slot holding an identity IS the
   * credential grant a human made when they built the roster.
   *
   * Returned payload carries provider + raw credential fields so the manager
   * can write a credential file into per-agent cli-home (subscription kind)
   * or set the matching env var at spawn (api_key kind). 204 when the slot
   * names no credential — the manager treats that as "fall back to operator
   * HOME" (legacy behaviour).
   */
  @ApiSecurity('agent-api-key')
  @Get('api/agent-manager/managed-agents/:id/credential')
  @UseGuards(AgentAuthGuard)
  @ApiOperation({ summary: 'Manager → server: fetch the decrypted CLI credential for a runtime identity it owns' })
  async getManagedAgentCredential(
    @Param('id') targetAgentId: string,
    @Query('account_id') requestedAccountId: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const agentId = String(targetAgentId || '').trim();
    if (!agentId) return res.status(400).json({ error: 'agent id is required' });
    const callerHostId = String((req as any).currentHostId || '').trim();
    if (!callerHostId) return res.status(403).json({ error: 'a Runtime Host API key is required' });

    const requested = String(requestedAccountId || (req as any).currentAccountId || '').trim();
    if (!requested || requested !== (req as any).currentAccountId) {
      return res.status(403).json({ error: 'identity is outside the API key account' });
    }

    // The identity hash carries no host, so the same spec can exist on
    // several machines — only a slot on the CALLING host authorizes it.
    // The credential_id is functionally determined by the key (it is a hash
    // input), so every same-host match agrees on it; scope selects the grant.
    let source: SlotCredentialSource | undefined;
    try {
      const candidates = await resolveSlotCredentialSources(this.dataSource, agentId);
      const onHost = candidates.filter((c) => c.manager_agent_id === callerHostId && c.account_id === requested);
      // One runtime can be used in several accounts. A match from another
      // account must not shadow the mission/room that authorized this request.
      source = onHost[0];
      if (!source && candidates.length > 0) {
        this.logService.warn(
          'AgentManager',
          `Refused credential fetch: caller host=${callerHostId.slice(0, 8)} does not own identity=${agentId.slice(0, 11)} ` +
            `(known on ${candidates.map((c) => c.manager_agent_id.slice(0, 8)).join(',')})`,
        );
        return res.status(403).json({ error: 'caller is not the owning host for this identity' });
      }
    } catch (e: any) {
      this.logService.error('AgentManager', `Slot credential resolution failed for ${agentId.slice(0, 11)}`, {
        error: e?.message,
      });
      return res.status(500).json({ error: 'slot credential resolution failed' });
    }
    if (!source) return res.status(404).json({ error: 'no slot addresses this identity' });

    // Scope check: the fetch must serve the identity's own owner scope, so a
    // cross-account binding can't leak secrets (mirrors the git-credential
    // route's account guard).
    const ownerAccountId = String(source.account_id || '').trim();
    if (requested && ownerAccountId && requested !== ownerAccountId) {
      return res.status(403).json({ error: 'identity is outside the requested account' });
    }

    if (!source.credential_id) return res.status(204).send();

    const cred = await this.credentialRepo.findOne({ where: { id: source.credential_id } });
    if (!cred) {
      this.logService.warn(
        'AgentManager',
        `Slot credential ${source.credential_id.slice(0, 8)} not found for identity=${agentId.slice(0, 11)} (${source.label}) — falling back to none`,
      );
      return res.status(404).json({ error: 'credential not found' });
    }
    if (cred.account_id !== null && cred.account_id !== ownerAccountId) {
      this.logService.warn(
        'AgentManager',
        `Refused credential fetch: cred=${cred.id.slice(0, 8)} (account=${(cred.account_id || '').slice(0, 8)}) ` +
          `is neither global nor owned by identity=${agentId.slice(0, 11)} (account=${ownerAccountId.slice(0, 8) || 'global'})`,
      );
      return res.status(403).json({ error: 'credential belongs to another account' });
    }

    // Disambiguate "stored fields legitimately empty" from "decrypt silently
    // failed" (restored P4c-4-era guard): encryption.service.decrypt()
    // returns '' on key mismatch — serving that as 200 OK with fields={}
    // would run the slot with no auth at all. Surface 503 so the operator
    // re-edits the credential instead.
    const ciphertext = cred.encrypted_data || '';
    const plaintext = ciphertext ? decrypt(ciphertext) : '';
    if (ciphertext.startsWith('enc:') && !plaintext) {
      this.logService.error(
        'AgentManager',
        `Credential decrypt failed for cred=${cred.id.slice(0, 8)} (provider=${cred.provider}). ` +
          `Likely cause: ENCRYPTION_KEY env / .encryption_key file changed since the credential was saved. ` +
          `Operator must re-edit the credential in Settings → Credentials to re-encrypt it under the current key.`,
      );
      return res.status(503).json({
        error: 'credential_decrypt_failed',
        credential_id: cred.id,
        provider: cred.provider,
        detail:
          'Server failed to decrypt the stored credential. The encryption key may have changed since ' +
          'the credential was saved. Re-edit the credential in Settings → Credentials to re-encrypt it.',
      });
    }

    let fields: Record<string, string> = {};
    if (plaintext) {
      try {
        const decoded = JSON.parse(plaintext);
        if (decoded && typeof decoded === 'object') {
          // Heal paste damage on the way out too, not only on write: a row
          // stored by an older build can carry a hard line break inside the
          // secret, which the manager would export verbatim and every spawn
          // on that credential would fail auth.
          const raw = decoded as Record<string, string>;
          fields = normalizeCredentialFields(raw);
          const repaired = Object.keys(fields).filter((k) => fields[k] !== raw[k]);
          if (repaired.length > 0) {
            this.logService.warn(
              'AgentManager',
              `Credential cred=${cred.id.slice(0, 8)} (provider=${cred.provider}) had whitespace inside ` +
                `field(s) ${repaired.join(',')} — served normalized. Re-save it in Settings → Credentials ` +
                `to fix it at rest.`,
            );
          }
        }
      } catch {
        // Plaintext didn't parse as JSON — treat as empty fields and warn.
        // Caller (manager) already handles the empty-fields case with its own
        // explicit ERROR log so the operator sees what's mis-configured.
        this.logService.warn(
          'AgentManager',
          `Credential plaintext is not valid JSON for cred=${cred.id.slice(0, 8)}`,
        );
      }
    }

    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      credential_id: cred.id,
      provider: cred.provider,
      fields,
    });
  }

  /**
   * Manager → server: the login a CLI on this host just rotated to.
   *
   * A Codex subscription login is copied into a private cli-home per host and
   * each Codex process rotates its own copy; this is the way back, so the next
   * host to open that credential gets a pair that still works instead of the
   * one saved weeks ago (common/rotating-login.ts has the failure it prevents).
   *
   * Authority is the Host key plus `base_sha256` — the hash of the copy this
   * host was last served, which must match what is stored. One rule for every
   * surface that reads a credential (sessions, tickets, chat, missions), so
   * none of their binding checks is repeated here. The compare-and-set on the
   * ciphertext keeps two hosts that rotated at the same moment from losing
   * either write silently: the second is told `base_mismatch` and re-reads.
   */
  @ApiSecurity('agent-api-key')
  @Post('api/agent-manager/credentials/:id/rotated-login')
  @UseGuards(AgentAuthGuard)
  @ApiOperation({ summary: 'Manager → server: store the login a CLI on this host rotated to' })
  async storeRotatedLogin(
    @Param('id') credentialId: string,
    @Body() body: any,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const callerHostId = String((req as any).currentHostId || '').trim();
    // An agent's runtime key shares the host but is not the manager.
    if (!callerHostId || (req as any).currentRuntimeKey) {
      return res.status(403).json({ error: 'a Runtime Host API key is required' });
    }
    const accountId = String((req as any).currentAccountId || '').trim();
    const id = String(credentialId || '').trim();
    const baseSha = typeof body?.base_sha256 === 'string' ? body.base_sha256 : '';
    const uploaded = typeof body?.auth_json === 'string' ? body.auth_json : '';
    if (!id || !baseSha || !uploaded) return res.status(400).json({ error: 'base_sha256 and auth_json are required' });

    const cred = await this.credentialRepo.findOne({ where: { id } });
    if (!cred) return res.status(404).json({ error: 'credential_not_found' });
    if (cred.account_id !== null && cred.account_id !== accountId) {
      return res.status(403).json({ error: 'credential belongs to another account' });
    }
    const ciphertext = cred.encrypted_data || '';
    const plaintext = ciphertext ? decrypt(ciphertext) : '';
    let stored: Record<string, string> = {};
    try {
      const decoded = plaintext ? JSON.parse(plaintext) : {};
      if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
        for (const [k, v] of Object.entries(decoded)) if (typeof v === 'string') stored[k] = v;
      }
    } catch {
      stored = {};
    }
    const verdict = evaluateRotatedLogin(cred.provider, stored, baseSha, uploaded);
    if (!verdict.ok) return res.status(verdict.status).json({ error: verdict.error });

    const updated = await this.credentialRepo.update(
      { id, encrypted_data: ciphertext },
      { encrypted_data: encrypt(JSON.stringify(verdict.fields)) },
    );
    if (updated.affected !== 1) return res.status(409).json({ error: 'base_mismatch' });
    this.logService.info(
      'AgentManager',
      `Credential cred=${id.slice(0, 8)} (${cred.provider}) login rotated on host=${callerHostId.slice(0, 8)}: ` +
        `${new Date(verdict.from).toISOString()} → ${new Date(verdict.to).toISOString()}`,
    );
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ ok: true, sha256: verdict.sha256 });
  }

  /**
   * The Runtime Host calling a restart route — from its key, or, when no key was
   * validated (AGENT_DEV_MODE), the body's `host_id` claim: the same rule as the
   * heartbeat and the Agent Session routes.
   */
  private restartCaller(req: Request, body: any): { agentId: string; hostId: string } {
    const agentId = String((req as any).currentAgentId || '').trim();
    const hostId = String((req as any).currentHostId || '').trim();
    if (agentId || hostId || (req as any).apiKey) return { agentId, hostId };
    const claim = typeof body?.host_id === 'string' ? body.host_id.trim() : '';
    return { agentId: claim, hostId: claim };
  }

  /**
   * Manager → server: the work a planned restart (self-update, restart_manager)
   * of this host interrupted, sent once the new process is connected
   * (agent-manager restart-resume.ts). Updates no longer wait for that work to
   * drain. Tickets are re-sent here; interrupted Agent Sessions go to the
   * host's operator (or the most recently talked-to one), who continues them
   * with resume_interrupted_session (voice/interrupted-sessions.service.ts).
   */
  @ApiSecurity('agent-api-key')
  @Post('api/agent-manager/restart-resume')
  @UseGuards(AgentAuthGuard)
  @ApiOperation({ summary: 'Manager → server: resume the work a planned restart of this host interrupted' })
  async restartResume(@Body() body: any, @Req() req: Request, @Res() res: Response) {
    const { agentId: callerAgentId, hostId: callerHostId } = this.restartCaller(req, body);
    if (!callerAgentId && !callerHostId) return res.status(403).json({ error: 'a Runtime Host API key is required' });
    const ticketIds = (Array.isArray(body?.tickets) ? body.tickets : [])
      .map((t: any) => (typeof t?.ticket_id === 'string' ? t.ticket_id.trim() : ''))
      .slice(0, 200);
    const tickets = await this.dispatcher.resumeAfterHostRestart(ticketIds, [callerHostId, callerAgentId]);
    const restart: RestartResumeEvent = {
      // Agent Session routes identify the manager by its key's agent id (agent-sessions-agent.controller.ts).
      manager_id: callerAgentId || callerHostId,
      reason: typeof body?.reason === 'string' ? body.reason.slice(0, 64) : 'manager_restart',
      from_version: typeof body?.from_version === 'string' ? body.from_version.slice(0, 64) : '',
      to_version: typeof body?.to_version === 'string' ? body.to_version.slice(0, 64) : '',
      sessions: parseInterruptedSessions(body?.sessions),
    };
    if (restart.sessions.length) activityEvents.emit(AGENT_MANAGER_RESTART_RESUME_EVENT, restart);
    this.logService.info(
      'AgentManager',
      `restart-resume host=${(callerHostId || callerAgentId).slice(0, 8)} reason=${restart.reason} ` +
        `v${restart.from_version || '?'}→v${restart.to_version || '?'} tickets resumed=${tickets.resumed.length} ` +
        `skipped=${tickets.skipped.length} sessions=${restart.sessions.length}`,
      { skipped: tickets.skipped },
    );
    return res.status(200).json({ ok: true, tickets, sessions: restart.sessions.length });
  }

  /**
   * Manager → server: re-send the tickets a just-restarted runtime was in the
   * middle of (restart_agent). Removed with the Agent table in P4c-4 while the
   * manager kept calling it, so every restart_agent re-push 404'd and the
   * interrupted tickets waited for the supervisor.
   */
  @ApiSecurity('agent-api-key')
  @Post('api/agent-manager/managed-agents/:id/resume-triggers')
  @UseGuards(AgentAuthGuard)
  @ApiOperation({ summary: "Manager → server: re-send a restarted runtime's interrupted tickets" })
  async resumeManagedAgentTriggers(@Param('id') runtimeKey: string, @Body() body: any, @Req() req: Request, @Res() res: Response) {
    const { agentId: callerAgentId, hostId: callerHostId } = this.restartCaller(req, body);
    if (!callerAgentId && !callerHostId) return res.status(403).json({ error: 'a Runtime Host API key is required' });
    const ticketIds = (Array.isArray(body?.items) ? body.items : [])
      .map((t: any) => (typeof t?.ticket_id === 'string' ? t.ticket_id.trim() : ''))
      .slice(0, 200);
    const tickets = await this.dispatcher.resumeAfterHostRestart(ticketIds, [callerHostId, callerAgentId], {
      assigneeKey: String(runtimeKey || '').trim(),
    });
    return res.status(200).json({ ok: true, emitted: tickets.resumed.length, skipped: tickets.skipped.length });
  }

  @Post('api/agent-manager/runtime/child-runs/start')
  @UseGuards(AgentAuthGuard)
  @ApiOperation({ summary: 'Runtime Host: persist a bounded Hermes ChildRun start' })
  async runtimeChildStart(@Body() body: any, @Req() req: Request, @Res() res: Response) {
    const callerAgentId = String((req as any).currentAgentId || '').trim();
    const parentAgentId = String(body?.parent_agent_id || '').trim();
    // P4c-4: parent 는 자기 자신(self) 또는 같은 Host 의 실행 id 다.
    const callerHostId = String((req as any).currentHostId || (req as any).apiKey?.host_id || '').trim();
    const parent = parentAgentId
      ? await resolveCallerIdentityRow(this.dataSource, parentAgentId)
      : null;
    if (
      !callerAgentId
      || !parent
      || (parentAgentId !== callerAgentId && parentAgentId !== callerHostId)
    ) {
      return res.status(403).json({ error: 'runtime_child_owner_mismatch' });
    }
    const targetAccountId = String(body?.account_id || parent.account_id || (req as any).apiKey?.account_id || '').trim();
    if (targetAccountId && !agentIsVisibleInAccount(parent.account_id, targetAccountId)) {
      return res.status(403).json({ error: 'runtime_child_account_mismatch' });
    }
    if (!targetAccountId) {
      return res.status(400).json({ error: 'runtime_child_account_required' });
    }
    const strategy = body?.strategy === 'swarm'
      ? 'swarm'
      : body?.strategy === 'delegated'
        ? 'delegated'
        : null;
    if (!strategy) return res.status(400).json({ error: 'runtime_child_strategy_invalid' });
    try {
      const child = await this.childRuns.start({
        accountId: targetAccountId,
        parentRunId: String(body?.parent_run_id || ''),
        parentAgentId: parent.id,
        childId: String(body?.child_run_id || ''),
        strategy,
        depth: Number(body?.depth || 1),
        budget: Number(body?.budget || 0),
        title: String(body?.title || ''),
        metadata: body?.metadata,
      });
      return res.status(201).json(child);
    } catch (error: any) {
      return res.status(error?.status || 400).json({
        error: error?.code || 'runtime_child_start_failed',
        message: error?.message || String(error),
      });
    }
  }

  @ApiSecurity('agent-api-key')
  @Post('api/agent-manager/runtime/child-runs/finish')
  @UseGuards(AgentAuthGuard)
  @ApiOperation({ summary: 'Runtime Host: persist a bounded Hermes ChildRun finish' })
  async runtimeChildFinish(@Body() body: any, @Req() req: Request, @Res() res: Response) {
    const callerAgentId = String((req as any).currentAgentId || '').trim();
    const parentAgentId = String(body?.parent_agent_id || '').trim();
    // P4c-4: parent 는 자기 자신(self) 또는 같은 Host 의 실행 id 다.
    const callerHostId = String((req as any).currentHostId || (req as any).apiKey?.host_id || '').trim();
    const parent = parentAgentId
      ? await resolveCallerIdentityRow(this.dataSource, parentAgentId)
      : null;
    if (
      !callerAgentId
      || !parent
      || (parentAgentId !== callerAgentId && parentAgentId !== callerHostId)
    ) {
      return res.status(403).json({ error: 'runtime_child_owner_mismatch' });
    }
    const targetAccountId = String(body?.account_id || parent.account_id || (req as any).apiKey?.account_id || '').trim();
    if (targetAccountId && !agentIsVisibleInAccount(parent.account_id, targetAccountId)) {
      return res.status(403).json({ error: 'runtime_child_account_mismatch' });
    }
    if (!targetAccountId) {
      return res.status(400).json({ error: 'runtime_child_account_required' });
    }
    const status = ['completed', 'failed', 'cancelled'].includes(String(body?.status))
      ? body.status as 'completed' | 'failed' | 'cancelled'
      : null;
    if (!status) return res.status(400).json({ error: 'runtime_child_status_invalid' });
    try {
      const child = await this.childRuns.finish({
        accountId: targetAccountId,
        parentRunId: String(body?.parent_run_id || ''),
        childId: String(body?.child_run_id || ''),
        status,
        summary: String(body?.summary || ''),
        metadata: body?.metadata,
      });
      return res.json(child);
    } catch (error: any) {
      return res.status(error?.status || 400).json({
        error: error?.code || 'runtime_child_finish_failed',
        message: error?.message || String(error),
      });
    }
  }


}
