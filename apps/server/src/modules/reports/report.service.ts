import { Injectable, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, In, IsNull, LessThan, LessThanOrEqual, Like, Not } from 'typeorm';
import { ReportTopic } from '../../entities/ReportTopic';
import { ReportTopicShare } from '../../entities/ReportTopicShare';
import { Report } from '../../entities/Report';
import { ReportConversation } from '../../entities/ReportConversation';
import { RuntimeHost } from '../../entities/RuntimeHost';
import { User } from '../../entities/User';
import { ChatRoomMessage } from '../../entities/ChatRoomMessage';
import { ChatRoom } from '../../entities/ChatRoom';
import { ChatRoomParticipant } from '../../entities/ChatRoomParticipant';
import { mergeRuntimeSpec, normalizeRuntimeSpec, parseRuntimeSpec, runtimeIdentityKey, type RuntimeSpec } from '../../common/runtime-spec';
import { workingDirLeaf } from '../../common/orchestration-member-spec';
import { CLI_RUNTIME_NONE } from '../../common/cli-runtime-profiles';
import { globalRuntimeProfiles } from '../../common/claude-backend-registry';
import { Credential } from '../../entities/Credential';
import { formatAgentDisplayName } from '../../utils/agent-name';
import { publicBaseUrl } from '../../common/public-url';
import { enforceRunBudget, RunBudgetExceededError } from '../../common/run-budget-guard';
import { flushSqljs } from '../../db';
import { AccountAccessService } from '../../services/account-access.service';
import { activityEvents } from '../../services/activity.service';
import { AgentConnectivityRegistry } from '../../services/agent-connectivity.registry';
import { InstanceQuiesceService } from '../../services/instance-quiesce.service';
import { LogService } from '../../services/log.service';
import { UserChannelDispatcherService } from '../../services/notification-providers';
import { RoomMessagingService } from '../chat-rooms/room-messaging.service';
import { AgentManagerCommandService } from '../agent-manager/agent-manager-command.service';
import { InstanceRegistryService, type InstanceRecord } from '../agent-manager/instance-registry.service';
import { HostModelsService, type HostModelsView } from '../agent-manager/host-models.service';
import { effortLevelsFor } from '../agent-manager/host-effort-options';
import { resolveCallerAccountId } from '../mcp/shared/authz';
import { callerHoldsId, type McpAgentContext } from '../mcp/shared/session-auth';
import { buildReportPrompt } from './report-prompt';
import {
  compileReportSchedule, describeReportSchedule, formatLocal, nextReportRun, reportScheduleFields,
  ReportScheduleError, type ReportSchedule, type ReportScheduleInput, type ReportScheduleKind,
} from './report-schedule';

/**
 * Reports (docs/reports.md) — a person's recurring reports, written by an agent
 * on a schedule and stored in the database.
 *
 * One service behind REST (reports.controller.ts) and MCP (mcp/tools/report-tools.ts),
 * so both apply the same permission rule (`accessOf`):
 *   - owner — the caller can access the topic's Account (today: owns it);
 *   - edit / view — an explicit ReportTopicShare for the caller's user. MCP
 *     callers act for the users of their Account.
 * Delete and sharing are owner-only; the agent is owner-only too because it
 * names a Runtime Host of the owner's Account.
 *
 * A run: a `running` Report row first, then a fresh chat room with the topic's
 * agent seated and the prompt sent — the dispatch path of AutomationSchedule /
 * QA / Security / Marketing. The agent hands the report back through
 * `submit_report` (or `fail_report`); a guarded `status = 'running'` update
 * closes it exactly once. Runs that never report back time out in the sweep.
 */

export type ReportAccess = 'owner' | 'edit' | 'view';

export interface ReportPrincipal {
  kind: 'user' | 'agent';
  /** User id (REST) or the agent's runtime/host id (MCP) — written to created_by / triggered_by. */
  actorId: string;
  /** Login users this caller acts for. */
  userIds: string[];
  /** Accounts whose topics this caller owns. */
  accountIds: string[];
  /** Account a new topic goes to. */
  defaultAccountId: string | null;
}

export class ReportError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
  }
}

export interface ReportTopicInput {
  name?: unknown;
  instructions?: unknown;
  run_timeout_minutes?: unknown;
  schedule?: ReportScheduleInput | null;
  agent_runtime?: unknown;
  /**
   * The writer's CLI, model and effort — the owner and editors may change these. The rest of the agent (Runtime
   * Host, folder, login, permissions) is the owner's `agent_runtime`: it runs on their machine.
   */
  agent_settings?: unknown;
  enabled?: unknown;
}

/** What an editor may pick for the writer (`GET /api/reports/topics/:id/agent-choices`). */
export interface ReportAgentChoices {
  host: { id: string; name: string; online: boolean };
  /** CLIs the writer's Runtime Host can run (the current one first when the host does not say). */
  clis: string[];
  /** The host's model and effort lists — the same view every agent form reads, without host internals. */
  models: HostModelsView | null;
  current: { cli: string; model: string | null; effort: string | null };
}

const AGENT_SETTING_KEYS = ['cli', 'model', 'effort'];
/** A model id an editor may send: what CLIs name models, never something that reads as a flag. */
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]+-]{0,199}$/;
const EFFORT_RE = /^[a-z][a-z0-9_-]{0,31}$/;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);
/** The writer's launch effort (`runtime_config.extra.effort`), or null for the CLI default. */
const effortOf = (spec: RuntimeSpec): string | null => {
  const effort = (spec.runtime_config?.extra as Record<string, unknown> | undefined)?.effort;
  return typeof effort === 'string' && effort.trim() ? effort.trim() : null;
};

const NAME_MAX = 120;
const INSTRUCTIONS_MAX = 20_000;
const TITLE_MAX = 200;
const SUMMARY_MAX = 2_000;
const BODY_MAX = 500_000;
const REASON_MAX = 2_000;
const LIST_DEFAULT = 30;
const LIST_MAX = 100;
const DEFAULT_TICK_MS = 30_000;
/** A run that has not reported back by then is closed as failed (env REPORT_RUN_TIMEOUT_MS). */
const DEFAULT_RUN_TIMEOUT_MS = 2 * 60 * 60_000;
/** A scheduled run waits this long for an offline host (a manager restart) before failing. */
const DEFAULT_OFFLINE_GRACE_MS = 10 * 60_000;
const TICK_BATCH = 50;
const NOTIFY_TIMEOUT_MS = 15_000;

// SubagentManager posts this terminal notice after a one-shot writer exits.
// A progress warning can instead be a single failed search followed by a retry.
// Never copy the manager's raw CLI output into reports or notifications.
const EXIT_NOTICE = '⚠️ Agent가 응답하지 못했습니다 (cli=';
function writerExit(content: string) {
  const unsaved = /^⚠️ Agent가 AWB 보고 툴\(report_orchestration_step \/ send_chat_room_message\)을 호출하지 않고 종료했습니다 \(cli=([\w-]+), exit code 0\)\./.exec(content);
  if (unsaved || content === '⚠️ Agent가 응답하지 못했습니다 (출력 없음).') {
    return { cli: unsaved?.[1] ?? '', code: unsaved ? '0' : null, reason: 'no submission', auth: null, reset: null };
  }
  if (content.startsWith('⚠️ **Hermes 런타임 실행 실패** (')) {
    return { cli: 'hermes', code: null, reason: 'runtime error', auth: null, reset: null };
  }
  // Persistent CLI failures are reported at the result boundary, before process exit.
  const turn = /^⚠️ Agent 실행 턴이 실패했습니다 \(cli=([\w-]+)\)\./.exec(content);
  if (!turn && !content.startsWith(EXIT_NOTICE)) return null;
  const match = /^([\w-]+), exit code ([1-9]\d{0,2})\)\./.exec(content.slice(EXIT_NOTICE.length));
  if (!turn && !match) return null;
  const cli = turn?.[1] ?? match![1];
  const code = match?.[2] ?? null;
  let reason = '';
  if (/usage limit|session limit|rate limit|quota exceeded|insufficient_quota|too many requests|weekly limit|\b429\b/i.test(content)) reason = 'usage or rate limit';
  else if (/unauthorized|forbidden|authentication failed|not logged in|login required|invalid api key|missing.{0,30}api key|refresh token|please (?:run .{0,20})?login|\b(?:401|403)\b/i.test(content)) reason = 'authentication or access error';
  else if (/reasoning[_ ]effort|unsupported effort/i.test(content)) reason = 'unsupported reasoning effort';
  else if (/model.{0,100}(?:not supported|not found|not available|does not exist)|unsupported model/i.test(content)) reason = 'model unavailable';
  else if (/not inside a trusted directory|not a git repository/i.test(content)) reason = 'untrusted working directory';
  else if (/connection refused|stream disconnected|connection reset|error sending request|failed to connect/i.test(content)) reason = 'connection error';
  // Only fixed labels may leave the private room. No CLI tail or credential identifier.
  const auth = /refresh_token_reused|refresh token.{0,60}(?:already|reused)/i.test(content) ? 'refresh_token_reused'
    : /invalid_grant/i.test(content) ? 'invalid_grant'
    : /token_expired|(?:credential|token|session).{0,40}expired/i.test(content) ? 'expired'
    : /invalidated|revoked|deactivated/i.test(content) ? 'revoked'
    : /missing bearer|no api key|missing.{0,30}api key|not logged in|login required/i.test(content) ? 'missing_login'
    : /(?:incorrect|invalid).api.key|invalid authentication/i.test(content) ? 'invalid_key'
    : /\b403\b|forbidden|permission denied/i.test(content) ? 'access_denied'
    : /\b401\b|unauthorized/i.test(content) ? 'unauthorized' : null;
  if (auth && !reason) reason = 'authentication or access error';
  const reset = /resets?\s+((?:[A-Za-z]{3,9} \d{1,2},? |\d{1,2}\/\d{1,2} )?\d{1,2}:\d{2}(?:am|pm)?(?: \([A-Za-z_]+\/[A-Za-z_]+\))?)/i.exec(content)?.[1];
  return { cli, code, reason, auth, reset };
}

function turnFailure(status: unknown, reset: unknown, writer: string, cli: string): string | null {
  const when = typeof reset === 'string' && /^(?:[A-Za-z]{3,9} \d{1,2},? |\d{1,2}\/\d{1,2} )?\d{1,2}:\d{2}(?:am|pm)?(?: \([A-Za-z_]+\/[A-Za-z_]+\))?$/i.test(reset) ? ` · 초기화 시각 ${reset}` : '';
  switch (status) {
    case 'completed': return '작성 에이전트가 결과를 저장하지 않고 끝났습니다.';
    case 'usage_limit': return `${cli} 사용 한도에 도달했습니다${when} (${writer}).`;
    case 'auth_failure': return `작성 에이전트 인증 또는 접근 오류 (${writer}).`;
    case 'interrupted': return `작성 세션이 중단됐습니다 (${writer}).`;
    case 'missing': return `작성 세션을 찾거나 시작할 수 없습니다 (${writer}).`;
    case 'acp_internal_error': return `작성 에이전트 요청 실패 (ACP -32603, ${writer}).`;
    case 'acp_request_error': return `작성 에이전트 요청 실패 (ACP -32003, ${writer}).`;
    case 'failed': return `작성 에이전트 실행 오류 (${writer}).`;
    default: return null;
  }
}

function exitMessage(run: Report, exit: NonNullable<ReturnType<typeof writerExit>>) {
  if (exit.reason === 'no submission') return turnFailure('completed', null, run.agent_label, exit.cli)!;
  if (exit.reason === 'usage or rate limit') return turnFailure('usage_limit', exit.reset, run.agent_label, exit.cli)!;
  if (!exit.code) return turnFailure(exit.reason === 'authentication or access error' ? 'auth_failure' : 'failed', null, run.agent_label, exit.cli)!;
  return `The ${exit.cli} writer (${run.agent_label}) exited before submitting the report (exit code ${exit.code}${exit.reason ? ', ' + exit.reason : ''}).`;
}

function timeoutMinutes(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 10 || value > 1440) {
    throw new ReportError(400, 'run_timeout_minutes must be an integer from 10 to 1440 or null');
  }
  return value;
}

function envMs(name: string, def: number, min: number, max: number): number {
  const raw = Number.parseInt(process.env[name] || '', 10);
  if (!Number.isFinite(raw) || raw <= 0) return def;
  return Math.min(max, Math.max(min, raw));
}

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), ms); });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** App path of a topic (and one of its reports) — notifications and MCP results link here. */
export function reportTopicPath(topicId: string, reportId?: string | null): string {
  const base = `/assistant/reports/${encodeURIComponent(topicId)}`;
  return reportId ? `${base}?report=${encodeURIComponent(reportId)}` : base;
}

function scheduleOf(topic: ReportTopic): ReportSchedule {
  return { kind: topic.schedule_kind as ReportScheduleKind, cron: topic.cron, timezone: topic.timezone };
}

@Injectable()
export class ReportService implements OnModuleInit, OnModuleDestroy {
  private tickHandle: NodeJS.Timeout | null = null;
  private ticking = false;
  private readonly tickMs = envMs('REPORT_SCHEDULER_TICK_MS', DEFAULT_TICK_MS, 5_000, 60 * 60_000);
  private readonly enabled = (process.env.REPORT_SCHEDULER_ENABLED || 'true').toLowerCase() !== 'false';
  readonly runTimeoutMs = envMs('REPORT_RUN_TIMEOUT_MS', DEFAULT_RUN_TIMEOUT_MS, 60_000, 24 * 60 * 60_000);
  readonly offlineGraceMs = envMs('REPORT_OFFLINE_GRACE_MS', DEFAULT_OFFLINE_GRACE_MS, 0, 6 * 60 * 60_000);

  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    private readonly accountAccess: AccountAccessService,
    private readonly messaging: RoomMessagingService,
    private readonly connectivity: AgentConnectivityRegistry,
    private readonly logService: LogService,
    private readonly instanceQuiesce: InstanceQuiesceService,
    private readonly commands: AgentManagerCommandService,
    @Optional() private readonly notifications?: UserChannelDispatcherService,
    @Optional() private readonly instances?: InstanceRegistryService,
    @Optional() private readonly hostModels?: HostModelsService,
  ) {}

  private get topics() { return this.ds.getRepository(ReportTopic); }
  private get shares() { return this.ds.getRepository(ReportTopicShare); }
  private get reports() { return this.ds.getRepository(Report); }
  private get rooms() { return this.ds.getRepository(ChatRoom); }
  private get participants() { return this.ds.getRepository(ChatRoomParticipant); }

  // Older managers still post terminal chat notices without a structured turn event.
  private readonly writerNotice = (message: ChatRoomMessage) => {
    if (message.sender_type !== 'agent' || message.type !== 'message' || !message.content?.startsWith('⚠️ ')) return;
    if (!message.sender_id || !message.account_id || !isUuid(message.room_id)) return;
    const exit = writerExit(message.content);
    if (!exit) return;
    void this.closeWriterNotice(message, exit).catch(e => this.logService.warn('Reports', 'writer notice failed', { err: String(e) }));
  };

  private async closeWriterNotice(message: ChatRoomMessage, exit: NonNullable<ReturnType<typeof writerExit>>) {
    const run = await this.reports.findOneBy({
      status: 'running', room_id: message.room_id, account_id: message.account_id, agent_id: message.sender_id,
    });
    if (run) await this.closeRun(run.id, 'failed', { error: exitMessage(run, exit) });
  }

  private readonly managerChanged = ({ action, instance }: { action: string; instance: InstanceRecord }) => {
    if (action !== 'registered' || instance.mode !== 'manager' || !instance.account_id) return;
    void this.checkRestart(instance).catch(e => this.logService.warn('Reports', 'manager restart check failed', { err: String(e) }));
  };

  private async checkRestart(instance: InstanceRecord) {
    const runs = await this.reports.findBy({ status: 'running', account_id: instance.account_id!, manager_instance_id: Not(instance.instance_id) });
    for (const run of runs) {
      const host = parseRuntimeSpec(run.agent_runtime)?.manager_agent_id;
      // A temporary disconnect, a server restart, or a missing legacy instance id proves nothing.
      if (!host || !run.manager_instance_id || (host !== instance.host_id && host !== instance.agent_id)) continue;
      if (this.commands.resolveLiveManagerInstance(host)?.instance_id !== instance.instance_id) continue;
      await this.closeRun(run.id, 'failed', { error: '작성 중 Agent Manager가 재시작되어 세션이 중단됐습니다.' });
    }
  }

  onModuleInit(): void {
    activityEvents.on('agent_instance_update', this.managerChanged);
    activityEvents.on('chat_room_message', this.writerNotice);
    if (!this.enabled) {
      this.logService.info('Reports', 'scheduler disabled via REPORT_SCHEDULER_ENABLED=false');
      return;
    }
    this.tickHandle = setInterval(() => {
      this.runOnce().catch((e: unknown) => this.logService.error('Reports', 'tick failed', { err: String(e) }));
    }, this.tickMs);
    this.tickHandle.unref?.();
  }

  onModuleDestroy(): void {
    activityEvents.off('agent_instance_update', this.managerChanged);
    activityEvents.off('chat_room_message', this.writerNotice);
    if (this.tickHandle) clearInterval(this.tickHandle);
    this.tickHandle = null;
  }

  // ─── Principals and access ────────────────────────────────────────────────

  async principalForUser(user: { id?: string; role?: string } | undefined, preferredAccountId?: string | null): Promise<ReportPrincipal> {
    if (!user?.id) throw new ReportError(401, 'sign in required');
    const accountIds = await this.accountAccess.accessibleIds({ id: user.id, role: user.role || 'user' });
    if (!accountIds.length) throw new ReportError(403, 'account_access_denied');
    const defaultAccountId = preferredAccountId && accountIds.includes(preferredAccountId) ? preferredAccountId : accountIds[0];
    return { kind: 'user', actorId: user.id, userIds: [user.id], accountIds, defaultAccountId };
  }

  /** An MCP caller acts for its Account: owner of that Account's topics, and holder of its users' shares. */
  async principalForAgent(caller: McpAgentContext | undefined): Promise<ReportPrincipal> {
    if (!caller) throw new ReportError(401, 'this tool requires an authenticated MCP caller');
    const accountId = await resolveCallerAccountId(this.ds, caller);
    if (!accountId) throw new ReportError(403, 'the caller is not bound to an account');
    const users = await this.accountAccess.usersWithAccess(accountId);
    // An app connection is one person's delegation — only while that person owns the Account.
    if (caller.source === 'oauth' && !users.some(u => u.id === caller.userId)) throw new ReportError(403, 'the app connection needs the account owner');
    return {
      kind: 'agent', actorId: caller.runtimeKey || caller.agentId || '', userIds: users.map(u => u.id),
      accountIds: [accountId], defaultAccountId: accountId,
    };
  }

  /** The caller's access to a topic, or null when it may not even know the topic exists. */
  async accessOf(topic: Pick<ReportTopic, 'id' | 'account_id'>, p: ReportPrincipal): Promise<ReportAccess | null> {
    if (p.accountIds.includes(topic.account_id)) return 'owner';
    const userIds = p.userIds.filter(isUuid);
    if (!userIds.length) return null;
    const rows = await this.shares.find({ where: { topic_id: topic.id, user_id: In(userIds) } });
    if (!rows.length) return null;
    return rows.some(r => r.permission === 'edit') ? 'edit' : 'view';
  }

  private async requireTopic(p: ReportPrincipal, id: string, need: 'view' | 'edit' | 'owner'): Promise<{ topic: ReportTopic; access: ReportAccess }> {
    const topic = isUuid(id) ? await this.topics.findOne({ where: { id } }) : null;
    const access = topic ? await this.accessOf(topic, p) : null;
    if (!topic || !access) throw new ReportError(404, 'report topic not found');
    if (need === 'edit' && access === 'view') throw new ReportError(403, 'you can read this topic but not change it');
    if (need === 'owner' && access !== 'owner') throw new ReportError(403, 'only the topic owner can do this');
    return { topic, access };
  }

  // ─── Views ───────────────────────────────────────────────────────────────

  private async topicViews(rows: Array<{ topic: ReportTopic; access: ReportAccess }>) {
    const ownerIds = [...new Set(rows.map(r => r.topic.owner_user_id).filter(isUuid))];
    const owners = ownerIds.length ? await this.ds.getRepository(User).find({ where: { id: In(ownerIds) }, select: ['id', 'name'] }) : [];
    const ownerNames = new Map(owners.map(u => [u.id, u.name]));
    const hostIds = [...new Set(rows.map(r => parseRuntimeSpec(r.topic.agent_runtime)?.manager_agent_id).filter(isUuid))];
    const hosts = hostIds.length ? await this.ds.getRepository(RuntimeHost).find({ where: { id: In(hostIds) }, select: ['id', 'name'] }) : [];
    const hostNames = new Map(hosts.map(h => [h.id, h.name]));
    const ownedIds = rows.filter(r => r.access === 'owner').map(r => r.topic.id);
    const shareRows = ownedIds.length ? await this.shares.find({ where: { topic_id: In(ownedIds) }, select: ['id', 'topic_id'] }) : [];
    const shareCounts = new Map<string, number>();
    for (const s of shareRows) shareCounts.set(s.topic_id, (shareCounts.get(s.topic_id) || 0) + 1);

    return rows.map(({ topic, access }) => {
      const schedule = scheduleOf(topic);
      const spec = parseRuntimeSpec(topic.agent_runtime);
      const owner = access === 'owner';
      return {
        id: topic.id,
        name: topic.name,
        instructions: topic.instructions,
        run_timeout_minutes: topic.run_timeout_minutes,
        schedule: reportScheduleFields(schedule),
        schedule_label: describeReportSchedule(schedule),
        agent: spec ? {
          label: formatAgentDisplayName({ name: spec.label, manager_name: hostNames.get(spec.manager_agent_id) || '' }),
          cli: spec.cli,
          model: spec.model || null,
          effort: effortOf(spec),
        } : null,
        enabled: !!topic.enabled,
        next_run_at: iso(topic.next_run_at),
        last_run_at: iso(topic.last_run_at),
        last_status: topic.last_status,
        last_report_id: topic.last_report_id,
        owner: { id: topic.owner_user_id, name: ownerNames.get(topic.owner_user_id) || '' },
        access,
        link: reportTopicPath(topic.id),
        created_at: iso(topic.created_at),
        updated_at: iso(topic.updated_at),
        // Owner only: the agent's full spec (folder, credential) and the Account it runs in.
        ...(owner ? { account_id: topic.account_id, agent_runtime: spec ? { ...spec } : null, share_count: shareCounts.get(topic.id) || 0 } : {}),
      };
    });
  }

  private async topicView(topic: ReportTopic, access: ReportAccess) {
    return (await this.topicViews([{ topic, access }]))[0];
  }

  reportView(r: Report, access: ReportAccess, withBody: boolean) {
    return {
      id: r.id,
      topic_id: r.topic_id,
      status: r.status,
      trigger_type: r.trigger_type,
      title: r.title,
      summary: r.summary,
      error: r.error,
      agent_label: r.agent_label,
      model: r.model,
      run_timeout_ms: r.run_timeout_ms,
      cancelled_by: r.cancelled_by,
      cancelled_at: r.status === 'cancelled' ? iso(r.finished_at) : null,
      started_at: iso(r.started_at),
      finished_at: iso(r.finished_at),
      created_at: iso(r.created_at),
      link: reportTopicPath(r.topic_id, r.id),
      ...(withBody ? { body: r.body } : {}),
      ...(access === 'owner' ? { room_id: r.room_id } : {}),
    };
  }

  // ─── Topics ──────────────────────────────────────────────────────────────

  /** Topics the caller owns, then topics shared with them — the Assistant's Reports menu. */
  async listTopics(p: ReportPrincipal) {
    const owned = p.accountIds.length ? await this.topics.find({ where: { account_id: In(p.accountIds) } }) : [];
    const userIds = p.userIds.filter(isUuid);
    const shareRows = userIds.length ? await this.shares.find({ where: { user_id: In(userIds) } }) : [];
    const ownedIds = new Set(owned.map(t => t.id));
    const sharedIds = [...new Set(shareRows.map(s => s.topic_id))].filter(id => !ownedIds.has(id) && isUuid(id));
    const shared = sharedIds.length ? await this.topics.find({ where: { id: In(sharedIds) } }) : [];
    const byName = (a: ReportTopic, b: ReportTopic) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
    const rows = [
      ...owned.sort(byName).map(topic => ({ topic, access: 'owner' as ReportAccess })),
      ...shared.sort(byName).map(topic => ({
        topic,
        access: (shareRows.some(s => s.topic_id === topic.id && s.permission === 'edit') ? 'edit' : 'view') as ReportAccess,
      })),
    ];
    return this.topicViews(rows);
  }

  async getTopic(p: ReportPrincipal, id: string) {
    const { topic, access } = await this.requireTopic(p, id, 'view');
    return this.topicView(topic, access);
  }

  async createTopic(p: ReportPrincipal, input: ReportTopicInput, accountId?: string | null) {
    if (p.kind !== 'user') throw new ReportError(403, 'report topics are created by people in the AWB app');
    const account = accountId ? (p.accountIds.includes(accountId) ? accountId : null) : p.defaultAccountId;
    if (!account) throw new ReportError(403, 'account_access_denied');
    const name = text(input.name, NAME_MAX);
    if (!name) throw new ReportError(400, 'name is required');
    const instructions = text(input.instructions, INSTRUCTIONS_MAX);
    if (!instructions) throw new ReportError(400, 'instructions are required — say what to research and how to write it');
    const schedule = this.compile(input.schedule ?? {});
    const spec = await this.validateAgent(account, input.agent_runtime);
    const enabled = input.enabled === undefined ? true : input.enabled === true;
    const now = new Date();
    const topic = await this.topics.save(this.topics.create({
      account_id: account,
      owner_user_id: p.actorId,
      name,
      instructions,
      run_timeout_minutes: timeoutMinutes(input.run_timeout_minutes),
      schedule_kind: schedule.kind,
      cron: schedule.cron,
      timezone: schedule.timezone,
      agent_runtime: { ...spec },
      enabled,
      next_run_at: enabled ? nextReportRun(schedule, now) : null,
      created_by: p.actorId,
      updated_by: p.actorId,
    }));
    this.emitTopicChange(topic, 'topic_created', [p.actorId]);
    return this.topicView(topic, 'owner');
  }

  async updateTopic(p: ReportPrincipal, id: string, input: ReportTopicInput) {
    const { topic, access } = await this.requireTopic(p, id, 'edit');
    // MCP can change only the timeout. Leave the scheduler cursor and concurrent run updates alone.
    if (p.kind === 'agent') {
      if (input.run_timeout_minutes === undefined) throw new ReportError(400, 'run_timeout_minutes is required');
      const run_timeout_minutes = timeoutMinutes(input.run_timeout_minutes);
      await this.topics.update({ id }, { run_timeout_minutes, updated_by: p.actorId });
      await this.flush();
      void this.emitToReaders(topic, { action: 'topic_updated' });
      return this.getTopic(p, id);
    }
    if (input.agent_runtime !== undefined && access !== 'owner') {
      throw new ReportError(403, 'only the owner can change the agent — it runs on their Runtime Host');
    }
    if (input.name !== undefined) {
      const name = text(input.name, NAME_MAX);
      if (!name) throw new ReportError(400, 'name cannot be empty');
      topic.name = name;
    }
    if (input.instructions !== undefined) {
      const instructions = text(input.instructions, INSTRUCTIONS_MAX);
      if (!instructions) throw new ReportError(400, 'instructions cannot be empty');
      topic.instructions = instructions;
    }
    if (input.run_timeout_minutes !== undefined) topic.run_timeout_minutes = timeoutMinutes(input.run_timeout_minutes);
    let cadenceChanged = false;
    if (input.schedule !== undefined && input.schedule !== null) {
      const schedule = this.compile(input.schedule);
      cadenceChanged = schedule.cron !== topic.cron || schedule.timezone !== topic.timezone || schedule.kind !== topic.schedule_kind;
      topic.schedule_kind = schedule.kind;
      topic.cron = schedule.cron;
      topic.timezone = schedule.timezone;
    }
    if (input.agent_runtime !== undefined) topic.agent_runtime = { ...(await this.validateAgent(topic.account_id, input.agent_runtime)) };
    if (input.agent_settings !== undefined && input.agent_settings !== null) {
      topic.agent_runtime = { ...(await this.applyAgentSettings(topic, input.agent_settings)) };
    }
    let enabledChanged = false;
    if (input.enabled !== undefined) {
      if (typeof input.enabled !== 'boolean') throw new ReportError(400, 'enabled must be true or false');
      enabledChanged = input.enabled !== !!topic.enabled;
      topic.enabled = input.enabled;
    }
    // Resuming or changing the cadence moves the cursor forward from now — never an immediate catch-up run.
    if (cadenceChanged || enabledChanged || (topic.enabled && !topic.next_run_at)) {
      topic.next_run_at = topic.enabled ? nextReportRun(scheduleOf(topic), new Date()) : null;
    }
    topic.updated_by = p.actorId;
    const saved = await this.topics.save(topic);
    void this.emitToReaders(saved, { action: 'topic_updated' });
    return this.topicView(saved, access);
  }

  async deleteTopic(p: ReportPrincipal, id: string) {
    const { topic } = await this.requireTopic(p, id, 'owner');
    const readers = await this.readerIds(topic, true);
    await this.ds.transaction(async manager => {
      await manager.getRepository(Report).delete({ topic_id: topic.id });
      await manager.getRepository(ReportConversation).delete({ topic_id: topic.id });
      await manager.getRepository(ReportTopicShare).delete({ topic_id: topic.id });
      await manager.getRepository(ReportTopic).delete({ id: topic.id });
    });
    await this.flush();
    this.emitTopicChange(topic, 'topic_deleted', readers);
    return { id: topic.id, deleted: true };
  }

  private compile(input: ReportScheduleInput): ReportSchedule {
    try {
      return compileReportSchedule(input);
    } catch (e: any) {
      if (e instanceof ReportScheduleError) throw new ReportError(400, e.message);
      throw e;
    }
  }

  /**
   * An editor's (or the owner's) change of the writer's CLI, model or effort, on the owner's Runtime Host. A new
   * CLI drops what belonged to the old one (login, backend, CLI-specific settings) and keeps the owner's permission
   * choice. Values come from the host's lists when it has them — an editor picks from what the host offers.
   */
  private async applyAgentSettings(topic: ReportTopic, raw: unknown): Promise<RuntimeSpec> {
    const spec = parseRuntimeSpec(topic.agent_runtime);
    if (!spec) throw new ReportError(409, 'this topic has no agent yet — its owner chooses one first');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ReportError(400, 'agent_settings must be an object of cli, model and effort');
    const r = raw as Record<string, unknown>;
    const unknown = Object.keys(r).filter((k) => !AGENT_SETTING_KEYS.includes(k));
    if (unknown.length) throw new ReportError(400, `agent_settings takes cli, model and effort only (got ${unknown.join(', ')})`);
    const cli = r.cli === undefined ? spec.cli : typeof r.cli === 'string' ? r.cli.trim().toLowerCase() : '';
    if (!cli) throw new ReportError(400, 'cli must be a CLI of the Runtime Host');
    const cliChanged = cli !== spec.cli;
    // Left out: unchanged (a new CLI starts from its defaults). null or '': the CLI default.
    const pick = (key: 'model' | 'effort', current: string | null): string | null => {
      if (r[key] === undefined) return cliChanged ? null : current;
      if (r[key] === null) return null;
      if (typeof r[key] !== 'string') throw new ReportError(400, `${key} must be a string or null`);
      return (r[key] as string).trim() || null;
    };
    const model = pick('model', spec.model ?? null);
    const effort = pick('effort', effortOf(spec));
    if (model !== null && model !== spec.model && !MODEL_ID_RE.test(model)) throw new ReportError(400, `"${model}" is not a model id`);
    if (effort !== null && effort !== effortOf(spec) && !EFFORT_RE.test(effort)) throw new ReportError(400, `"${effort}" is not an effort level`);

    const hostId = spec.manager_agent_id;
    if (cliChanged) {
      const clis = this.hostClis(hostId);
      if (clis && !clis.includes(cli)) throw new ReportError(400, `${cli} is not installed on the writer's Runtime Host`);
    }
    // A value the host does not offer is refused — unless it is what the topic already had.
    const offered = this.hostModels?.modelsFor(hostId, cli) ?? [];
    if (model !== null && (cliChanged || model !== spec.model) && offered.length && !offered.includes(model)) {
      throw new ReportError(400, `${model} is not offered for ${cli} on the writer's Runtime Host`);
    }
    if (effort !== null && (cliChanged || effort !== effortOf(spec) || model !== spec.model)) {
      const levels = effortLevelsFor(this.hostModels?.effortsFor(hostId, cli), model);
      if (levels && !levels.includes(effort)) {
        throw new ReportError(400, levels.length
          ? `${effort} is not an effort level of ${model || 'the CLI default model'} (choose one of ${levels.join(', ')})`
          : `${model || 'the CLI default model'} takes no effort setting`);
      }
    }

    let merged: RuntimeSpec;
    try {
      // Launch settings of the old CLI (its effort, …) do not carry over to another CLI; nor does a name made from it.
      const { extra: _oldExtra, ...ownConfig } = spec.runtime_config;
      const base = cliChanged ? { ...spec, runtime_config: ownConfig } : spec;
      const autoLabel = spec.label === `${workingDirLeaf(spec.working_dir)}/${spec.cli}`;
      merged = mergeRuntimeSpec(base, cliChanged
        ? { cli, model, credential_id: null, cli_runtime_profile: null, ...(autoLabel ? { label: '' } : {}) }
        : { model }, 'agent_settings');
    } catch (e: any) {
      throw new ReportError(400, e?.message || 'invalid agent settings');
    }
    const extra = { ...(merged.runtime_config.extra ?? {}) } as Record<string, unknown>;
    if (effort) extra.effort = effort; else delete extra.effort;
    const { extra: _old, ...config } = merged.runtime_config;
    return this.validateAgent(topic.account_id, { ...merged, runtime_config: { ...config, ...(Object.keys(extra).length ? { extra } : {}) } });
  }

  /** The CLIs the live manager of this host reports, or null when it is offline / does not say. */
  private hostClis(hostId: string): string[] | null {
    const reported = (this.instances?.listForAgent(hostId) ?? [])
      .filter((i) => i.mode === 'manager' && Array.isArray(i.cli_adapters))
      .sort((a, b) => (b.last_seen_at > a.last_seen_at ? 1 : -1))[0];
    return reported ? reported.cli_adapters.filter((c) => typeof c === 'string' && !!c) : null;
  }

  /**
   * The writer's choices for someone who may edit the topic: the CLIs, models and effort levels of its Runtime Host.
   * An editor from another Account cannot read the host directly; this answers with the lists only — no folders,
   * logins or adapter paths.
   */
  async agentChoices(p: ReportPrincipal, id: string): Promise<ReportAgentChoices> {
    const { topic } = await this.requireTopic(p, id, 'edit');
    const spec = parseRuntimeSpec(topic.agent_runtime);
    if (!spec) throw new ReportError(409, 'this topic has no agent yet — its owner chooses one first');
    const host = isUuid(spec.manager_agent_id)
      ? await this.ds.getRepository(RuntimeHost).findOne({ where: { id: spec.manager_agent_id }, select: ['id', 'name', 'account_id', 'is_active'] })
      : null;
    if (!host?.is_active || host.account_id !== topic.account_id) {
      throw new ReportError(409, "the writer's Runtime Host is no longer available — the owner chooses another");
    }
    const view = this.hostModels ? await this.hostModels.snapshot(host.id).catch(() => null) : null;
    const clis = this.hostClis(host.id) ?? [];
    return {
      host: { id: host.id, name: host.name, online: !!view?.is_online },
      clis: clis.includes(spec.cli) ? clis : [spec.cli, ...clis],
      models: view ? {
        ...view,
        instance_id: null,
        catalogs: Object.fromEntries(Object.entries(view.catalogs).map(([cli, info]) => [cli, { ...info, adapter: null, error: null }])),
      } : null,
      current: { cli: spec.cli, model: spec.model ?? null, effort: effortOf(spec) },
    };
  }

  /** The writer agent must be a RuntimeSpec on an active Runtime Host of the topic's Account. */
  async validateAgent(accountId: string, raw: unknown): Promise<RuntimeSpec> {
    if (raw === undefined || raw === null || raw === '') throw new ReportError(400, 'choose the agent that writes the report');
    let spec: RuntimeSpec;
    try {
      spec = normalizeRuntimeSpec(raw, 'agent_runtime');
    } catch (e: any) {
      throw new ReportError(400, e?.message || 'invalid agent');
    }
    const host = isUuid(spec.manager_agent_id) ? await this.ds.getRepository(RuntimeHost).findOne({ where: { id: spec.manager_agent_id } }) : null;
    if (!host?.is_active || host.account_id !== accountId) {
      throw new ReportError(400, "the agent must run on one of the topic owner's Runtime Hosts");
    }
    // Same checks as POST /api/runtime-specs/validate — the form sends its draft straight here.
    if (spec.credential_id) {
      const credential = await this.ds.getRepository(Credential).findOne({ where: { id: spec.credential_id }, select: ['id', 'account_id'] });
      if (!credential || (credential.account_id !== null && credential.account_id !== accountId)) {
        throw new ReportError(400, 'the chosen login is not available to the topic owner');
      }
    }
    if (spec.cli_runtime_profile && spec.cli_runtime_profile !== CLI_RUNTIME_NONE) {
      const profiles = await globalRuntimeProfiles(this.ds);
      if (!profiles.some((profile) => profile.id === spec.cli_runtime_profile)) {
        throw new ReportError(400, `backend profile "${spec.cli_runtime_profile}" does not exist`);
      }
    }
    const noMcp = this.mcpProblem(spec);
    if (noMcp) throw new ReportError(400, noMcp, 'agent_without_mcp');
    return spec;
  }

  /**
   * The writer hands the report in through AWB MCP (`submit_report`). When the host's live manager reports
   * this CLI and no report says it has native MCP, a run could only end in a timeout — say so now. Unknown
   * (host offline, an older manager that reports no capabilities) is not a "no".
   */
  mcpProblem(spec: RuntimeSpec): string | null {
    const cli = String(spec.cli || '').trim().toLowerCase();
    const reported = (this.instances?.listForAgent(String(spec.manager_agent_id || '')) ?? [])
      .map((instance) => instance.runtime_capabilities?.[cli]?.capabilities)
      .filter((capabilities): capabilities is NonNullable<typeof capabilities> => !!capabilities);
    if (reported.length === 0 || reported.some((capabilities) => capabilities.native_mcp === true)) return null;
    return `${cli} on this Runtime Host has no AWB MCP connection, so it cannot hand in a report — choose a CLI that has one`;
  }

  // ─── Sharing ─────────────────────────────────────────────────────────────

  async listShares(p: ReportPrincipal, topicId: string) {
    const { topic } = await this.requireTopic(p, topicId, 'owner');
    const rows = await this.shares.find({ where: { topic_id: topic.id }, order: { created_at: 'ASC' } });
    const ids = rows.map(r => r.user_id).filter(isUuid);
    const users = ids.length ? await this.ds.getRepository(User).find({ where: { id: In(ids) }, select: ['id', 'name', 'avatar_url', 'status'] }) : [];
    const byId = new Map(users.map(u => [u.id, u]));
    return rows.map(r => ({
      user_id: r.user_id,
      name: byId.get(r.user_id)?.name || '',
      avatar_url: byId.get(r.user_id)?.avatar_url || null,
      active: byId.get(r.user_id)?.status === 'active',
      permission: r.permission === 'edit' ? 'edit' : 'view',
      created_at: iso(r.created_at),
    }));
  }

  /**
   * People a topic can be shared with: the other active login users of this AWB.
   * Names only — no email, role or account. Every Account is personal today, so
   * "users of the same account" would be the owner alone.
   */
  async shareCandidates(p: ReportPrincipal) {
    if (p.kind !== 'user') throw new ReportError(403, 'sharing is managed in the AWB app');
    const users = await this.ds.getRepository(User).find({ where: { status: 'active' }, select: ['id', 'name', 'avatar_url'], order: { name: 'ASC' } });
    return users.filter(u => !p.userIds.includes(u.id)).map(u => ({ id: u.id, name: u.name, avatar_url: u.avatar_url || null }));
  }

  async setShare(p: ReportPrincipal, topicId: string, userId: string, permission: unknown) {
    if (p.kind !== 'user') throw new ReportError(403, 'sharing is managed in the AWB app');
    const { topic } = await this.requireTopic(p, topicId, 'owner');
    if (permission !== 'view' && permission !== 'edit') throw new ReportError(400, 'permission must be view or edit');
    const user = isUuid(userId) ? await this.ds.getRepository(User).findOne({ where: { id: userId, status: 'active' }, select: ['id', 'name'] }) : null;
    if (!user) throw new ReportError(404, 'user not found');
    const owners = await this.accountAccess.usersWithAccess(topic.account_id);
    if (owners.some(o => o.id === user.id)) throw new ReportError(400, 'this user already owns the topic');
    const existing = await this.shares.findOne({ where: { topic_id: topic.id, user_id: user.id } });
    if (existing) {
      existing.permission = permission;
      await this.shares.save(existing);
    } else {
      await this.shares.save(this.shares.create({ topic_id: topic.id, account_id: topic.account_id, user_id: user.id, permission, created_by: p.actorId }));
    }
    this.emitTopicChange(topic, existing ? 'share_updated' : 'share_added', [user.id, p.actorId]);
    return this.listShares(p, topic.id);
  }

  async removeShare(p: ReportPrincipal, topicId: string, userId: string) {
    if (p.kind !== 'user') throw new ReportError(403, 'sharing is managed in the AWB app');
    const { topic } = await this.requireTopic(p, topicId, 'owner');
    if (isUuid(userId)) await this.shares.delete({ topic_id: topic.id, user_id: userId });
    this.emitTopicChange(topic, 'share_removed', [userId, p.actorId].filter(isUuid));
    return this.listShares(p, topic.id);
  }

  // ─── Reports ─────────────────────────────────────────────────────────────

  async listReports(p: ReportPrincipal, topicId: string, options: { limit?: unknown; before?: unknown } = {}) {
    const { topic, access } = await this.requireTopic(p, topicId, 'view');
    const limit = Math.min(LIST_MAX, Math.max(1, Number.parseInt(String(options.limit ?? LIST_DEFAULT), 10) || LIST_DEFAULT));
    const before = typeof options.before === 'string' && options.before ? new Date(options.before) : null;
    const rows = await this.reports.find({
      where: { topic_id: topic.id, ...(before && Number.isFinite(before.getTime()) ? { created_at: LessThan(before) } : {}) },
      order: { created_at: 'DESC', id: 'DESC' },
      take: limit + 1,
    });
    return {
      reports: rows.slice(0, limit).map(r => this.reportView(r, access, false)),
      has_more: rows.length > limit,
    };
  }

  /**
   * A report of a topic the caller may read, with the topic and the caller's access — the conversation about a
   * report (report-conversation.service.ts) starts here, so it follows the same rule as reading the report.
   */
  async requireReadableReport(p: ReportPrincipal, topicId: string, reportId: string): Promise<{ topic: ReportTopic; report: Report; access: ReportAccess }> {
    const { topic, access } = await this.requireTopic(p, topicId, 'view');
    const report = isUuid(reportId) ? await this.reports.findOne({ where: { id: reportId, topic_id: topic.id } }) : null;
    if (!report) throw new ReportError(404, 'report not found');
    return { topic, report, access };
  }

  /** One report with its body. `topicId`, when given (the REST path), must be the report's topic. */
  async getReport(p: ReportPrincipal, reportId: string, topicId?: string) {
    const report = isUuid(reportId) ? await this.reports.findOne({ where: { id: reportId } }) : null;
    if (!report || (topicId !== undefined && report.topic_id !== topicId)) throw new ReportError(404, 'report not found');
    const topic = await this.topics.findOne({ where: { id: report.topic_id } });
    const access = topic ? await this.accessOf(topic, p) : null;
    if (!topic || !access) throw new ReportError(404, 'report not found');
    const view = this.reportView(report, access, true);
    if (access !== 'owner' || !report.room_id || report.status === 'succeeded') return view;
    // Only expose activity signals, never private chat text, tool arguments or CLI output.
    // Progress posts are rate-limited, so silence alone is not proof the writer stopped.
    const recent = await this.ds.getRepository(ChatRoomMessage).find({
      where: { account_id: report.account_id, room_id: report.room_id, sender_type: 'agent', sender_id: report.agent_id },
      select: ['type', 'created_at', 'content'],
      order: { created_at: 'DESC' },
      take: 50,
    });
    const last = recent[0];
    const progress = recent.filter(row => row.type === 'progress');
    const exit = recent.filter(row => row.type === 'message').map(row => writerExit(row.content)).find(Boolean);
    return {
      ...view,
      last_writer_activity: last ? {
        at: iso(last.created_at),
        type: last.type,
        warning: /^_?⚠/.test(last.content),
        cli_exit_code: exit?.code ?? null,
        cli_failure: exit?.reason || null,
        auth_error: exit?.auth ?? null,
        credential_source: parseRuntimeSpec(report.agent_runtime)?.credential_id ? 'selected' : 'host_default',
        last_search_at: iso(progress.find(row => /웹 검색|WebSearch/.test(row.content))?.created_at),
        last_submission_at: iso(progress.find(row => /submit\\?_report/.test(row.content))?.created_at),
      } : null,
    };
  }

  /** "Run now" — owner or editor. Runs even while paused (explicit intent); never moves the schedule. */
  async runNow(p: ReportPrincipal, topicId: string) {
    const { topic, access } = await this.requireTopic(p, topicId, 'edit');
    const spec = parseRuntimeSpec(topic.agent_runtime);
    if (!spec) throw new ReportError(409, 'this topic has no agent — the owner must choose one');
    if (!this.connectivity.isReachable(spec.manager_agent_id)) {
      throw new ReportError(409, `the agent's Runtime Host is offline — try again when it is connected`, 'host_offline');
    }
    const noMcp = this.mcpProblem(spec);
    if (noMcp) throw new ReportError(409, noMcp, 'agent_without_mcp');
    const report = await this.startRun(topic, 'manual', p.actorId, new Date());
    return this.reportView(report, access, false);
  }

  // ─── Runs ────────────────────────────────────────────────────────────────

  /**
   * Start one run. The budget check comes before any write; the `running` row
   * comes before the room so a run that never reports back stays visible.
   * A dispatch failure closes the row as failed (and returns it).
   */
  private async startRun(topic: ReportTopic, trigger: 'schedule' | 'manual', triggeredBy: string, now: Date): Promise<Report> {
    try {
      await enforceRunBudget({ dataSource: this.ds, roomMessagingService: this.messaging, logger: this.logService }, 'report', topic.account_id);
    } catch (e) {
      if (e instanceof RunBudgetExceededError) throw new ReportError(429, e.message, 'run_budget_exceeded');
      throw e;
    }
    const running = await this.reports.findOne({ where: { topic_id: topic.id, status: 'running' }, order: { started_at: 'DESC' } });
    if (running) {
      const failure = (await this.writerFailures([running])).get(running.id);
      if (!failure && !this.isExpired(running, now)) {
        throw new ReportError(409, 'a report for this topic is still being written', 'already_running');
      }
      await this.closeRun(running.id, 'failed', { error: failure ?? this.timeoutMessage(running) });
    }
    const { report, spec, host } = await this.openRun(topic, trigger, triggeredBy, now);
    void this.emitToReaders(topic, { action: 'run_started', report_id: report.id });

    try {
      if (!spec) throw new Error('this topic has no agent — the owner must choose one');
      if (!host?.is_active || host.account_id !== topic.account_id) throw new Error("the agent's Runtime Host is no longer available in the owner's account");
      const noMcp = this.mcpProblem(spec);
      if (noMcp) throw new Error(noMcp);
      const prompt = await this.prompt(topic, report, trigger, now);
      const room = await this.rooms.save(this.rooms.create({
        account_id: topic.account_id,
        type: 'group',
        // System-managed run room: kept out of the chat list and the chat folder fallback (ChatRoom.run_kind).
        run_kind: 'report',
        name: `Report: ${topic.name}`.slice(0, 200),
        last_message_at: null,
      }));
      const joinedAt = new Date();
      await this.participants.save([
        this.participants.create({
          room_id: room.id, participant_type: 'agent', participant_id: report.agent_id, runtime_spec: { ...spec }, last_read_at: joinedAt, left_at: null,
        }),
        this.participants.create({
          room_id: room.id, participant_type: 'user', participant_id: 'system', last_read_at: joinedAt, left_at: null,
        }),
      ]);
      const linked = await this.reports.update({ id: report.id, status: 'running' }, { room_id: room.id });
      if (!linked.affected) return this.reports.findOneByOrFail({ id: report.id });
      await this.messaging.sendMessage(room.id, topic.account_id, 'user', 'system', 'Reports', prompt, undefined, undefined, 'message', { bypassContentLimit: true, reportId: report.id });
      this.logService.info('Reports', 'report run dispatched', { topic_id: topic.id, report_id: report.id, room_id: room.id, trigger });
    } catch (e: any) {
      const message = String(e?.message || e).slice(0, REASON_MAX);
      this.logService.warn('Reports', 'report run dispatch failed', { topic_id: topic.id, report_id: report.id, err: message });
      await this.closeRun(report.id, 'failed', { error: `Could not start the agent: ${message}` });
    }
    return (await this.reports.findOne({ where: { id: report.id } }))!;
  }

  /** The `running` row of a new run, with the agent it goes to; the topic points at it as its latest run. */
  private async openRun(topic: ReportTopic, trigger: 'schedule' | 'manual', triggeredBy: string, now: Date) {
    const spec = parseRuntimeSpec(topic.agent_runtime);
    const host = spec && isUuid(spec.manager_agent_id) ? await this.ds.getRepository(RuntimeHost).findOne({ where: { id: spec.manager_agent_id } }) : null;
    const report = await this.reports.save(this.reports.create({
      topic_id: topic.id,
      account_id: topic.account_id,
      status: 'running',
      manager_instance_id: spec ? this.commands.resolveLiveManagerInstance(spec.manager_agent_id)?.instance_id ?? null : null,
      trigger_type: trigger,
      triggered_by: triggeredBy || 'system',
      title: '',
      agent_label: spec ? formatAgentDisplayName({ name: spec.label, manager_name: host?.name || '' }) : '',
      agent_runtime: spec ? { ...spec } : null,
      agent_id: spec ? runtimeIdentityKey(spec) : '',
      model: spec?.model || '',
      started_at: now,
      run_timeout_ms: topic.run_timeout_minutes == null ? this.runTimeoutMs : topic.run_timeout_minutes * 60_000,
    }));
    await this.topics.update({ id: topic.id }, { last_run_at: now, last_report_id: report.id, last_status: 'running' });
    return { report, spec, host };
  }

  private async prompt(topic: ReportTopic, report: Report, trigger: 'schedule' | 'manual', now: Date): Promise<string> {
    const previous = await this.reports.find({
      where: { topic_id: topic.id, status: 'succeeded', id: Not(report.id) },
      order: { finished_at: 'DESC' },
      take: 6,
    });
    const owner = isUuid(topic.owner_user_id) ? await this.ds.getRepository(User).findOne({ where: { id: topic.owner_user_id }, select: ['id', 'name'] }) : null;
    return buildReportPrompt({
      reportId: report.id,
      topicId: topic.id,
      topicName: topic.name,
      instructions: topic.instructions,
      trigger,
      localNow: formatLocal(now, topic.timezone),
      deadline: new Date(now.getTime() + (report.run_timeout_ms ?? this.runTimeoutMs)).toISOString(),
      timezone: topic.timezone,
      cadence: describeReportSchedule(scheduleOf(topic)),
      ownerName: owner?.name || '',
      previous: previous[0] ? { id: previous[0].id, title: previous[0].title, summary: previous[0].summary, body: previous[0].body, finished_at: previous[0].finished_at } : null,
      earlier: previous.slice(1).map(r => ({ title: r.title, finished_at: r.finished_at })),
    });
  }

  /** Match the run's own writer, room and account, even after a topic's agent has changed. */
  private async writerFailures(runs: Report[]): Promise<Map<string, string>> {
    const failures = new Map<string, string>();
    const rooms = new Map<string, Report>();
    for (const run of runs) if (run.room_id) rooms.set(run.room_id, run);
    if (!rooms.size) return failures;
    const notices = await this.ds.getRepository(ChatRoomMessage).find({
      where: { room_id: In([...rooms.keys()]), sender_type: 'agent', type: 'message', content: Like('⚠️ %') },
      select: ['room_id', 'account_id', 'sender_id', 'content'],
    });
    for (const notice of notices) {
      const run = rooms.get(notice.room_id);
      if (!run || run.account_id !== notice.account_id || run.agent_id !== notice.sender_id) continue;
      const exit = writerExit(notice.content);
      if (exit) failures.set(run.id, exitMessage(run, exit));
    }
    return failures;
  }

  private isExpired(report: Report, now: Date): boolean {
    const started = (report.started_at ?? report.created_at).getTime();
    return now.getTime() - started >= (report.run_timeout_ms ?? this.runTimeoutMs);
  }

  private timeoutMessage(report: Report): string {
    const ms = report.run_timeout_ms ?? this.runTimeoutMs;
    const [value, unit] = ms % 3_600_000 === 0 ? [ms / 3_600_000, 'hour']
      : ms % 60_000 === 0 ? [ms / 60_000, 'minute'] : [ms / 1000, 'second'];
    return `Timed out: the agent did not submit the report within ${value} ${unit}${value === 1 ? '' : 's'}.`;
  }

  /**
   * Close a running report exactly once (guarded on status = 'running'). Returns
   * the closed row, or null when it was already closed by someone else. The
   * winner updates the topic's latest outcome and notifies.
   */
  private async closeRun(
    reportId: string,
    status: 'succeeded' | 'failed' | 'cancelled',
    fields: { cancelled_by?: string; title?: string; summary?: string; body?: string; model?: string; error?: string },
  ): Promise<Report | null> {
    const finishedAt = new Date();
    const result = await this.reports.update(
      { id: reportId, status: 'running' },
      { status, finished_at: finishedAt, ...fields, ...(status === 'failed' ? { error: (fields.error || 'failed').slice(0, REASON_MAX) } : { error: null }) },
    );
    if (!result.affected) return null;
    const report = await this.reports.findOne({ where: { id: reportId } });
    if (!report) return null;
    await this.topics.update({ id: report.topic_id, last_report_id: report.id }, { last_status: status });
    await this.flush();
    const topic = await this.topics.findOne({ where: { id: report.topic_id } });
    if (topic && status === 'cancelled') await this.emitToReaders(topic, { action: 'report_finished', report_id: report.id });
    else if (topic) await this.notifyOutcome(topic, report);
    return report;
  }

  async stopReport(p: ReportPrincipal, topicId: string, reportId: string) {
    const { topic, access } = await this.requireTopic(p, topicId, 'edit');
    const run = isUuid(reportId) ? await this.reports.findOneBy({ id: reportId, topic_id: topic.id, account_id: topic.account_id }) : null;
    if (!run) throw new ReportError(404, 'report not found');
    // Win the same guarded transition as submit_report before signalling the process.
    const closed = await this.closeRun(run.id, 'cancelled', { cancelled_by: p.actorId });
    if (!closed) throw new ReportError(409, 'This report is no longer being written.');
    const spec = parseRuntimeSpec(closed.agent_runtime);
    const stopped = closed.room_id && spec
      ? await this.commands.stopChatSession(spec.manager_agent_id, {
          agent_id: closed.agent_id, room_id: closed.room_id,
        }, { accountId: closed.account_id, issuedBy: p.actorId, waitForAckMs: 5000 })
      : null;
    return { ...this.reportView(closed, access, false), stop_confirmed: !closed.room_id || !!stopped?.ok };
  }

  /** Host session-status event. Submissions, manual stops and duplicate end events all race on status=running. */
  async writerTurn(hostId: string, accountId: string, roomId: string, agentId: string, event: any) {
    if (!hostId || !accountId || typeof agentId !== 'string' || !agentId || !isUuid(event?.report_id) || !isUuid(roomId)) return null;
    const run = await this.reports.findOneBy({ id: event.report_id, room_id: roomId, account_id: accountId, agent_id: agentId });
    const spec = parseRuntimeSpec(run?.agent_runtime);
    if (!run || !spec || spec.manager_agent_id !== hostId) return null;
    if (run.status !== 'running' || event.status === 'started') return { status: run.status };
    const error = turnFailure(event.status, event.reset, run.agent_label, spec.cli);
    if (!error) return null;
    const closed = await this.closeRun(run.id, 'failed', { error });
    return { status: closed?.status ?? (await this.reports.findOneBy({ id: run.id }))?.status };
  }

  /** The writer agent hands the report back (MCP submit_report). */
  async submitReport(caller: McpAgentContext | undefined, reportId: string, input: { title?: unknown; summary?: unknown; body_markdown?: unknown; model?: unknown }) {
    const report = await this.requireWriter(caller, reportId);
    const body = typeof input.body_markdown === 'string' ? input.body_markdown.trim() : '';
    if (!body) throw new ReportError(400, 'body_markdown is required — the full report in Markdown');
    if (body.length > BODY_MAX) throw new ReportError(400, `body_markdown is too long (${body.length} characters, at most ${BODY_MAX})`);
    const topic = await this.topics.findOne({ where: { id: report.topic_id } });
    const title = text(input.title, TITLE_MAX) || `${topic?.name || 'Report'} — ${formatLocal(report.started_at ?? report.created_at, topic?.timezone || 'Asia/Seoul').slice(0, 10)}`;
    const closed = await this.closeRun(report.id, 'succeeded', {
      title,
      summary: text(input.summary, SUMMARY_MAX),
      body,
      model: text(input.model, 120) || report.model,
    });
    if (!closed) throw new ReportError(409, 'this report was already closed');
    return this.reportView(closed, 'owner', false);
  }

  /** The writer agent cannot produce the report (MCP fail_report). */
  async failReport(caller: McpAgentContext | undefined, reportId: string, reason: unknown) {
    const report = await this.requireWriter(caller, reportId);
    const why = text(reason, REASON_MAX);
    if (!why) throw new ReportError(400, 'reason is required');
    const closed = await this.closeRun(report.id, 'failed', { error: why });
    if (!closed) throw new ReportError(409, 'this report was already closed');
    return this.reportView(closed, 'owner', false);
  }

  /**
   * Only the agent the run was dispatched to may close it: a native agent session
   * (not an app connection) of the report's Account holding the run's runtime key —
   * the room participant id — like complete_marketing_cycle.
   */
  private async requireWriter(caller: McpAgentContext | undefined, reportId: string): Promise<Report> {
    if (!caller) throw new ReportError(401, 'this tool requires an authenticated MCP caller');
    const report = isUuid(reportId) ? await this.reports.findOne({ where: { id: reportId } }) : null;
    if (!report) throw new ReportError(404, 'report not found');
    const accountId = caller.source === 'oauth' ? null : await resolveCallerAccountId(this.ds, caller);
    if (accountId !== report.account_id || !callerHoldsId(caller, report.agent_id)) {
      throw new ReportError(403, 'only the agent that was asked to write this report can submit it');
    }
    if (report.status !== 'running') throw new ReportError(409, `this report is already ${report.status}`);
    return report;
  }

  // ─── Scheduler ───────────────────────────────────────────────────────────

  /**
   * One sweep: close timed-out runs, then start due topics. Public so tests and
   * operators can drive it. The cursor moves (guarded on its old value) before
   * the dispatch, so overlapping sweeps start a run once; a server that was down
   * runs a missed topic once and moves on — no catch-up storm.
   */
  async runOnce(now: Date = new Date()): Promise<{ started: string[]; timed_out: string[]; deferred: string[] }> {
    const out = { started: [] as string[], timed_out: [] as string[], deferred: [] as string[] };
    if (this.ticking) return out;
    this.ticking = true;
    try {
      if (await this.instanceQuiesce.isQuiesced()) return out;

      // Apply the batch limit after checking each deadline. Older long runs must not hide shorter ones.
      const running = await this.reports.find({
        where: { status: 'running' },
        select: ['id', 'started_at', 'created_at', 'run_timeout_ms', 'room_id', 'account_id', 'agent_id', 'agent_label'],
        order: { started_at: 'ASC' },
      });
      const failures = await this.writerFailures(running);
      let closed = 0;
      for (const report of running) {
        const failure = failures.get(report.id);
        if (!failure && !this.isExpired(report, now)) continue;
        if (!await this.closeRun(report.id, 'failed', { error: failure ?? this.timeoutMessage(report) })) continue;
        if (!failure) out.timed_out.push(report.id);
        if (++closed >= TICK_BATCH) break;
      }

      // An enabled topic without a cursor (legacy row, resumed while the cursor was cleared) gets one — without running.
      for (const topic of await this.topics.find({ where: { enabled: true, next_run_at: IsNull() }, take: TICK_BATCH })) {
        await this.topics.update({ id: topic.id }, { next_run_at: nextReportRun(scheduleOf(topic), now) });
      }

      const due = await this.topics.find({
        where: { enabled: true, next_run_at: LessThanOrEqual(now) },
        order: { next_run_at: 'ASC' },
        take: TICK_BATCH,
      });
      for (const topic of due) {
        try {
          const dueAt = topic.next_run_at!;
          const spec = parseRuntimeSpec(topic.agent_runtime);
          // A manager restart takes about a minute: wait a little for an offline host before failing the run.
          if (spec && !this.connectivity.isReachable(spec.manager_agent_id) && now.getTime() - new Date(dueAt).getTime() < this.offlineGraceMs) {
            out.deferred.push(topic.id);
            continue;
          }
          const moved = await this.topics.update(
            { id: topic.id, next_run_at: dueAt },
            { next_run_at: nextReportRun(scheduleOf(topic), now) },
          );
          if (!moved.affected) continue;
          if (spec && !this.connectivity.isReachable(spec.manager_agent_id)) {
            const report = await this.failedRun(topic, now, "The agent's Runtime Host was offline at the scheduled time. The next scheduled run will try again.");
            out.started.push(report.id);
            continue;
          }
          try {
            const report = await this.startRun(topic, 'schedule', 'system', now);
            out.started.push(report.id);
          } catch (e) {
            // The account's run budget is spent: the owner sees a failed report; the next occurrence tries again.
            if (!(e instanceof ReportError) || e.code !== 'run_budget_exceeded') throw e;
            const report = await this.failedRun(topic, now, `Skipped: ${e.message}`);
            out.started.push(report.id);
          }
        } catch (e: any) {
          // Still being written, …: this occurrence is skipped; the cursor already moved on.
          this.logService.warn('Reports', 'scheduled report skipped', { topic_id: topic.id, err: e?.message || String(e) });
        }
      }
      return out;
    } finally {
      this.ticking = false;
    }
  }

  /** A scheduled run that could not start: recorded as a failed report so the owner sees why. */
  private async failedRun(topic: ReportTopic, now: Date, reason: string): Promise<Report> {
    const { report } = await this.openRun(topic, 'schedule', 'system', now);
    return (await this.closeRun(report.id, 'failed', { error: reason })) ?? report;
  }

  // ─── Notifications and live updates ──────────────────────────────────────

  /** Owner users of the topic's Account, plus (optionally) the active users it is shared with. */
  private async readerIds(topic: ReportTopic, includeShared: boolean): Promise<string[]> {
    const owners = (await this.accountAccess.usersWithAccess(topic.account_id)).map(u => u.id);
    if (!includeShared) return owners;
    const shareRows = await this.shares.find({ where: { topic_id: topic.id }, select: ['id', 'user_id'] });
    const ids = shareRows.map(s => s.user_id).filter(isUuid);
    const active = ids.length ? await this.ds.getRepository(User).find({ where: { id: In(ids), status: 'active' }, select: ['id'] }) : [];
    return [...new Set([...owners, ...active.map(u => u.id)])];
  }

  /**
   * Live list/menu refresh for everyone who can read the topic. Per-user events
   * without account_id: a shared reader cannot access the owner's Account, and
   * the stream drops account-scoped events for accounts the subscriber lacks.
   */
  private async emitToReaders(topic: ReportTopic, event: { action: string; report_id?: string }) {
    try {
      this.emitTopicChange(topic, event.action, await this.readerIds(topic, true), event.report_id);
    } catch (e) {
      this.logService.warn('Reports', 'live update failed', { topic_id: topic.id, err: String(e) });
    }
  }

  private emitTopicChange(topic: Pick<ReportTopic, 'id' | 'name'>, action: string, userIds: string[], reportId?: string) {
    const timestamp = new Date().toISOString();
    for (const userId of new Set(userIds.filter(isUuid))) {
      activityEvents.emit('report_update', { user_id: userId, topic_id: topic.id, topic_name: topic.name, report_id: reportId || null, action, timestamp });
    }
  }

  /**
   * A finished run tells its readers: a new report goes to the owner and every
   * user it is shared with; a failure goes to the owner only (they fix the agent
   * or the host). In the app: toast / OS notification (the `report_update`
   * stream event). Outside: the user's notification channels (`notify_mention`,
   * like mission and marketing notices).
   */
  private async notifyOutcome(topic: ReportTopic, report: Report) {
    const succeeded = report.status === 'succeeded';
    let recipients: string[] = [];
    let readers: string[] = [];
    try {
      readers = await this.readerIds(topic, true);
      recipients = succeeded ? readers : await this.readerIds(topic, false);
    } catch (e) {
      this.logService.warn('Reports', 'could not resolve report readers', { topic_id: topic.id, err: String(e) });
      return;
    }
    // Shared readers of a failed run are not notified, but their open lists still refresh.
    const quiet = readers.filter(id => !recipients.includes(id));
    if (quiet.length) this.emitTopicChange(topic, 'report_finished', quiet, report.id);
    const path = reportTopicPath(topic.id, report.id);
    const title = succeeded ? `새 레포트 · ${topic.name}` : `레포트 실패 · ${topic.name}`;
    const body = succeeded
      ? [report.title, report.summary].filter(Boolean).join('\n').slice(0, 600)
      : (report.error || '').slice(0, 600);
    const action = succeeded ? 'report_succeeded' : 'report_failed';
    const timestamp = new Date().toISOString();
    for (const userId of recipients) {
      activityEvents.emit('report_update', {
        user_id: userId, topic_id: topic.id, topic_name: topic.name, report_id: report.id, action,
        report_title: report.title, title, body, notification_id: `${report.id}:${report.status}`, timestamp,
      });
    }
    if (!this.notifications) return;
    const base = publicBaseUrl();
    await Promise.all(recipients.map(async userId => {
      try {
        await withTimeout(this.notifications!.dispatchForUser(userId, 'notify_mention', { title, body, ...(base ? { url: `${base}${path}` } : {}) }), NOTIFY_TIMEOUT_MS);
      } catch (e) {
        this.logService.warn('Reports', 'report notification failed', { topic_id: topic.id, user_id: userId, err: String(e) });
      }
    }));
  }

  /** sql.js keeps the database in memory — write the file after a multi-row change (a no-op on Postgres). */
  private async flush() {
    await flushSqljs(this.ds).catch(() => undefined);
  }
}
