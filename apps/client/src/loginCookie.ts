/**
 * Login for what the browser fetches by itself: the event stream, images, videos and download links. None of them can send an
 * Authorization header. A token in their address would end up in proxy logs and copied links, so on this page's own server a
 * cookie carries it, and that cookie goes to these addresses only. The server reads it in common/login-token.ts.
 */
const NAME = 'awb_login';
const PATHS = ['/api/events', '/api/resources', '/api/memos/files', '/api/contacts/photos'];
const REWRITE_MS = 5_000;

let written = { token: '', at: 0 };

function write(value: string, more = ''): void {
  const secure = window.location.protocol === 'https:' ? '; Secure' : '';
  for (const path of PATHS) document.cookie = `${NAME}=${value}; Path=${path}; SameSite=Strict${secure}${more}`;
}

/** Another server (the dev server's API port, a server address from the settings) never gets our cookie. */
function cookieReaches(address: string): boolean {
  return typeof document !== 'undefined' && window.navigator.cookieEnabled
    && new URL(address, window.location.href).origin === window.location.origin;
}

/** `address` ready for EventSource, a media tag or a link. The token goes into the address only when no cookie can carry it. */
export function addressWithLogin(address: string, params = new URLSearchParams()): string {
  let token = '';
  try { token = localStorage.getItem('auth_token') || ''; } catch { /* no storage, no login */ }
  if (token && !cookieReaches(address)) {
    params.set('token', token);
  } else if (token && (token !== written.token || Date.now() - written.at > REWRITE_MS)) {
    // A list asks once per image. Writing again after a moment also restores a cookie that was deleted meanwhile.
    write(token);
    written = { token, at: Date.now() };
  }
  const query = params.toString();
  return query ? `${address}?${query}` : address;
}

/** Signing out also removes the token from the cookie. */
export function forgetLoginCookie(): void {
  written = { token: '', at: 0 };
  if (typeof document !== 'undefined') write('', '; Max-Age=0');
}
