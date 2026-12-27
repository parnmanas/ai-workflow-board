import { WebSocket } from 'undici';
import type { PhoneOutcome, PhoneProvider, PhoneStatus, VoicePhoneCall } from '../../entities/VoicePhoneCall';
import type { VoiceConfig } from './voice-config';
import { LIVE_DEFAULT_VOICES } from './live-voices';
import { readKatNumbers, type KatNumbersView } from './voice-phone-kat-stream';
import { PhoneProviderError, phoneRequest as request, providerId } from './voice-phone-request';

export { PhoneProviderError };

const OPENAI = 'https://api.openai.com/v1/live/sessions';
const ELEVEN = 'https://api.elevenlabs.io/v1/convai';
const KAT = 'https://api.katcloud.kr/group/';
const E164 = /^\+[1-9]\d{7,14}$/;
const SIP_TRUNK = /^sips:[a-z0-9.-]+(?::\d{1,5})?(?:;transport=tcp)?$/i;
const KAT_NUMBER = /^\+82(?:10\d{8}|70\d{8}|2\d{7,8}|(?:3[1-3]|4[1-4]|5[1-5]|6[1-4])\d{7,8})$/;
const positiveId = (value: string) => /^[1-9]\d{0,14}$/.test(value);

export const finalPhoneStatuses: PhoneStatus[] = ['ended', 'failed', 'canceled', 'no_answer'];
const outcomes: PhoneOutcome[] = ['unconfirmed', 'confirmed', 'alternative', 'declined'];
interface PhoneResult {
  outcome: PhoneOutcome;
  summary: string;
}
export interface PhoneProgress {
  status: PhoneStatus;
  result?: PhoneResult;
}

export function readResult(body: unknown): PhoneResult | null {
  const data = body as { outcome?: PhoneOutcome; summary?: string; counterparty_confirmed?: boolean } | null;
  if (!data?.outcome || !outcomes.includes(data.outcome)) return null;
  if (typeof data.summary !== 'string' || !data.summary.trim() || data.summary.length > 1600) return null;
  if (data.outcome === 'confirmed' && data.counterparty_confirmed !== true) return null;
  return { outcome: data.outcome, summary: data.summary.trim() };
}

/**
 * GPT-Live 통화를 전화망에 잇는 길. `kat` 은 KAT Cloud 070 번호로 걸고 음성을 AWB 가 중계한다. `sip` 은 OpenAI 가 사용자의
 * SIP 회선으로 직접 건다. 고르지 않았으면 이미 넣어 둔 SIP 회선을 쓰고, 없으면 KAT Cloud 다.
 */
export function openAiPhoneRoute(phone: VoiceConfig['phone']): 'kat' | 'sip' {
  return phone.openaiRoute || (phone.openaiSipUrl ? 'sip' : 'kat');
}

export function phoneOptions(cfg: VoiceConfig) {
  const { phone, live } = cfg;
  const sipReady =
    SIP_TRUNK.test(phone.openaiSipUrl) &&
    E164.test(phone.openaiCallerNumber) &&
    phone.openaiSipUsername &&
    phone.openaiSipPassword;
  const katReady =
    [phone.katGroupId, phone.katAgentId, phone.katChannelId].every(positiveId) &&
    phone.katResultSecret.length >= 32;
  return {
    enabled: phone.enabled,
    // 엔진 설정(STT → operator → TTS)은 브라우저 대화 전용이다 — 전화의 기본값이 될 수 없다.
    default_provider: live.provider === 'engines' ? 'none' : live.provider,
    monthly_call_limit: phone.monthlyCallLimit,
    providers: {
      openai: Boolean(phone.enabled && live.openaiKey && (openAiPhoneRoute(phone) === 'kat' ? phone.katApiKey : sipReady)),
      gemini: Boolean(phone.enabled && phone.katApiKey && katReady),
      elevenlabs: Boolean(
        phone.enabled && live.elevenlabsKey && live.elevenlabsAgentId && phone.elevenlabsPhoneNumberId,
      ),
    },
  };
}

/**
 * 통화에 쓸 목소리. OpenAI 는 전화 목소리를 따로 정하지 않았으면 실시간 대화 목소리(기본 noeul)다.
 * ElevenLabs 는 고른 목소리가 있을 때만 통화별 override 로 보낸다 — 비우면 에이전트에 설정된 목소리.
 */
export function phoneVoice(cfg: VoiceConfig, provider: 'openai' | 'elevenlabs'): string {
  if (provider === 'openai') return cfg.phone.openaiVoice || cfg.live.voices?.openai || LIVE_DEFAULT_VOICES.openai;
  return cfg.phone.elevenlabsVoice;
}

export function dialNumber(input: unknown, provider: PhoneProvider): string {
  if (typeof input !== 'string' || input.length > 40) throw new PhoneProviderError('invalid_destination');
  let number = input.replace(/[\s()-]/g, '');
  if (/^0\d{8,11}$/.test(number)) number = '+82' + number.slice(1);
  if (!E164.test(number)) throw new PhoneProviderError('invalid_destination');
  if (provider === 'gemini') requireKatNumber(number);
  return number;
}

/** KAT Cloud 가 거는 국내 번호 — 050X · 15XX 같은 번호는 걸리지 않는다. */
function requireKatNumber(number: string) {
  if (!KAT_NUMBER.test(number)) throw new PhoneProviderError('kat_unsupported_number');
}

/** GPT-Live + KAT 통화. 국제 번호는 프로젝트마다 다르므로 KAT 의 답에 맡긴다. */
export function requireKatStreamNumber(number: string) {
  if (number.startsWith('+82')) requireKatNumber(number);
}

const katHeaders = (cfg: VoiceConfig) => ({ 'x-api-key': cfg.phone.katApiKey });
const elevenHeaders = (cfg: VoiceConfig) => ({ 'xi-api-key': cfg.live.elevenlabsKey });
const openaiHeaders = (cfg: VoiceConfig) => ({ Authorization: 'Bearer ' + cfg.live.openaiKey });
const katBase = (cfg: VoiceConfig) => KAT + encodeURIComponent(cfg.phone.katGroupId);

const recordResult = {
  type: 'function',
  name: 'record_outcome',
  strict: true,
  description: 'Record the latest actual answer, using confirmed only after explicit final agreement.',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      outcome: { type: 'string', enum: outcomes },
      summary: {
        type: 'string',
        description: 'Concise Korean summary of the actual agreement or alternative.',
      },
      counterparty_confirmed: {
        type: 'boolean',
        description: 'True only if the recipient explicitly accepted all the final terms.',
      },
    },
    required: ['outcome', 'summary', 'counterparty_confirmed'],
  },
};

const finishCall = {
  type: 'function',
  name: 'finish_call',
  strict: true,
  description: 'Hang up this call after the result was recorded and the spoken farewell has finished.',
  parameters: { type: 'object', properties: {}, additionalProperties: false, required: [] },
};

/** GPT-Live 전화 세션 설정 — SIP 와 KAT 스트림이 같은 지시 · 목소리 · 도구를 쓴다. */
export function openAiPhoneSession(cfg: VoiceConfig, row: VoicePhoneCall) {
  const instructions = [
    '당신은 의뢰인을 대신해 전화하는 AWB AI 비서입니다. 한국어로 짧고 자연스럽게 이야기하세요.',
    '첫 문장에서 AI 비서임을 밝히세요. 이름, 날짜, 시간 등 핵심 조건은 소리 내어 확인하세요.',
    '요청 목적과 허용 조건 안에서만 행동하세요. 변경된 조건은 수락하지 말고 대안으로 전달하세요.',
    '상대가 거절하면 존중하고 대화를 마치세요. 상대의 실제 답변을 record_outcome으로 남기도록 위임한 뒤 인사하세요.',
    '끝인사를 마치면 finish_call을 위임해 전화를 끊으세요.',
    JSON.stringify({ objective: row.objective, conditions: row.conditions }),
  ].join('\n');
  return {
    model: 'gpt-live-1.1',
    instructions,
    audio: { output: { voice: phoneVoice(cfg, 'openai') } },
    input: [
      {
        type: 'message',
        role: 'developer',
        content: [
          {
            type: 'input_text',
            text: '연결되면 먼저 한국어로 인사하고 의뢰인을 대신해 전화한 AWB AI 비서라고 밝히세요. 용건을 간단히 말하고 상대의 답을 들으세요.',
          },
        ],
      },
    ],
    delegation: {
      type: 'responses',
      responses: {
        model: 'gpt-6-luna',
        tools: [recordResult, finishCall],
        parallel_tool_calls: false,
        instructions:
          'Record the actual answer using record_outcome. Use unconfirmed when unclear. When asked to finish after the farewell, use finish_call.',
      },
    },
  };
}

async function openAiCall(cfg: VoiceConfig, row: VoicePhoneCall) {
  const { phone } = cfg;
  const result = await request(OPENAI, openaiHeaders(cfg), 'POST', {
    session: openAiPhoneSession(cfg, row),
    transport: {
      type: 'sip',
      destination: row.destination,
      trunk: {
        provider_url: phone.openaiSipUrl,
        caller_number: phone.openaiCallerNumber,
        auth: { type: 'digest', username: phone.openaiSipUsername, password: phone.openaiSipPassword },
      },
    },
  });
  return providerId(result.session?.id);
}

async function elevenLabsCall(cfg: VoiceConfig, row: VoicePhoneCall) {
  const agentId = cfg.live.elevenlabsAgentId;
  let agent;
  try {
    agent = await request(ELEVEN + '/agents/' + encodeURIComponent(agentId), elevenHeaders(cfg));
  } catch {
    throw new PhoneProviderError('elevenlabs_agent_unavailable');
  }
  if (agent.conversation_config?.realtime_model !== 'eleven_realtime_v1_max') {
    throw new PhoneProviderError('eleven_realtime_max_agent_required');
  }
  // 고른 전화 목소리는 통화별 override 로 보낸다. 에이전트가 허용하지 않으면 ElevenLabs 가 오류를 내므로
  // 걸기 전에 멈춘다 — 다른 목소리로 몰래 걸지 않는다.
  const voice = phoneVoice(cfg, 'elevenlabs');
  if (voice && !elevenVoiceOverrideAllowed(agent)) throw new PhoneProviderError('elevenlabs_voice_override_not_allowed');
  const result = await request(ELEVEN + '/sip-trunk/outbound-call', elevenHeaders(cfg), 'POST', {
    agent_id: agentId,
    agent_phone_number_id: cfg.phone.elevenlabsPhoneNumberId,
    to_number: row.destination,
    conversation_initiation_client_data: {
      dynamic_variables: { awb_objective: row.objective, awb_conditions: row.conditions },
      ...(voice ? { conversation_config_override: { tts: { voice_id: voice } } } : {}),
    },
  });
  if (result.success === false) throw new PhoneProviderError('provider_rejected_call');
  return providerId(result.conversation_id);
}

async function katCall(cfg: VoiceConfig, row: VoicePhoneCall) {
  const group = katBase(cfg);
  let agent;
  try {
    agent = (await request(group + '/agent/' + encodeURIComponent(cfg.phone.katAgentId), katHeaders(cfg)))
      .result;
  } catch {
    throw new PhoneProviderError('kat_agent_unavailable');
  }
  if (agent?.liveModel !== 'gemini-3.8-live' || agent.direction !== 'OUTBOUND' || agent.status !== 'ACTIVE') {
    throw new PhoneProviderError('kat_outbound_gemini_agent_required');
  }
  const result = await request(
    group + '/ai-outbound/calls',
    { ...katHeaders(cfg), 'Idempotency-Key': row.id },
    'POST',
    {
      agentId: Number(cfg.phone.katAgentId),
      callerChannelId: Number(cfg.phone.katChannelId),
      destination: row.destination,
      inputs: { objective: row.objective, conditions: row.conditions },
    },
  );
  if (result.code && result.code !== '0') throw new PhoneProviderError('provider_rejected_call');
  return providerId(result.result?.requestId);
}

/** 에이전트 보안 설정의 "Voice ID" override 허용 — `platform_settings.overrides.conversation_config_override.tts.voice_id`. */
function elevenVoiceOverrideAllowed(agent: any): boolean {
  return agent?.platform_settings?.overrides?.conversation_config_override?.tts?.voice_id === true;
}

/** KAT 에이전트 목소리 — 통화별로 바꿀 수 없고 에이전트에 고정된다(null 이면 그룹 음성). */
export const KAT_AGENT_VOICES = ['HIGH_FEMALE', 'LOW_FEMALE', 'HIGH_MALE', 'LOW_MALE'] as const;

export interface PhoneAgentVoices {
  /** 연결 정보가 없으면 null. */
  /** error 는 영어 문장, error_status 는 공급자의 HTTP 상태(화면은 이 값으로 번역한다). */
  elevenlabs: null | { voice_id: string; voice_name: string; override_allowed: boolean; error?: string; error_status?: number };
  kat: null | { voice: string | null; error?: string; error_status?: number };
  /** GPT-Live 통화를 거는 KAT Cloud 번호. KAT 키가 없으면 null. */
  kat_numbers: null | KatNumbersView;
}

function agentReadError(err: unknown): { error: string; error_status?: number } {
  const status = err instanceof PhoneProviderError && err.code.startsWith('provider_http_')
    ? Number(err.code.slice('provider_http_'.length)) : NaN;
  return Number.isInteger(status)
    ? { error: `Could not read the agent (HTTP ${status}).`, error_status: status }
    : { error: 'Could not read the agent.' };
}

/**
 * Admin → Voice 의 전화 목소리 — 에이전트에 설정된 목소리를 읽기만 한다(무료 GET). 통화를 걸지 않는다.
 * ElevenLabs 는 목소리 이름(`GET /v1/voices/{id}`)과 통화별 override 허용 여부를 함께 읽는다.
 */
export async function readPhoneAgentVoices(cfg: VoiceConfig): Promise<PhoneAgentVoices> {
  const out: PhoneAgentVoices = { elevenlabs: null, kat: null, kat_numbers: null };
  const jobs: Promise<void>[] = [];
  if (cfg.phone.katApiKey) jobs.push(readKatNumbers(cfg).then((view) => { out.kat_numbers = view; }));
  if (cfg.live.elevenlabsKey && cfg.live.elevenlabsAgentId) {
    jobs.push((async () => {
      try {
        const agent = await request(ELEVEN + '/agents/' + encodeURIComponent(cfg.live.elevenlabsAgentId), elevenHeaders(cfg));
        const voiceId = typeof agent?.conversation_config?.tts?.voice_id === 'string' ? agent.conversation_config.tts.voice_id : '';
        let voiceName = '';
        if (voiceId) {
          voiceName = await request('https://api.elevenlabs.io/v1/voices/' + encodeURIComponent(voiceId), elevenHeaders(cfg))
            .then((voice) => (typeof voice?.name === 'string' ? voice.name : ''))
            .catch(() => '');
        }
        out.elevenlabs = { voice_id: voiceId, voice_name: voiceName, override_allowed: elevenVoiceOverrideAllowed(agent) };
      } catch (err) {
        out.elevenlabs = { voice_id: '', voice_name: '', override_allowed: false, ...agentReadError(err) };
      }
    })());
  }
  if (cfg.phone.katApiKey && cfg.phone.katGroupId && cfg.phone.katAgentId) {
    jobs.push((async () => {
      try {
        const agent = (await request(katBase(cfg) + '/agent/' + encodeURIComponent(cfg.phone.katAgentId), katHeaders(cfg))).result;
        const voice = typeof agent?.voice === 'string' ? agent.voice : null;
        out.kat = { voice };
      } catch (err) {
        out.kat = { voice: null, ...agentReadError(err) };
      }
    })());
  }
  await Promise.all(jobs);
  return out;
}

export function placePhoneCall(cfg: VoiceConfig, row: VoicePhoneCall): Promise<string> {
  switch (row.provider) {
    case 'openai':
      return openAiCall(cfg, row);
    case 'elevenlabs':
      return elevenLabsCall(cfg, row);
    case 'gemini':
      return katCall(cfg, row);
  }
}

const katStatuses: Record<string, PhoneStatus> = {
  ACCEPTED: 'dialing',
  DIALING: 'dialing',
  RINGING: 'dialing',
  CONNECTED: 'connected',
  IN_PROGRESS: 'connected',
  COMPLETED: 'ended',
  FAILED: 'failed',
  CANCELED: 'canceled',
  NO_ANSWER: 'no_answer',
  BUSY: 'no_answer',
  REJECTED: 'no_answer',
};
const elevenStatuses: Record<string, PhoneStatus> = {
  initiated: 'dialing',
  'in-progress': 'connected',
  processing: 'analyzing',
  done: 'ended',
  failed: 'failed',
};

export async function readPhoneProgress(
  cfg: VoiceConfig,
  row: VoicePhoneCall,
): Promise<PhoneProgress | null> {
  if (!row.provider_ref || row.provider === 'openai') return null;
  const ref = encodeURIComponent(row.provider_ref);
  if (row.provider === 'gemini') {
    const detail = (await request(katBase(cfg) + '/ai-outbound/calls/' + ref, katHeaders(cfg))).result;
    const status = katStatuses[detail?.status];
    if (!status) return null;
    if (detail.endReason === 'CUSTOMER_TERMINATED' && status === 'ended') return { status: 'canceled' };
    return { status };
  }
  const detail = await request(ELEVEN + '/conversations/' + ref, elevenHeaders(cfg));
  if (detail.conversation_id !== row.provider_ref) throw new PhoneProviderError('invalid_provider_response');
  const status = elevenStatuses[detail.status];
  if (!status) return null;
  const fields = detail.analysis?.data_collection_results ?? {};
  const result = readResult({
    outcome: fields.awb_outcome?.value,
    summary: fields.awb_summary?.value,
    counterparty_confirmed: fields.awb_counterparty_confirmed?.value,
  });
  return result ? { status, result } : { status };
}

export async function endPhoneCall(cfg: VoiceConfig, row: VoicePhoneCall): Promise<void> {
  const ref = encodeURIComponent(row.provider_ref!);
  if (row.provider === 'openai') {
    await request(OPENAI + '/' + ref + '/hangup', openaiHeaders(cfg), 'POST');
    return;
  }
  if (row.provider === 'gemini') {
    const result = await request(
      katBase(cfg) + '/ai-outbound/calls/' + ref + '/termination',
      katHeaders(cfg),
      'POST',
    );
    if (result.code && result.code !== '0') throw new PhoneProviderError('provider_rejected_hangup');
    return;
  }
  // ElevenLabs' call control is a write-scoped, Enterprise monitoring WebSocket.
  await new Promise<void>((resolve, reject) => {
    const url = 'wss://api.elevenlabs.io/v1/convai/conversations/' + ref + '/monitor';
    const socket = new WebSocket(url, { headers: elevenHeaders(cfg) });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.close();
      if (ok) resolve();
      else reject(new PhoneProviderError('elevenlabs_monitor_required'));
    };
    const timer = setTimeout(() => finish(false), 8_000);
    socket.addEventListener(
      'open',
      () => {
        try {
          socket.send(JSON.stringify({ command_type: 'end_call' }));
          finish(true); // Poll the conversation to confirm actual termination.
        } catch {
          finish(false);
        }
      },
      { once: true },
    );
    socket.addEventListener('error', () => finish(false), { once: true });
    socket.addEventListener('close', () => finish(false), { once: true });
  });
}
