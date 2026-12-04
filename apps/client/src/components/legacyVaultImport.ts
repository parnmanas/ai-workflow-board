import { getServerBaseUrl } from '../serverConfig';
import { normalizeVaultAccountText, normalizeVaultOrigin, VAULT_ACCOUNT_KINDS, type VaultEntry, type VaultScope } from './personalVaultLogin';

// Read-only compatibility with the v1 envelope. The original server, user and
// account form the AES-GCM associated data. Only login records leave this module.
const ITERATIONS = 600_000;
const MIN_VAULT_PASSPHRASE_LENGTH = 10;
const MAX_PLAINTEXT = 512 * 1024;
const MAX_SERIALIZED = 720_000;
const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const utf8 = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
interface Envelope { v: 1; salt: string; iv: string; ciphertext: string }

function isVaultWindow(): boolean {
  return typeof window !== 'undefined' && globalThis.isSecureContext === true
    && window.self === window && window.top === window;
}

function requireEnvironment() {
  if (!isVaultWindow() || !globalThis.crypto?.subtle) {
    throw new Error('unsupported');
  }
}

function encode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decode(text: unknown, min: number, max = min): Uint8Array<ArrayBuffer> {
  if (typeof text !== 'string' || text.length > Math.ceil(max * 4 / 3) || !/^[\w-]+$/.test(text)) throw new Error('corrupt');
  try {
    const result = Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
    if (result.length < min || result.length > max || encode(result) !== text) throw new Error();
    return result;
  } catch { throw new Error('corrupt'); }
}

function exactKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function vaultStorageKey(scope: VaultScope): string {
  const parts = [scope.userId, scope.accountId];
  if (parts.some(part => typeof part !== 'string' || !part.trim() || part.length > 256)) throw new Error('invalid');
  const backend = getServerBaseUrl() || window.location.origin;
  return 'awb.personalVault.v1.' + JSON.stringify([backend, ...parts]);
}

function read(key: string): string | null {
  try { return window.localStorage.getItem(key); } catch { throw new Error('storage'); }
}

export function hasLegacyVault(scope: VaultScope): boolean {
  requireEnvironment();
  return read(vaultStorageKey(scope)) !== null;
}

function validatedEntries(values: unknown): readonly VaultEntry[] {
  if (!Array.isArray(values) || values.length > 1000) throw new Error('invalid');
  const seen = new Set<string>();
  return Object.freeze(values.map((item): VaultEntry => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) throw new Error('invalid');
    const { kind = 'website', ...rest } = item as Record<string, unknown>;
    const account = VAULT_ACCOUNT_KINDS.find(value => value === kind);
    if ((!account && kind !== 'website') || !exactKeys(rest, account ? ['id', 'name', 'address', 'username', 'password'] : ['id', 'origin', 'username', 'password'])
        || typeof rest.id !== 'string' || !UUID.test(rest.id) || seen.has(rest.id)
        || typeof rest.username !== 'string' || rest.username.length > 1024
        || typeof rest.password !== 'string' || !rest.password.length || rest.password.length > 4096) throw new Error('invalid');
    seen.add(rest.id);
    const login = { id: rest.id, username: rest.username, password: rest.password };
    if (!account) {
      if (typeof rest.origin !== 'string') throw new Error('invalid');
      return Object.freeze({ ...login, kind: 'website' as const, origin: normalizeVaultOrigin(rest.origin) });
    }
    if (typeof rest.name !== 'string' || typeof rest.address !== 'string') throw new Error('invalid');
    return Object.freeze({ ...login, kind: account, name: normalizeVaultAccountText(rest.name, 200, true), address: normalizeVaultAccountText(rest.address, 2048, false) });
  }));
}

function envelope(snapshot: string): Envelope {
  if (typeof snapshot !== 'string' || snapshot.length > MAX_SERIALIZED) throw new Error('corrupt');
  try {
    const parsed: unknown = JSON.parse(snapshot);
    if (!exactKeys(parsed, ['v', 'salt', 'iv', 'ciphertext']) || parsed.v !== 1) throw new Error();
    decode(parsed.salt, 16);
    decode(parsed.iv, 12);
    decode(parsed.ciphertext, 16, MAX_PLAINTEXT + 16);
    return parsed as unknown as Envelope;
  } catch { throw new Error('corrupt'); }
}

async function derive(passphrase: string, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_VAULT_PASSPHRASE_LENGTH || passphrase.length > 1024
      || !passphrase.trim() || /\p{Surrogate}/u.test(passphrase)) throw new Error('invalid');
  const bytes = utf8.encode(passphrase);
  try {
    const material = await crypto.subtle.importKey('raw', bytes, 'PBKDF2', false, ['deriveKey']);
    return await crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: ITERATIONS, hash: 'SHA-256' }, material,
      { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  } finally { bytes.fill(0); }
}

async function decrypt(snapshot: string, storageKey: string, key: CryptoKey) {
  const { iv, ciphertext } = envelope(snapshot);
  let result: ArrayBuffer;
  try {
    result = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decode(iv, 12), additionalData: utf8.encode(storageKey) },
      key, decode(ciphertext, 16, MAX_PLAINTEXT + 16));
  } catch { throw new Error('unlock'); }
  const bytes = new Uint8Array(result);
  try {
    const parsed: unknown = JSON.parse(decoder.decode(bytes));
    if (!exactKeys(parsed, ['privateJwk', 'entries'])) throw new Error();
    const jwk = parsed.privateJwk;
    if (!exactKeys(jwk, ['key_ops', 'ext', 'kty', 'x', 'y', 'crv', 'd']) || jwk.kty !== 'EC' || jwk.crv !== 'P-256'
        || jwk.ext !== true || !Array.isArray(jwk.key_ops) || jwk.key_ops.length !== 1 || jwk.key_ops[0] !== 'sign') throw new Error();
    for (const coordinate of [jwk.x, jwk.y, jwk.d]) decode(coordinate, 32);
    return validatedEntries(parsed.entries);
  } catch { throw new Error('corrupt'); } finally { bytes.fill(0); }
}

export function legacyVaultBackup(scope: VaultScope): string {
  requireEnvironment();
  const snapshot = read(vaultStorageKey(scope));
  if (snapshot === null) throw new Error('missing');
  envelope(snapshot);
  return snapshot;
}

/** Read an authenticated legacy snapshot for an explicit server import. Its signing
 * key and passphrase stay on the device, and importing never changes the snapshot. */
export async function readLegacyLogins(scope: VaultScope, passphrase: string, backup?: string): Promise<readonly VaultEntry[]> {
  requireEnvironment();
  const storageKey = vaultStorageKey(scope);
  const snapshot = backup ?? read(storageKey);
  if (snapshot === null) throw new Error('missing');
  const aes = await derive(passphrase, decode(envelope(snapshot).salt, 16));
  const entries = await decrypt(snapshot, storageKey, aes);
  if (backup === undefined && read(storageKey) !== snapshot) throw new Error('conflict');
  return entries;
}
