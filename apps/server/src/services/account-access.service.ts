import { Injectable, ForbiddenException, BadRequestException, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, In } from 'typeorm';
import { Account } from '../entities/Account';
import { RuntimeHost } from '../entities/RuntimeHost';
import { User } from '../entities/User';
import { ensurePersonalAccount } from '../common/personal-account';
import { SESSION_WORKSPACE_FILES_ROUTE } from '../common/types/agent-sessions';

/** Login identity -> owned accounts. Administrative permissions do not widen ownership. */
@Injectable()
export class AccountAccessService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
  ) {}

  async accessibleIds(user: { id: string; role: string }): Promise<string[]> {
    const active = user?.id && await this.dataSource.getRepository(User).findOneBy({ id: user.id, status: 'active' });
    if (!active) return [];
    const personal = await ensurePersonalAccount(this.dataSource.manager, active);
    const owned = await this.dataSource.getRepository(Account).find({
      where: { owner_user_id: active.id }, select: ['id'], order: { created_at: 'ASC', id: 'ASC' },
    });
    return [personal.id, ...owned.map(a => a.id).filter(id => id !== personal.id)];
  }

  /**
   * Inverse of `accessibleIds`: the active login users who can see this account's work. Today
   * that is its owner. Organization membership must widen both directions here together, so
   * anything that notifies "the people of an account" follows the same rule as access.
   */
  async usersWithAccess(accountId: string): Promise<User[]> {
    const account = accountId
      ? await this.dataSource.getRepository(Account).findOne({ where: { id: accountId }, select: ['id', 'owner_user_id'] })
      : null;
    if (!account?.owner_user_id) return [];
    const owner = await this.dataSource.getRepository(User).findOneBy({ id: account.owner_user_id, status: 'active' });
    return owner ? [owner] : [];
  }

  async bindRequest(req: any): Promise<void> {
    if (req.accountAccessBound) return;
    const ids = await this.accessibleIds(req.currentUser);
    req.accessibleAccountIds = ids;
    const path = String(req.path || req.url || '').split('?')[0];
    const owners: Record<string, string> = {
      accounts: 'Account', tickets: 'Ticket', projects: 'Project', 'chat-rooms': 'ChatRoom',
      actions: 'Action', credentials: 'Credential', resources: 'Resource',
      functions: 'WorkflowFunction', skills: 'Skill',
      keys: 'ApiKey', 'api-keys': 'ApiKey', channels: 'Channel',
      'qa-scenarios': 'QaScenario', 'qa-schedules': 'QaSchedule',
      'security-profiles': 'SecurityProfile', 'security-schedules': 'SecuritySchedule',
      'automation-schedules': 'AutomationSchedule', 'session-mcp-servers': 'AccountMcpServer',
    };
    let entity: string | undefined;
    let resourceId: string | undefined;
    const nested = path.match(/\/api\/(qa|security|actions|functions)\/(scenarios|profiles|schedules|runs|batches)\/([^/]+)/);
    const orchestration = path.match(/\/orchestration\/(missions|teams|steps|approvals)\/([^/]+)/);
    const marketing = path.match(/\/api\/marketing\/([a-z-]+)\/([^/]+)/);
    const business = path.match(/\/api\/business\/companies\/([^/]+)/);
    // docs/inventory.md — 상세 · 쓰기 경로는 저장된 소유 계정으로 해석한다.
    const inventory = path.match(/\/api\/inventory\/(items|locations|units|reservations)\/([^/]+)/);
    // docs/auto-runs.md — 에이전트 · 실행 · 프로젝트는 저장된 소유 계정으로 해석한다.
    const autoRuns = path.match(/\/api\/auto-runs\/(agents|runs|projects)\/([^/]+)/);
    // docs/wellness.md — 연결 · 운동 상세는 저장된 소유 계정으로 해석한다.
    const wellness = path.match(/\/api\/wellness\/(connections|workouts)\/([^/]+)/);
    if (inventory) {
      entity = ({ items: 'InventoryItem', locations: 'InventoryLocation', units: 'InventoryUnit', reservations: 'InventoryReservation' } as Record<string, string>)[inventory[1]];
      resourceId = inventory[2];
    } else if (autoRuns) {
      entity = ({ agents: 'AutoAgent', runs: 'AutoRun', projects: 'Project' } as Record<string, string>)[autoRuns[1]];
      resourceId = autoRuns[2];
    } else if (wellness) {
      entity = wellness[1] === 'connections' ? 'WellnessConnection' : 'WellnessWorkout';
      resourceId = wellness[2];
    } else if (business) {
      entity = 'BusinessCompany';
      resourceId = business[1];
    } else if (marketing) {
      // docs/marketing.md — 캠페인과 그 하위 객체는 각자 account_id 를 들고 있다.
      entity = ({
        campaigns: 'MarketingCampaign', channels: 'MarketingChannel', posts: 'MarketingPost',
        allocations: 'MarketingBudgetAllocation', 'spend-requests': 'MarketingSpendRequest',
        contacts: 'MarketingContact', brands: 'MarketingBrand', feedback: 'MarketingFeedback', cycles: 'MarketingCycle',
        links: 'MarketingLink', 'list-holds': 'MarketingListHold',
      } as Record<string, string>)[marketing[1]];
      resourceId = marketing[2];
    } else if (orchestration) {
      entity = {
        missions: 'OrchestrationMission', teams: 'OrchestrationTeam', steps: 'OrchestrationStep', approvals: 'OrchestrationApproval',
      }[orchestration[1]];
      resourceId = orchestration[2];
    } else if (nested) {
      entity = ({ qa: { scenarios: 'QaScenario', schedules: 'QaSchedule', runs: 'QaRun', batches: 'QaRunBatch' },
        security: { profiles: 'SecurityProfile', schedules: 'SecuritySchedule', runs: 'SecurityRun', batches: 'SecurityRunBatch' },
        actions: { runs: 'ActionRun' }, functions: { runs: 'WorkflowFunctionRun' },
      } as Record<string, Record<string, string>>)[nested[1]]?.[nested[2]];
      resourceId = nested[3];
    } else {
      const match = path.match(/\/api\/([^/]+)\/([^/]+)/);
      if (match) { entity = owners[match[1]]; resourceId = match[2]; }
    }
    let owner: string | null | undefined;
    const hostPath = path.match(/\/api\/(?:agent-sessions|terminals|cli-memory|(?:admin\/)?agent-manager)\/hosts\/([^/]+)/);
    if (hostPath) {
      let hostId: string;
      try { hostId = decodeURIComponent(hostPath[1]); }
      catch { throw new BadRequestException('invalid_host_id'); }
      if (!/^[0-9a-f-]{36}$/i.test(hostId)) throw new BadRequestException('invalid_host_id');
      const host = await this.dataSource.getRepository(RuntimeHost).findOneBy({ id: hostId });
      if (!host) throw new NotFoundException('host_unknown');
      if (!host?.is_active || !host.account_id || !ids.includes(host.account_id)) throw new ForbiddenException('account_access_denied');
      owner = host.account_id;
    }
    const nativeSession = path.match(/\/agent-sessions\/hosts\/([^/]+)\/([^/]+)\/sessions(?:\/([^/]+))?$/)
      || path.match(/\/agent-sessions\/hosts\/([^/]+)\/([^/]+)\/sessions\/([^/]+)\//);
    const nativeId = nativeSession?.[3] || (nativeSession && req.body?.session_id);
    if (nativeSession && nativeId) {
      let decodedId: string;
      try { decodedId = nativeSession[3] ? decodeURIComponent(nativeId) : nativeId; }
      catch { throw new BadRequestException('invalid_session_id'); }
      const binding = await this.dataSource.getRepository('AgentSessionExecution').findOne({
        where: { manager_id: decodeURIComponent(nativeSession[1]), cli: decodeURIComponent(nativeSession[2]), session_id: decodedId }, select: ['account_id'],
      });
      if (binding) owner = binding.account_id;
    }
    // Selecting a project/team determines the owner of newly created work.
    // A page's default account must not make another accessible project fail.
    if (!owner && req.method === 'POST' && (path === '/api/tickets' || path === '/api/orchestration/missions' || path === '/api/marketing/campaigns')) {
      const referenceId = req.body?.project_id || req.body?.team_id;
      const referenceEntity = req.body?.project_id ? 'Project' : 'OrchestrationTeam';
      if (referenceId && /^[0-9a-f-]{36}$/i.test(referenceId)) {
        owner = (await this.dataSource.getRepository(referenceEntity).findOne({ where: { id: referenceId }, select: ['account_id'] }))?.account_id;
      }
      // A global team owns no account, so a mission on it belongs where its
      // primary project lives — the mission's projects must sit in its account.
      const primaryProjectId = Array.isArray(req.body?.projects) ? req.body.projects[0]?.project_id : undefined;
      if (!owner && path === '/api/orchestration/missions' && typeof primaryProjectId === 'string'
        && /^[0-9a-f-]{36}$/i.test(primaryProjectId)) {
        owner = (await this.dataSource.getRepository('Project').findOne({ where: { id: primaryProjectId }, select: ['account_id'] }))?.account_id;
      }
    }
    if (resourceId) {
      try { resourceId = decodeURIComponent(resourceId); }
      catch { throw new BadRequestException('invalid_resource_id'); }
    }
    if (entity && resourceId && /^[0-9a-f-]{36}$/i.test(resourceId)) {
      const metadata = this.dataSource.entityMetadatas.find(m => m.name === entity);
      if (entity === 'Account') {
        const row = await this.dataSource.getRepository(Account).findOne({ where: { id: resourceId }, select: ['id'] });
        if (row) owner = row.id;
      } else if (metadata?.findColumnWithPropertyName('account_id')) {
        const row = await this.dataSource.getRepository(entity).findOne({ where: { id: resourceId }, select: ['id', 'account_id'] });
        if (row) owner = row.account_id;
      } else if (entity === 'OrchestrationStep') {
        const step = await this.dataSource.getRepository(entity).findOne({ where: { id: resourceId } });
        if (step) owner = (await this.dataSource.getRepository('OrchestrationMission').findOne({ where: { id: step.mission_id }, select: ['account_id'] }))?.account_id;
      }
    }
    const pathId = req.params?.accountId;
    const requested = pathId || req.body?.account_id || req.query?.account_id;
    const hint = requested || req.headers?.['x-account-id'];
    // Administrative list filters are explicit parameters. The browser's
    // creation-default header remains an ownership hint, not a list filter.
    req.requestedAccountId = requested || null;
    const effective = owner || hint || ids[0] || null;
    // File operations act on the folder shown in the selected account. Reject a stale
    // selection before normal ownership routing can replace the incoming account header.
    if (SESSION_WORKSPACE_FILES_ROUTE.test(path)) {
      const selected = req.headers?.['x-account-id'];
      if (!selected) throw new BadRequestException('account_required');
      if (selected !== effective) throw new ForbiddenException('account_access_denied');
    }
    if (effective && !ids.includes(effective)) throw new ForbiddenException('account_access_denied');
    if (pathId && owner && pathId !== owner) throw new ForbiddenException('account_access_denied');
    req.currentAccountId = effective;
    if (effective) {
      req.headers['x-account-id'] = effective;
      // Express 5 exposes query through a getter; replace it once for decorators.
      Object.defineProperty(req, 'query', { value: { ...req.query, account_id: effective }, configurable: true, writable: true });
      if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) && !Array.isArray(req.body)
        && ((owner && !hostPath) || (path.includes('/orchestration/') && req.body.account_id === undefined))) {
        req.body.account_id = effective;
      }
    }
    req.accountAccessBound = true;
  }
}
