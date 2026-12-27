/** 전화 공급자(OpenAI · KAT Cloud · ElevenLabs) HTTP 호출과 그 오류 — 공급자 파일들이 함께 쓴다. */
export class PhoneProviderError extends Error {
  constructor(
    readonly code: string,
    readonly ambiguous = false,
  ) {
    super(code);
  }
}

/**
 * `rejected` 는 오류 응답의 본문을 보고 AWB 오류 코드를 고른다. 코드를 돌려주면 공급자가 명확히 거절한 것이므로
 * 5xx 여도 모호하지 않다. null 이면 HTTP 상태로 정한다.
 */
export async function phoneRequest(
  url: string,
  headers: Record<string, string>,
  method = 'GET',
  body?: unknown,
  rejected?: (body: any) => string | null,
) {
  // An interrupted POST may already have placed a call. Its caller persists ambiguity without redialing.
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers: { ...headers, 'content-type': 'application/json' },
      redirect: 'error',
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(12_000),
    });
  } catch {
    throw new PhoneProviderError('provider_connection_unknown', true);
  }
  if (!response.ok) {
    let code: string | null = null;
    if (rejected) code = rejected(await response.json().catch(() => null));
    else await response.body?.cancel();
    if (code) throw new PhoneProviderError(code);
    throw new PhoneProviderError(
      'provider_http_' + response.status,
      response.status >= 500 || response.status === 408,
    );
  }
  try {
    const text = await response.text();
    return text ? JSON.parse(text) : {};
  } catch {
    throw new PhoneProviderError('invalid_provider_response', true);
  }
}

export function providerId(raw: unknown): string {
  if (typeof raw !== 'string' || !/^[\w-]{1,200}$/.test(raw))
    throw new PhoneProviderError('missing_provider_call_id', true);
  return raw;
}
