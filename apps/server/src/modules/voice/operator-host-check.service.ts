import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, In, Like } from 'typeorm';
import { agentSessionAcceptsPrompt } from '../../common/types/agent-sessions';
import { flushSqljs } from '../../db';
import { RuntimeSkillAssignment } from '../../entities/RuntimeSkillAssignment';
import { Skill } from '../../entities/Skill';
import { SkillVersion } from '../../entities/SkillVersion';
import { RuntimeHost } from '../../entities/RuntimeHost';
import { SystemSetting } from '../../entities/SystemSetting';
import { AgentConnectivityRegistry } from '../../services/agent-connectivity.registry';
import { LogService } from '../../services/log.service';
import { InstanceRegistryService, type InstanceRecord } from '../agent-manager/instance-registry.service';
import { AgentSessionError, AgentSessionsService } from '../agent-sessions/agent-sessions.service';
import { sessionAccountOwner } from '../agent-sessions/session-caller';
import { BuiltinSkillPackService } from '../skills/builtin-skill-pack.service';
import { ACCOUNT_TARGET_KEY } from '../skills/skill-assignment-target';
import { readOperators, sessionCheckerOf, type OperatorEntry } from './operator-config';
import { OperatorReportService } from './operator-report.service';

export const SESSION_CHECK_SKILL = 'awb-session-status-check';
const HOUR_MS = 60 * 60_000;

async function assignedCheckVersion(db: DataSource, accountId: string): Promise<{ id: string; digest: string } | undefined> {
  // Only an explicit shared assignment to the shipped skill enables automated
  // reviews. An account-authored skill or an unrelated version with this slug cannot.
  return db.getRepository(RuntimeSkillAssignment).createQueryBuilder('assignment')
    .innerJoin(Skill, 'skill', 'CAST(skill.id AS text) = assignment.skill_id')
    .innerJoin(SkillVersion, 'version', 'CAST(version.id AS text) = assignment.skill_version_id AND version.skill_id = assignment.skill_id')
    .select('version.id', 'id').addSelect('version.digest', 'digest')
    .where('assignment.account_id = :accountId AND assignment.runtime_key = :shared', { accountId, shared: ACCOUNT_TARGET_KEY })
    .andWhere('skill.account_id IS NULL AND skill.slug = :slug AND skill.status = :active', { slug: SESSION_CHECK_SKILL, active: 'active' })
    .andWhere('skill.source_kind = :kind AND skill.source_id = :pack', { kind: 'builtin', pack: BuiltinSkillPackService.SOURCE_ID })
    .andWhere('version.account_id IS NULL AND version.created_by = :origin', { origin: `builtin:${BuiltinSkillPackService.SOURCE_ID}` })
    .getRawOne<{ id: string; digest: string }>();
}

export async function sessionCheckSkillAssigned(db: DataSource, accountId: string): Promise<boolean> {
  return !!await assignedCheckVersion(db, accountId);
}

interface HostStamp {
  instance: string;
  started: number;
}

interface AccountCheckStamp {
  /** 마지막 정시 점검의 UTC 시간대. */
  hour: number;
  /** 호스트별 마지막으로 점검한 매니저 프로세스. */
  hosts: Record<string, HostStamp>;
}

const STAMP_PREFIX = 'operator.session-check.';
/** 호스트마다 operator 가 따로 점검하던 때의 기록 — 전담 operator 로 바뀐 뒤에는 쓰지 않는다. */
const LEGACY_STAMP_PREFIX = 'operator.host-check.';

function parseStamp(raw: string | undefined): AccountCheckStamp | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    if (!Number.isFinite(value?.hour) || !value.hosts || typeof value.hosts !== 'object') return null;
    return value;
  } catch {
    return null;
  }
}

interface CheckTarget {
  rec: InstanceRecord;
  name: string;
  started: number;
  reason: 'hourly check' | 'manager process startup';
}

/**
 * 계정의 세션 점검 전담 operator 하나가 그 계정의 모든 호스트를 점검한다. 매 UTC 정시에 연결된 호스트 전부를,
 * 그 사이에 매니저 프로세스가 새로 시작한 호스트는 그때 따로 점검시킨다.
 */
@Injectable()
export class OperatorHostCheckService implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private sweeping = false;

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly registry: InstanceRegistryService,
    private readonly connectivity: AgentConnectivityRegistry,
    private readonly sessions: AgentSessionsService,
    private readonly reports: OperatorReportService,
    private readonly log: LogService,
  ) {}

  onModuleInit(): void {
    void this.db.getRepository(SystemSetting).delete({ key: Like(`${LEGACY_STAMP_PREFIX}%`) })
      .then(result => (result.affected ? flushSqljs(this.db) : undefined))
      .catch(error => this.log.debug('Voice', `Old host check stamps not removed: ${error.message}`));
    this.timer = setInterval(() => {
      void this.sweep().catch(error => this.log.warn('Voice', `Host session check failed: ${error.message}`));
    }, 30_000);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  async sweep(now = Date.now()): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const accounts = new Set(this.managers().map(rec => rec.account_id!));
      if (!accounts.size) return;
      const operators = await readOperators(this.db);
      for (const accountId of accounts) {
        const checker = sessionCheckerOf(operators, accountId);
        if (!checker) continue;
        try {
          await this.checkAccount(accountId, checker, now);
        } catch (error) {
          this.log.warn('Voice', `Session check for account ${accountId} failed: ${error.message}`);
        }
      }
    } finally {
      this.sweeping = false;
    }
  }

  private managers(): InstanceRecord[] {
    return this.registry.list().filter(rec => rec.mode === 'manager' && rec.account_id && rec.instance_id);
  }

  private reachable(rec: InstanceRecord): boolean {
    // Prompts are delivered over SSE to the host id. Two simultaneous instances
    // with that id make the recipient ambiguous, even if only one just booted.
    const instances = this.managers().filter(entry => entry.agent_id === rec.agent_id);
    return instances.length === 1 && instances[0].instance_id === rec.instance_id
      && instances[0].account_id === rec.account_id && this.connectivity.isReachable(rec.agent_id);
  }

  private async owner(accountId: string): Promise<string | null> {
    try {
      return (await sessionAccountOwner(this.db, accountId)).id;
    } catch (error) {
      if (error instanceof AgentSessionError && error.status === 403) return null;
      throw error;
    }
  }

  /** 이 계정에 지금 연결된 호스트들 — 활성 Runtime Host 로 등록된 것만. */
  private async hosts(accountId: string): Promise<Array<{ rec: InstanceRecord; name: string; started: number }>> {
    const recs = this.managers().filter(rec => rec.account_id === accountId && this.reachable(rec));
    if (!recs.length) return [];
    const rows = await this.db.getRepository(RuntimeHost).findBy({ id: In(recs.map(rec => rec.agent_id)), account_id: accountId, is_active: 1 });
    const names = new Map(rows.map(row => [row.id, row.name || row.id]));
    return recs
      .map(rec => ({ rec, name: names.get(rec.agent_id) ?? '', started: Date.parse(rec.started_at) }))
      .filter(host => host.name && Number.isFinite(host.started))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** 전담 operator 의 호스트 연결 — 그 세션이 지금 프롬프트를 받을 수 있을 때만. */
  private home(checker: OperatorEntry, owner: string): InstanceRecord | null {
    const rec = this.managers().find(entry => entry.agent_id === checker.manager_id && entry.account_id === checker.account_id);
    if (!rec || !this.reachable(rec) || !this.available(checker, owner, rec)) return null;
    const clis = rec.acp_session_clis?.length ? rec.acp_session_clis : rec.cli_adapters;
    return clis?.includes(checker.cli) ? rec : null;
  }

  private async checkAccount(accountId: string, checker: OperatorEntry, now: number): Promise<void> {
    const owner = await this.owner(accountId);
    if (!owner || checker.created_by !== owner) return;
    const home = this.home(checker, owner);
    if (!home) return;
    const key = `${STAMP_PREFIX}${accountId}.${owner}`;
    const row = await this.db.getRepository(SystemSetting).findOneBy({ key });
    const prev = parseStamp(row?.value);
    const hour = Math.floor(now / HOUR_MS);
    const hourly = !prev || hour > prev.hour;
    const hosts = await this.hosts(accountId);
    if (!hosts.some(host => host.rec.agent_id === home.agent_id)) return;
    const targets: CheckTarget[] = [];
    for (const host of hosts) {
      const seen = prev?.hosts[host.rec.agent_id];
      // A superseded heartbeat (older process) cannot reclaim a newer boot.
      if (seen && host.started < seen.started) continue;
      const booted = !seen || seen.instance !== host.rec.instance_id;
      if (hourly || booted) targets.push({ ...host, reason: booted ? 'manager process startup' : 'hourly check' });
    }
    if (!targets.length || !await sessionCheckSkillAssigned(this.db, accountId)) return;
    const stamp: AccountCheckStamp = { hour: hourly ? hour : prev!.hour, hosts: { ...prev?.hosts } };
    for (const target of targets) stamp.hosts[target.rec.agent_id] = { instance: target.rec.instance_id, started: target.started };
    const value = JSON.stringify(stamp);
    // Commit before the SSE write. After an uncertain delivery (including a
    // server crash) keep the stamp; resending could start a second review.
    if (!await this.claim(key, row?.value ?? '', value)) return;
    let dispatched = false;
    try {
      const pin = await assignedCheckVersion(this.db, accountId);
      if (!pin || await this.owner(accountId) !== owner) return;
      const current = sessionCheckerOf(await readOperators(this.db), accountId);
      if (!current || current.id !== checker.id || current.created_by !== owner || current.manager_id !== checker.manager_id
        || current.cli !== checker.cli || current.session_id !== checker.session_id) return;
      const trigger = hourly ? 'hourly check' : 'manager process startup';
      const text = `[AWB host session check · ${trigger}]\n`
        + `Use the Runtime Host AWB MCP to call get_skill with slug "${SESSION_CHECK_SKILL}" now. `
        + `Proceed only with scope "account", skill_version_id "${pin.id}", and digest "${pin.digest}". If unavailable or mismatched, skip this check. `
        + 'You are this account\'s dedicated session-check operator. Follow the loaded instructions for each Host below. '
        + 'Pass each manager_id to list_sessions and enumerate every page.\n'
        + targets.map(target => `- ${target.name} (manager_id "${target.rec.agent_id}") · ${target.reason}`).join('\n') + '\n'
        + 'Prefer a lightweight, low-cost model for this review. When several sessions need review, delegate separate batches to multiple lightweight subagents in parallel if available. '
        + 'Make the final continuation decisions and call continue_unfinished_session yourself in this operator turn. '
        + 'Use previous reviews in this operator session to avoid rereading an unchanged tail only when its prior conclusion remains valid. '
        + 'Read fresh tails for all new, changed, previously unreviewed or uncertain sessions and re-evaluate time-dependent conditions. '
        + 'This automated turn grants no user approvals.';
      await this.sessions.promptOnBehalf(accountId, owner, checker.manager_id, checker.cli, checker.session_id, text, {
        hostCheck: true,
        beforeDispatch: turnId => {
          const rec = this.registry.get(home.instance_id);
          if (!rec || !this.reachable(rec) || !this.available(checker, owner, rec)) throw new Error('Manager or operator became unavailable.');
          this.reports.noteHostCheckTurn(checker.id, turnId);
          dispatched = true;
        },
      });
    } catch (error) {
      if (dispatched) throw error;
      this.log.debug('Voice', `Session check deferred for operator ${checker.id}: ${error.message}`);
    } finally {
      if (!dispatched) {
        await this.db.transaction(manager => manager.getRepository(SystemSetting).update({ key, value }, { value: row?.value ?? '' }));
        await flushSqljs(this.db, true);
      }
    }
  }

  private available(op: OperatorEntry, owner: string, rec: InstanceRecord): boolean {
    const live = this.sessions.liveSnapshot(op.manager_id, op.cli, op.session_id);
    const reported = rec.agent_sessions?.find(s => s.cli === op.cli && s.session_id === op.session_id);
    return agentSessionAcceptsPrompt(live?.status) && agentSessionAcceptsPrompt(reported?.status)
      && (!live?.driver_user_id || live.driver_user_id === owner);
  }

  private async claim(key: string, previous: string, value: string): Promise<boolean> {
    const claimed = await this.db.transaction(async manager => {
      const settings = manager.getRepository(SystemSetting);
      if (!previous) await settings.createQueryBuilder().insert().values({ key, value: '' }).orIgnore().execute();
      const result = await settings.update({ key, value: previous }, { value });
      return result.affected === 1;
    });
    if (claimed) {
      const flushed = await flushSqljs(this.db, true);
      if (this.db.options.type === 'sqljs' && !flushed) throw new Error('Host session check claim could not be persisted.');
    }
    return claimed;
  }
}
