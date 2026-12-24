import type { INestApplication } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { createHash, randomBytes } from 'crypto';
import { gunzip } from 'zlib';
import { LogService } from '../../services/log.service';
import { PlayIngestService } from './play-ingest.service';
import { PLAY_KEY_RE, PLAY_LIMITS } from './play-schema';

/**
 * The public ingest route (docs/play-analytics.md "수집 경로"). Players' machines post here without a login,
 * so it is handled entirely in this middleware, ahead of everything else the server mounts:
 *
 *   - It never calls `next()` for its own paths — no body parser, CORS allowlist, static file, SPA fallback,
 *     request logger or Nest route ever sees an ingest request, and nothing here writes the caller's address
 *     or the body to a log.
 *   - A hostname listed in PLAY_INGEST_HOSTS answers these paths and nothing else. That name is compiled into
 *     shipped games, so it must not also be a way into the rest of the server.
 *   - The body is bounded before it is read (Content-Length), while it is read, and again after gzip.
 */
export const PLAY_INGEST_PREFIX = '/api/play/v1';
const BODY_TIMEOUT_MS = 15_000;
const LINGER_BYTES = 512 * 1024;
const LINGER_MS = 3_000;
const KEY_IN_BODY = new RegExp(`"key"\\s*:\\s*"${PLAY_KEY_RE.source.slice(1, -1)}"`);
const ALLOWED_TYPES = new Set(['application/json', 'text/plain']);

const HOST_NAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
/**
 * Hostnames that serve only the ingest route. Comma-separated, set by the deployment. An entry that is not a
 * bare hostname (a URL, a name with a port) would silently guard nothing, so it is reported instead of used.
 */
export function playIngestHosts(value = process.env.PLAY_INGEST_HOSTS): { hosts: Set<string>; ignored: string[] } {
  const hosts = new Set<string>();
  const ignored: string[] = [];
  for (const entry of String(value || '').split(',').map(item => item.trim().toLowerCase().replace(/\.+$/, '')).filter(Boolean)) {
    if (HOST_NAME.test(entry)) hosts.add(entry); else ignored.push(entry.slice(0, 80));
  }
  return { hosts, ignored };
}

const hostOf = (req: Request): string => String(req.headers.host || '').toLowerCase().split(':')[0].replace(/\.+$/, '');
const isLoopback = (address: string): boolean => address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';

/**
 * Who is calling, for rate limiting only. Behind the local tunnel the peer is loopback and the edge states
 * the client address in its own header; a direct connection is its own address, whatever headers it sends.
 * No other forwarding header is believed: anyone can write one.
 */
export function playClientAddress(req: Request): string {
  const peer = req.socket?.remoteAddress || '';
  if (!isLoopback(peer)) return playAddressBucket(peer);
  const edge = String(req.headers['cf-connecting-ip'] || '').trim();
  return playAddressBucket(edge || peer);
}

/**
 * True when a proxy on this machine says the visitor reached it without TLS. A key must not travel in the
 * clear, so such a request is refused rather than served; a direct connection states nothing and is served.
 */
export function playCameInPlain(req: Request): boolean {
  if (!isLoopback(req.socket?.remoteAddress || '')) return false;
  return String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'http';
}

/**
 * The unit an address is counted by. An IPv6 subscriber holds a whole /64 and can use a new address for every
 * request, so IPv6 is counted by its first four groups; IPv4 (also when written as IPv6) by the address.
 */
export function playAddressBucket(address: string): string {
  const text = String(address || '').trim().toLowerCase().split('%')[0];
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (mapped) return mapped[1];
  if (!text.includes(':')) return text;
  const [head, tail] = text.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = text.includes('::') ? [...left, ...new Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
  return `${groups.slice(0, 4).map(group => group.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

/**
 * Deepest nesting of `[` and `{` outside strings, stopping once it passes `limit`. A batch nests five deep;
 * a body of nothing but brackets costs the parser a couple of hundred milliseconds for a kilobyte on the wire,
 * so anything deeper is refused before it is parsed. One pass, no allocation.
 */
export function playJsonTooDeep(text: string, limit: number): boolean {
  let depth = 0;
  let inString = false;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (inString) {
      if (code === 92) index += 1;            // backslash: skip the escaped character
      else if (code === 34) inString = false; // closing quote
    } else if (code === 34) inString = true;
    else if (code === 91 || code === 123) { depth += 1; if (depth > limit) return true; }
    else if (code === 93 || code === 125) depth -= 1;
  }
  return false;
}

function countryOf(req: Request): string {
  const value = String(req.headers['cf-ipcountry'] || '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(value) && value !== 'XX' ? value : '';
}

function send(res: Response, status: number, body?: Record<string, unknown>, headers: Record<string, string> = {}): void {
  if (res.headersSent) return;
  res.removeHeader('X-Powered-By');
  res.status(status).set({
    'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'cross-origin', 'X-Robots-Tag': 'noindex, nofollow', ...headers,
  });
  if (body === undefined) res.end();
  else res.type('application/json').send(JSON.stringify(body));
}

/**
 * Refuses without waiting for (the rest of) the body. What the sender already has in flight is read and
 * thrown away, up to a small budget, so it can still read the answer — closing a connection with unread
 * input resets it. A sender that keeps going past the budget, or stalls, is cut off.
 */
function sendAndClose(req: Request, res: Response, status: number, body: Record<string, unknown>, headers: Record<string, string> = {}): void {
  send(res, status, body, headers);
  if (req.complete || req.destroyed) return;
  let spare = LINGER_BYTES;
  const timer = setTimeout(() => req.destroy(), LINGER_MS);
  timer.unref?.();
  req.on('data', (chunk: Buffer) => { spare -= chunk.length; if (spare < 0) req.destroy(); });
  req.once('end', () => clearTimeout(timer));
  req.once('close', () => clearTimeout(timer));
  req.resume();
}

/** Reads at most `limit` bytes. Resolves null after answering 413/408/400 itself. */
function readBody(req: Request, res: Response, limit: number): Promise<Buffer | null> {
  return new Promise(resolve => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (value: Buffer | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      req.off('data', onData); req.off('end', onEnd); req.off('error', onError); req.off('aborted', onError);
      resolve(value);
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) { sendAndClose(req, res, 413, { ok: false, code: 'too_large' }); finish(null); return; }
      chunks.push(chunk);
    };
    const onEnd = () => finish(Buffer.concat(chunks, size));
    const onError = () => { if (!res.headersSent) sendAndClose(req, res, 400, { ok: false, code: 'bad_body' }); finish(null); };
    const timer = setTimeout(() => { sendAndClose(req, res, 408, { ok: false, code: 'timeout' }); finish(null); }, BODY_TIMEOUT_MS);
    req.on('data', onData); req.on('end', onEnd); req.on('error', onError); req.on('aborted', onError);
  });
}

function inflate(buffer: Buffer): Promise<Buffer | 'too_large' | 'bad_encoding'> {
  return new Promise(resolve => {
    gunzip(buffer, { maxOutputLength: PLAY_LIMITS.bodyBytesInflated }, (error, result) => {
      if (!error) return resolve(result);
      resolve((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE' ? 'too_large' : 'bad_encoding');
    });
  });
}

export function applyPlayIngest(app: INestApplication): void {
  const { hosts: dedicated, ignored } = playIngestHosts();
  if (dedicated.size > 0 || ignored.length > 0) {
    try {
      const log = app.get(LogService, { strict: false });
      if (dedicated.size > 0) log.info('PlayAnalytics', `ingest-only hostnames: ${[...dedicated].join(', ')}`);
      if (ignored.length > 0) log.error('PlayAnalytics', `PLAY_INGEST_HOSTS entries ignored (write bare hostnames, no scheme, port or path): ${ignored.join(', ')}`);
    } catch { /* logging must not stop the server */ }
  }
  // Addresses are counted, never kept: a per-process salt makes the in-memory keys useless outside this run.
  const salt = randomBytes(16);
  const addressKey = (req: Request): string => createHash('sha256').update(salt).update(playClientAddress(req)).digest('base64url').slice(0, 22);
  let service: PlayIngestService | undefined;
  const ingest = (): PlayIngestService => {
    if (!service) service = app.get(PlayIngestService, { strict: false });
    return service!;
  };

  async function post(req: Request, res: Response, deleting: boolean): Promise<void> {
    const now = Date.now();
    const wait = ingest().allowAddress(addressKey(req), now);
    if (wait) return sendAndClose(req, res, 429, { ok: false, code: 'rate_limited', scope: 'address' }, { 'Retry-After': String(wait) });
    const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (!ALLOWED_TYPES.has(type)) return sendAndClose(req, res, 415, { ok: false, code: 'bad_content_type' });
    const encoding = String(req.headers['content-encoding'] || 'identity').trim().toLowerCase();
    if (encoding !== 'identity' && encoding !== 'gzip') return sendAndClose(req, res, 415, { ok: false, code: 'bad_encoding' });
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > PLAY_LIMITS.bodyBytes) return sendAndClose(req, res, 413, { ok: false, code: 'too_large' });

    const raw = await readBody(req, res, PLAY_LIMITS.bodyBytes);
    if (!raw) return;
    let bytes: Buffer = raw;
    if (encoding === 'gzip') {
      const inflated = await inflate(raw);
      if (inflated === 'too_large') return send(res, 413, { ok: false, code: 'too_large' });
      if (inflated === 'bad_encoding') return send(res, 400, { ok: false, code: 'bad_encoding' });
      bytes = inflated;
    }
    const text = bytes.toString('utf8');
    // Not even key-shaped: answer before spending a parse on it.
    if (!KEY_IN_BODY.test(text)) return send(res, 401, { ok: false, code: 'bad_key' });
    if (playJsonTooDeep(text, PLAY_LIMITS.jsonDepth)) return send(res, 400, { ok: false, code: 'bad_json' });
    let body: unknown;
    try { body = JSON.parse(text); } catch { return send(res, 400, { ok: false, code: 'bad_json' }); }
    const reply = deleting
      ? await ingest().deleteFromSdk(body, now)
      : await ingest().ingest(body, { receivedAt: now, country: countryOf(req) });
    send(res, reply.status, reply.body, reply.retryAfter ? { 'Retry-After': String(reply.retryAfter) } : {});
  }

  app.use((req: Request, res: Response, next: NextFunction) => {
    const path = req.path;
    const mine = path === PLAY_INGEST_PREFIX || path.startsWith(`${PLAY_INGEST_PREFIX}/`);
    if (!mine) {
      if (!dedicated.has(hostOf(req))) return next();
      return sendAndClose(req, res, 404, { ok: false, code: 'not_found' });
    }
    const route = path.slice(PLAY_INGEST_PREFIX.length);
    if (playCameInPlain(req)) return sendAndClose(req, res, 403, { ok: false, code: 'https_required' });
    if (req.method === 'OPTIONS') {
      return send(res, 204, undefined, {
        'Access-Control-Allow-Methods': 'POST, GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Content-Encoding',
        'Access-Control-Max-Age': '86400',
      });
    }
    if (route === '/health') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendAndClose(req, res, 405, { ok: false, code: 'method_not_allowed' }, { Allow: 'GET, HEAD, OPTIONS' });
      return send(res, 200, req.method === 'HEAD' ? undefined : { ok: true });
    }
    if (route === '/ingest' || route === '/delete') {
      if (req.method !== 'POST') return sendAndClose(req, res, 405, { ok: false, code: 'method_not_allowed' }, { Allow: 'POST, OPTIONS' });
      return void post(req, res, route === '/delete').catch(() => {
        // Driver errors may include query arguments. Keep them out of this public path's logs.
        try { app.get(LogService, { strict: false }).error('PlayAnalytics', `${route} failed`); } catch { /* logging must not fail the answer */ }
        send(res, 500, { ok: false, code: 'server_error' });
      });
    }
    return sendAndClose(req, res, 404, { ok: false, code: 'not_found' });
  });
}
