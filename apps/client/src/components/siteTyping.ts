import type { VaultEntry, VaultScope } from './personalVault.crypto';

// A Runtime Host asks the owner to type one vault login into the window that has focus on
// that host. The login is sealed here for the host's one-use key, so AWB relays ciphertext.

export type TypingField = 'username' | 'password' | 'username_password';
export const TYPING_FIELDS: readonly TypingField[] = ['username_password', 'password', 'username'];
export interface TypingRequest {
  id: string;
  hostId: string;
  hostName: string;
  hostKey: string;
  windowTitle: string;
  note: string;
  generation: string;
  expiresAt: string;
}

const utf8 = new TextEncoder();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_PLAINTEXT = 2500;

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function bytesOf(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[\w-]+$/.test(text)) throw new Error('Invalid host key');
  return Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
}

/** Requests the page may act on: its own enrollment generation, not expired, well-formed. */
export function usableTypingRequest(row: TypingRequest, generation: string | null, now = Date.now()): boolean {
  return !!row && UUID.test(row.id) && UUID.test(row.hostId) && row.generation === generation
    && typeof row.hostKey === 'string' && /^[\w-]{80,160}$/.test(row.hostKey)
    && typeof row.windowTitle === 'string' && typeof row.note === 'string' && typeof row.hostName === 'string'
    && Date.parse(row.expiresAt) > now + 5000;
}

/** The typed text must be single-line: a line break would submit a form the owner did not review. */
export function typingProblem(entry: Pick<VaultEntry, 'username' | 'password'>, field: TypingField): 'username' | 'unsupported' | null {
  const parts = [field !== 'password' ? entry.username : null, field !== 'username' ? entry.password : null].filter(part => part !== null);
  if (field !== 'password' && !entry.username) return 'username';
  if (parts.some(part => !part || /[\u0000-\u001f\u007f]/.test(part))) return 'unsupported';
  return utf8.encode(parts.join('')).length > MAX_PLAINTEXT - 200 ? 'unsupported' : null;
}

/** Ephemeral P-256 point (65) ‖ IV (12) ‖ AES-256-GCM ciphertext and tag, base64url. */
export async function sealTypingLogin(row: TypingRequest, entry: Pick<VaultEntry, 'username' | 'password'>, field: TypingField): Promise<string> {
  if (typingProblem(entry, field)) throw new Error('Login cannot be typed');
  const curve = { name: 'ECDH', namedCurve: 'P-256' };
  const host = await crypto.subtle.importKey('spki', bytesOf(row.hostKey), curve, false, []);
  const pair = await crypto.subtle.generateKey(curve, false, ['deriveBits']);
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: host }, pair.privateKey, 256);
  const material = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: utf8.encode('awb-site-typing-v1:' + row.id) },
    material, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const plain = utf8.encode(JSON.stringify({
    v: 1, id: row.id, field,
    ...(field !== 'password' ? { username: entry.username } : {}),
    ...(field !== 'username' ? { password: entry.password } : {}),
  }));
  try {
    if (plain.length > MAX_PLAINTEXT) throw new Error('Login cannot be typed');
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8.encode(row.id) }, key, plain));
    const point = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
    const out = new Uint8Array(point.length + iv.length + sealed.length);
    out.set(point); out.set(iv, point.length); out.set(sealed, point.length + iv.length);
    return base64url(out);
  } finally { plain.fill(0); }
}

/** Must match the server's `typingIntent` byte for byte. */
export async function typingIntent(row: TypingRequest, scope: VaultScope, field: TypingField, sealed: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(sealed)));
  return JSON.stringify({
    protocol: 'awb-site-access-v1', purpose: 'type', id: row.id, generation: row.generation,
    userId: scope.userId, accountId: scope.accountId, expiresAt: row.expiresAt,
    hostId: row.hostId, hostKey: row.hostKey, windowTitle: row.windowTitle, note: row.note,
    field, sealed: base64url(digest),
  });
}
