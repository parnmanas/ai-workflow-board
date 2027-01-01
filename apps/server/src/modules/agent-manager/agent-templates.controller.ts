import { projectsLeftBy } from '../../common/auto-run-options';
import { cliDescriptor } from '../../common/cli-catalog';
import { BadRequestException, Body, Controller, Delete, Get, NotFoundException, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';
import { AgentTemplate } from '../../entities/AgentTemplate';
import { AutoAgent } from '../../entities/AutoAgent';
import { Project } from '../../entities/Project';
import { RuntimeHost } from '../../entities/RuntimeHost';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { validateAgentRuntimeConfig } from '../../common/runtime-config';
import { flushSqljs } from '../../db';
import { announceFollower, followedValues, holdTemplate, moveFollower } from '../auto-runs/auto-agent-template';
import { InstanceRegistryService, type InstanceRecord } from './instance-registry.service';

@Controller('api/agent-templates')
@UseGuards(AuthGuard)
export class AgentTemplatesController {
  constructor(
    @InjectRepository(AgentTemplate) private readonly templates: Repository<AgentTemplate>,
    @InjectRepository(RuntimeHost) private readonly hosts: Repository<RuntimeHost>,
    private readonly registry: InstanceRegistryService,
  ) {}

  /** `chat_workdir_root` 는 지금 연결된 매니저가 알린 채팅 전용 폴더 루트 — 꺼져 있거나 구버전이면 null. */
  @Get('hosts')
  async listHosts(@Req() req: any) {
    const rows = await this.hosts.find({ where: { account_id: In(req.accessibleAccountIds || []), is_active: 1 }, select: { id: true, name: true }, order: { name: 'ASC' } });
    const live = new Map<string, InstanceRecord>();
    for (const rec of this.registry.list()) {
      if (rec.mode !== 'manager') continue;
      for (const id of [rec.agent_id, rec.host_id].filter(Boolean) as string[]) {
        const previous = live.get(id);
        if (!previous || rec.last_seen_at > previous.last_seen_at) live.set(id, rec);
      }
    }
    return rows.map((h) => {
      const rec = live.get(h.id);
      return { ...h, chat_workdir_root: rec?.chat_workdir_root ?? null,
        ...(Array.isArray(rec?.cli_adapters) ? { clis: rec.cli_adapters } : {}) };
    });
  }

  /**
   * `auto_runs` — 이 템플릿을 따르는 자동 실행 에이전트가 있다(docs/auto-runs.md). 고치거나 지우면 그 에이전트도 바뀐다.
   * `auto_run_projects` — 그 에이전트만 골라 둔 프로젝트의 이름. 지우면 다시 고를 때까지 자동 실행이 시작하지 않는다.
   */
  @Get()
  async list(@Req() req: any) {
    const hosts = await this.listHosts(req);
    const templates = await this.templates.find({ where: { host_id: In(hosts.map(h => h.id)) }, order: { name: 'ASC', id: 'ASC' } });
    const accounts = { account_id: In(req.accessibleAccountIds || []) };
    const [agents, projects] = await Promise.all([
      this.templates.manager.find(AutoAgent, { where: accounts, select: ['id', 'template_id'] }),
      this.templates.manager.find(Project, { where: { ...accounts, auto_agent_ids: Not(IsNull()) }, select: ['id', 'name', 'auto_agent_ids'], order: { name: 'ASC' } }),
    ]);
    return templates.map((item) => {
      const follower = agents.find((agent) => agent.template_id === item.id);
      return { ...item, auto_runs: !!follower, auto_run_projects: follower ? projectsLeftBy(follower.id, agents, projects).map((project) => project.name) : [] };
    });
  }

  /** 템플릿을 고치거나(`next`) 지운다(null) — 따르는 자동 실행 에이전트도 같은 트랜잭션에서 옮긴다. */
  private async write(id: string, next: Partial<AgentTemplate> | null): Promise<AgentTemplate> {
    const { template, follower } = await this.templates.manager.transaction(async (tx) => {
      const template = await holdTemplate(tx, id);
      if (!template) throw new NotFoundException('Agent template not found');
      if (!next) {
        await tx.delete(AgentTemplate, { id });
        return { template, follower: await moveFollower(tx, id, null) };
      }
      await tx.save(Object.assign(template, next));
      const { account_id } = await tx.findOneByOrFail(RuntimeHost, { id: template.host_id });
      return { template, follower: await moveFollower(tx, id, { ...followedValues(template), account_id }) };
    });
    await flushSqljs(this.templates.manager.connection, true);
    announceFollower(follower);
    return template;
  }

  private async normalize(body: any, accountIds: string[]) {
    const allowed = new Set(['name', 'host_id', 'cli', 'model', 'effort', 'runtime_config']);
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((k) => !allowed.has(k))) {
      throw new BadRequestException('Only name, host_id, cli, model, effort and runtime_config may be saved in an Agent template');
    }
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const host_id = typeof body.host_id === 'string' ? body.host_id.trim() : '';
    const cli = typeof body.cli === 'string' ? body.cli.trim().toLowerCase() : '';
    if (!name || name.length > 120) throw new BadRequestException('A name of 1–120 characters is required');
    if (!host_id || !await this.hosts.existsBy({ id: host_id, account_id: In(accountIds), is_active: 1 })) throw new BadRequestException('Runtime Host not available in this account');
    for (const key of ['model', 'effort']) {
      if (body[key] != null && (typeof body[key] !== 'string' || body[key].length > 250)) throw new BadRequestException(`Invalid ${key}`);
    }
    let runtime_config;
    try { runtime_config = validateAgentRuntimeConfig(cli, body.runtime_config); }
    catch (error) { throw new BadRequestException((error as Error).message); }
    if (body.effort && !cliDescriptor(cli)?.effort?.keys.includes('effort')) throw new BadRequestException('This CLI does not support a launch effort override');
    return { name, host_id, cli, model: body.model?.trim() || null, effort: body.effort?.trim() || null, runtime_config };
  }

  @Post()
  @UseGuards(PermissionGuard)
  @RequirePermission('admin.access')
  async create(@Body() body: any, @Req() req: any) {
    return this.templates.save(this.templates.create(await this.normalize(body, req.accessibleAccountIds || [])));
  }

  @Patch(':id')
  @UseGuards(PermissionGuard)
  @RequirePermission('admin.access')
  async update(@Param('id') id: string, @Body() body: any, @Req() req: any) {
    const current = await this.templates.findOneBy({ id });
    if (!current || !await this.hosts.existsBy({ id: current.host_id, account_id: In(req.accessibleAccountIds || []) })) throw new NotFoundException('Agent template not found');
    const { name, host_id, cli, model, effort, runtime_config } = current;
    const next = await this.normalize({ name, host_id, cli, model, effort, runtime_config, ...body }, req.accessibleAccountIds || []);
    return this.write(id, next);
  }

  @Delete(':id')
  @UseGuards(PermissionGuard)
  @RequirePermission('admin.access')
  async remove(@Param('id') id: string, @Req() req: any) {
    const current = await this.templates.findOneBy({ id });
    if (!current || !await this.hosts.existsBy({ id: current.host_id, account_id: In(req.accessibleAccountIds || []) })) throw new NotFoundException('Agent template not found');
    await this.write(id, null);
    return { ok: true };
  }
}
