import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { agentSessionAcceptsPrompt, HOST_CHECK_TURN_PREFIX } from '../../common/types/agent-sessions';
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
import { readOperators, type OperatorEntry } from './operator-config';
import { routeOperators } from './operator-report';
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

interface HostCheckStamp {
  instance: string;
  started: number;
  hour: number;
}

/** One dispatch per host and UTC hour, plus one when the manager process changes. */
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
      const instances = this.registry.list().filter(rec => rec.mode === 'manager' && rec.account_id && rec.instance_id);
      if (!instances.length) return;
      const operators = await readOperators(this.db);
      for (const instance of instances) {
        const local = operators.filter(op => op.manager_id === instance.agent_id && op.account_id === instance.account_id);
        if (!local.length || !this.reachable(instance)) continue;
        try {
          await this.checkHost(instance, local, now);
        } catch (error) {
          this.log.warn('Voice', `Session check for host ${instance.agent_id} failed: ${error.message}`);
        }
      }
    } finally {
      this.sweeping = false;
    }
  }

  private reachable(rec: InstanceRecord): boolean {
    // Prompts are delivered over SSE to the host id. Two simultaneous instances
    // with that id make the recipient ambiguous, even if only one just booted.
    const instances = this.registry.list().filter(entry => entry.mode === 'manager' && entry.agent_id === rec.agent_id);
    return instances.length === 1 && instances[0].instance_id === rec.instance_id
      && instances[0].account_id === rec.account_id && this.connectivity.isReachable(rec.agent_id);
  }

  private async owner(rec: InstanceRecord): Promise<string | null> {
    const host = await this.db.getRepository(RuntimeHost).findOneBy({ id: rec.agent_id, account_id: rec.account_id!, is_active: 1 });
    if (!host) return null;
    try {
      return (await sessionAccountOwner(this.db, host.account_id!)).id;
    } catch (error) {
      if (error instanceof AgentSessionError && error.status === 403) return null;
      throw error;
    }
  }

  private async checkHost(rec: InstanceRecord, local: OperatorEntry[], now: number): Promise<void> {
    const owner = await this.owner(rec);
    const accountId = rec.account_id!;
    if (!owner || !local.some(op => op.created_by === owner)) return;
    const key = `operator.host-check.${accountId}.${owner}.${rec.agent_id}`;
    const row = await this.db.getRepository(SystemSetting).findOneBy({ key });
    const prev: HostCheckStamp | null = row?.value ? JSON.parse(row.value) : null;
    const started = Date.parse(rec.started_at);
    if (!Number.isFinite(started)) return;
    const boot = prev?.instance !== rec.instance_id;
    const hour = Math.floor(now / HOUR_MS);
    if (prev && (boot ? started < prev.started : hour <= prev.hour)) return;
    if (!this.candidates(rec, owner, local).length || !await sessionCheckSkillAssigned(this.db, accountId)) return;
    const value = JSON.stringify({ instance: rec.instance_id, started, hour: Math.max(hour, prev?.hour ?? hour) });
    // Commit before the SSE write. After an uncertain delivery (including a
    // server crash) keep the stamp; resending could start a second review.
    if (!await this.claim(key, row?.value ?? '', value)) return;
    let dispatched = false;
    try {
      const pin = await assignedCheckVersion(this.db, accountId);
      if (!pin || await this.owner(rec) !== owner) return;
      const eligible = this.candidates(rec, owner, await readOperators(this.db));
      const trigger = boot ? 'manager process startup' : 'hourly check';
      const text = `[AWB host session check · ${trigger}]\n`
        + `Use the Runtime Host AWB MCP to call get_skill with slug "${SESSION_CHECK_SKILL}" now. `
        + `Proceed only with scope "account", skill_version_id "${pin.id}", and digest "${pin.digest}". If unavailable or mismatched, skip this check. `
        + `Follow the loaded instructions on this Host only. Pass manager_id "${rec.agent_id}" to list_sessions. Enumerate every page. `
        + 'Prefer a lightweight, low-cost model for this review. When several sessions need review, delegate separate batches to multiple lightweight subagents in parallel if available. '
        + 'Make the final continuation decisions and call continue_unfinished_session yourself in this operator turn. '
        + 'Use previous reviews in this operator session to avoid rereading an unchanged tail only when its prior conclusion remains valid. '
        + 'Read fresh tails for all new, changed, previously unreviewed or uncertain sessions and re-evaluate time-dependent conditions. '
        + 'This automated turn grants no user approvals.';
      for (const op of eligible) {
        try {
          await this.sessions.promptOnBehalf(accountId, owner, rec.agent_id, op.cli, op.session_id, text, {
            hostCheck: true,
            beforeDispatch: turnId => {
              const current = this.registry.get(rec.instance_id);
              if (!current || !this.reachable(rec) || !this.available(op, owner, current)) throw new Error('Manager or operator became unavailable.');
              this.reports.noteHostCheckTurn(op.id, turnId);
              dispatched = true;
            },
          });
          return;
        } catch (error) {
          if (dispatched) throw error;
          this.log.debug('Voice', `Host session check deferred for operator ${op.id}: ${error.message}`);
        }
      }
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

  private candidates(rec: InstanceRecord, owner: string, operators: OperatorEntry[]): OperatorEntry[] {
    const local = operators.filter(op => op.manager_id === rec.agent_id && op.account_id === rec.account_id && op.created_by === owner);
    if (rec.agent_sessions?.some(s => !agentSessionAcceptsPrompt(s.status) && s.turn_id?.startsWith(HOST_CHECK_TURN_PREFIX))
      || local.some(op => !this.available(op, owner, rec)
        && this.sessions.currentTurnId(rec.agent_id, op.cli, op.session_id)?.startsWith(HOST_CHECK_TURN_PREFIX))) return [];
    const clis = rec.acp_session_clis?.length ? rec.acp_session_clis : rec.cli_adapters;
    return routeOperators(local, rec.agent_id).filter(op => clis?.includes(op.cli) && this.available(op, owner, rec));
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
