import { Injectable, NestInterceptor, ExecutionContext, CallHandler } from '@nestjs/common';
import { Observable } from 'rxjs';
import { tap, catchError } from 'rxjs/operators';
import { Request, Response } from 'express';
import { LogService } from '../../services/log.service';
import { addressForLog } from '../login-token';
import { SESSION_WORKSPACE_FILES_ROUTE, SESSION_REPORT_MEDIA_ROUTE } from '../types/agent-sessions';
import { throwError } from 'rxjs';

const REDACTED_HEADERS = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-agent-key',
  'x-auth-token',
  'proxy-authorization',
]);

const REDACTED_BODY_KEYS = new Set([
  'password',
  'current_password',
  'new_password',
  'old_password',
  'token',
  'api_key',
  'apikey',
  'secret',
]);

const MAX_PAYLOAD_BYTES = 10_000;
const CREDENTIAL_REVEAL_PATH = /^\/api\/credentials\/[^/]+\/reveal\/?$/;
// Memos and contacts are private to their owner: neither what they say nor the words searched for belong in a log, nor the code
// in the address Google sends the browser back to.
const PRIVATE_PATH = /^\/api\/(?:memos|contacts)(?:\/|$)/;
// Company details include financial audit events; legal, cashbook and DIY bodies are private.
const BUSINESS_PRIVATE_PATH = /^\/api\/business\/companies\/[^/]+(?:\/?$|\/(?:tasks(?:\/|$)|formation-work(?:\/|$)|mcp(?:\/|$)|trademarks(?:\/|$)|cashbook\/|self-service\/|services\/))/;

// Body capture is the dominant CPU cost in this interceptor: capPayload
// runs `JSON.stringify(responseBody)` on EVERY HTTP response that lands
// here, and the 10-KB cap is applied AFTER serialization. A `GET /api/
// boards/:id` response on a populated board (tens of columns × hundreds
// of tickets × comments) is single-digit megabytes of JSON — stringifying
// that on every poll on a NAS ARM CPU pegs node at 100% all by itself.
// On May 2026 the AWB Synology deployment saw exactly this: node CPU
// pinned, postgres idle, no disk pressure, every request slow. Disabling
// body capture instantly returns headroom; the lifecycle metadata
// (method, url, status, duration, user, headers) still records, which
// is what 99% of incident triage actually needs.
//
// Defaults:
//   off — only capture method/url/status/duration/headers.
// Override:
//   LOG_HTTP_BODIES='true' — restore the pre-fix behavior (full
//   stringify, capped at MAX_PAYLOAD_BYTES). Use it temporarily for a
//   debug session and unset afterwards.
const CAPTURE_BODIES = (process.env.LOG_HTTP_BODIES || '').trim().toLowerCase() === 'true';

function sanitizeHeaders(headers: Record<string, any> | undefined): Record<string, any> {
  if (!headers) return {};
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = REDACTED_HEADERS.has(k.toLowerCase()) ? '***' : v;
  }
  return out;
}

function sanitizeBody(body: any): any {
  if (body == null || typeof body !== 'object') return body;
  if (Array.isArray(body)) return body;
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(body)) {
    out[k] = REDACTED_BODY_KEYS.has(k.toLowerCase()) ? '***' : v;
  }
  return out;
}

function capPayload(value: any): string | undefined {
  if (value == null) return undefined;
  let serialized: string;
  try {
    serialized = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    serialized = String(value);
  }
  if (serialized.length <= MAX_PAYLOAD_BYTES) return serialized;
  return serialized.slice(0, MAX_PAYLOAD_BYTES) + `...[truncated: ${serialized.length - MAX_PAYLOAD_BYTES} bytes]`;
}

@Injectable()
export class RequestLoggerInterceptor implements NestInterceptor {
  constructor(private readonly logService: LogService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const ctx = context.switchToHttp();
    const req = ctx.getRequest<Request>();
    const res = ctx.getResponse<Response>();

    // Skip SSE/streaming endpoints (headers already sent — interceptor tap causes crash)
    // Vault routes carry logins, one-time codes and proposed keys in both directions.
    if (/^\/api\/(?:site-access(?:\/|$)|agent-manager\/(?:agent-env\/?$|vault(?:\/|$)))/i.test(req.path)) return next.handle();
    // The owner submits a full installation id here. No copy may remain in HTTP logs after deletion.
    if (/^\/api\/play\/apps\/[^/]+\/installs(?:\/|$)/i.test(req.path)) return next.handle();
    // Folder names, filenames and file bytes in authenticated session transfers are private.
    if (SESSION_WORKSPACE_FILES_ROUTE.test(req.path) || SESSION_REPORT_MEDIA_ROUTE.test(req.path)) return next.handle();
    if (req.path.startsWith('/api/events')) return next.handle();
    if (req.path.startsWith('/api/mcp-oauth/') || req.path.startsWith('/api/auth/oauth/google/')) return next.handle();
    if (req.path.startsWith('/mcp')) return next.handle();
    // Live negotiations contain short-lived credentials and SIP callbacks may carry caller numbers in headers.
    if (/^\/api\/voice\/(?:live|phone)(?:\/|$)/i.test(req.path)) return next.handle();
    // OAuth callbacks contain authorization codes in their query; signed webhooks contain legal correspondence.
    if (req.path.startsWith('/api/business-integrations/') || /^\/api\/business\/mail(?:\/|$)/.test(req.path)) return next.handle();
    // Skip log-query endpoints. Logging the query itself stuffs the returned
    // log array into `resBody`, which on the NEXT poll gets stuffed into
    // *that* request's log, and so on — the buffer grows quadratically until
    // it fills up the 2000-entry ring and every entry is a nested snapshot
    // of earlier entries. Polling the Server Logs page was enough to make
    // the symptom obvious. The admin UI doesn't lose anything: request
    // counts are still visible as the other rows in the viewer.
    if (req.path === '/api/admin/logs' || req.path.startsWith('/api/admin/logs/')) return next.handle();

    const method = req.method;
    const url = PRIVATE_PATH.test(req.path) ? req.path : addressForLog(req.originalUrl || req.url);
    const userId = (req as any).currentUser?.id || '-';
    const userName = (req as any).currentUser?.name || (req as any).currentUser?.email || '-';
    const accountId = req.headers['x-account-id'] || '-';
    const start = Date.now();
    // Reveal accepts a re-authentication password and returns provider-defined
    // secret fields. Key-based sanitizing cannot safely cover arbitrary
    // providers, so never capture either body for this route, even when an
    // operator temporarily enables HTTP body logging.
    const credentialWrite = ['POST', 'PATCH'].includes(method) && /^\/api\/(?:credentials|admin\/settings)(?:\/|$)/i.test(req.path);
    // Only record HTTP metadata for preview handoffs, manager replies carrying private host content, and MCP servers:
    // their addresses and commands can hold a token in either direction.
    const sessionContent = /\/web-preview(?:\/|$)/i.test(req.path) || /^\/api\/(?:agent\/sessions\/rpc\/|session-mcp-servers(?:\/|$))/i.test(req.path);
    const captureBodies = !credentialWrite && !sessionContent && CAPTURE_BODIES && !CREDENTIAL_REVEAL_PATH.test(req.path) && !BUSINESS_PRIVATE_PATH.test(req.path) && !PRIVATE_PATH.test(req.path);

    const reqHeaders = sanitizeHeaders(req.headers as any);
    // capPayload runs JSON.stringify on the entire body before truncating —
    // see the CAPTURE_BODIES comment at the top of this file. Compute the
    // capped string only when the operator opted in.
    const reqBody = captureBodies ? capPayload(sanitizeBody(req.body)) : undefined;

    return next.handle().pipe(
      tap((responseBody) => {
        const status = res.statusCode;
        // Interactive apps poll several times per second. Keep opens, closes and errors in the HTTP log.
        if (status < 400 && sessionContent && /\/web-preview\/apps\/[^/]+\/request\/?$/.test(req.path)) return;
        const duration = Date.now() - start;
        const resHeaders = sanitizeHeaders(res.getHeaders() as any);
        const resBody = captureBodies ? capPayload(responseBody) : undefined;
        this.logService.info('HTTP', `${method} ${url} → ${status} (${duration}ms)`, {
          user: userName,
          userId,
          accountId,
          status,
          duration,
          reqHeaders,
          reqBody,
          resHeaders,
          resBody,
        });
      }),
      catchError((err) => {
        const duration = Date.now() - start;
        const status = err.status || err.getStatus?.() || 500;
        const message = err.message || 'Unknown error';
        const resHeaders = sanitizeHeaders(res.getHeaders() as any);
        // Same level split as AllExceptionsFilter — 5xx is a real
        // server error worth surfacing on stdout, 4xx is a client
        // outcome the admin log viewer still records (ring) but
        // shouldn't spam `docker logs`. Without this split every
        // 401 from an agent with a rotated credential lit up the
        // console at error level even though the auth guard's
        // rejection is normal.
        const level: 'error' | 'debug' = status >= 500 ? 'error' : 'debug';
        this.logService.log(level, 'HTTP', `${method} ${url} → ${status} (${duration}ms) — ${message}`, {
          user: userName,
          userId,
          accountId,
          status,
          duration,
          reqHeaders,
          reqBody,
          resHeaders,
          error: message,
        });
        return throwError(() => err);
      }),
    );
  }
}
