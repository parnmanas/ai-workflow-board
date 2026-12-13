import { BadRequestException } from '@nestjs/common';

/**
 * Health 커넥터의 외부 호출. 등록된 공급자 호스트로만, HTTPS 로만, 리다이렉트 없이 나간다.
 * 실패는 상태 코드만 가진 WellnessProviderError 로 바꾼다 — 응답 본문(건강 수치 · 토큰이 섞일 수 있다)은
 * 오류 메시지나 로그로 흘리지 않는다.
 */
export class WellnessProviderError extends Error {
  constructor(readonly status: number, readonly retryAfterSeconds: number | null = null) { super(`provider_${status}`); }
}
export interface WellnessHttpOptions {
  method?: 'GET' | 'POST' | 'DELETE';
  headers?: Record<string, string>;
  form?: Record<string, string>;
  json?: unknown;
  /** 본문이 없어도 되는 호출(해제 등). */
  empty?: boolean;
  /** JSON 이 아닌 글자 본문(토큰 문자열 등)을 그대로 돌려받는다. */
  text?: boolean;
}
export type WellnessRequest = (url: string, options?: WellnessHttpOptions) => Promise<any>;

const MAX_BYTES = 4_000_000;
export function createWellnessRequest(hosts: readonly string[], fetchImpl: typeof fetch = fetch): WellnessRequest {
  const allowed = new Set(hosts);
  return async (value, options = {}) => {
    let url: URL;
    try { url = new URL(value); } catch { throw new BadRequestException('허용된 공급자 API 주소가 아닙니다.'); }
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash || !allowed.has(url.hostname)) throw new BadRequestException('허용된 공급자 API 주소가 아닙니다.');
    const headers: Record<string, string> = { Accept: options.text ? '*/*' : 'application/json', ...options.headers };
    let body: string | undefined;
    if (options.json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(options.json); }
    if (options.form) { headers['Content-Type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(options.form).toString(); }
    let response: Response;
    try { response = await fetchImpl(url.toString(), { method: options.method || 'GET', headers, body, redirect: 'error', signal: AbortSignal.timeout(20_000) }); }
    catch { throw new WellnessProviderError(0); }
    if (!response.ok) {
      const retry = Number(response.headers.get('retry-after'));
      await response.body?.cancel().catch(() => {});
      throw new WellnessProviderError(response.status, Number.isFinite(retry) && retry > 0 ? Math.min(retry, 86_400) : null);
    }
    if (options.empty || response.status === 204) { await response.body?.cancel().catch(() => {}); return null; }
    const reader = response.body?.getReader();
    if (!reader) throw new WellnessProviderError(502);
    const chunks: Uint8Array[] = []; let size = 0;
    try {
      while (true) {
        const { done, value: chunk } = await reader.read(); if (done) break;
        size += chunk.length; if (size > MAX_BYTES) throw new Error('size');
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks).toString('utf8');
      return options.text ? body : JSON.parse(body);
    } catch { await reader.cancel().catch(() => {}); throw new WellnessProviderError(502); }
  };
}
export const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
