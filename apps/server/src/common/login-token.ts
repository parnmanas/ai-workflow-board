import type { Request } from 'express';

/**
 * The browser opens the event stream, images, videos and download links by itself and cannot add an Authorization header to
 * them. The web app puts the login token in this cookie for those addresses only (apps/client/src/loginCookie.ts), because a
 * token in an address ends up in proxy logs, our own request log and copied links. Only the endpoints that call loginToken()
 * accept the cookie; all others still need the header, so another site cannot make the browser act for the user.
 */
export const LOGIN_COOKIE = 'awb_login';

/** The token of the Authorization header; empty when there is none or it belongs to something else, such as a proxy's Basic login. */
export function headerToken(req: Request): string {
  return /^(?:Bearer\s+)?(\S+)$/i.exec(String(req.headers.authorization ?? '').trim())?.[1] ?? '';
}

/**
 * Login token or host key of an address the browser opens by itself. `?token=` is still accepted for agent managers older than
 * this change and for pages that use another server, which cannot give our cookie to it.
 */
export function loginToken(req: Request): string {
  const inAddress = typeof req.query.token === 'string' ? req.query.token.trim() : '';
  const cookie = String(req.headers.cookie ?? '').split(/;\s*/).find((part) => part.startsWith(LOGIN_COOKIE + '='));
  return headerToken(req) || inAddress || cookie?.slice(LOGIN_COOKIE.length + 1) || '';
}

/** An address as it may be written to a log: the values of keys and tokens in it are hidden. */
export function addressForLog(address: string): string {
  return address.replace(/([?&](?:token|access_token|api_?key)=)[^&]*/gi, '$1***');
}
