import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, MoreThanOrEqual } from 'typeorm';
import { createHash, timingSafeEqual } from 'node:crypto';
import { Account } from '../../entities/Account';
import { PhoneOutcome, PhoneProvider, PhoneStatus, VoicePhoneCall } from '../../entities/VoicePhoneCall';
import { flushSqljs } from '../../db';
import { loadVoiceConfig, type VoiceConfig } from './voice-config';
import {
  dialNumber,
  endPhoneCall,
  finalPhoneStatuses,
  phoneOptions,
  PhoneProviderError,
  placePhoneCall,
  readPhoneProgress,
  readResult,
} from './voice-phone-providers';
import { monitorOpenAiCall } from './voice-phone-monitor';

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

  constructor(@InjectDataSource() private readonly db: DataSource) {}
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
        repo.create({ ...match, ...input, status: 'dispatching', provider_ref: null }),
      );
      return { row, newCall: true };
    });
    if (!claimed.newCall) return view(claimed.row);
    const row = claimed.row;
    // Persist the reservation before the non-idempotent external action, including across a process crash.
    await flushSqljs(this.db, true);
    let ref: string;
    try {
      ref = await placePhoneCall(cfg, row);
    } catch (err) {
      const ambiguous = !(err instanceof PhoneProviderError) || err.ambiguous;
      await this.calls.update(
        { id: row.id, status: In(ACTIVE) },
        { status: ambiguous ? 'unknown' : 'failed', error: code(err) },
      );
      await flushSqljs(this.db);
      return view(await this.byId(accountId, userId, row.id));
    }
    await this.calls.update({ id: row.id }, { provider_ref: ref });
    await this.calls.update({ id: row.id, status: 'dispatching' }, { status: 'dialing' });
    await flushSqljs(this.db, true);
    const current = await this.byId(accountId, userId, row.id);
    if (current.provider === 'openai') this.monitor(current, cfg);
    if (current.status === 'canceling') await this.terminate(current, cfg);
    return view(await this.byId(accountId, userId, row.id));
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
    try {
      await endPhoneCall(cfg, row);
    } catch (err) {
      // Preserve the live status and let the user retry termination without starting a new call.
      await this.calls.update({ id: row.id, status: 'canceling' }, { status: 'unknown', error: code(err) });
      await flushSqljs(this.db);
      throw new ServiceUnavailableException(code(err));
    }
    // OpenAI's hangup endpoint acknowledges termination; other providers expose final status on poll.
    if (row.provider === 'openai')
      await this.calls.update({ id: row.id, status: 'canceling' }, { status: 'canceled', error: '' });
    await flushSqljs(this.db);
  }

  private async refresh(row: VoicePhoneCall) {
    if (finalPhoneStatuses.includes(row.status)) return;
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

  onModuleDestroy() {
    this.destroyed = true;
    clearInterval(this.timer);
    for (const close of this.monitors.values()) close();
    this.monitors.clear();
  }
}
