import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, UnauthorizedException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, In, LessThanOrEqual } from 'typeorm';
import { randomBytes, randomUUID } from 'node:crypto';
import { Account } from '../../entities/Account';
import { User } from '../../entities/User';
import { WellnessConnection } from '../../entities/WellnessConnection';
import { decryptStrict, encrypt, keyedDigest } from '../../services/encryption.service';
import { oauthCallbackBase } from '../../common/public-url';
import { WELLNESS_APPS, WELLNESS_ROUTES, wellnessRoute } from './wellness.catalog';
import { WellnessService, type IngestResult } from './wellness.service';
import { cleanText, type WellnessBatch } from './wellness.types';
import { wellnessKeyConnector } from './connectors/registry';
import { createWellnessRequest, WellnessProviderError, type WellnessRequest } from './connectors/http';
import type { ProviderToken, WellnessCursor, WellnessKeyConnector } from './connectors/connector';
import { parseWellnessFile } from './import/files';
import { healthAutoExportBatches } from './import/health-auto-export';

export const WELLNESS_INGEST_PATH = '/api/wellness/ingest';
export const WELLNESS_HAE_PATH = '/api/wellness/ingest/health-auto-export';
export const INGEST_TOKEN_PREFIX = 'awbh_';

/** 화면이 문장으로 바꾸는 고정 코드. 공급자 응답 원문 · 수치 · 키는 어디에도 남기지 않는다. */
export type WellnessErrorCode = '' | 'key_rejected' | 'rate_limited' | 'provider_unavailable' | 'invalid_key' | 'failed';

interface ConnectionData {
  /** 소유자가 붙여 넣은 공급자 개인 API 키(키 경로). */
  key?: string;
  token?: ProviderToken;
  cursor?: WellnessCursor;
}
const nowIso = () => new Date().toISOString();
const readData = (encrypted: string): ConnectionData => JSON.parse(decryptStrict(encrypted));
const INTERVALS = [15, 30, 60, 180, 360, 720, 1440];
const BACKFILL_DAYS = 365;
const MAX_REQUESTS_PER_RUN = 40;

@Injectable()
export class WellnessConnectionsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Wellness');
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;
  /** 수신 토큰별 최근 요청 시각 — 잘못 설정된 자동화가 서버를 두드리지 못하게 한다. */
  private readonly ingestHits = new Map<string, number[]>();
  /** 테스트가 공급자 응답을 대신할 수 있게 한다. */
  fetchImpl: typeof fetch = (input, init) => fetch(input, init);

  constructor(@InjectDataSource() private readonly ds: DataSource, private readonly wellness: WellnessService) {}
  onModuleInit() { this.timer = setInterval(() => { void this.tick().catch(() => {}); }, 60_000); this.timer.unref(); }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  private repo() { return this.ds.getRepository(WellnessConnection); }

  // ── 소유권 ─────────────────────────────────────────────────────────────────

  /** 건강 데이터는 계정 소유자 본인만 본다. 관리자 권한이나 이후의 조직 구성원 자격으로는 열리지 않는다. */
  async assertOwner(accountId: string | null | undefined, userId: string | null | undefined): Promise<void> {
    const account = accountId && userId ? await this.ds.getRepository(Account).findOne({ where: { id: accountId }, select: ['id', 'owner_user_id'] }) : null;
    if (!account || account.owner_user_id !== userId) throw new ForbiddenException('건강 데이터는 계정 소유자만 볼 수 있습니다.');
  }
  private async activeOwner(accountId: string): Promise<User | null> {
    const account = await this.ds.getRepository(Account).findOne({ where: { id: accountId }, select: ['id', 'owner_user_id'] });
    return account?.owner_user_id ? this.ds.getRepository(User).findOneBy({ id: account.owner_user_id, status: 'active' }) : null;
  }
  private async owned(accountId: string, id: string): Promise<WellnessConnection> {
    const row = /^[0-9a-f-]{36}$/i.test(String(id)) ? await this.repo().findOneBy({ id, account_id: accountId }) : null;
    if (!row) throw new NotFoundException('연결을 찾을 수 없습니다.');
    return row;
  }

  // ── 보기 ───────────────────────────────────────────────────────────────────

  private view(row: WellnessConnection, coverage?: { workouts: number; sleep: number; metrics: number; latest: string | null; apps: string[] }) {
    const route = WELLNESS_ROUTES.find(r => r.id === row.provider);
    const data = readData(row.encrypted_data);
    return {
      id: row.id, provider: row.provider, kind: route?.kind || 'push', label: row.label, status: row.status,
      // 기기 연결은 앱이 만든 설치 id 로 "이 폰의 연결"을 찾는다(Health Connect). 다른 경로의 외부 계정 id 는 내보내지 않는다.
      device_id: route?.kind === 'device' ? row.external_account || '' : '',
      // 키 경로는 키가 있어야 수집할 수 있다. 기기 · 파일 연결은 받을 준비가 되면 곧 ready 다.
      ready: row.status !== 'disconnected' && (route?.kind === 'key' ? !!data.key : true),
      auto_sync: row.auto_sync, interval_minutes: row.interval_minutes, agent_access: row.agent_access,
      synced_at: row.synced_at, next_sync_at: row.next_sync_at, last_error: row.last_error, last_result: row.last_result,
      revision: row.revision, created_at: row.created_at,
      records: coverage ? { workouts: coverage.workouts, sleep: coverage.sleep, metrics: coverage.metrics } : { workouts: 0, sleep: 0, metrics: 0 },
      latest_date: coverage?.latest || null, source_apps: coverage?.apps || [],
    };
  }

  /** 연결된 앱 화면의 한 번 조회: 경로 · 앱 카탈로그 · 내 연결 · 수신 주소. */
  async list(accountId: string, origin?: string) {
    const [rows, coverage] = await Promise.all([
      this.repo().find({ where: { account_id: accountId }, order: { created_at: 'ASC' } }),
      this.wellness.coverage(accountId),
    ]);
    let base = ''; try { base = oauthCallbackBase(origin); } catch { /* 공개 주소를 모르면 화면이 안내한다. */ }
    return {
      routes: WELLNESS_ROUTES, apps: WELLNESS_APPS,
      connections: rows.map(row => this.view(row, coverage.get(row.id))),
      ingest_url: base ? `${base}${WELLNESS_INGEST_PATH}` : '',
      health_auto_export_url: base ? `${base}${WELLNESS_HAE_PATH}` : '',
    };
  }

  /** 에이전트 읽기용 요약: 어떤 앱이 연결돼 있고 언제 마지막으로 받았는지(키 · 토큰 없음). */
  async sources(accountId: string, scope: { agent?: boolean } = {}) {
    const [rows, coverage] = await Promise.all([this.repo().find({ where: { account_id: accountId }, order: { created_at: 'ASC' } }), this.wellness.coverage(accountId)]);
    return {
      connections: rows.filter(row => row.status !== 'disconnected').map(row => {
        const c = coverage.get(row.id); const readable = !scope.agent || row.agent_access;
        return {
          id: row.id, provider: row.provider, name: WELLNESS_ROUTES.find(r => r.id === row.provider)?.name || row.provider, label: row.label, status: row.status,
          synced_at: row.synced_at, last_error: row.last_error, agent_access: row.agent_access,
          ...(readable ? { records: c ? { workouts: c.workouts, sleep: c.sleep, metrics: c.metrics } : { workouts: 0, sleep: 0, metrics: 0 }, latest_date: c?.latest || null, source_apps: c?.apps || [] } : {}),
        };
      }),
    };
  }

  // ── 만들기 · 고치기 · 끊기 ──────────────────────────────────────────────────

  private newToken() {
    const token = `${INGEST_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
    return { token, hash: keyedDigest('wellness-ingest', token) };
  }
  private connectorFor(provider: string): WellnessKeyConnector {
    const connector = wellnessKeyConnector(provider);
    if (!connector) throw new BadRequestException('지원하지 않는 연결 경로입니다.');
    return connector;
  }

  /**
   * 연결을 만든다. 키 경로는 붙여 넣은 개인 API 키를 공급자에게 확인받은 뒤 저장하고(이미 연결이 있으면
   * 키만 바꾼다), 기기 · 자동화 경로는 여기서 한 번만 보여 주는 수신 토큰을 받는다.
   */
  async create(accountId: string, body: any) {
    const route = wellnessRoute(String(body?.provider || ''));
    if (!route.available) throw new BadRequestException('아직 직접 연결할 수 없는 경로입니다.');
    const label = cleanText(body?.label, 80);
    if (route.kind === 'key') return this.connectKey(accountId, route.id, typeof body?.api_key === 'string' ? body.api_key.trim() : '', label, route.agent_default);
    if (route.kind === 'file') return { connection: this.view(await this.fileConnection(accountId)) };
    const device = cleanText(body?.device_id, 80);
    let row = device ? await this.repo().findOneBy({ account_id: accountId, provider: route.id, external_account: device }) : null;
    const { token, hash } = this.newToken();
    row = await this.repo().save({ ...(row || {}), account_id: accountId, provider: route.id, label: label || row?.label || route.name, external_account: device || row?.external_account || '',
      encrypted_data: row?.encrypted_data || encrypt(JSON.stringify({})), ingest_token_hash: hash, status: row?.synced_at ? 'connected' : 'pending', auto_sync: false,
      agent_access: row ? row.agent_access : route.agent_default, next_sync_at: null, last_error: '', failures: 0, revision: (row?.revision ?? -1) + 1 });
    return { connection: this.view(row), ingest_token: token };
  }

  /** 키를 확인받고 저장한다. 같은 경로의 연결이 있으면 그 행의 키를 바꾼다(키는 최대 1년마다 새로 만든다). */
  private async connectKey(accountId: string, provider: string, key: string, label: string, agentDefault: boolean) {
    const connector = this.connectorFor(provider);
    if (!connector.validKey(key)) throw new BadRequestException('invalid_key');
    const existing = await this.repo().findOne({ where: { account_id: accountId, provider }, order: { created_at: 'ASC' } });
    if (existing && existing.lease_until > nowIso()) throw new ConflictException('지금 수집 중입니다. 잠시 후 다시 시도하세요.');
    const request = createWellnessRequest(connector.hosts, this.fetchImpl);
    let token: ProviderToken; let identity: { id: string; name: string; time_zone?: string };
    try {
      token = await connector.token(key, request, Date.now());
      identity = await connector.identify(token, request);
    } catch (error) {
      const { code } = this.errorCode(error);
      this.logger.warn(`key check failed provider=${provider} code=${code}`);
      throw new BadRequestException(code);
    }
    const cursor: WellnessCursor = { ...(existing ? readData(existing.encrypted_data).cursor : {}), ...(identity.time_zone ? { tz: identity.time_zone } : {}) };
    const row = await this.repo().save({ ...(existing || {}), account_id: accountId, provider, label: label || existing?.label || identity.name || wellnessRoute(provider).name,
      external_account: identity.id || existing?.external_account || '', encrypted_data: encrypt(JSON.stringify({ key, token, cursor })), ingest_token_hash: null,
      status: 'connected', auto_sync: true, interval_minutes: existing?.interval_minutes || 60, agent_access: existing ? existing.agent_access : agentDefault,
      next_sync_at: nowIso(), last_error: '', failures: 0, lease_token: '', lease_until: '', revision: (existing?.revision ?? -1) + 1 });
    // 돌아온 화면에 곧바로 기록이 보이도록 첫 수집을 바로 시작한다(실패는 연결 상태에 남는다).
    setTimeout(() => { void this.sync(accountId, row.id).catch(() => {}); }, 0).unref();
    return { connection: this.view(row) };
  }
  private async fileConnection(accountId: string) {
    const existing = await this.repo().findOne({ where: { account_id: accountId, provider: 'file' }, order: { created_at: 'ASC' } });
    if (existing && existing.status !== 'disconnected') return existing;
    return this.repo().save({ ...(existing || {}), account_id: accountId, provider: 'file', label: existing?.label || '', encrypted_data: encrypt(JSON.stringify({})), status: 'connected', auto_sync: false,
      agent_access: existing ? existing.agent_access : wellnessRoute('file').agent_default, next_sync_at: null, last_error: '', revision: (existing?.revision ?? -1) + 1 });
  }

  async update(accountId: string, id: string, body: any) {
    const row = await this.owned(accountId, id);
    const patch: Partial<WellnessConnection> = {};
    if (typeof body?.label === 'string') patch.label = cleanText(body.label, 80);
    if (typeof body?.agent_access === 'boolean') patch.agent_access = body.agent_access;
    if (wellnessRoute(row.provider).kind === 'key') {
      if (typeof body?.auto_sync === 'boolean') { patch.auto_sync = body.auto_sync; if (body.auto_sync && row.status !== 'disconnected') patch.next_sync_at = nowIso(); }
      if (body?.interval_minutes !== undefined) {
        if (!INTERVALS.includes(body.interval_minutes)) throw new BadRequestException('수집 간격을 확인하세요.');
        patch.interval_minutes = body.interval_minutes;
      }
    }
    if (!Object.keys(patch).length) return { connection: this.view(row, (await this.wellness.coverage(accountId)).get(row.id)) };
    const changed = await this.repo().update({ id: row.id, account_id: accountId, revision: row.revision }, { ...patch, revision: row.revision + 1 });
    if (changed.affected !== 1) throw new ConflictException('연결이 방금 바뀌었습니다. 다시 불러오세요.');
    return { connection: this.view(await this.owned(accountId, id), (await this.wellness.coverage(accountId)).get(row.id)) };
  }

  /** 새 수신 토큰을 발급한다. 이전 토큰은 그 즉시 쓸 수 없다. */
  async rotateToken(accountId: string, id: string) {
    const row = await this.owned(accountId, id);
    const kind = wellnessRoute(row.provider).kind;
    if (kind !== 'device' && kind !== 'push') throw new BadRequestException('수신 토큰을 쓰지 않는 연결입니다.');
    const { token, hash } = this.newToken();
    await this.repo().update({ id: row.id, account_id: accountId }, { ingest_token_hash: hash, status: row.synced_at ? 'connected' : 'pending', last_error: '', revision: row.revision + 1 });
    return { connection: this.view(await this.owned(accountId, id)), ingest_token: token };
  }

  /**
   * 연결을 끊는다. 키 · 공급자 토큰 · 수신 토큰은 항상 지운다. `purge` 면 이 연결이 가져온 기록과 연결
   * 자체를 지운다. 그렇지 않으면 기록은 남는다. 공급자 쪽 키는 소유자가 그 서비스에서 지운다.
   */
  async disconnect(accountId: string, id: string, options: { purge?: boolean } = {}) {
    const row = await this.owned(accountId, id);
    if (row.lease_until > nowIso()) throw new ConflictException('지금 수집 중입니다. 잠시 후 다시 시도하세요.');
    if (options.purge) {
      await this.wellness.purge(row.id, accountId);
      await this.repo().delete({ id: row.id, account_id: accountId });
      return { success: true, purged: true };
    }
    const data = readData(row.encrypted_data);
    await this.repo().update({ id: row.id, account_id: accountId }, { status: 'disconnected', auto_sync: false, next_sync_at: null, ingest_token_hash: null,
      encrypted_data: encrypt(JSON.stringify({ cursor: data.cursor })), last_error: '', failures: 0, revision: row.revision + 1 });
    return { success: true, purged: false };
  }

  // ── 수집 ───────────────────────────────────────────────────────────────────

  private async locked<T>(row: WellnessConnection, action: (row: WellnessConnection, data: ConnectionData) => Promise<T>): Promise<T> {
    const lease = randomUUID(); const leaseUntil = new Date(Date.now() + 10 * 60_000).toISOString();
    const claim = await this.repo().update({ id: row.id, account_id: row.account_id, revision: row.revision, lease_until: LessThanOrEqual(nowIso()) }, { lease_token: lease, lease_until: leaseUntil, revision: row.revision + 1 });
    if (claim.affected !== 1) throw new ConflictException('다른 요청이 이 연결을 사용 중입니다. 잠시 후 다시 시도하세요.');
    row.lease_token = lease; row.lease_until = leaseUntil; row.revision++;
    try { return await action(row, readData(row.encrypted_data)); }
    finally { await this.repo().update({ id: row.id, lease_token: lease }, { lease_token: '', lease_until: '', revision: () => 'revision + 1' }); }
  }
  private async store(row: WellnessConnection, data: ConnectionData, patch: Partial<WellnessConnection> = {}) {
    const changed = await this.repo().update({ id: row.id, account_id: row.account_id, lease_token: row.lease_token }, { encrypted_data: encrypt(JSON.stringify(data)), ...patch } as any);
    if (changed.affected !== 1) throw new ConflictException('연결 작업 권한이 만료되었습니다. 다시 시도하세요.');
  }

  private errorCode(error: unknown): { code: WellnessErrorCode; retryAfter: number | null } {
    if (error instanceof WellnessProviderError) {
      if (error.status === 401 || error.status === 403) return { code: 'key_rejected', retryAfter: null };
      if (error.status === 429) return { code: 'rate_limited', retryAfter: error.retryAfterSeconds };
      return { code: 'provider_unavailable', retryAfter: null };
    }
    return { code: 'failed', retryAfter: null };
  }

  /** 한 연결을 지금 수집한다(사람이 누른 새로고침과 예약 수집이 같은 길을 쓴다). */
  async sync(accountId: string, id: string): Promise<{ success: true; result: IngestResult; more: boolean }> {
    const row = await this.owned(accountId, id);
    const route = wellnessRoute(row.provider);
    if (route.kind !== 'key') throw new BadRequestException('이 연결은 앱이나 기기가 보내 줄 때 갱신됩니다.');
    const connector = this.connectorFor(row.provider);
    if (row.status === 'disconnected') throw new BadRequestException('먼저 연결하세요.');
    return this.locked(row, async (locked, data) => {
      try {
        if (!(await this.activeOwner(row.account_id))) throw new ForbiddenException('계정 소유자를 확인하세요.');
        if (!data.key) throw new WellnessProviderError(401);
        const base = createWellnessRequest(connector.hosts, this.fetchImpl);
        const deadline = Math.min(Date.now() + 120_000, Date.parse(locked.lease_until) - 60_000); let calls = 0;
        const request: WellnessRequest = (url, options) => {
          if (Date.now() >= deadline || ++calls > MAX_REQUESTS_PER_RUN + 4) throw new WellnessProviderError(0);
          return base(url, options);
        };
        const fresh = async () => { data.token = await connector.token(data.key!, request, Date.now()); await this.store(locked, data); return data.token; };
        // 토큰은 24시간짜리다 — 한 시간 안에 끝나면 미리 바꾼다.
        let token = data.token && data.token.expires_at > Date.now() + 3_600_000 ? data.token : await fresh();
        const run = (t: ProviderToken) => connector.sync({ token: t, cursor: data.cursor || {}, backfill_days: BACKFILL_DAYS, now: Date.now(), request, budget: MAX_REQUESTS_PER_RUN, deadline });
        let outcome;
        try { outcome = await run(token); }
        catch (error) {
          // 저장해 둔 토큰이 먼저 무효가 된 경우: 키로 한 번만 다시 받는다. 그래도 거절되면 키 문제다.
          if (!(error instanceof WellnessProviderError && error.status === 401 && token === data.token && token.expires_at > Date.now() + 3_600_000 && calls < MAX_REQUESTS_PER_RUN)) throw error;
          token = await fresh(); outcome = await run(token);
        }
        const result = await this.wellness.ingest(row, outcome.batch, { trusted: true });
        if (outcome.cursor) data.cursor = { ...data.cursor, ...outcome.cursor };
        const delay = outcome.throttled ? Math.max(15, Math.ceil((outcome.throttled.retry_after_seconds || 0) / 60)) : outcome.more ? 2 : row.interval_minutes;
        await this.store(locked, data, { status: 'connected', last_error: outcome.throttled ? 'rate_limited' : '', failures: 0, synced_at: nowIso(), last_result: result,
          next_sync_at: new Date(Date.now() + delay * 60_000).toISOString() });
        return { success: true as const, result, more: !!outcome.more };
      } catch (error) {
        const { code, retryAfter } = this.errorCode(error);
        const failures = row.failures + 1;
        // 키가 거절된 연결은 사람이 새 키를 넣을 때까지 예약 수집을 멈춘다.
        const delayMinutes = code === 'key_rejected' ? null
          : code === 'rate_limited' ? Math.max(15, Math.ceil((retryAfter || 0) / 60))
          : Math.min(360, Math.max(5, row.interval_minutes) * 2 ** Math.min(failures - 1, 4));
        await this.store(locked, data, { status: 'error', last_error: code, failures, next_sync_at: delayMinutes === null ? null : new Date(Date.now() + delayMinutes * 60_000).toISOString() }).catch(() => {});
        // 로그에는 연결 id 와 고정 코드만 남긴다.
        this.logger.warn(`sync failed connection=${row.id} provider=${row.provider} code=${code}`);
        throw new BadRequestException(code);
      }
    });
  }

  /** 예약 수집: 때가 된 키 연결을 차례로 수집한다. */
  async tick() {
    if (this.ticking || !this.ds.isInitialized) return;
    this.ticking = true;
    try {
      const rows = await this.repo().find({ where: { auto_sync: true, status: In(['connected', 'error']), next_sync_at: LessThanOrEqual(nowIso()), lease_until: LessThanOrEqual(nowIso()) }, order: { next_sync_at: 'ASC' }, take: 10 });
      for (const row of rows) await this.sync(row.account_id, row.id).catch(() => {});
    } finally { this.ticking = false; }
  }

  // ── 기기 · 자동화가 보내는 수신 ──────────────────────────────────────────────

  /** 수신 토큰으로 연결을 찾아 묶음을 저장한다. 세션이 없는 요청이라 토큰이 유일한 신원이다. */
  async ingestByToken(token: string, payload: unknown, format: 'awb' | 'health_auto_export' = 'awb') {
    if (typeof token !== 'string' || !token.startsWith(INGEST_TOKEN_PREFIX) || token.length < 40 || token.length > 100) throw new UnauthorizedException('수신 토큰을 확인하세요.');
    const hash = keyedDigest('wellness-ingest', token);
    const row = await this.repo().findOneBy({ ingest_token_hash: hash });
    if (!row || row.status === 'disconnected') throw new UnauthorizedException('수신 토큰을 확인하세요.');
    const hits = (this.ingestHits.get(row.id) || []).filter(at => at > Date.now() - 60_000);
    if (hits.length >= 120) throw new BadRequestException('요청이 너무 잦습니다. 잠시 후 다시 보내세요.');
    hits.push(Date.now()); this.ingestHits.set(row.id, hits);
    if (!(await this.activeOwner(row.account_id))) throw new UnauthorizedException('수신 토큰을 확인하세요.');
    const batches: WellnessBatch[] = format === 'health_auto_export' ? healthAutoExportBatches(payload) : [payload as WellnessBatch];
    const total: IngestResult = { workouts: 0, sleep: 0, metrics: 0, skipped: 0 };
    for (const batch of batches) {
      const result = await this.wellness.ingest(row, batch);
      total.workouts += result.workouts; total.sleep += result.sleep; total.metrics += result.metrics; total.skipped += result.skipped;
    }
    const device = format === 'awb' && payload && typeof payload === 'object' ? cleanText((payload as any).device?.name, 80) : '';
    await this.repo().update({ id: row.id }, { status: 'connected', synced_at: nowIso(), last_error: '', failures: 0, last_result: total, ...(device && !row.label ? { label: device } : {}) });
    return { ok: true, ...total };
  }

  /** 파일 가져오기(GPX · TCX · FIT, .gz 포함). 파일은 저장하지 않고 읽은 기록만 남긴다. */
  async importFile(accountId: string, filename: string, bytes: Buffer) {
    if (!Buffer.isBuffer(bytes) || !bytes.length) throw new BadRequestException('파일이 비어 있습니다.');
    const batch = parseWellnessFile(cleanText(filename, 200), bytes);
    const row = await this.fileConnection(accountId);
    const result = await this.wellness.ingest(row, batch);
    if (!result.workouts && !result.sleep && !result.metrics) throw new BadRequestException('파일에서 가져올 기록을 찾지 못했습니다.');
    await this.repo().update({ id: row.id }, { status: 'connected', synced_at: nowIso(), last_error: '', last_result: result });
    return { ok: true, ...result };
  }
}
