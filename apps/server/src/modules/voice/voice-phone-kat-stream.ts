import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { PhoneStatus, VoicePhoneCall } from '../../entities/VoicePhoneCall';
import { PhoneProviderError, phoneRequest, providerId } from './voice-phone-request';
import type { VoiceConfig } from './voice-config';

/**
 * KAT Cloud 미디어 스트림 — KAT 의 070 번호로 걸고, 상대가 받으면 KAT 이 AWB 의 WebSocket 으로 통화 음성을
 * 보낸다(https://katcloud.kr/docs/api, 2026-12-27 확인). 여기는 REST 와 접속 서명만 다룬다. 음성을 OpenAI 와
 * 잇는 일은 voice-phone-bridge.ts, 접속을 받는 일은 voice-phone-upgrade.ts 가 한다.
 */
const KAT = 'https://api.katcloud.kr';
/** 통화 하나의 상한(초). 비워 두면 KAT 은 1시간까지 이어 준다. */
const MAX_CALL_SECONDS = 30 * 60;
const SIGNATURE_WINDOW_SECONDS = 300;

/** 분명한 거절만 옮긴다. 여기 없는 코드는 HTTP 상태로 남는다. */
const REJECTIONS: Record<string, string> = {
  AU011: 'provider_http_401',
  AU012: 'provider_http_401',
  KC008: 'kat_plan_required',
  AO016: 'kat_plan_required',
  AO002: 'kat_outbound_stopped',
  GR076: 'kat_outbound_stopped',
  KC161: 'kat_budget_stopped',
  AO011: 'kat_number_blocked',
  AO013: 'kat_lines_busy',
  AO020: 'kat_stream_unavailable',
  AO021: 'kat_caller_number_invalid',
};

function rejection(body: any): string | null {
  if (body?.code === 'AO005')
    return body.details?.reason === 'INTERNATIONAL_DISABLED' ? 'kat_unsupported_number' : 'provider_rejected_call';
  return REJECTIONS[body?.code] ?? null;
}

async function kat(cfg: VoiceConfig, path: string, method = 'GET', body?: unknown, headers = {}) {
  const reply = await phoneRequest(KAT + path, { 'x-api-key': cfg.phone.katApiKey, ...headers }, method, body, rejection);
  // 성공 봉투는 { code: "0", message, result } 이다.
  if (reply?.code !== undefined && reply.code !== '0') throw new PhoneProviderError(rejection(reply) ?? 'provider_rejected_call');
  return reply?.result !== undefined ? reply.result : reply;
}

/** `+82` 와 구분 기호를 뺀 국내 번호. KAT 은 070…·010… 으로 준다. */
export function domesticNumber(value: unknown): string {
  const digits = typeof value === 'string' ? value.replace(/[\s().-]/g, '') : '';
  const number = digits.startsWith('+82') ? '0' + digits.slice(3).replace(/^0/, '') : digits;
  return /^0\d{8,11}$/.test(number) ? number : '';
}

export interface KatProject {
  groupId: string;
  /** 프로젝트의 대표 번호. 없으면 ''. */
  mainNumber: string;
}

/** API 키만으로 프로젝트를 찾는다. 콘솔에서 만든 키는 프로젝트 하나에만 묶여 있다. */
export async function findKatProject(cfg: VoiceConfig): Promise<KatProject> {
  const groups = await kat(cfg, '/group');
  if (!Array.isArray(groups)) throw new PhoneProviderError('invalid_provider_response');
  const wanted = cfg.phone.katGroupId;
  const matches = wanted ? groups.filter((group) => String(group?.id) === wanted) : groups;
  if (!matches.length) throw new PhoneProviderError('kat_group_not_found');
  if (matches.length > 1) throw new PhoneProviderError('kat_group_required');
  const groupId = String(matches[0]?.id ?? '');
  if (!/^[1-9]\d{0,14}$/.test(groupId)) throw new PhoneProviderError('invalid_provider_response');
  return { groupId, mainNumber: domesticNumber(matches[0].phoneNumber) };
}

/** 발신 번호 — 고르지 않았으면 프로젝트의 대표 번호다. */
export function katCallerNumber(cfg: VoiceConfig, project: KatProject): string {
  const from = cfg.phone.katCallerNumber ? domesticNumber(cfg.phone.katCallerNumber) : project.mainNumber;
  if (!from) throw new PhoneProviderError('kat_caller_number_required');
  return from;
}

export interface KatNumbersView {
  /** 고르지 않으면 쓰는 대표 번호. */
  main_number: string;
  numbers: { number: string; name: string }[];
  /** 영어 문장이 아니라 AWB 오류 코드 — 화면이 번역한다. */
  error: string;
}

/** Admin → Voice 의 발신 번호 목록(무료 GET). 전화를 걸지 않는다. */
export async function readKatNumbers(cfg: VoiceConfig): Promise<KatNumbersView> {
  let project: KatProject;
  try {
    project = await findKatProject(cfg);
  } catch (err) {
    return { main_number: '', numbers: [], error: err instanceof PhoneProviderError ? err.code : 'provider_connection_unknown' };
  }
  // 번호 전체 목록은 프로젝트의 AI 에이전트 기능이 꺼져 있으면 거절된다. 그때도 대표 번호로는 걸 수 있다.
  const channels = await kat(cfg, `/group/${project.groupId}/channel`).catch(() => []);
  const numbers = (Array.isArray(channels) ? channels : [])
    .map((channel) => ({
      number: domesticNumber(channel?.phoneNumber),
      name: typeof channel?.displayName === 'string' ? channel.displayName : '',
    }))
    .filter((entry) => entry.number);
  const { mainNumber } = project;
  if (mainNumber && !numbers.some((entry) => entry.number === mainNumber)) numbers.unshift({ number: mainNumber, name: '' });
  return { main_number: mainNumber, numbers, error: numbers.length ? '' : 'kat_caller_number_required' };
}

/**
 * KAT 이 스트림 접속에 서명하는 비밀값. 프로젝트에 MEDIA_STREAM 웹훅 주소가 있으면 프로젝트 값, 없으면 계정 값이라
 * 둘 다 받아 둔다. 계정 값은 없으면 KAT 이 이 요청에서 만든다.
 */
export async function readKatSecrets(cfg: VoiceConfig, groupId: string): Promise<string[]> {
  const replies = await Promise.allSettled([
    kat(cfg, `/group/${groupId}/webhook/secret`),
    kat(cfg, '/webhook/secret'),
  ]);
  const secrets = replies.flatMap((reply) =>
    reply.status === 'fulfilled' && typeof reply.value?.secret === 'string' && reply.value.secret.length >= 16
      ? [reply.value.secret as string]
      : [],
  );
  if (!secrets.length) throw new PhoneProviderError('kat_signing_secret_unavailable');
  return secrets;
}

const header = (headers: IncomingHttpHeaders, name: string) =>
  typeof headers[name] === 'string' ? (headers[name] as string) : '';

/** 서명이 맞으면 KAT 의 통화 ID, 아니면 null. */
export function signedKatCall(headers: IncomingHttpHeaders, secrets: string[], now = Date.now()): string | null {
  const callId = header(headers, 'x-kat-call-id');
  const streamId = header(headers, 'x-kat-stream-id');
  const timestamp = header(headers, 'x-webhook-timestamp');
  const given = Buffer.from(header(headers, 'x-webhook-signature'));
  if (!/^[\w-]{1,200}$/.test(callId) || !/^[\w-]{1,200}$/.test(streamId) || !/^\d{1,12}$/.test(timestamp)) return null;
  if (Math.abs(now / 1000 - Number(timestamp)) > SIGNATURE_WINDOW_SECONDS) return null;
  const valid = secrets.some((secret) => {
    const mac = createHmac('sha256', secret).update(`${timestamp}.${callId}.${streamId}`).digest('hex');
    const expected = Buffer.from('v1=' + mac);
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
  return valid ? callId : null;
}

/** 전화를 건다. 같은 키의 재시도는 KAT 이 새로 걸지 않으므로 응답을 잃어도 한 번 더 물어볼 수 있다. */
export async function placeKatStreamCall(
  cfg: VoiceConfig,
  row: VoicePhoneCall,
  line: { groupId: string; from: string },
  streamUrl: string,
): Promise<string> {
  const dial = () =>
    kat(
      cfg,
      `/group/${line.groupId}/media-stream/calls`,
      'POST',
      { from: line.from, to: domesticNumber(row.destination) || row.destination, streamUrl, timeLimit: MAX_CALL_SECONDS, codec: 'PCMU' },
      { 'Idempotency-Key': row.id },
    );
  let call;
  try {
    call = await dial();
  } catch (err) {
    if (!(err instanceof PhoneProviderError) || !err.ambiguous) throw err;
    await new Promise((resolve) => setTimeout(resolve, 500));
    call = await dial();
  }
  return providerId(call?.callId);
}

const callPath = (groupId: string, row: VoicePhoneCall) =>
  `/group/${groupId}/media-stream/calls/${encodeURIComponent(row.provider_ref!)}`;

const statuses: Record<string, PhoneStatus> = {
  queued: 'dialing',
  initiated: 'dialing',
  ringing: 'dialing',
  'in-progress': 'connected',
  completed: 'ended',
  busy: 'no_answer',
  'no-answer': 'no_answer',
  rejected: 'no_answer',
  canceled: 'canceled',
  failed: 'failed',
};
const failures: Record<string, string> = {
  STREAM_CONNECT_FAILED: 'kat_stream_connect_failed',
  ORIGINATE_REJECTED: 'provider_rejected_call',
  ADMISSION_CHANGED: 'kat_plan_required',
  GROUP_SUSPENDED: 'kat_outbound_stopped',
};

export async function readKatStreamCall(
  cfg: VoiceConfig,
  groupId: string,
  row: VoicePhoneCall,
): Promise<{ status: PhoneStatus; error: string } | null> {
  const call = await kat(cfg, callPath(groupId, row));
  const status = statuses[call?.status];
  if (!status) return null;
  if (status === 'failed') return { status, error: failures[call.reason] ?? 'provider_call_failed' };
  if (status === 'ended' && call.reason === 'CUSTOMER_TERMINATED') return { status: 'canceled', error: '' };
  // AWB 가 정상으로 끝낸 통화는 이미 마감되어 여기 오지 않는다. 남은 것은 서버가 재시작하며 소켓이 끊긴 통화다.
  if (status === 'ended' && call.reason === 'STREAM_ENDED') return { status, error: 'phone_bridge_interrupted' };
  return { status, error: '' };
}

export async function endKatStreamCall(cfg: VoiceConfig, groupId: string, row: VoicePhoneCall): Promise<void> {
  await kat(cfg, callPath(groupId, row) + '/termination', 'POST');
}
