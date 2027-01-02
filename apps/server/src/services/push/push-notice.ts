/**
 * 알림 → 휴대폰 푸시(FCM data 메시지) 모양. 순수 함수라 단위 테스트로 고정한다(test/push-notice.test.mjs).
 *
 * 앱(apps/android push/PushMessages.java)이 같은 필드를 읽는다 — 필드를 바꾸면 둘 다 바꾼다.
 *   awb=1 · kind · channel · title · body · path · tag · announcement · device · sent_at
 * `channel` 은 앱의 알림 채널(작업 보고 · 메시지 · 확인 요청 · 업데이트)이다. 사용자는 휴대폰 설정에서 채널별로 끌 수 있다.
 * `path` 는 앱이 그 서버 화면 안에서 여는 경로다 — 다른 오리진으로 나가는 값은 만들지 않는다.
 */
import type { FcmMessage } from './fcm';

export type PushChannel = 'work' | 'messages' | 'approvals' | 'updates';
export type ChannelNotifyKey = 'notify_mention' | 'notify_chat' | 'notify_ticket' | 'notify_mail';

export interface PushNotice {
  kind: string;
  channel: PushChannel;
  title: string;
  body: string;
  /** 앱이 여는 경로(`/`로 시작, 같은 서버 안). 없으면 앱의 첫 화면. */
  path?: string;
  /** 같은 tag 의 앞선 알림을 바꾼다. */
  tag?: string;
  /** 음성 알림 id — 앱의 상시 음성 서비스가 같은 알림을 이미 띄웠으면 다시 띄우지 않는다. */
  announcement?: string;
  /** 단말이 꺼져 있을 때 FCM 이 붙잡아 두는 시간. */
  ttlSeconds?: number;
}

const DEFAULT_TTL_SECONDS = 12 * 3600;
const TITLE_MAX = 120;
const BODY_MAX = 1500;
/** FCM data 페이로드 한도는 4096 바이트 — 키 이름 · 다른 필드 몫을 남긴다. */
const DATA_BUDGET_BYTES = 3600;

/** 절대 URL 이나 경로 → 같은 서버 안의 경로(`/x?y#z`). 다른 오리진으로 갈 수 있는 모양(`//host`, `\`)은 버린다. */
export function inAppPath(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  let path = raw.trim();
  if (/^https?:\/\//i.test(path)) {
    try {
      const url = new URL(path);
      path = url.pathname + url.search + url.hash;
    } catch {
      return undefined;
    }
  }
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\') || /[\u0000-\u001f\u007f]/.test(path)) return undefined;
  return path.length > 1000 ? undefined : path;
}

const enc = encodeURIComponent;

/** 사용자 채널(Discord · Slack · Telegram)과 같은 알림 → 푸시. 티켓 변경(notify_ticket)은 휴대폰으로 보내지 않는다(너무 잦다). */
export function noticeFromChannelPayload(
  notifyKey: ChannelNotifyKey,
  payload: { title: string; body: string; url?: string; actor?: string },
): PushNotice | null {
  if (notifyKey === 'notify_ticket') return null;
  const path = inAppPath(payload.url);
  const bare = (path ?? '').split(/[?#]/)[0];
  let kind: string;
  let channel: PushChannel;
  if (/^\/chat(\/|$)/.test(bare)) [kind, channel] = [notifyKey === 'notify_mention' ? 'mention' : 'chat', 'messages'];
  else if (/^\/assistant\/reports(\/|$)/.test(bare)) [kind, channel] = ['report', 'updates'];
  else if (/^\/business\/mail(\/|$)/.test(bare)) [kind, channel] = ['mail', 'updates'];
  else if (/^\/missions(\/|$)/.test(bare)) [kind, channel] = ['approval', 'approvals'];
  else if (/^\/marketing(\/|$)/.test(bare)) [kind, channel] = ['approval', 'approvals'];
  else if (notifyKey === 'notify_chat') [kind, channel] = ['chat', 'messages'];
  else if (notifyKey === 'notify_mail') [kind, channel] = ['mail', 'updates'];
  else [kind, channel] = ['mention', 'messages'];
  const actor = typeof payload.actor === 'string' ? payload.actor.trim() : '';
  const body = String(payload.body ?? '').trim();
  return {
    kind,
    channel,
    title: String(payload.title ?? '').trim() || 'AWB',
    body: actor ? (body ? `${actor}: ${body}` : actor) : body,
    path,
    tag: kind === 'chat' && path ? `chat:${bare}` : undefined,
  };
}

/** 음성 알림 종류 → 제목(operator 가 쓴 글이면 operator 이름이 제목이다). */
const VOICE_TITLES: Record<string, string> = {
  session_turn_finished: '작업이 끝났습니다',
  session_turn_failed: '작업이 실패했습니다',
  session_needs_input: '입력이 필요합니다',
  session_task_undelivered: '맡긴 작업을 전달하지 못했습니다',
  session_task_result_missed: '맡긴 작업의 결과를 받지 못했습니다',
  operator_report: '작업 보고',
  operator_reply: '답변',
  project_check: '프로젝트 점검',
  auto_runs: '자동 실행',
  contact_day: '연락처',
};

export interface VoiceAnnouncementLike {
  id: string;
  user_id: string;
  kind: string;
  text: string;
  target?: { type: 'session'; manager_id: string; cli: string; session_id: string } | { type: 'mission'; account_id: string; mission_id: string } | { type: 'contacts'; contact_id?: string };
  operator?: { id: string; name: string };
  needs_decision?: boolean;
}

/** `voice_announcement`(세션 턴 끝 · operator 보고 · 답) → 푸시. 앱의 상시 음성이 같은 id 를 이미 띄웠으면 앱이 건너뛴다. */
export function noticeFromVoiceAnnouncement(ev: VoiceAnnouncementLike): PushNotice | null {
  if (!ev || typeof ev.id !== 'string' || !ev.id || typeof ev.text !== 'string' || !ev.text.trim()) return null;
  let path: string | undefined;
  const t: any = ev.target;
  if (t?.type === 'session' && t.manager_id && t.cli && t.session_id) path = `/sessions/${enc(t.manager_id)}/${enc(t.cli)}/${enc(t.session_id)}`;
  else if (t?.type === 'mission' && t.mission_id) path = `/missions/${enc(t.mission_id)}`;
  else if (t?.type === 'contacts') path = t.contact_id ? `/contacts/${enc(t.contact_id)}` : '/contacts?due=1';
  const operator = typeof ev.operator?.name === 'string' ? ev.operator.name.trim() : '';
  const decision = ev.needs_decision === true || ev.kind === 'session_needs_input';
  return {
    kind: ev.kind || 'announcement',
    channel: decision ? 'approvals' : ev.kind === 'contact_day' ? 'updates' : 'work',
    title: operator ? `🎙 ${operator}` : VOICE_TITLES[ev.kind] ?? 'AWB',
    body: ev.text.trim(),
    path,
    tag: `voice:${ev.id}`,
    announcement: ev.id,
  };
}

/** 로그인 도움 요청(vault-handoff) — 열린 요청만. 요청은 길어야 30분이라 그보다 오래 붙잡아 두지 않는다. */
export function noticeFromVaultHandoff(ev: { handoff_id?: string; status?: string; title?: string; body?: string }): PushNotice | null {
  if (!ev || ev.status !== 'pending' || !ev.handoff_id) return null;
  return {
    kind: 'vault_handoff',
    channel: 'approvals',
    title: (ev.title || '').trim() || '로그인을 마쳐 주세요',
    body: (ev.body || '').trim() || '에이전트가 사람이 필요한 로그인 단계를 넘겼습니다.',
    path: '/settings/password-manager',
    tag: `vault:${ev.handoff_id}`,
    ttlSeconds: 30 * 60,
  };
}

/** 일회용 코드 키 승인 요청 — 열린 제안만. */
export function noticeFromOtpProposal(ev: { proposal_id?: string; status?: string; title?: string }): PushNotice | null {
  if (!ev || ev.status !== 'pending' || !ev.proposal_id) return null;
  return {
    kind: 'vault_otp_proposal',
    channel: 'approvals',
    title: (ev.title || '').trim() || '일회용 코드 키 승인 요청',
    body: '비밀번호 관리자에서 확인해 주세요.',
    path: '/settings/password-manager',
    tag: `otp:${ev.proposal_id}`,
    ttlSeconds: 3600,
  };
}

/** 결제 승인 요청 — 열린 요청만. 금액과 가맹점은 에이전트가 밝힌 값이다. */
export function noticeFromVaultPayment(ev: { payment_id?: string; status?: string; title?: string; body?: string }): PushNotice | null {
  if (!ev || ev.status !== 'pending' || !ev.payment_id) return null;
  return {
    kind: 'vault_payment',
    channel: 'approvals',
    title: '결제 승인 요청' + ((ev.title || '').trim() ? ` — ${(ev.title || '').trim()}` : ''),
    body: (ev.body || '').trim() || '비밀번호 관리자에서 확인해 주세요.',
    path: '/settings/password-manager',
    tag: `pay:${ev.payment_id}`,
    ttlSeconds: 3600,
  };
}

function clipChars(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : value;
}

function clipBytes(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  const chars = Array.from(value);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(chars.slice(0, mid).join('') + '…', 'utf8') <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return chars.slice(0, lo).join('') + '…';
}

/** 단말 하나에 보낼 FCM 메시지. `device` 는 그 서버의 단말 id — 앱은 이것으로 어느 서버의 알림인지 찾는다. */
export function fcmMessageFor(token: string, deviceId: string, notice: PushNotice, sentAt: Date = new Date()): FcmMessage {
  const data: Record<string, string> = {
    awb: '1',
    kind: notice.kind,
    channel: notice.channel,
    title: clipChars(notice.title, TITLE_MAX),
    body: '',
    device: deviceId,
    sent_at: sentAt.toISOString(),
  };
  if (notice.path) data.path = notice.path;
  if (notice.tag) data.tag = notice.tag.slice(0, 200);
  if (notice.announcement) data.announcement = notice.announcement.slice(0, 100);
  const rest = Object.entries(data).reduce((n, [k, v]) => n + Buffer.byteLength(k + v, 'utf8') + 8, 0);
  data.body = clipBytes(clipChars(notice.body, BODY_MAX), Math.max(200, DATA_BUDGET_BYTES - rest));
  const ttl = Math.max(60, Math.min(notice.ttlSeconds ?? DEFAULT_TTL_SECONDS, 28 * 24 * 3600));
  return { token, data, android: { priority: 'HIGH', ttl: `${ttl}s` } };
}
