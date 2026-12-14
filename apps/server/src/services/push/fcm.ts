/**
 * Firebase Cloud Messaging HTTP v1 — 서비스 계정 키로 OAuth 토큰을 받아 단말 하나에 메시지 하나를 보낸다.
 *
 * 외부 패키지(firebase-admin · google-auth-library) 없이 Node 의 crypto(RS256)와 fetch 만 쓴다. 키 원문은
 * 이 모듈 밖으로 나가지 않고, 오류 문장에도 싣지 않는다. 토큰 발급 주소와 발송 주소는 Google 의 고정 주소만
 * 쓴다 — 저장된 키의 `token_uri` 가 다른 곳을 가리키면 키를 거기로 보내지 않고 설정 오류로 본다.
 * docs/android-app.md "푸시 알림(FCM)".
 */
import { createPrivateKey, createSign } from 'crypto';

export const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
export const GOOGLE_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const FCM_ENDPOINT = 'https://fcm.googleapis.com/v1/projects';
const REQUEST_TIMEOUT_MS = 10_000;
/** 토큰 만료 직전에 쓰지 않게 — 이만큼 남으면 새로 받는다. */
const TOKEN_EARLY_REFRESH_MS = 5 * 60_000;

export interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
  private_key_id?: string;
}

export class FcmConfigError extends Error {}

/**
 * Firebase 콘솔 → 프로젝트 설정 → 서비스 계정 → "새 비공개 키 생성" 이 내려 주는 JSON. 문제가 있으면 이유만 담은
 * FcmConfigError(값은 싣지 않는다).
 */
export function parseServiceAccount(raw: unknown): ServiceAccount {
  let json: any = raw;
  if (typeof raw === 'string') {
    try {
      json = JSON.parse(raw);
    } catch {
      throw new FcmConfigError('service account JSON does not parse');
    }
  }
  if (!json || typeof json !== 'object') throw new FcmConfigError('service account JSON is not an object');
  if (json.type !== 'service_account') throw new FcmConfigError('JSON is not a service account key (type must be "service_account")');
  const projectId = typeof json.project_id === 'string' ? json.project_id.trim() : '';
  if (!/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/.test(projectId)) throw new FcmConfigError('service account has no valid project_id');
  const email = typeof json.client_email === 'string' ? json.client_email.trim() : '';
  if (!/^[^@\s]+@[^@\s]+\.gserviceaccount\.com$/.test(email)) throw new FcmConfigError('service account has no valid client_email');
  if (json.token_uri !== undefined && json.token_uri !== GOOGLE_TOKEN_URI) {
    throw new FcmConfigError('service account token_uri is not Google\'s OAuth endpoint');
  }
  const key = typeof json.private_key === 'string' ? json.private_key : '';
  try {
    const parsed = createPrivateKey(key);
    if (parsed.asymmetricKeyType !== 'rsa') throw new Error('not rsa');
  } catch {
    throw new FcmConfigError('service account private_key is not an RSA PEM key');
  }
  return {
    project_id: projectId,
    client_email: email,
    private_key: key,
    private_key_id: typeof json.private_key_id === 'string' ? json.private_key_id : undefined,
  };
}

const b64url = (input: Buffer | string) => Buffer.from(input).toString('base64url');

/** OAuth 2.0 JWT bearer assertion(RFC 7523) — Google 서비스 계정 방식. */
export function signAssertion(sa: ServiceAccount, nowMs: number): string {
  const iat = Math.floor(nowMs / 1000);
  const header = { alg: 'RS256', typ: 'JWT', ...(sa.private_key_id ? { kid: sa.private_key_id } : {}) };
  const claims = { iss: sa.client_email, scope: FCM_SCOPE, aud: GOOGLE_TOKEN_URI, iat, exp: iat + 3600 };
  const unsigned = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  const signature = createSign('RSA-SHA256').update(unsigned).sign(sa.private_key);
  return `${unsigned}.${b64url(signature)}`;
}

/** FCM v1 `message` 중 쓰는 부분. data 값은 모두 문자열이어야 한다(FCM 규칙). */
export interface FcmMessage {
  token: string;
  data: Record<string, string>;
  android?: { priority?: 'HIGH' | 'NORMAL'; ttl?: string; collapse_key?: string };
}

export type FcmSendResult =
  | { ok: true; name: string }
  | {
    ok: false;
    status: number;
    /** FCM 오류 코드(UNREGISTERED · INVALID_ARGUMENT · SENDER_ID_MISMATCH · QUOTA_EXCEEDED · …) 또는 network. */
    code: string;
    /** 이 토큰으로는 다시 보낼 수 없다 — 지운다. */
    dropToken: boolean;
    /** 잠시 뒤 다시 보내면 될 수 있다. */
    retryable: boolean;
    retryAfterMs?: number;
    error: string;
  };

type FetchLike = (url: string, init: any) => Promise<{ ok: boolean; status: number; headers: { get(name: string): string | null }; json(): Promise<any>; text(): Promise<string> }>;

export interface FcmClientOptions {
  fetch?: FetchLike;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** 한 메시지를 몇 번까지 다시 보낼지(429 · 5xx · 네트워크). */
  retries?: number;
}

/** FCM 오류 응답 → 분류. 모르는 4xx 는 다시 보내지 않고, 토큰도 지우지 않는다. */
export function classifyFcmError(status: number, body: any, retryAfter: string | null): Extract<FcmSendResult, { ok: false }> {
  const error = body?.error ?? {};
  const details: any[] = Array.isArray(error.details) ? error.details : [];
  const fcmCode = details.find((d) => typeof d?.errorCode === 'string')?.errorCode as string | undefined;
  const code = fcmCode || (typeof error.status === 'string' ? error.status : '') || `HTTP_${status}`;
  const message = typeof error.message === 'string' ? error.message.slice(0, 300) : `HTTP ${status}`;
  const retryAfterSeconds = retryAfter && /^\d+$/.test(retryAfter.trim()) ? Number(retryAfter.trim()) : undefined;
  // 앱을 지웠거나 토큰이 바뀌었다(UNREGISTERED), 다른 Firebase 프로젝트의 토큰이다(SENDER_ID_MISMATCH),
  // 토큰 모양이 틀렸다(INVALID_ARGUMENT 중 registration token 을 말하는 것).
  const dropToken = code === 'UNREGISTERED' || code === 'SENDER_ID_MISMATCH'
    || (code === 'INVALID_ARGUMENT' && /registration token/i.test(message))
    || (status === 404 && code === 'NOT_FOUND');
  const retryable = !dropToken && (status === 429 || status >= 500 || code === 'QUOTA_EXCEEDED' || code === 'UNAVAILABLE' || code === 'INTERNAL');
  return {
    ok: false, status, code, dropToken, retryable,
    retryAfterMs: retryAfterSeconds === undefined ? undefined : Math.min(retryAfterSeconds, 60) * 1000,
    error: message,
  };
}

export class FcmClient {
  private token: { value: string; expiresAt: number } | null = null;
  private pendingToken: Promise<string> | null = null;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly retries: number;

  constructor(readonly account: ServiceAccount, options: FcmClientOptions = {}) {
    this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init) as any);
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.retries = options.retries ?? 2;
  }

  get projectId(): string {
    return this.account.project_id;
  }

  /** 캐시한 접근 토큰, 없거나 곧 끝나면 새로. 동시에 여러 번 불려도 한 번만 받는다. */
  async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt - TOKEN_EARLY_REFRESH_MS > this.now()) return this.token.value;
    if (!this.pendingToken) {
      this.pendingToken = this.fetchAccessToken().finally(() => { this.pendingToken = null; });
    }
    return this.pendingToken;
  }

  private async fetchAccessToken(): Promise<string> {
    const assertion = signAssertion(this.account, this.now());
    const body = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString();
    const res = await this.fetchImpl(GOOGLE_TOKEN_URI, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const json: any = await res.json().catch(() => null);
    if (!res.ok || typeof json?.access_token !== 'string') {
      // invalid_grant = 키가 지워졌거나 시계가 틀렸다. 설명만 남긴다(키 · 토큰 값은 없다).
      const reason = typeof json?.error === 'string' ? json.error : `HTTP ${res.status}`;
      throw new FcmConfigError(`Google OAuth refused the service account (${reason})`);
    }
    const expiresIn = Number(json.expires_in) > 0 ? Number(json.expires_in) : 3600;
    this.token = { value: json.access_token, expiresAt: this.now() + expiresIn * 1000 };
    return json.access_token;
  }

  /** 메시지 하나. 429 · 5xx · 네트워크 오류는 조금 쉬었다가 다시, 401 은 토큰을 새로 받아 한 번 더. */
  async send(message: FcmMessage): Promise<FcmSendResult> {
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      let result: FcmSendResult;
      try {
        result = await this.sendOnce(message);
      } catch (error: any) {
        if (error instanceof FcmConfigError) {
          return { ok: false, status: 0, code: 'AUTH', dropToken: false, retryable: false, error: error.message };
        }
        result = { ok: false, status: 0, code: 'network', dropToken: false, retryable: true, error: String(error?.name || error?.message || error).slice(0, 200) };
      }
      if (result.ok) return result;
      if (result.status === 401 && !refreshed) {
        refreshed = true;
        this.token = null;
        continue;
      }
      if (!result.retryable || attempt >= this.retries) return result;
      await this.sleep(result.retryAfterMs ?? 1000 * 4 ** attempt);
    }
  }

  private async sendOnce(message: FcmMessage): Promise<FcmSendResult> {
    const token = await this.accessToken();
    const res = await this.fetchImpl(`${FCM_ENDPOINT}/${encodeURIComponent(this.account.project_id)}/messages:send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8', Accept: 'application/json' },
      body: JSON.stringify({ message }),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const json: any = await res.json().catch(() => null);
    if (res.ok) return { ok: true, name: typeof json?.name === 'string' ? json.name : '' };
    return classifyFcmError(res.status, json, res.headers.get('retry-after'));
  }
}
