import type { WellnessBatch } from '../wellness.types';
import type { WellnessRequest } from './http';

/** 공급자 API 를 부를 때 쓰는 짧은 수명의 토큰. 연결 행의 암호화된 칸에만 둔다. */
export interface ProviderToken { access_token: string; expires_at: number }
export type WellnessCursor = Record<string, string | number>;

export interface WellnessSyncContext {
  token: ProviderToken;
  /** 지난 수집이 남긴 위치. 처음이면 빈 객체. */
  cursor: WellnessCursor;
  /** 처음 연결했을 때 거슬러 올라가는 날 수. */
  backfill_days: number;
  now: number;
  /** 허용 호스트 · 제한 시간 · 호출 수 한도가 걸린 호출. */
  request: WellnessRequest;
  /** 이번 수집에서 부를 수 있는 호출 수. 다 쓰면 받은 데까지 돌려주고 more 로 이어 받는다. */
  budget: number;
  /** 이 시각(ms)이 가까우면 새 호출을 시작하지 않는다. */
  deadline: number;
}
export interface WellnessSyncResult {
  batch: WellnessBatch;
  cursor?: WellnessCursor;
  /** 이번 호출 한도 안에 다 받지 못했다 — 곧 이어서 받는다. */
  more?: boolean;
  /** 공급자가 호출 한도(429)로 멈췄다. 받은 데까지는 저장하고 이 시간 뒤에 다시 받는다. */
  throttled?: { retry_after_seconds: number | null };
}

/**
 * 서버가 공급자 API 를 직접 부르는 연결. 소유자가 공급자 화면에서 만든 개인 API 키로 짧은 토큰을 받아 쓴다.
 * OAuth 앱 등록이 필요한 공급자는 이번 범위가 아니다(docs/wellness.md "다음 단계").
 */
export interface WellnessKeyConnector {
  id: string;
  hosts: readonly string[];
  /** 키 모양 검사(길이 · 공백). 통과하지 못하면 저장하지 않는다. */
  validKey(key: string): boolean;
  /** 키를 API 토큰으로 바꾼다. 키가 거절되면 WellnessProviderError(401 · 403). */
  token(key: string, request: WellnessRequest, now: number): Promise<ProviderToken>;
  /** 연결된 서비스 계정: 표시 이름과 그 계정의 시간대(현지 날짜 계산용). */
  identify(token: ProviderToken, request: WellnessRequest): Promise<{ id: string; name: string; time_zone?: string }>;
  sync(context: WellnessSyncContext): Promise<WellnessSyncResult>;
}
