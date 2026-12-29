/**
 * 권한 상승(sudo) 요청 MCP 도구.
 *
 * ## 언제 바로 돌고 언제 기다리는가
 *
 * 소유자가 비밀번호 관리자에 이 호스트의 sudo 비밀번호를 저장하고 이 호스트의
 * 에이전트에게 허용했으면 요청이 **바로** 돈다. 그 허용이 승인이고, 실행할 때마다
 * 명령 전체가 비밀번호 관리자의 사용 기록에 남는다(HostSudoService). 허용이 없으면
 * 예전처럼 소유자가 화면에서 명령을 읽고 승인할 때만 돌고, 기본값은 거부다.
 * 어느 쪽이든 비밀번호는 agent 에게 가지 않는다.
 *
 * ## 호출을 막지 않는다
 *
 * 이 저장소의 관례(`await_ci_run` 참고)대로 MCP 호출을 오래 붙잡지 않는다. 바로 도는
 * 명령은 짧은 창 안에 끝나면 결과까지 돌려주고, 아니면 `get_privileged_command_result`
 * 로 이어 받는다 — 아직 끝나지 않았으면 다시 부르면 된다.
 *
 * Auto-registered by the `tools/index.ts` filename-convention loader.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { runtimeLabel } from '../../site-access/vault-login';
import type { PrivilegedCommandRequest } from '../../agent-manager/privileged-command.service';
import type { AgentSudoStart } from '../../agent-manager/host-sudo.service';
import { ok, err } from '../shared/helpers';
import { getCallerAgent, type McpAgentContext } from '../shared/session-auth';
import type { ToolContext } from './context';

/** 한 번의 호출이 기다리는 최대 시간. MCP 호출을 오래 붙잡지 않으면서도 대부분의
 *  명령과 승인을 한두 번의 호출로 잡을 만큼. */
const POLL_WINDOW_MS = 20_000;

/** 결과를 받아 갈 수 있고, 대기 수를 세는 단위. */
const requester = (caller: McpAgentContext | undefined) => caller?.runtimeKey || caller?.agentId || '';

const resultOf = (req: PrivilegedCommandRequest) => ({
  request_id: req.request_id,
  status: req.status,
  ok: req.ok,
  output: req.output,
  failure: req.failure,
  command: req.command,
  args: req.args,
  host: req.hostname,
});

const WAITING: Record<Exclude<AgentSudoStart, 'started'>, string> = {
  not_saved: 'No sudo password is saved for this host, so the owner must approve this one.',
  not_allowed: 'The owner has not allowed agents on this host to use its saved sudo password, so the owner must approve this one.',
  rejected: 'sudo on this host refused the saved password. The owner must correct it, or approve this one with the right password.',
};

export function registerPrivilegedCommandTools(server: McpServer, ctx: ToolContext): void {
  const svc = ctx.privilegedCommandService;
  const registry = ctx.instanceRegistryService;

  server.tool(
    'request_privileged_command',
    'Run ONE command as root on the Runtime Host this session runs on. Use it whenever sudo asks for a password here. You never receive the password. ' +
      'If the owner saved this host\'s sudo password in the password manager and allowed agents on this host, the command runs at once and a quick one returns its result right here (status "done"). ' +
      'Otherwise status is "pending": tell the owner to approve it in Settings → Runtime Hosts, or to save the password in Settings → Password manager. Nothing runs without that; an undecided request expires. ' +
      'While status is not final, call `get_privileged_command_result`. Do not repeat a command that is still waiting or running. ' +
      'The whole command line is recorded for the owner: never put a password, token or key in it. ' +
      'A command gets 10 minutes; start longer work detached, for example with `systemd-run`. ' +
      'Prefer a fix that needs no root (e.g. chown a directory you own).',
    {
      command: z.string().describe('Executable to run as root, e.g. "apt-get". No shell is involved: for pipes, redirects, `&&` or `cd`, pass "bash" with args ["-c", "<script>"].'),
      args: z.array(z.string()).optional().describe('Arguments, one array element each (e.g. ["install","-y","ripgrep"]). Nothing can be typed in later, so pass flags like -y.'),
      cwd: z.string().optional().describe('Recorded only; the command runs in the manager\'s own directory. Use absolute paths.'),
      reason: z.string().describe('Why this needs root, in one or two sentences. The owner sees it next to the command.'),
    },
    async ({ command, args, cwd, reason }, extra: { sessionId?: string }) => {
      const commands = ctx.agentManagerCommandService, hostSudo = ctx.hostSudoService;
      if (!svc || !registry || !commands || !hostSudo) {
        return err('privileged commands are not available on this server (no Runtime Host registry)');
      }
      const caller = getCallerAgent(extra);
      if (!caller?.agentId) return err('this tool requires an authenticated agent session');

      const trimmedCommand = String(command || '').trim();
      if (!trimmedCommand) return err('command is required');
      if (!String(reason || '').trim()) return err('reason is required — the owner sees it next to the command');

      // 이 agent 가 도는 호스트의 살아 있는 매니저. 호스트에 묶인 키의 agentId 는 Host id 다.
      // 없으면 실행될 곳이 없다.
      const inst = commands.resolveLiveManagerInstance(caller.agentId)
        ?? registry.list().find((i) => i.mode === 'manager' && (i.agent_ids ?? []).includes(caller.agentId as string));
      if (!inst || (caller.accountId && inst.account_id !== caller.accountId)) {
        return err('no live Runtime Host manager runs this agent, so there is nowhere to run a privileged command');
      }

      // 네이티브 세션은 호스트 매니저의 키로 들어온다 — 키 이름 대신 세션 제목을 보인다. 서버가 다시 뜬 직후처럼
      // 제목을 모르면 비워 두고, 화면은 세션 id 로 부른다.
      const session = ctx.sessionDirectoryService?.callingSession(caller) ?? null;
      const cli = session && (session.cli ?? inst.agent_sessions?.find((s) => s.session_id === session.session_id)?.cli ?? null);
      const created = svc.create({
        account_id: inst.account_id ?? null,
        agent_id: requester(caller),
        agent_name: runtimeLabel(caller.agentName) ?? (session ? session.title : caller.agentName || caller.agentId),
        session_id: session?.session_id ?? null,
        cli,
        instance_id: inst.instance_id,
        host_id: inst.host_id ?? inst.agent_id,
        hostname: inst.hostname,
        command: trimmedCommand,
        args: (args ?? []).map((a) => String(a)),
        cwd: cwd ? String(cwd) : null,
        reason: String(reason),
      });
      if (!created.ok) {
        return err(
          'you already have the maximum number of privileged-command requests awaiting a human decision — ' +
            'wait for those to be decided instead of queueing more',
        );
      }
      const { request } = created;

      // 저장된 비밀번호는 호스트에 묶인 쓰기 권한 키에만 열린다. 권한은 HostSudoService 가 DB 에서 다시 확인한다.
      const start = caller.source === 'db' && caller.accountId && caller.keyId
        ? await hostSudo.startForAgent(inst, request, { accountId: caller.accountId, hostId: caller.agentId, keyId: caller.keyId },
          { sessionId: session?.session_id, cli, reason: request.reason })
        : 'not_allowed';
      if (start === 'started') {
        const ended = await svc.waitForEnd(request.request_id, POLL_WINDOW_MS);
        return ended ? ok(resultOf(ended)) : err('the request ended before its result was read');
      }
      return ok({
        request_id: request.request_id,
        status: request.status,
        host: request.hostname,
        awaiting: `${WAITING[start]} Approve in Settings → Runtime Hosts before ${new Date(request.expires_at).toISOString()}, or save the password in Settings → Password manager so later commands run without asking.`,
      });
    },
  );

  server.tool(
    'get_privileged_command_result',
    'Fetch the outcome of a `request_privileged_command` request. ' +
      'Waits a short while for it to finish and then returns whatever it has — call it again while status is "pending", "approved" or "running". ' +
      'Statuses: pending (waiting for the owner), approved/running (the host is executing it), done (finished — check `ok`, `output` and `failure`), denied (the owner refused), expired (nobody decided in time). ' +
      'failure: bad_password (sudo refused the password), not_permitted (this account may not use sudo for it), no_sudo, timeout, command_failed (the command itself failed). ' +
      'Only the agent that created the request may read it.',
    {
      request_id: z.string().describe('The request_id returned by request_privileged_command'),
    },
    async ({ request_id }, extra: { sessionId?: string }) => {
      if (!svc) return err('privileged command approval is not available on this server');
      const caller = getCallerAgent(extra);
      if (!caller?.agentId) return err('this tool requires an authenticated agent session');

      // 소유권 검사는 게이트가 표현할 수 없다(런북 (d)) — 여기서 직접 한다.
      const existing = svc.get(String(request_id || ''));
      if (!existing) return err('unknown or expired request_id');
      if (existing.agent_id !== requester(caller)) {
        return err('this request belongs to a different agent', { status: 403 });
      }

      const req = await svc.waitForEnd(existing.request_id, POLL_WINDOW_MS);
      return req ? ok(resultOf(req)) : err('unknown or expired request_id');
    },
  );
}
