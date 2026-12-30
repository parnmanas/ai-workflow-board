import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { RuntimeHost } from '../../entities/RuntimeHost';
import { LogService } from '../../services/log.service';
import type { McpAgentContext } from '../mcp/shared/session-auth';
import { AgentSessionError, AgentSessionsService } from './agent-sessions.service';
import { normalizeHostResult, type AccountProjectCheck, type HostCheckStatus, type HostProjectCheck } from './project-check';
import { resolveSessionCaller } from './session-caller';
import { hostProjectFolders } from './session-directory.service';

export interface ProjectCheckInput {
  /** 한 Host 만. 없으면 이 Account 의 활성 Host 전부(꺼진 것은 "확인 못 함" 으로 실린다). */
  manager_id?: string;
  /** 원격에 브랜치 끝을 묻는다(`git ls-remote`). 기본 true. */
  remote?: boolean;
}

const STATUS_BY_CODE: Record<string, HostCheckStatus> = {
  host_offline: 'offline',
  project_check_unsupported: 'unsupported',
  timeout: 'timeout',
};

/**
 * Project check 의 수집(docs/project-check.md). Account 의 Runtime Host 마다 `project_check` RPC 를 동시에 보내
 * 결과를 모은다. 한 Host 가 꺼져 있거나 답하지 못해도 나머지는 답한다 — 그 Host 는 "확인 못 함" 으로 남는다.
 * 결과는 저장하지 않는다: 물을 때마다 그 시점의 상태다.
 */
@Injectable()
export class ProjectCheckService {
  /** 같은 범위를 동시에 물으면 한 번만 돈다(정기 점검과 operator 의 직접 조회가 겹칠 때). */
  #running = new Map<string, Promise<AccountProjectCheck>>();

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly sessions: AgentSessionsService,
    private readonly logService: LogService,
  ) {}

  /** MCP 호출자의 Account 를 검사한다 — 경계는 list_session_hosts 와 같다. */
  async checkForCaller(caller: McpAgentContext | undefined, input: ProjectCheckInput = {}): Promise<AccountProjectCheck> {
    const who = await resolveSessionCaller(this.dataSource, caller);
    return this.check(who.accountId, who.owner.id, input);
  }

  /** `userId` 는 RPC 를 보내는 사람(그 Account 의 소유자)이다. */
  check(accountId: string, userId: string, input: ProjectCheckInput = {}): Promise<AccountProjectCheck> {
    const key = `${accountId}\n${input.manager_id ?? ''}\n${input.remote === false ? 'local' : 'remote'}`;
    const running = this.#running.get(key);
    if (running) return running;
    const run = this.collect(accountId, userId, input).finally(() => this.#running.delete(key));
    this.#running.set(key, run);
    return run;
  }

  private async collect(accountId: string, userId: string, input: ProjectCheckInput): Promise<AccountProjectCheck> {
    const all = await this.dataSource.getRepository(RuntimeHost).find({ where: { account_id: accountId, is_active: 1 } });
    const rows = input.manager_id ? all.filter((row) => row.id === input.manager_id) : all;
    if (input.manager_id && !rows.length) throw new AgentSessionError(403, 'account_access_denied', 'That Runtime Host is not in your account.');
    const online = new Map((await this.sessions.listHosts(accountId)).map((host) => [host.manager_id, host]));
    const folders = await hostProjectFolders(this.dataSource, accountId, rows.map((row) => row.id));
    const hosts = await Promise.all(rows.map(async (row): Promise<HostProjectCheck> => {
      const live = online.get(row.id);
      const base: HostProjectCheck = {
        manager_id: row.id,
        host: row.name || live?.name || row.hostname || row.id.slice(0, 8),
        status: 'offline',
        error: null,
        agent_manager_version: live?.plugin_version || null,
        last_seen_at: live?.last_seen_at ?? (row.last_seen_at ? new Date(row.last_seen_at).toISOString() : null),
        checked_at: null,
        duration_ms: null,
        git_version: null,
        remote_requested: false,
        truncated: false,
        scope: null,
        disks: [],
        repositories: [],
        skipped: [],
      };
      if (!live) return base;
      try {
        const raw = await this.sessions.projectCheck(accountId, userId, row.id, { folders: folders.get(row.id) ?? [], remote: input.remote });
        // 답이 온 뒤의 라이브 상태로 본다 — 검사가 도는 동안 시작한 턴도 작업 중이다.
        return { ...base, status: 'checked', ...normalizeHostResult(raw, this.sessions.workingSessions(row.id)) };
      } catch (error: any) {
        const code = error instanceof AgentSessionError ? error.code : '';
        const status = STATUS_BY_CODE[code] ?? 'failed';
        if (status === 'failed') this.logService.warn('AgentSession', `project check failed on ${base.host}: ${error?.message ?? error}`);
        return { ...base, status, error: String(error?.message || error).slice(0, 300) };
      }
    }));
    hosts.sort((a, b) => Number(b.status === 'checked') - Number(a.status === 'checked') || a.host.localeCompare(b.host));
    return { checked_at: new Date().toISOString(), hosts };
  }
}
