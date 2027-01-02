import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Not, Repository } from 'typeorm';
import { Credential } from '../../entities/Credential';
import { UserDevice } from '../../entities/UserDevice';
import { activityEvents } from '../activity.service';
import { decryptStrict } from '../encryption.service';
import { LogService } from '../log.service';
import { hashDeviceToken } from '../../modules/auth/device-auth.service';
import { FcmClient, FcmConfigError, parseServiceAccount, type FcmClientOptions } from './fcm';
import {
  fcmMessageFor, noticeFromOtpProposal, noticeFromVaultHandoff, noticeFromVaultPayment, noticeFromVoiceAnnouncement, type PushNotice,
} from './push-notice';

/** Settings → Credentials 에 넣는 Firebase 서비스 계정 키의 provider · 필드 이름. */
export const FIREBASE_PROVIDER = 'firebase';
export const FIREBASE_KEY_FIELD = 'service_account_json';
/** 저장된 키를 다시 읽는 주기 — 키를 바꾸면 길어야 이만큼 뒤에 쓰인다. */
const CONFIG_TTL_MS = 60_000;
const FCM_TOKEN = /^[A-Za-z0-9_:\-]{20,4096}$/;

export type PushRegistration =
  | { push: 'fcm'; project_id: string }
  | { push: 'off'; reason: 'no_token' | 'not_configured' | 'project_mismatch'; project_id?: string };

export interface PushStatus {
  configured: boolean;
  project_id?: string;
  /** 키가 있는데 쓸 수 없다(모양이 틀림 · 에이전트에 노출된 키 등). 값은 싣지 않는다. */
  problem?: string;
}

/**
 * 휴대폰 푸시(FCM) — 앱 단말(UserDevice)마다 FCM 토큰을 받아 두고, 사용자에게 가는 알림을 그 사용자의 단말로 보낸다.
 *
 * - 키: Settings → Credentials 의 전역 `firebase` credential(`service_account_json`). 없으면 아무것도 보내지 않는다.
 *   앱이 등록한 Firebase 프로젝트와 같은 프로젝트의 키여야 한다(앱이 등록할 때 프로젝트를 맞춰 본다).
 * - 토큰: 앱이 단말 자격(`awbd_…`)으로 `POST /api/auth/devices/push` 에 올린다. 로그아웃(단말 회수)하면 더 보내지 않는다.
 *   같은 토큰(같은 휴대폰)을 다른 단말 행이 쥐고 있으면 그쪽은 지운다 — 휴대폰 하나에는 지금 로그인한 사람의 알림만 간다.
 * - 무엇을: 사용자 채널과 같은 알림(UserChannelDispatcherService.dispatchForUser — 멘션 · 채팅 · 레포트 · 메일 · 승인 요청),
 *   음성 알림(`voice_announcement` — 세션 턴 끝 · operator 보고), 로그인 도움 요청 · 일회용 코드 키 제안 · 결제 승인 요청.
 *   티켓 변경은 보내지 않는다. 알림 내용은 Google FCM 을 거쳐 전달된다(개인정보처리방침에 적었다).
 * docs/android-app.md "푸시 알림(FCM)".
 */
@Injectable()
export class PushService implements OnModuleInit, OnModuleDestroy {
  private cache: { key: string; client: FcmClient | null; status: PushStatus; at: number } | null = null;
  private readonly listeners: Array<[string, (event: any) => void]> = [];
  /** 테스트가 fetch · 시계를 바꿔 끼운다. */
  clientOptions: FcmClientOptions = {};

  constructor(
    @InjectRepository(UserDevice) private readonly devices: Repository<UserDevice>,
    @InjectRepository(Credential) private readonly credentials: Repository<Credential>,
    private readonly log: LogService,
  ) {}

  onModuleInit() {
    this.listen('voice_announcement', (ev) => noticeFromVoiceAnnouncement(ev));
    this.listen('vault_handoff', (ev) => noticeFromVaultHandoff(ev));
    this.listen('vault_otp_proposal', (ev) => noticeFromOtpProposal(ev));
    this.listen('vault_payment', (ev) => noticeFromVaultPayment(ev));
  }

  onModuleDestroy() {
    for (const [event, fn] of this.listeners.splice(0)) activityEvents.removeListener(event, fn);
  }

  private listen(event: string, toNotice: (ev: any) => PushNotice | null) {
    const fn = (ev: any) => {
      let notice: PushNotice | null = null;
      try {
        notice = toNotice(ev);
      } catch {
        notice = null;
      }
      if (!notice || typeof ev?.user_id !== 'string') return;
      this.notifyUser(ev.user_id, notice).catch((error) => {
        this.log.warn('Push', `push for ${event} failed`, { error: String(error?.message || error) });
      });
    };
    activityEvents.on(event, fn);
    this.listeners.push([event, fn]);
  }

  /** 저장된 Firebase 키로 만든 FCM 클라이언트(1분 캐시). 키가 없거나 쓸 수 없으면 null. */
  private async load(): Promise<{ client: FcmClient | null; status: PushStatus }> {
    const now = Date.now();
    if (this.cache && now - this.cache.at < CONFIG_TTL_MS) return this.cache;
    const row = await this.credentials.findOne({
      where: { provider: FIREBASE_PROVIDER, account_id: IsNull() },
      order: { updated_at: 'DESC' },
    });
    const key = row ? `${row.id}:${new Date(row.updated_at).getTime()}` : '';
    if (this.cache && this.cache.key === key) {
      this.cache.at = now;
      return this.cache;
    }
    let client: FcmClient | null = null;
    let status: PushStatus = { configured: false };
    if (row) {
      try {
        // 에이전트 env 로 내보내는 credential 은 서버 발송 키로 쓰지 않는다(키가 에이전트에게도 보인다).
        if (row.agent_env) throw new FcmConfigError('the Firebase credential is exposed to agents; turn agent env off');
        const fields = JSON.parse(decryptStrict(row.encrypted_data) || '{}');
        const account = parseServiceAccount(fields?.[FIREBASE_KEY_FIELD]);
        client = new FcmClient(account, this.clientOptions);
        status = { configured: true, project_id: account.project_id };
      } catch (error: any) {
        const problem = error instanceof FcmConfigError ? error.message : 'the stored Firebase credential cannot be read';
        status = { configured: false, problem };
        this.log.warn('Push', `Firebase credential ${row.id} is not usable: ${problem}`);
      }
    }
    this.cache = { key, client, status, at: now };
    return this.cache;
  }

  /** 키를 바꾼 직후처럼 캐시를 버린다. */
  invalidate() {
    this.cache = null;
  }

  async status(): Promise<PushStatus> {
    return (await this.load()).status;
  }

  /**
   * 앱이 단말 자격으로 FCM 토큰을 올린다. 단말 자격이 없거나 회수됐으면 null(401).
   * 이 서버가 보낼 수 없으면(키 없음 · 다른 프로젝트) 토큰을 지우고 `off` 와 이유를 돌려준다.
   */
  async register(deviceToken: unknown, fcmToken: unknown, projectId: unknown): Promise<PushRegistration | null | 'invalid'> {
    if (typeof deviceToken !== 'string' || !deviceToken.startsWith('awbd_')) return null;
    const device = await this.devices.findOne({ where: { token_hash: hashDeviceToken(deviceToken), revoked_at: IsNull() } });
    if (!device) return null;
    const token = typeof fcmToken === 'string' ? fcmToken.trim() : '';
    const project = typeof projectId === 'string' ? projectId.trim() : '';
    if (token && !FCM_TOKEN.test(token)) return 'invalid';
    const clear = async () => {
      if (!device.push_token && !device.push_project) return;
      await this.devices.update({ id: device.id }, { push_token: '', push_project: '', push_updated_at: new Date() });
    };
    if (!token) {
      await clear();
      return { push: 'off', reason: 'no_token' };
    }
    const { client } = await this.load();
    if (!client) {
      await clear();
      return { push: 'off', reason: 'not_configured' };
    }
    if (project !== client.projectId) {
      await clear();
      return { push: 'off', reason: 'project_mismatch', project_id: client.projectId };
    }
    const now = new Date();
    // 휴대폰 하나 = 받는 사람 하나. 이 휴대폰의 토큰을 쥔 다른 단말 행(로그아웃 없이 바뀐 사용자 · 앱 재설치 전 자격)은 놓는다.
    await this.devices.update({ push_token: token, id: Not(device.id) }, { push_token: '', push_project: '', push_updated_at: now });
    if (device.push_token !== token || device.push_project !== project) {
      await this.devices.update({ id: device.id }, { push_token: token, push_project: project, push_updated_at: now });
    }
    return { push: 'fcm', project_id: project };
  }

  /** 사용자의 살아 있는 단말들(토큰이 같은 것은 한 번)에 보낸다. 실패는 로그만 — 부른 쪽을 붙잡지 않는다. */
  async notifyUser(userId: unknown, notice: PushNotice | null): Promise<{ sent: number; failed: number; devices: number }> {
    const none = { sent: 0, failed: 0, devices: 0 };
    if (typeof userId !== 'string' || !userId || !notice) return none;
    const { client } = await this.load();
    if (!client) return none;
    const rows = await this.devices.find({ where: { user_id: userId, revoked_at: IsNull(), push_project: client.projectId } });
    const seen = new Set<string>();
    const targets = rows.filter((row) => row.push_token && !seen.has(row.push_token) && seen.add(row.push_token));
    if (!targets.length) return none;
    let sent = 0;
    let failed = 0;
    await Promise.all(targets.map(async (device) => {
      const result = await client.send(fcmMessageFor(device.push_token, device.id, notice));
      if (result.ok) {
        sent += 1;
        return;
      }
      failed += 1;
      if (result.dropToken) {
        // 앱을 지웠거나 토큰이 바뀌었다 — 그 토큰은 놓는다(앱이 다음에 새 토큰을 올린다).
        await this.devices.update({ id: device.id, push_token: device.push_token }, { push_token: '', push_updated_at: new Date() }).catch(() => undefined);
      }
      this.log.warn('Push', `FCM send to device ${device.id} failed: ${result.code}${result.dropToken ? ' (token dropped)' : ''}`, {
        status: result.status, error: result.error, kind: notice.kind,
      });
    }));
    return { sent, failed, devices: targets.length };
  }

  /** Settings 의 "테스트 알림" — 내 단말들로 한 번 보낸다. */
  async sendTest(userId: string): Promise<PushStatus & { devices: number; sent: number; failed: number }> {
    const status = await this.status();
    if (!status.configured) return { ...status, devices: 0, sent: 0, failed: 0 };
    const result = await this.notifyUser(userId, {
      kind: 'test',
      channel: 'updates',
      title: 'AWB 테스트 알림',
      body: '휴대폰 푸시 알림이 동작합니다.',
      path: '/settings',
      tag: 'test',
      ttlSeconds: 600,
    });
    return { ...status, ...result };
  }

  /** 단말 목록에 보일 "푸시 받음" — 지금 키의 프로젝트로 등록한 토큰이 있는가. */
  async devicePush(rows: Array<{ id: string }>): Promise<Record<string, boolean>> {
    const out: Record<string, boolean> = {};
    if (!rows.length) return out;
    const { client } = await this.load();
    const found = client
      ? await this.devices.find({ where: rows.map((row) => ({ id: row.id, push_project: client.projectId })) })
      : [];
    for (const row of rows) out[row.id] = false;
    for (const row of found) if (row.push_token) out[row.id] = true;
    return out;
  }
}
