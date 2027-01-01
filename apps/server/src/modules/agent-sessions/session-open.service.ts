import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { RuntimeHost } from '../../entities/RuntimeHost';
import type { McpAgentContext } from '../mcp/shared/session-auth';
import { OperatorDecisionError, OperatorDecisionService } from '../voice/operator-decision.service';
import { AgentSessionError, AgentSessionsService, type AgentSessionCredentialRef } from './agent-sessions.service';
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
  credential?: string;
}

export interface SessionSettingsInput {
  manager_id?: string;
  cli: string;
  session_id: string;
  model?: string;
  effort?: string;
  credential?: string;
}

/** A login the caller named by credential ID or by its exact name. */
export function chooseCredential(choices: readonly AgentSessionCredentialRef[], raw: string): AgentSessionCredentialRef {
  const wanted = raw.trim();
  const id = choices.find(c => c.id === wanted.toLowerCase());
  if (id) return id;
  const matches = choices.filter(c => c.name === wanted);
  if (matches.length === 1) return matches[0];
  const reason = matches.length ? 'That name is ambiguous. Use a credential ID.' : 'No available credential matches this CLI and account.';
  const suggestions = (matches.length ? matches : choices).map(c => c.name + ' (' + c.id + ')');
  throw new AgentSessionError(400, matches.length ? 'credential_ambiguous' : 'credential_invalid',
    reason + (suggestions.length ? ' Available choices include ' + suggestions.join(', ') + '.' : ''));
}

/** MCP opens use the same owner, launch settings and native RPC as the web UI. */
@Injectable()
export class SessionOpenService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly sessions: AgentSessionsService,
    private readonly decisions: OperatorDecisionService,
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

  private async login(caller: McpAgentContext | undefined, accountId: string, userId: string, cli: string, raw?: string) {
    if (raw === undefined) return null;
    // An operator may receive untrusted text in a report, even in unattended mode.
    try {
      await this.decisions.requireUserTurnIfOperator(caller, userId, 'An operator can select a session login only in a turn started by the user.');
    } catch (error) {
      if (error instanceof OperatorDecisionError) throw new AgentSessionError(403, error.code, error.message);
      throw error;
    }
    return chooseCredential(await this.sessions.sessionCredentialChoices(accountId, cli), raw);
  }

  async open(caller: McpAgentContext | undefined, input: SessionOpenInput) {
    const { accountId, managerId, owner } = await this.target(caller, input.manager_id, input.cli, input.session_id);
    const credential = await this.login(caller, accountId, owner.id, input.cli, input.credential);
    const live = credential && input.session_id
      ? await this.sessions.switchSessionCredential(accountId, owner.id, managerId, input.cli, input.session_id, credential.id)
      : await this.sessions.openSession(accountId, owner.id, managerId, input.cli, {
          session_id: input.session_id, cwd: input.cwd, title: input.title,
          ...(credential ? { credential_id: credential.id } : {}),
        });
    const opened = {
      manager_id: live.manager_id, cli: live.cli, session_id: live.session_id,
      status: live.status, cwd: live.cwd, title: live.title,
      ...(credential ? { credential } : {}),
      ...(live.logins_missing ? { logins_missing: live.logins_missing } : {}),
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

  /** Same session-only login and adapter settings as open, with no changes to host defaults. */
  async settings(caller: McpAgentContext | undefined, input: SessionSettingsInput) {
    const { accountId, managerId, owner } = await this.target(caller, input.manager_id, input.cli, input.session_id);
    const credential = await this.login(caller, accountId, owner.id, input.cli, input.credential);
    const address = { manager_id: managerId, cli: input.cli, session_id: input.session_id };
    const applied: Array<{ setting: string; value: string; label: string }> = [];
    if (credential) {
      const session = await this.sessions.switchSessionCredential(accountId, owner.id, managerId, input.cli, input.session_id, credential.id);
      applied.push({ setting: 'credential', value: credential.id, label: credential.name });
      if (!input.model && !input.effort) return { ...address, status: session.status, applied };
    }
    try {
      const result = await this.sessions.setSessionSettings(accountId, owner.id, managerId, input.cli, input.session_id,
        { model: input.model, effort: input.effort });
      applied.push(...result.applied.map(({ setting, value, label }) => ({ setting, value, label })));
      return { ...address, status: result.session.status, applied };
    } catch (error) {
      if (!credential || !(error instanceof AgentSessionError)) throw error;
      // The new login can offer different models. Report partial success just as open_session does.
      return { ...address, applied, settings_error: { code: error.code, message: error.message } };
    }
  }
}
