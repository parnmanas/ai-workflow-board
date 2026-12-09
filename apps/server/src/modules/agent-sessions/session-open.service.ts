import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { RuntimeHost } from '../../entities/RuntimeHost';
import type { McpAgentContext } from '../mcp/shared/session-auth';
import { AgentSessionError, AgentSessionsService } from './agent-sessions.service';
import { resolveSessionCaller } from './session-caller';

export interface SessionOpenInput {
  manager_id?: string;
  cli: string;
  session_id?: string;
  cwd?: string;
  title?: string;
  /** 연 뒤 그 세션에만 적용할 모델 · effort(`update_session_settings` 와 같다). */
  model?: string;
  effort?: string;
}

export interface SessionSettingsInput {
  manager_id?: string;
  cli: string;
  session_id: string;
  model?: string;
  effort?: string;
}

/** MCP opens use the same owner, launch settings and native RPC as the web UI. */
@Injectable()
export class SessionOpenService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly sessions: AgentSessionsService,
  ) {}

  /** 호출자(full-scope Host 키 + 소유자 권한)와 같은 Account 의 활성 Host 인지, 다른 사람이 운전 중인 세션이 아닌지. */
  private async target(caller: McpAgentContext | undefined, managerIdInput: string | undefined, cli: string, sessionId: string | undefined) {
    const { accountId, hostId, owner } = await resolveSessionCaller(this.dataSource, caller);
    const managerId = managerIdInput || hostId;
    if (!managerId) throw new AgentSessionError(400, 'manager_id_required', 'Choose a manager_id from list_session_hosts.');
    const target = await this.dataSource.getRepository(RuntimeHost).findOne({ where: { id: managerId, account_id: accountId, is_active: 1 } });
    if (!target) throw new AgentSessionError(403, 'account_access_denied');
    if (sessionId) {
      const live = this.sessions.liveSnapshot(managerId, cli, sessionId);
      if (live?.driver_user_id && live.driver_user_id !== owner.id) throw new AgentSessionError(403, 'session_driver_mismatch');
    }
    return { accountId, managerId, owner };
  }

  async open(caller: McpAgentContext | undefined, input: SessionOpenInput) {
    const { accountId, managerId, owner } = await this.target(caller, input.manager_id, input.cli, input.session_id);
    // Deliberately project the accepted fields: MCP cannot force-kill another CLI,
    // override permission mode, change credentials, or inject a user-approved prompt.
    const live = await this.sessions.openSession(accountId, owner.id, managerId, input.cli, {
      session_id: input.session_id, cwd: input.cwd, title: input.title,
    });
    const opened = {
      manager_id: live.manager_id, cli: live.cli, session_id: live.session_id,
      status: live.status, cwd: live.cwd, title: live.title,
      path: `/sessions/${encodeURIComponent(live.manager_id)}/${encodeURIComponent(live.cli)}/${encodeURIComponent(live.session_id)}`,
    };
    if (!input.model?.trim() && !input.effort?.trim()) return opened;
    // 세션은 이미 열렸다 — 설정이 거절돼도 열린 세션의 주소는 돌려준다.
    try {
      const { applied } = await this.sessions.setSessionSettings(accountId, owner.id, live.manager_id, live.cli, live.session_id,
        { model: input.model, effort: input.effort });
      return { ...opened, settings: applied.map(({ setting, value, label }) => ({ setting, value, label })) };
    } catch (e: any) {
      return { ...opened, settings_error: { code: e?.code || 'settings_failed', message: e?.message || 'Changing settings failed' } };
    }
  }

  /**
   * 열린(또는 닫힌) 세션의 모델 · effort 를 그 세션에만 바꾼다 — 화면의 선택과 같은 경로이고, 사람이 저장한
   * 새 세션 기본값은 바꾸지 않는다. 권한 모드 · credential · 프롬프트는 이 도구로 바꾸지 못한다.
   */
  async settings(caller: McpAgentContext | undefined, input: SessionSettingsInput) {
    const { accountId, managerId, owner } = await this.target(caller, input.manager_id, input.cli, input.session_id);
    const { applied, session } = await this.sessions.setSessionSettings(accountId, owner.id, managerId, input.cli, input.session_id,
      { model: input.model, effort: input.effort });
    return {
      manager_id: managerId, cli: input.cli, session_id: input.session_id, status: session.status,
      applied: applied.map(({ setting, value, label }) => ({ setting, value, label })),
    };
  }
}
