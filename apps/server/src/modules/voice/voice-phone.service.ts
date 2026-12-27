import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, IsNull, MoreThanOrEqual } from 'typeorm';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type WebSocket from 'ws';
import { publicBaseUrl } from '../../common/public-url';
import { Account } from '../../entities/Account';
import { PhoneOutcome, PhoneProvider, PhoneStatus, VoicePhoneCall } from '../../entities/VoicePhoneCall';
import { flushSqljs } from '../../db';
import { LogService } from '../../services/log.service';
import { checkLiveProvider } from './live-check';
import { loadVoiceConfig, type VoiceConfig } from './voice-config';
import {
  dialNumber,
  endPhoneCall,
  finalPhoneStatuses,
  openAiPhoneRoute,
  openAiPhoneSession,
  phoneOptions,
  PhoneProviderError,
  placePhoneCall,
  readPhoneProgress,
  readResult,
  requireKatStreamNumber,
} from './voice-phone-providers';
import { bridgePhoneStream, type LiveConnect, type PhoneBridge } from './voice-phone-bridge';
import {
  endKatStreamCall,
  findKatProject,
  katCallerNumber,
  placeKatStreamCall,
  readKatSecrets,
  readKatStreamCall,
  signedKatCall,
} from './voice-phone-kat-stream';
import { monitorOpenAiCall } from './voice-phone-monitor';

/** KAT Cloud 가 통화 음성을 보내는 주소의 앞부분. 뒤에 통화 ID 가 붙는다(voice-phone-upgrade.ts). */
export const PHONE_STREAM_PATH = '/api/voice/phone/stream/';

const ACTIVE: PhoneStatus[] = ['dispatching', 'dialing', 'connected', 'canceling', 'analyzing', 'unknown'];
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const providers = ['openai', 'gemini', 'elevenlabs'];
const code = (error: unknown) =>
  error instanceof PhoneProviderError ? error.code : 'provider_connection_unknown';

export interface PhoneCallRequest {
  request_id: string;
  provider: PhoneProvider;
  destination: string;
  objective: string;
  conditions?: string;
}

function parseRequest(value: unknown): Required<PhoneCallRequest> {
  const data = value as Partial<PhoneCallRequest> | null;
  if (
    !data ||
    typeof data.request_id !== 'string' ||
    !UUID.test(data.request_id) ||
    !providers.includes(data.provider ?? '')
  ) {
    throw new BadRequestException('invalid_phone_request');
  }
  const objective = typeof data.objective === 'string' ? data.objective.trim() : '';
  if (
    !objective ||
    objective.length > 4000 ||
    (data.conditions !== undefined && typeof data.conditions !== 'string')
  )
    throw new BadRequestException('invalid_phone_objective');
  const conditions = data.conditions?.trim() ?? '';
  if (conditions.length > 4000) throw new BadRequestException('invalid_phone_conditions');
  let destination: string;
  try {
    destination = dialNumber(data.destination, data.provider!);
  } catch (err) {
    throw new BadRequestException(code(err));
  }
  return {
    request_id: data.request_id.toLowerCase(),
    provider: data.provider!,
    destination,
    objective,
    conditions,
  };
}

function view(row: VoicePhoneCall) {
  const {
    id,
    request_id,
    provider,
    destination,
    objective,
    conditions,
    status,
    outcome,
    summary,
    error,
    created_at,
    updated_at,
  } = row;
  return {
    id,
    request_id,
    provider,
    destination,
    objective,
    conditions,
    status,
    outcome,
    summary,
    error,
    created_at,
    updated_at,
  };
}

@Injectable()
export class VoicePhoneService implements OnModuleInit, OnModuleDestroy {
  private monitors = new Map<string, () => void>();
  private timer?: NodeJS.Timeout;
  private sweeping = false;
  private destroyed = false;
  /** 음성을 중계하는 중인 통화. null 은 접속을 받는 중(아직 소켓이 열리지 않음). */
  private bridges = new Map<string, PhoneBridge | null>();
  /** 걸기 전에 받아 둔 KAT 서명 비밀값 — 상대가 받은 뒤 5초 안에 접속을 확인해야 한다. 메모리에만 둔다. */
  private streamSecrets = new Map<string, string[]>();
  /** 테스트가 가짜 GPT-Live 소켓을 끼우는 자리. */
  liveConnect?: LiveConnect;

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    @Optional() private readonly logs?: LogService,
  ) {}
  private get calls() {
    return this.db.getRepository(VoicePhoneCall);
  }

  private async owner(accountId: string, userId: string, manager = this.db.manager, lock = false) {
    if (!accountId || !userId) throw new ForbiddenException('phone_account_required');
    const locked = lock && ['postgres', 'mysql', 'mariadb'].includes(this.db.options.type);
    const owned = await manager.getRepository(Account).findOne({
      where: { id: accountId, owner_user_id: userId },
      select: { id: true },
      ...(locked ? { lock: { mode: 'pessimistic_write' as const } } : {}),
    });
    if (!owned) throw new ForbiddenException('phone_account_not_owned');
  }

  private async byId(accountId: string, userId: string, id: string) {
    if (!UUID.test(id)) throw new NotFoundException('phone_call_not_found');
    const row = await this.calls.findOneBy({ id, account_id: accountId, user_id: userId });
    if (!row) throw new NotFoundException('phone_call_not_found');
    return row;
  }

  async options(accountId: string, userId: string) {
    await this.owner(accountId, userId);
    return phoneOptions(await loadVoiceConfig(this.db));
  }

  async list(accountId: string, userId: string) {
    await this.owner(accountId, userId);
    return {
      calls: (
        await this.calls.find({
          where: { account_id: accountId, user_id: userId },
          order: { created_at: 'DESC' },
          take: 50,
        })
      ).map(view),
    };
  }

  async get(accountId: string, userId: string, id: string) {
    await this.owner(accountId, userId);
    const row = await this.byId(accountId, userId, id);
    await this.refresh(row);
    return view(await this.byId(accountId, userId, id));
  }

  async create(accountId: string, userId: string, value: unknown) {
    const input = parseRequest(value);
    const cfg = await loadVoiceConfig(this.db);
    // Lock the account for both the idempotency lookup and quota reservation. sql.js serializes transactions.
    const claimed = await this.db.transaction(async (m: EntityManager) => {
      await this.owner(accountId, userId, m, true);
      const repo = m.getRepository(VoicePhoneCall);
      const match = { account_id: accountId, user_id: userId, request_id: input.request_id };
      const old = await repo.findOneBy(match);
      if (old) {
        if (
          old.provider !== input.provider ||
          old.destination !== input.destination ||
          old.objective !== input.objective ||
          old.conditions !== input.conditions
        ) {
          throw new ConflictException('phone_request_id_reused');
        }
        return { row: old, newCall: false };
      }
      const options = phoneOptions(cfg);
      if (!options.providers[input.provider])
        throw new ServiceUnavailableException('phone_provider_not_configured');
      const now = new Date();
      const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      const count = await repo.countBy({ account_id: accountId, created_at: MoreThanOrEqual(month) });
      if (count >= options.monthly_call_limit)
        throw new HttpException('phone_monthly_call_limit_reached', 429);
      const row = await repo.save(
        repo.create({
          ...match,
          ...input,
          transport: input.provider === 'openai' && openAiPhoneRoute(cfg.phone) === 'kat' ? 'kat' : '',
          status: 'dispatching',
          provider_ref: null,
        }),
      );
      return { row, newCall: true };
    });
    if (!claimed.newCall) return view(claimed.row);
    const row = claimed.row;
    // Persist the reservation before the non-idempotent external action, including across a process crash.
    await flushSqljs(this.db, true);
    let ref: string;
    try {
      ref = await (row.transport === 'kat' ? this.placeKatCall(cfg, row) : placePhoneCall(cfg, row));
    } catch (err) {
      const ambiguous = !(err instanceof PhoneProviderError) || err.ambiguous;
      await this.calls.update(
        { id: row.id, status: In(ACTIVE) },
        { status: ambiguous ? 'unknown' : 'failed', error: code(err) },
      );
      await flushSqljs(this.db);
      if (!ambiguous) this.streamSecrets.delete(row.id);
      return view(await this.byId(accountId, userId, row.id));
    }
    await this.calls.update({ id: row.id }, { provider_ref: ref });
    await this.calls.update({ id: row.id, status: 'dispatching' }, { status: 'dialing' });
    await flushSqljs(this.db, true);
    const current = await this.byId(accountId, userId, row.id);
    if (current.provider === 'openai' && !current.transport) this.monitor(current, cfg);
    if (current.status === 'canceling') await this.terminate(current, cfg);
    return view(await this.byId(accountId, userId, row.id));
  }

  private async placeKatCall(cfg: VoiceConfig, row: VoicePhoneCall): Promise<string> {
    let ready;
    try {
      ready = await this.prepareKatCall(cfg, row);
    } catch (err) {
      // 아직 걸지 않았다. 응답이 끊겼어도 전화가 울렸을 가능성은 없으므로 "확인 불가" 가 아니라 실패다.
      throw new PhoneProviderError(err instanceof PhoneProviderError && !err.ambiguous ? err.code : 'kat_stream_unavailable');
    }
    return placeKatStreamCall(cfg, row, ready.line, ready.streamUrl);
  }

  /** 요금이 붙기 전에 확인할 수 있는 것을 모두 확인한다 — 상대가 받은 뒤에 알면 빈 전화가 된다. */
  private async prepareKatCall(cfg: VoiceConfig, row: VoicePhoneCall) {
    const base = publicBaseUrl();
    if (!base.startsWith('https://')) throw new PhoneProviderError('phone_public_url_required');
    requireKatStreamNumber(row.destination);
    const [project, live] = await Promise.all([findKatProject(cfg), checkLiveProvider(cfg.live, 'openai')]);
    const line = { groupId: project.groupId, from: katCallerNumber(cfg, project) };
    if (!live.ok) {
      throw new PhoneProviderError(
        live.code === 'key_rejected' || live.code === 'no_key' ? 'openai_live_key_rejected'
          : live.code === 'model_unavailable' ? 'openai_live_model_unavailable' : 'openai_live_unavailable',
      );
    }
    this.streamSecrets.set(row.id, await readKatSecrets(cfg, line.groupId));
    return { line, streamUrl: 'wss://' + base.slice('https://'.length) + PHONE_STREAM_PATH + row.id };
  }

  /**
   * KAT Cloud 가 통화 음성을 보내려고 접속했다. 우리가 건 통화이고 KAT 의 서명이 맞을 때만 받는다. 받으면 소켓을 넘길
   * 함수를 돌려준다. `release` 는 소켓이 열리지 못했을 때 자리를 비운다.
   */
  async acceptStream(id: string, headers: IncomingHttpHeaders) {
    if (this.destroyed || !UUID.test(id) || this.bridges.has(id)) return null;
    const row = await this.calls.findOneBy({
      id,
      transport: 'kat',
      status: In(['dispatching', 'dialing', 'connected', 'unknown']),
    });
    if (!row || (row.provider_ref && row.provider_ref !== headers['x-kat-call-id'])) return null;
    const cfg = await loadVoiceConfig(this.db);
    // 비밀값은 접속마다 바뀌지 않는다. 재시작했거나 그 사이 재발급했을 때만 다시 받는다.
    let callId = signedKatCall(headers, this.streamSecrets.get(id) ?? []);
    if (!callId) callId = signedKatCall(headers, await readKatSecrets(cfg, (await findKatProject(cfg)).groupId));
    if (!callId) this.logs?.warn('Voice', 'Phone call audio with an invalid signature was refused', { call: id });
    if (!callId || this.destroyed || this.bridges.has(id)) return null;
    this.bridges.set(id, null);
    // 거는 요청의 응답을 잃었어도 서명된 접속이 통화 ID 를 알려 준다.
    if (!row.provider_ref) await this.calls.update({ id, provider_ref: IsNull() }, { provider_ref: callId });
    return {
      open: (socket: WebSocket) => this.bridge(row, cfg, socket),
      release: () => {
        if (this.bridges.get(id) === null) this.bridges.delete(id);
      },
    };
  }

  private bridge(row: VoicePhoneCall, cfg: VoiceConfig, line: WebSocket) {
    const { id } = row;
    if (this.destroyed) return line.terminate();
    const bridge = bridgePhoneStream({
      line,
      session: openAiPhoneSession(cfg, row),
      apiKey: cfg.live.openaiKey,
      connect: this.liveConnect,
      events: {
        connected: async () => {
          await this.calls.update(
            { id, status: In(['dispatching', 'dialing', 'unknown']) },
            { status: 'connected', error: '' },
          );
        },
        result: async (outcome, summary, receipt) => {
          await this.storeResult({ id }, receipt, { outcome, summary });
          await flushSqljs(this.db);
        },
        hungUp: async () => {
          await this.calls.update(
            { id, status: In(['dispatching', 'dialing', 'connected', 'unknown']) },
            { status: 'analyzing' },
          );
        },
        done: async ({ error, spoke }) => {
          if (error) this.logs?.warn('Voice', 'Phone call bridge ended early', { call: id, error });
          try {
            await this.calls.update({ id, status: 'canceling' }, { status: 'canceled', error: '' });
            await this.calls.update({ id, status: In(ACTIVE) }, { status: error && !spoke ? 'failed' : 'ended', error });
            await flushSqljs(this.db);
          } finally {
            this.bridges.delete(id);
            this.streamSecrets.delete(id);
          }
        },
        problem: (problem) => this.logs?.warn('Voice', 'Phone call event was rejected', { call: id, problem }),
      },
    });
    this.bridges.set(id, bridge);
  }

  async cancel(accountId: string, userId: string, id: string) {
    await this.owner(accountId, userId);
    const row = await this.byId(accountId, userId, id);
    if (finalPhoneStatuses.includes(row.status) || row.status === 'analyzing') return view(row);
    if (!row.provider_ref && row.status === 'unknown')
      throw new ConflictException('provider_call_id_unknown');
    if (row.status !== 'canceling') {
      const claim = await this.calls.update({ id, status: row.status }, { status: 'canceling' });
      if (!claim.affected) return this.get(accountId, userId, id);
    }
    const current = await this.byId(accountId, userId, id);
    if (current.provider_ref && current.status === 'canceling')
      await this.terminate(current, await loadVoiceConfig(this.db));
    return view(await this.byId(accountId, userId, id));
  }

  private async terminate(row: VoicePhoneCall, cfg: VoiceConfig) {
    // 중계 중인 통화는 소켓을 닫는 것으로도 끊긴다. KAT 에도 알려 두되 그 답을 기다리지 않는다.
    const bridge = this.bridges.get(row.id);
    if (bridge) {
      void this.endKatCall(cfg, row).catch(() => undefined);
      return bridge.hangUp();
    }
    try {
      await (row.transport === 'kat' ? this.endKatCall(cfg, row) : endPhoneCall(cfg, row));
    } catch (err) {
      // Preserve the live status and let the user retry termination without starting a new call.
      await this.calls.update({ id: row.id, status: 'canceling' }, { status: 'unknown', error: code(err) });
      await flushSqljs(this.db);
      throw new ServiceUnavailableException(code(err));
    }
    // OpenAI's hangup endpoint acknowledges termination; other providers expose final status on poll.
    if (row.provider === 'openai' && !row.transport)
      await this.calls.update({ id: row.id, status: 'canceling' }, { status: 'canceled', error: '' });
    await flushSqljs(this.db);
  }

  private async endKatCall(cfg: VoiceConfig, row: VoicePhoneCall) {
    await endKatStreamCall(cfg, (await findKatProject(cfg)).groupId, row);
  }

  private async refresh(row: VoicePhoneCall) {
    if (finalPhoneStatuses.includes(row.status)) return;
    // 음성을 중계하는 동안의 상태는 소켓이 안다.
    if (this.bridges.has(row.id)) return;
    if (!row.provider_ref) {
      if (row.status !== 'unknown' && Date.now() - row.created_at.getTime() > 60_000) {
        await this.calls.update(
          { id: row.id, status: row.status },
          { status: 'unknown', error: 'provider_call_id_unknown' },
        );
      }
      return;
    }
    const cfg = await loadVoiceConfig(this.db);
    if (row.transport === 'kat') return this.refreshKat(row, cfg);
    if (row.provider === 'openai') {
      // OpenAI limits ringing to 3 minutes and the established call to 2 hours.
      if (Date.now() - row.created_at.getTime() > 125 * 60_000) {
        if (row.status !== 'unknown') {
          await this.calls.update(
            { id: row.id, status: row.status },
            { status: 'unknown', error: 'provider_monitor_interrupted' },
          );
        }
        return;
      }
      this.monitor(row, cfg);
      return;
    }
    let progress;
    try {
      progress = await readPhoneProgress(cfg, row);
    } catch {
      return;
    } // A failed status lookup says nothing about whether a telephone rang.
    if (!progress) return;
    const terminal = finalPhoneStatuses.includes(progress.status);
    let status = progress.status;
    if (row.status === 'canceling' && !terminal) status = 'canceling';
    if (row.status === 'connected' && status === 'dialing') status = 'connected';
    await this.calls.update({ id: row.id, status: row.status }, { status, error: '', ...progress.result });
    if (terminal) await flushSqljs(this.db);
  }

  private async refreshKat(row: VoicePhoneCall, cfg: VoiceConfig) {
    let progress;
    try {
      progress = await readKatStreamCall(cfg, (await findKatProject(cfg)).groupId, row);
    } catch {
      return;
    }
    // 묻는 사이에 접속이 들어왔으면 소켓이 아는 상태가 더 새롭다.
    if (!progress || this.bridges.has(row.id)) return;
    const terminal = finalPhoneStatuses.includes(progress.status);
    if (row.status === 'canceling') {
      if (!terminal) return;
      progress = { status: 'canceled' as const, error: '' };
    }
    if (terminal) this.streamSecrets.delete(row.id);
    await this.calls.update({ id: row.id, status: row.status }, progress);
    if (terminal) await flushSqljs(this.db);
  }

  private monitor(row: VoicePhoneCall, cfg: VoiceConfig, attempt = 0) {
    if (
      this.destroyed ||
      this.monitors.has(row.id) ||
      !row.provider_ref ||
      !cfg.live.openaiKey ||
      Date.now() - row.created_at.getTime() > 125 * 60_000
    )
      return;
    const close = monitorOpenAiCall(row.provider_ref, cfg.live.openaiKey, {
      status: async (status) => {
        if (status === 'connected') {
          await this.calls.update({ id: row.id, status: In(['dialing', 'unknown']) }, { status, error: '' });
        } else {
          await this.calls.update(
            { id: row.id, status: In(ACTIVE) },
            { status, error: status === 'unknown' ? 'provider_monitor_interrupted' : '' },
          );
        }
        if (finalPhoneStatuses.includes(status)) await flushSqljs(this.db);
      },
      result: async (outcome, summary, receipt) => {
        await this.storeResult({ id: row.id }, receipt, { outcome, summary });
        await flushSqljs(this.db);
      },
      finish: async () => {
        await endPhoneCall(cfg, row);
        await this.calls.update({ id: row.id, status: In(ACTIVE) }, { status: 'ended', error: '' });
        await flushSqljs(this.db);
      },
      disconnected: (interrupted) => {
        this.monitors.delete(row.id);
        if (!interrupted || this.destroyed) return;
        // Reattach within the three-second event replay window on a transient outage.
        // Back off to the ordinary reconciliation interval when the upstream remains unavailable.
        const wait = Math.min(30_000, 400 * 2 ** Math.min(attempt, 7));
        const retry = setTimeout(async () => {
          this.monitors.delete(row.id);
          try {
            const current = await this.calls.findOneBy({ id: row.id });
            if (current && ACTIVE.includes(current.status))
              this.monitor(current, await loadVoiceConfig(this.db), attempt + 1);
          } catch {
            /* The background reconciliation loop retries database and settings failures. */
          }
        }, wait);
        retry.unref();
        this.monitors.set(row.id, () => clearTimeout(retry));
      },
    });
    this.monitors.set(row.id, close);
  }

  async katResult(authorization: string, agent: string, call: string, receipt: string, body: unknown) {
    const cfg = await loadVoiceConfig(this.db);
    const secret = cfg.phone.katResultSecret;
    const hash = (s: string) => createHash('sha256').update(s).digest();
    if (
      secret.length < 32 ||
      !timingSafeEqual(hash(authorization), hash('Bearer ' + secret)) ||
      agent !== cfg.phone.katAgentId
    ) {
      throw new UnauthorizedException();
    }
    const match = /^ao([\da-f]{8})([\da-f]{4})([\da-f]{4})([\da-f]{4})([\da-f]{12})$/i.exec(call);
    const result = readResult(body);
    if (!match || !/^[\da-f]{40}$/i.test(receipt) || !result)
      throw new BadRequestException('invalid_phone_result');
    const ref = match.slice(1).join('-').toLowerCase();
    await this.storeResult({ provider: 'gemini', provider_ref: ref }, receipt.toLowerCase(), result);
    await flushSqljs(this.db);
    return { recorded: true };
  }

  private async storeResult(
    where: { id: string } | { provider: PhoneProvider; provider_ref: string },
    receipt: string,
    result: { outcome: PhoneOutcome; summary: string },
  ) {
    await this.db.transaction(async (m: EntityManager) => {
      const repo = m.getRepository(VoicePhoneCall);
      const lock = ['postgres', 'mysql', 'mariadb'].includes(this.db.options.type);
      const row = await repo.findOne({
        where,
        ...(lock ? { lock: { mode: 'pessimistic_write' as const } } : {}),
      });
      if (!row) throw new NotFoundException('phone_call_not_found');
      const receipts: string[] = JSON.parse(row.result_receipts);
      if (receipts.includes(receipt)) return;
      if (row.created_at.getTime() < Date.now() - 24 * 60 * 60_000 || receipts.length >= 100)
        throw new ConflictException('phone_result_closed');
      receipts.push(receipt);
      await repo.update(row.id, { ...result, result_receipts: JSON.stringify(receipts) });
    });
  }

  onModuleInit() {
    const reconcile = async () => {
      if (this.sweeping || this.destroyed) return;
      this.sweeping = true;
      try {
        const rows = await this.calls.find({
          where: { status: In(ACTIVE), created_at: MoreThanOrEqual(new Date(Date.now() - 24 * 60 * 60_000)) },
        });
        for (let i = 0; i < rows.length && !this.destroyed; i += 6) {
          await Promise.allSettled(rows.slice(i, i + 6).map((row) => this.refresh(row)));
        }
      } finally {
        this.sweeping = false;
      }
    };
    this.timer = setInterval(() => {
      void reconcile().catch(() => undefined);
    }, 30_000);
    this.timer.unref();
    void reconcile().catch(() => undefined);
  }

  async onModuleDestroy() {
    this.destroyed = true;
    clearInterval(this.timer);
    for (const close of this.monitors.values()) close();
    this.monitors.clear();
    // 재시작하면 중계를 이을 수 없다. 소켓을 닫아 전화를 끊고 그 사실을 통화에 남긴다.
    await Promise.allSettled([...this.bridges.values()].map((bridge) => bridge?.destroy()));
  }
}
