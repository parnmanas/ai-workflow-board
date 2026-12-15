import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, In, IsNull, Not } from 'typeorm';
import { z } from 'zod';
import { DONE_STATUS } from '../../common/ticket-status';
import { flushSqljs } from '../../db';
import { AgentSessionExecution } from '../../entities/AgentSessionExecution';
import { AgentSessionPromptProposal } from '../../entities/AgentSessionPromptProposal';
import { BusinessTaskRun } from '../../entities/BusinessTaskRun';
import { OrchestrationMission } from '../../entities/OrchestrationMission';
import { OrchestrationStep } from '../../entities/OrchestrationStep';
import { Report } from '../../entities/Report';
import { RuntimeHost } from '../../entities/RuntimeHost';
import { SessionRetention } from '../../entities/SessionRetention';
import { Subagent } from '../../entities/Subagent';
import { SystemSetting } from '../../entities/SystemSetting';
import { Ticket } from '../../entities/Ticket';
import { activityEvents } from '../../services/activity.service';
import { LogService } from '../../services/log.service';
import type { InstanceRecord } from '../agent-manager/instance-registry.service';
import { LEGACY_OPERATOR_SETTING_KEY, OPERATORS_SETTING_KEY } from '../voice/operator-config';
import { sessionAccountOwner } from './session-caller';
import { AgentSessionError, AgentSessionsService } from './agent-sessions.service';

export const cleanupPolicy = z.object({
  enabled: z.boolean(), days: z.number().int().min(1).max(365), trash_days: z.number().int().min(0).max(365),
}).strict();
const defaults = { enabled: true, days: 10, trash_days: 7 };
const host = z.string().uuid();
const pin = { manager_id: host, cli: z.enum(['codex','claude','opencode','hermes']), session_id: z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/) };
const input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('get'), manager_id: host.optional() }).strict(),
  z.object({ action: z.literal('set'), manager_id: host.optional(), policy: cleanupPolicy.nullable() }).strict(),
  z.object({ action: z.literal('pin'), ...pin, pinned: z.boolean().optional() }).strict(),
  z.object({ action: z.literal('preview'), manager_id: host }).strict(),
  z.object({ action: z.literal('run'), manager_id: host, candidates: z.array(z.string().max(220)).optional() }).strict(),
  z.object({ action: z.literal('trash'), manager_id: host }).strict(),
  z.object({ action: z.literal('restore'), manager_id: host, trash_id: z.string().uuid() }).strict(),
]);

type Guard = { cli: string; session_id: string; reason: 'running' | 'operator' | 'pending' | 'pinned' | 'work' | 'owner' };
export type CleanupCommand = z.infer<typeof cleanupPolicy> & {
  action: 'preview' | 'run' | 'scheduled' | 'trash' | 'restore'; issued_at: number;
  protected: Guard[]; trash_id?: string; candidates?: string[];
};

// Never interpret missing or malformed protection data as an empty list.
export async function sessionGuards(ds: DataSource, account_id: string, manager_id: string): Promise<Guard[]> {
  const refs: Guard[] = [];
  const guard = (cli: string, id: string | null, reason: Guard['reason']) => {
    if (id) refs.push({ cli, session_id: id, reason });
  };
  const opRepo = ds.getRepository(SystemSetting);
  const saved = await opRepo.findOneBy({ key: OPERATORS_SETTING_KEY });
  const legacy = saved ? null : await opRepo.findOneBy({ key: LEGACY_OPERATOR_SETTING_KEY });
  const operators = saved ? JSON.parse(saved.value) : legacy?.value ? [JSON.parse(legacy.value)] : [];
  if (!Array.isArray(operators)) throw new Error('Invalid operator registry');
  for (const op of operators) {
    if (!op?.manager_id || !op.cli || !op.session_id) throw new Error('Invalid operator registration');
    if (op.manager_id === manager_id) guard(op.cli, op.session_id, 'operator');
  }
  for (const r of await ds.getRepository(SessionRetention).findBy({ account_id, manager_id })) {
    if (r.cli) guard(r.cli, r.session_id, 'pinned');
  }
  for (const r of await ds.getRepository(AgentSessionPromptProposal).find({
    where: { manager_id, status: In(['pending', 'queued']) }, select: ['cli','session_id'],
  })) guard(r.cli, r.session_id, 'pending');
  for (const r of await ds.getRepository(BusinessTaskRun).find({
    where: { session_manager_id: manager_id, status: In(['running','queued','needs_input']) }, select: ['session_cli','session_id'],
  })) guard(r.session_cli, r.session_id, 'work');

  // Ticket and chat runners have distinct homes. Also protect their native
  // keys if a CLI stores its history in the operator's shared data directory.
  const tickets = await ds.getRepository(Ticket).find({
    where: { account_id, status: Not(DONE_STATUS) }, select: ['id', 'assignee_key', 'source_chat_room_id'],
  });
  const open = new Set(tickets.map(t => t.id));
  for (const t of tickets) {
    guard('*', t.id, 'work');
    guard('*', t.source_chat_room_id, 'work');
    guard('*', t.id + ':assignee:' + (t.assignee_key || '_'), 'work');
  }
  for (const s of await ds.getRepository(Subagent).find({
    where: [{ account_id, ended_at: IsNull() }, { account_id, ticket_id: Not(IsNull()) }],
    select: ['session_key', 'ended_at', 'ticket_id'],
  })) if (!s.ended_at || (s.ticket_id && open.has(s.ticket_id))) guard('*', s.session_key, 'work');
  const room = (roomId: string | null, agentId: string | null) => {
    guard('*', roomId, 'work');
    if (roomId) guard('*', roomId + '|' + (agentId || '_'), 'work');
  };
  const missions = await ds.getRepository(OrchestrationMission).find({
    where: { account_id, status: Not(In(['completed','failed','cancelled'])) }, select: ['id','room_id','orchestrator_agent_id'],
  });
  for (const m of missions) room(m.room_id, m.orchestrator_agent_id);
  if (missions.length) for (const r of await ds.getRepository(OrchestrationStep).find({
    where: { account_id, mission_id: In(missions.map(m => m.id)) }, select: ['room_id','assignee_agent_id'],
  })) room(r.room_id, r.assignee_agent_id);
  for (const r of await ds.getRepository(Report).find({
    where: { account_id, status: 'running' }, select: ['room_id','agent_id'],
  })) room(r.room_id, r.agent_id);
  for (const r of await ds.getRepository(AgentSessionExecution).find({
    where: { manager_id, account_id: Not(account_id) }, select: ['cli', 'session_id'],
  })) guard(r.cli, r.session_id, 'owner');
  return refs;
}

@Injectable()
export class SessionCleanupService implements OnModuleInit, OnModuleDestroy {
  constructor(@InjectDataSource() private ds: DataSource, private sessions: AgentSessionsService, private log: LogService) {}

  private due = new Map<string, number>();
  private running = new Set<string>();
  private heartbeat = ({ instance, action }: { instance: InstanceRecord; action: string }) => {
    if (action === 'removed') { if (instance) this.due.delete(instance.instance_id); return; }
    if (instance?.mode !== 'manager' || !instance.account_id || !instance.manager_capabilities?.includes('session_cleanup')) return;
    const key = instance.instance_id;
    if ((this.due.get(key) || 0) > Date.now()) return;
    this.due.set(key, Date.now() + 300_000);
    void this.scheduled(instance.account_id, instance.agent_id).then(delay => {
      this.due.set(key, Date.now() + delay);
    }).catch(e => this.log.warn('SessionCleanup', 'Host ' + instance.agent_id + ' skipped (' + (e.code || 'unavailable') + ')'));
  };

  onModuleInit() { activityEvents.on('agent_instance_update', this.heartbeat); }
  onModuleDestroy() { activityEvents.off('agent_instance_update', this.heartbeat); }

  private async scheduled(accountId: string, managerId: string) {
    const owner = await sessionAccountOwner(this.ds, accountId);
    const result = await this.execute(accountId, owner.id, { action: 'run', manager_id: managerId }, true);
    const at = Date.parse(result?.last?.at || result?.at);
    return Number.isFinite(at) ? Math.max(60_000, at + 86_400_000 - Date.now()) : 300_000;
  }

  private async save(row: Partial<SessionRetention> & { id: string; account_id: string }, remove = false) {
    await this.ds.transaction(async manager => {
      if (remove) await manager.delete(SessionRetention, { id: row.id });
      else await manager.getRepository(SessionRetention).upsert(row, ['id']);
    });
    await flushSqljs(this.ds);
  }

  async execute(account_id: string, userId: string, raw: unknown, scheduled = false): Promise<Record<string, any>> {
    const { data: req } = input.safeParse(raw);
    if (!req) throw new AgentSessionError(400, 'invalid_cleanup_request');
    await sessionAccountOwner(this.ds, account_id, userId);
    const manager_id = req.manager_id || '';
    const target = manager_id ? await this.ds.getRepository(RuntimeHost).findOneBy({ id: manager_id, account_id, is_active: 1 }) : null;
    if (manager_id && !target) throw new AgentSessionError(403, 'account_access_denied');
    const repo = this.ds.getRepository(SessionRetention);
    const id = account_id + '/' + manager_id;
    const base = { id, account_id, manager_id };
    if (req.action === 'pin') {
      const { cli, session_id } = req;
      const execution = await this.ds.getRepository(AgentSessionExecution).findOneBy({ manager_id, cli, session_id });
      if (execution && execution.account_id !== account_id) throw new AgentSessionError(403, 'account_access_denied');
      const row = { ...base, id: id + '/' + cli + '/' + session_id, cli, session_id };
      if (req.pinned !== undefined) {
        if (this.running.has(id)) throw new AgentSessionError(409, 'cleanup_in_progress');
        await this.save(row, !req.pinned);
      }
      return { pinned: !!(await repo.findOneBy(row)) };
    }
    if (req.action === 'set') {
      if (!manager_id && !req.policy) throw new AgentSessionError(400, 'account_policy_required');
      if (this.running.has(id) || (!manager_id && [...this.running].some(k => k.startsWith(account_id + '/')))) throw new AgentSessionError(409, 'cleanup_in_progress');
      await this.save({ ...base, policy: req.policy });
      this.due.clear();
    }
    const account = await repo.findOneBy({ id: account_id + '/' });
    const local = manager_id ? await repo.findOneBy({ id }) : null;
    const policy = cleanupPolicy.parse(local?.policy ?? account?.policy ?? defaults);
    if (req.action === 'get' || req.action === 'set') {
      const hosts = await this.ds.getRepository(RuntimeHost).find({ where: { account_id, is_active: 1 }, select: ['id','name'], order: { name: 'ASC' } });
      return { account: account?.policy ?? defaults, override: local?.policy ?? null, effective: policy, hosts, first_preview: local?.first_preview };
    }
    if (scheduled && !policy.enabled) return {};
    if (this.running.has(id)) throw new AgentSessionError(409, 'cleanup_in_progress');
    this.running.add(id);
    try {
      const call = async (action: CleanupCommand['action'], candidates?: string[]) => {
        const protectedRefs = await sessionGuards(this.ds, account_id, manager_id);
        return this.sessions.sessionCleanup(account_id, userId, manager_id, {
          ...policy, action, protected: protectedRefs, issued_at: Date.now(), candidates,
          ...(req.action === 'restore' ? { trash_id: req.trash_id } : {}),
        });
      };
      let candidates = req.action === 'run' ? req.candidates : undefined;
      if (req.action === 'run' && !local?.first_preview) {
        // A fresh host must complete a read-only pass first. Save only counts,
        // never titles. A later pass may only narrow that first set.
        const { items, at, count, size_bytes, skipped } = await call('preview');
        if (!Array.isArray(items) || items.length !== count) throw new AgentSessionError(409, 'cleanup_preview_failed');
        const allowed = candidates && new Set(candidates);
        candidates = items.map(r => r.cli + ':' + r.session_id).filter(key => !allowed || allowed.has(key));
        await this.save({ ...base, first_preview: { at, count, size_bytes, skipped } });
      }
      const result = await call(scheduled ? 'scheduled' : req.action, candidates);
      return { ...result, manager_id, host: target!.name };
    } finally { this.running.delete(id); }
  }
}
