/**
 * Android 앱(`apps/android`) 안에서 도는 웹 화면 ↔ 앱.
 *
 * 앱은 서버가 서빙하는 이 웹 화면을 WebView 로 그대로 띄우고, `window.AwbAndroid` 를 서버 오리진의
 * 최상위 문서에만 넣는다(androidx.webkit WebMessageListener). 웹은 `{id, type, …}` 를 보내고 앱은
 * `{id, ok, result | error}` 로 답한다. 앱이 먼저 알리는 것은 `{event, …}` — 음성 상태 변화와
 * 알림을 눌러 세션으로 가기. 앱 쪽 짝: `apps/android/.../WebBridge.java`.
 *
 * 웹(브라우저 · PWA)에서는 객체가 없으므로 `isAndroidApp()` 이 false 이고 아무것도 하지 않는다.
 */

interface NativePort {
  postMessage(message: string): void;
  onmessage: ((event: MessageEvent) => void) | null;
  addEventListener?(type: 'message', listener: (event: MessageEvent) => void): void;
}

declare global {
  interface Window {
    AwbAndroid?: NativePort;
  }
}

export interface NativeVoiceStatus {
  /** 이 단말에서 상시 음성을 켜 두었는가(앱 설정). */
  enabled: boolean;
  /** 서비스가 돌고 있는가. */
  running: boolean;
  /** off · sleeping(부르기를 기다림) · awake(대화 중) · paused(앱 화면이 맡음) · error */
  state: 'off' | 'sleeping' | 'awake' | 'paused' | 'error';
  detail: string;
  operator: string;
  mic: boolean;
  notifications: boolean;
  battery_optimized: boolean;
}

export const NATIVE_VOICE_OFF: NativeVoiceStatus = {
  enabled: false, running: false, state: 'off', detail: '', operator: '',
  mic: false, notifications: false, battery_optimized: false,
};

function port(): NativePort | null {
  if (typeof window === 'undefined') return null;
  return window.AwbAndroid ?? null;
}

export function isAndroidApp(): boolean {
  return !!port();
}

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };
const pending = new Map<string, Pending>();
const listeners = new Map<string, Set<(msg: any) => void>>();
/** 답을 듣는 포트 — 앱이 객체를 다시 넣으면(새 포트) 그쪽에 다시 붙는다. */
let attachedPort: NativePort | null = null;
let seq = 0;

function onMessage(event: MessageEvent): void {
  let msg: any;
  try {
    msg = JSON.parse(String(event.data));
  } catch {
    return;
  }
  if (msg?.id && pending.has(msg.id)) {
    const p = pending.get(msg.id)!;
    pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok) p.resolve(msg.result ?? {});
    else p.reject(new Error(String(msg.error || 'native_error')));
    return;
  }
  if (typeof msg?.event === 'string') {
    for (const fn of listeners.get(msg.event) ?? []) fn(msg);
  }
}

function attach(p: NativePort): void {
  if (attachedPort === p) return;
  attachedPort = p;
  if (p.addEventListener) p.addEventListener('message', onMessage);
  else p.onmessage = onMessage;
}

export function callNative<T = any>(type: string, payload: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<T> {
  const p = port();
  if (!p) return Promise.reject(new Error('not_android_app'));
  attach(p);
  const id = `w${Date.now().toString(36)}-${++seq}`;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('native_timeout'));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    try {
      p.postMessage(JSON.stringify({ ...payload, id, type }));
    } catch (err) {
      pending.delete(id);
      clearTimeout(timer);
      reject(err as Error);
    }
  });
}

/** 앱이 먼저 보내는 알림(`voice-status`, `navigate`). 해제 함수를 돌려준다. */
export function onNativeEvent(event: string, fn: (msg: any) => void): () => void {
  const p = port();
  if (!p) return () => undefined;
  attach(p);
  let set = listeners.get(event);
  if (!set) {
    set = new Set();
    listeners.set(event, set);
  }
  set.add(fn);
  return () => { set!.delete(fn); };
}

// ─── 로그인 ────────────────────────────────────────────────────────────────

/**
 * 앱이 들고 있는 세션 토큰 — 앱은 단말 자격으로 세션이 끊길 때마다 새로 받으므로, 배포로 서버가
 * 다시 떠도 다시 로그인하지 않는다. 앱이 로그인 전이면 ''.
 */
export async function nativeSessionToken(): Promise<string> {
  if (!isAndroidApp()) return '';
  try {
    const r = await callNative<{ token?: string }>('session.get');
    return r.token || '';
  } catch {
    return '';
  }
}

/** 401 을 받았다 — 앱에 새 세션을 달라고 한다. 앱도 못 주면 ''(진짜 로그아웃). */
export async function nativeRefreshToken(rejected: string): Promise<string> {
  if (!isAndroidApp()) return '';
  try {
    const r = await callNative<{ token?: string }>('session.refresh', { rejected });
    const token = r.token || '';
    return token && token !== rejected ? token : '';
  } catch {
    return '';
  }
}

/** 화면에서 로그인이 끝났다 — 앱이 단말 자격을 받고(처음이면) 상시 음성을 켠다. */
export function notifyNativeLoggedIn(token: string): void {
  if (!isAndroidApp() || !token) return;
  callNative('session.loggedIn', { token }).catch(() => undefined);
}

export async function notifyNativeLoggedOut(): Promise<void> {
  if (!isAndroidApp()) return;
  await callNative('session.loggedOut').catch(() => undefined);
}

/** Google 은 WebView 안 로그인을 막는다 — 앱이 시스템 브라우저로 로그인하고 돌아온다. */
export function startNativeGoogleLogin(): void {
  callNative('oauth.google').catch(() => undefined);
}

/** 앱의 서버 목록(전환 · 추가 · 관리)을 연다. 2.1 이하 앱은 서버 주소 화면을 연다. */
export function changeNativeServer(): void {
  callNative('server.change').catch(() => undefined);
}

/**
 * 화면이 실제로 그리는 테마(라이트·다크)와 사용자의 선택(system·light·dark)을 앱에 알린다 — 앱의 상단 바 ·
 * 서버 목록 · 상태 표시줄이 같은 색을 쓰고, 직접 고른 테마는 다음 실행의 첫 화면부터 쓴다.
 * "시스템" 이면 WebView 가 앱 테마(단말의 다크 모드)를 따르므로 둘은 이미 같다.
 * 2.3 이전 앱은 `unknown_type` 으로 답한다 — 그 앱의 테두리는 예전 색 그대로다.
 */
export function syncNativeTheme(theme: 'light' | 'dark', preference: 'system' | 'light' | 'dark'): void {
  if (!isAndroidApp()) return;
  callNative('ui.theme', { theme, preference }).catch(() => undefined);
}

export interface NativeAppInfo {
  app: 'android';
  version: string;
  version_code: number;
  /** 지금 서버 주소. */
  server: string;
  /** 앱에서 붙인 서버 이름, 없으면 host — 2.2 부터. */
  server_name?: string;
  /** 앱에 등록된 서버 수 — 2.2 부터. */
  servers?: number;
}

/** 앱 정보(`hello`). 앱이 아니거나 답이 없으면 null. */
export async function nativeAppInfo(): Promise<NativeAppInfo | null> {
  if (!isAndroidApp()) return null;
  try {
    return await callNative<NativeAppInfo>('hello');
  } catch {
    return null;
  }
}

// ─── 상시 음성 ─────────────────────────────────────────────────────────────

export async function nativeVoiceStatus(): Promise<NativeVoiceStatus> {
  if (!isAndroidApp()) return NATIVE_VOICE_OFF;
  try {
    return { ...NATIVE_VOICE_OFF, ...(await callNative<Partial<NativeVoiceStatus>>('voice.status')) };
  } catch {
    return NATIVE_VOICE_OFF;
  }
}

/** 켜면 앱이 마이크 · 알림 권한을 묻고 서비스를 띄운다(사용자가 고르는 동안 기다린다). */
export async function setNativeVoice(enabled: boolean): Promise<NativeVoiceStatus> {
  const r = await callNative<Partial<NativeVoiceStatus>>('voice.setEnabled', { enabled }, 120_000);
  return { ...NATIVE_VOICE_OFF, ...r };
}

export function openNativeBatterySettings(): void {
  callNative('voice.batterySettings').catch(() => undefined);
}

// ─── Health Connect ────────────────────────────────────────────────────────

/**
 * 앱이 Health Connect(Android 14+)에서 읽어 이 서버의 `POST /api/wellness/ingest` 로 보낸다. 연결은 화면이 만든다:
 * 소유자 세션으로 `POST /api/wellness/connections {provider:'health_connect', device_id, label}` → `{ingest_token}` 을
 * 받아 `connectNativeHealth` 로 넘긴다(앱은 사용자의 로그인을 쓰지 않는다). 앱 쪽: `apps/android/.../health/`.
 */

/** 서버가 받은 건수 — 마지막 동기화의 합계. `from` 은 다시 읽기 시작한 현지 날짜. */
export interface NativeHealthCounts {
  workouts: number;
  sleep: number;
  metrics: number;
  skipped: number;
  requests: number;
  from?: string;
}

export interface NativeHealthStatus {
  /** 이 단말에서 Health Connect 를 쓸 수 있는가(Android 14+ 앱). */
  available: boolean;
  /** available 이 false 인 까닭 — 앱 밖(웹) · 옛 앱(업데이트 필요) · Android 13 이하 · Health Connect 없음 · 앱 응답 없음. */
  unavailable_reason: '' | 'not_android_app' | 'app_update_required' | 'android_version' | 'health_connect_missing' | 'app_error';
  /** 이 단말이 이 서버로 보내고 있는가. */
  connected: boolean;
  /** 이 단말이 앱에 등록된 다른 AWB 서버로 보내고 있다(단말의 연결은 하나 — 여기서 연결하면 그쪽은 멈춘다). */
  connected_elsewhere: boolean;
  /** 연결을 만들 때 보내는 단말 id(앱이 한 번 만든 UUID). */
  device_id: string;
  /** 받은 · 받지 않은 데이터 권한(짧은 이름, 예: READ_STEPS). */
  granted: string[];
  missing: string[];
  /** 선택 권한 — 백그라운드 읽기(주기 동기화) · 30일 이전 기록. */
  background: boolean;
  history: boolean;
  syncing: boolean;
  /** 마지막으로 성공한 동기화(UTC ISO). */
  last_sync_at: string | null;
  /**
   * 마지막 실패 코드('' 이면 없음): permission_denied · rate_limited · health_connect · network · rejected ·
   * server_error · revoked(서버가 토큰을 거절해 앱이 연결을 지웠다) · not_connected · internal.
   */
  last_error: string;
  last_result: NativeHealthCounts | null;
  /** Health Connect 횟수 제한으로 쉬는 중이면 다시 읽을 수 있는 시각. */
  retry_at: string | null;
}

export interface NativeHealthSyncResult extends NativeHealthCounts {
  last_sync_at: string | null;
}

export const NATIVE_HEALTH_OFF: NativeHealthStatus = {
  available: false, unavailable_reason: 'not_android_app', connected: false, connected_elsewhere: false, device_id: '',
  granted: [], missing: [], background: false, history: false, syncing: false,
  last_sync_at: null, last_error: '', last_result: null, retry_at: null,
};

function healthStatus(raw: Partial<NativeHealthStatus> | undefined): NativeHealthStatus {
  return { ...NATIVE_HEALTH_OFF, unavailable_reason: '', ...(raw ?? {}) };
}

/** 지금 상태. 웹 · 옛 앱 · 오류에서는 쓸 수 없음(unavailable_reason 에 까닭)을 돌려준다 — 던지지 않는다. */
export async function nativeHealthStatus(): Promise<NativeHealthStatus> {
  if (!isAndroidApp()) return NATIVE_HEALTH_OFF;
  try {
    return healthStatus(await callNative<Partial<NativeHealthStatus>>('health.status'));
  } catch (err) {
    const reason = (err as Error).message === 'unknown_type' ? 'app_update_required' : 'app_error';
    return { ...NATIVE_HEALTH_OFF, unavailable_reason: reason };
  }
}

/**
 * 수신 주소 · 토큰을 앱에 넘긴다. 앱은 주소가 이 서버의 `/api/wellness/ingest`(https, 또는 단말 자신의 http)인지
 * 확인해 암호화해 두고, Health Connect 권한을 묻고(사용자가 고를 때까지 기다린다), 첫 동기화(30일)를 시작한 뒤 상태로
 * 답한다. 동기화가 끝나면 `onNativeHealthStatus` 로 알린다. 실패는 Error(코드): unavailable · invalid_url ·
 * invalid_token · storage · not_android_app · native_timeout · unknown_type(옛 앱).
 */
export async function connectNativeHealth(ingestUrl: string, token: string): Promise<NativeHealthStatus> {
  return healthStatus(await callNative<Partial<NativeHealthStatus>>('health.connect', { ingest_url: ingestUrl, token }, 300_000));
}

/**
 * 지금 읽어 보낸다(최근 며칠 — 처음이면 30일). 이미 도는 동기화가 있으면 그 결과를 받는다. 실패는 Error(코드):
 * not_connected · unavailable · permission_denied · rate_limited · health_connect · network · rejected · server_error ·
 * revoked · internal.
 */
export async function syncNativeHealth(): Promise<NativeHealthSyncResult> {
  return callNative<NativeHealthSyncResult>('health.sync', {}, 600_000);
}

/** 이 단말의 연결을 끊는다 — 앱이 토큰을 지우고 더 보내지 않는다. 서버 쪽 연결 · 기록은 화면이 지운다. */
export async function disconnectNativeHealth(): Promise<NativeHealthStatus> {
  return healthStatus(await callNative<Partial<NativeHealthStatus>>('health.disconnect'));
}

/** Health Connect 설정을 연다 — 앱 권한 → AWB 에서 권한을 다시 주거나 거둔다(Android 13 이하 · 없으면 앱 정보). */
export function openNativeHealthSettings(): void {
  callNative('health.settings').catch(() => undefined);
}

/** 동기화가 시작 · 끝날 때 앱이 보내는 상태(`health-status`). 해제 함수를 돌려준다. */
export function onNativeHealthStatus(fn: (status: NativeHealthStatus) => void): () => void {
  return onNativeEvent('health-status', (msg) => fn(healthStatus(msg?.status)));
}

// ─── 휴대폰 연락처 ─────────────────────────────────────────────────────────

/**
 * 앱이 휴대폰의 연락처를 읽어 이 서버의 `POST /api/contacts/ingest` 로 보낸다(docs/contacts.md "휴대폰 앱의 계약"). 연결은
 * Health Connect 처럼 화면이 만든다: 소유자 세션으로 `POST /api/contacts/connections {device_id, label}` → `{token}` 을 받아
 * 앱에 넘긴다. 이 요청을 아는 앱이 나오기 전까지는 `unknown_type` 으로 답하고, 화면은 파일로 올리는 방법을 알려 준다.
 */
export interface NativeContactsStatus {
  /** 이 단말이 이 서버로 보내고 있는가. */
  connected: boolean;
  /** 연결을 만들 때 보내는 단말 id(앱이 한 번 만든 UUID)와 단말 이름. */
  device_id: string;
  device_name: string;
  syncing: boolean;
  /** 마지막 실패 코드('' 이면 없음): permission_denied · network · many_gone · revoked · internal. */
  last_error: string;
}

/** 지금 상태. 웹 · 이 기능이 없는 앱에서는 null — 던지지 않는다. */
export async function nativeContactsStatus(): Promise<NativeContactsStatus | null> {
  if (!isAndroidApp()) return null;
  try {
    const status = await callNative<Partial<NativeContactsStatus>>('contacts.status');
    return status.device_id ? { connected: false, device_id: '', device_name: '', syncing: false, last_error: '', ...status } : null;
  } catch {
    return null;
  }
}

/** 수신 주소 · 토큰을 앱에 넘긴다. 앱은 연락처 권한을 묻고(사용자가 고를 때까지 기다린다) 처음 한 번 모두 보낸다. */
export async function connectNativeContacts(ingestUrl: string, token: string): Promise<void> {
  await callNative('contacts.connect', { ingest_url: ingestUrl, token }, 300_000);
}

/** 지금 모두 다시 보낸다. 실패는 Error(코드). */
export async function syncNativeContacts(): Promise<void> {
  await callNative('contacts.sync', {}, 300_000);
}

/** 앱이 토큰을 지우고 더 보내지 않는다. */
export async function disconnectNativeContacts(): Promise<void> {
  await callNative('contacts.disconnect');
}

// ─── 내려받기 · 클립보드 ─────────────────────────────────────────────────────

/**
 * 브릿지 한 번에 싣는 바이트 — base64 로 2.7MB. 큰 영상(200MB)도 조각을 하나씩 보내 앱이 이어 쓰고(답을 받은
 * 뒤에 다음 조각), 한 문자열에 영상 전체를 담아 WebView 의 메모리를 터뜨리지 않는다.
 */
export const NATIVE_FILE_CHUNK_BYTES = 2 * 1024 * 1024;

/** 바이트 → base64. 32KB 씩 글자로 바꿔 이어 붙인다(한 번에 펼치면 인자 수 상한에 걸린다). */
export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let at = 0; at < bytes.length; at += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return btoa(binary);
}

/**
 * 화면이 들고 있는 바이트(`blob:` 으로 그린 세션 이미지 · 영상 · 첨부)를 앱의 다운로드 폴더에 쓴다. WebView 의
 * 내려받기(DownloadManager)는 blob: 을 읽지 못한다. 저장된 이름을 돌려준다(같은 이름이 있으면 앱이 바꾼다).
 * 도중에 실패하면 앱에 취소를 알려 반쪽 파일을 남기지 않는다. 옛 앱은 `unknown_type` 으로 거절한다.
 */
export async function saveBlobToNativeDownloads(blob: Blob, name: string): Promise<string> {
  const begin = { name, mime: blob.type || 'application/octet-stream', size: blob.size };
  // 8–9 는 권한 대화상자가 뜰 수 있다 — 넉넉히 기다린다.
  const { transfer } = await callNative<{ transfer: string }>('file.begin', begin, 120_000);
  let complete = false;
  try {
    for (let at = 0; at < blob.size; at += NATIVE_FILE_CHUNK_BYTES) {
      const base64 = await blobToBase64(blob.slice(at, at + NATIVE_FILE_CHUNK_BYTES));
      await callNative('file.chunk', { transfer, base64 }, 60_000);
    }
    complete = true;
  } finally {
    if (!complete) await callNative('file.end', { transfer, complete: false }).catch(() => undefined);
  }
  const done = await callNative<{ name?: string }>('file.end', { transfer, complete: true }, 60_000);
  return done.name || name;
}

/** http(s) 주소를 앱의 DownloadManager 로(원격 영상 등). 지금 서버의 주소에만 앱이 세션을 붙인다. */
export async function nativeDownloadUrl(url: string, name: string, mime = ''): Promise<void> {
  await callNative('download.url', { url, name, mime });
}

/** 이미지 한 장을 앱의 클립보드에 — WebView 의 async Clipboard API 는 이미지를 쓰지 못한다. */
export async function copyImageToNativeClipboard(blob: Blob): Promise<void> {
  await callNative('clipboard.image', { mime: blob.type || 'image/png', base64: await blobToBase64(blob) }, 60_000);
}

/** 앱 안에서 이 화면이 숨었는가 — 숨은 동안 마이크와 소리는 앱의 상시 음성이 맡는다. */
export function hiddenInAndroidApp(): boolean {
  return isAndroidApp() && typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

/**
 * 앱이 `navigate` 로 보낸 경로(알림을 눌러 들어옴) → 화면 경로. 세션 링크(`parseAwbDeepLink`)에 더해 휴대폰 푸시가
 * 가리키는 화면 — 채팅 · 티켓 · 미션 · 레포트 · 메일 · 마케팅 · 설정(비밀번호 관리자) — 만 받는다. 서버의
 * `services/push/push-notice.ts` 가 만드는 경로와 같은 목록이다. 다른 오리진으로 갈 수 있는 모양은 받지 않는다.
 */
const NOTIFICATION_PATH = /^\/(?:sessions\/|chat(?:[/?#]|$)|tickets(?:[/?#]|$)|missions(?:[/?#]|$)|assistant\/reports(?:[/?#]|$)|business\/mail(?:[/?#]|$)|marketing(?:[/?#]|$)|settings(?:[/?#]|$))/;

export function nativeNavigationPath(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return null;
  let u: URL;
  try {
    u = new URL(raw, 'https://app.invalid');
  } catch {
    return null;
  }
  if (u.origin !== 'https://app.invalid') return null;
  const path = `${u.pathname}${u.search}${u.hash}`;
  return NOTIFICATION_PATH.test(path) ? path : null;
}

/**
 * 알림을 눌러 들어온 앱 링크(`awb://sessions/…`, 공유된 https 링크)를 화면 경로로. 세션이 아니면 null.
 * 앱은 경로로 바꿔 보내지만, 옛 앱 · 공유 링크도 같은 규칙으로 받는다.
 */
export function parseAwbDeepLink(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  let path: string;
  if (u.protocol === 'awb:') {
    const segs = [u.hostname, ...u.pathname.split('/').filter(Boolean)].filter(Boolean);
    path = `/${segs.join('/')}`;
  } else if (u.protocol === 'http:' || u.protocol === 'https:') {
    path = u.pathname;
  } else {
    return null;
  }
  if (!path.startsWith('/sessions/')) return null;
  return `${path}${u.search}${u.hash}`;
}
