// 멈춤(`session/cancel`)에 어댑터마다 다르게 답하는 모양을 흉내 내는 ACP 어댑터(agent-session-stop.test.mjs).
//
// STOP_STYLE — 취소를 받았을 때:
//   withdraw  열어 둔 요청을 `$/cancel_request` 로 거두고, 답을 기다리지 않고 턴을 끝낸다(claude-agent-acp · codex-acp)
//   wait      열어 둔 요청의 답을 모두 받은 뒤에 턴을 끝낸다(요청을 거둘 줄 모르는 어댑터)
//   deaf      턴이 도는 동안 취소에도 닫기에도 답하지 않는다
// STOP_DELAY_MS — 턴을 끝내기 전에 기다리는 시간. STOP_STEERING=1 이면 턴 중 입력을 받는다고 알린다.
// STOP_MCP_FAILED — 세션을 열 때 시작하지 못했다고 알릴 MCP 서버 이름들(쉼표로 구분).
// STOP_LOG — 받은 메시지를 순서대로 적는 파일. 프로세스가 받은 로그인 `LAB_LOGIN` 과 메시지의 MCP 서버(`mcp`)도 함께 적는다.
//
// 프롬프트의 낱말이 할 일을 정한다: QUESTION · PERMISSION 은 그 요청을 연다(여러 개면 모두), SAME 은 같은 질문을 한 번 더
// 보낸다, WORK 는 답을 받은 뒤에도 취소될 때까지 일한다, LEAVE 는 요청을 열어 둔 채 턴을 끝낸다(백그라운드 서브에이전트의 요청). 낱말이
// 없으면 바로 끝난다. 테스트는 아무 때나 지나가는 `session/set_mode` 로 시킨다: `withdraw <id>` 는 그 요청 하나를 거두고,
// `ask again` 은 첫 질문을 다시 보낸다.
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const style = process.env.STOP_STYLE || 'withdraw';
const delayMs = Number(process.env.STOP_DELAY_MS) || 0;
const open = new Set();
let turn = null;
let asked = 0;

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const result = (id, value) => send({ id, result: value });
const say = (sessionId, text) => send({
  method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
});
const endTurn = (stopReason) => {
  const ending = turn;
  turn = null;
  if (ending) setTimeout(() => result(ending.id, { stopReason }), delayMs);
};
const withdraw = (id) => {
  if (!open.delete(id)) return;
  send({ method: '$/cancel_request', params: { requestId: id } });
};

function ask(sessionId, kind, question = asked + 1) {
  const id = `${kind}-${++asked}`;
  open.add(id);
  if (kind === 'permission') {
    send({ id, method: 'session/request_permission', params: {
      sessionId, toolCall: { toolCallId: `tool-${id}`, title: 'Run a command', kind: 'execute' },
      options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }],
    } });
  } else {
    send({ id, method: 'elicitation/create', params: {
      sessionId, mode: 'form', toolCallId: `tool-question-${question}`, message: 'Which one?',
      requestedSchema: { type: 'object', properties: { pick: { type: 'string' } } },
    } });
  }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  const { id, method, params } = message;
  if (process.env.STOP_LOG) appendFileSync(process.env.STOP_LOG, `${JSON.stringify({ pid: process.pid, login: process.env.LAB_LOGIN, id, method, text: params?.prompt?.at(-1)?.text, mcp: params?.mcpServers, result: message.result })}\n`);
  if (!method) {
    open.delete(id);
    if (turn && open.size === 0 && (turn.stopping ? style !== 'deaf' : !turn.works)) endTurn(turn.stopping ? 'cancelled' : 'end_turn');
    return;
  }
  switch (method) {
    case 'initialize':
      result(id, {
        protocolVersion: 1, agentCapabilities: { loadSession: true },
        ...(process.env.STOP_STEERING === '1' ? { _meta: { steering: { supported: true } } } : {}),
      });
      return;
    case 'session/new': {
      const sessionId = '99999999-2222-4333-8444-555555555555';
      // codex-acp reports an MCP server it could not start this way, before it answers.
      for (const name of process.env.STOP_MCP_FAILED?.split(',') ?? []) send({ method: 'session/update', params: { sessionId, update: {
        sessionUpdate: 'tool_call', toolCallId: `mcp_startup.${name}.${randomUUID()}`, title: `mcp__${name}__startup`, kind: 'other', status: 'failed',
      } } });
      result(id, { sessionId });
      return;
    }
    case 'session/load': result(id, {}); return;
    case 'session/prompt': {
      const { sessionId, prompt } = params;
      const text = prompt.at(-1).text;
      say(sessionId, `got ${text}`);
      turn = { id, works: /WORK/.test(text) };
      const first = asked + 1;
      if (/QUESTION/.test(text)) ask(sessionId, 'question', first);
      if (/SAME/.test(text)) ask(sessionId, 'question', first);
      if (/PERMISSION/.test(text)) ask(sessionId, 'permission');
      if (/LEAVE/.test(text) || !/QUESTION|PERMISSION|WORK/.test(text)) endTurn('end_turn');
      return;
    }
    case '_session/steering': {
      const text = params.prompt.at(-1).text;
      result(id, { outcome: 'injected' });
      say(params.sessionId, `steered ${text}`);
      return;
    }
    case 'session/set_mode':
      if (params.modeId === 'ask again') ask(params.sessionId, 'question', 1);
      else withdraw(params.modeId.slice('withdraw '.length));
      result(id, {});
      return;
    case 'session/cancel':
      if (!turn) return;
      turn.stopping = true;
      if (style === 'deaf') return;
      if (style === 'withdraw') for (const request of [...open]) withdraw(request);
      if (open.size === 0) endTurn('cancelled');
      return;
    case 'session/close':
      if (style !== 'deaf' || !turn) result(id, {});
      return;
    default:
      if (id !== undefined) send({ id, error: { code: -32601, message: 'Method not found' } });
  }
});
