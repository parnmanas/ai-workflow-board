import { classifyCliError } from './cli-error-signatures.js';
import { postChatRoomSessionStatus, type AwbConfig } from './rest.js';

type End = 'completed' | 'failed' | 'interrupted' | 'missing';
export type ReportEnd = (status: End, detail?: string) => Promise<void>;

/** CLI diagnostics stay on the host. Only a category and a provider reset time cross the wire. */
export function reportOutcome(status: End, detail = '') {
  if (status !== 'failed') return { status };
  const { reason } = classifyCliError(detail, { exitCode: 1 });
  if (reason === 'usage_limit' || reason === 'session_limit') {
    const reset = /resets?\s+((?:[A-Za-z]{3,9} \d{1,2},? |\d{1,2}\/\d{1,2} )?\d{1,2}:\d{2}(?:am|pm)?(?: \([A-Za-z_]+\/[A-Za-z_]+\))?)/i.exec(detail)?.[1];
    return { status: 'usage_limit', ...(reset ? { reset } : {}) };
  }
  if (reason === 'auth_failure' || /refresh.token|token.expired/i.test(detail)) return { status: 'auth_failure' };
  if (/session.not.found|no such session/i.test(detail)) return { status: 'missing' };
  if (/acp_(aborted|closed|process_exited)/i.test(detail)) return { status: 'interrupted' };
  if (/-32603\b/.test(detail)) return { status: 'acp_internal_error' };
  if (/-32003\b/.test(detail)) return { status: 'acp_request_error' };
  return { status };
}

export function reportTurn(config: AwbConfig, room: string, agent: string, reportId: string) {
  let ended = false;
  const send = (event: { status: string; reset?: string }) =>
    postChatRoomSessionStatus(config, room, agent, { report_turn: { report_id: reportId, ...event } });
  const end: ReportEnd = async (status, detail) => {
    if (ended) return;
    ended = true;
    const event = reportOutcome(status, detail);
    for (const delay of [0, 1000, 5000, 15000]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      if (await send(event)) return;
    }
  };
  return { end, started: () => send({ status: 'started' }) };
}
