import { getServerBaseUrl } from '../serverConfig';

export interface VaultScope { userId: string; accountId: string }
// A website login is tied to an HTTPS origin. The other kinds are accounts that have no web
// origin: a VPN client, a desktop application such as an enterprise browser, or a company
// directory (LDAP/SSO) account. They carry a display name and an optional free-form address.
export const VAULT_ACCOUNT_KINDS = ['vpn', 'app', 'directory'] as const;
export type VaultAccountKind = typeof VAULT_ACCOUNT_KINDS[number];
export interface VaultWebsiteEntry { id: string; kind: 'website'; origin: string; username: string; password: string }
export interface VaultAccountEntry { id: string; kind: VaultAccountKind; name: string; address: string; username: string; password: string }
export type VaultEntry = VaultWebsiteEntry | VaultAccountEntry;
export interface VaultSession { readonly entries: readonly VaultEntry[]; readonly publicKey: string; readonly signal: AbortSignal }

type ErrorCode = 'unsupported' | 'storage' | 'missing' | 'exists' | 'corrupt' | 'invalid' | 'unlock' | 'conflict' | 'locked';
export class VaultError extends Error {
  constructor(readonly code: ErrorCode) { super(code); }
}

// Version 1 uses PBKDF2-HMAC-SHA256 and AES-256-GCM. The version and full
// ownership domain are authenticated, and each encryption gets an independent IV.
const ITERATIONS = 600_000;
export const MIN_VAULT_PASSPHRASE_LENGTH = 10;
const MAX_PLAINTEXT = 512 * 1024;
const MAX_SERIALIZED = 720_000;
const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const utf8 = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
interface Envelope { v: 1; salt: string; iv: string; ciphertext: string }
interface UnlockedState {
  lifetime: AbortController;
  storageKey: string;
  snapshot: string;
  salt: string;
  aes: CryptoKey;
  signing: CryptoKey;
  entries: readonly VaultEntry[];
}
const sessions = new WeakMap<VaultSession, UnlockedState>();

function isVaultWindow(): boolean {
  return typeof window !== 'undefined' && globalThis.isSecureContext === true
    && window.self === window && window.top === window;
}

function requireEnvironment() {
  if (!isVaultWindow() || !globalThis.crypto?.subtle || !globalThis.navigator?.locks?.request) {
    throw new VaultError('unsupported');
  }
}

function encode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decode(text: unknown, min: number, max = min): Uint8Array<ArrayBuffer> {
  if (typeof text !== 'string' || text.length > Math.ceil(max * 4 / 3) || !/^[\w-]+$/.test(text)) throw new VaultError('corrupt');
  try {
    const result = Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
    if (result.length < min || result.length > max || encode(result) !== text) throw new Error();
    return result;
  } catch { throw new VaultError('corrupt'); }
}

function exactKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function vaultStorageKey(scope: VaultScope): string {
  const parts = [scope.userId, scope.accountId];
  if (parts.some(part => typeof part !== 'string' || !part.trim() || part.length > 256)) throw new VaultError('invalid');
  const backend = getServerBaseUrl() || window.location.origin;
  return 'awb.personalVault.v1.' + JSON.stringify([backend, ...parts]);
}

function read(key: string): string | null {
  try { return window.localStorage.getItem(key); } catch { throw new VaultError('storage'); }
}

export function hasVault(scope: VaultScope): boolean {
  requireEnvironment();
  return read(vaultStorageKey(scope)) !== null;
}

export function normalizeVaultOrigin(input: string): string {
  if (typeof input !== 'string' || input.length > 2048) throw new VaultError('invalid');
  const text = input.trim();
  const authority = text.replace(/^https:\/\//i, '').replace(/\/$/, '');
  if (!authority || /[\s\u0000-\u001f\u007f@/?#\\%]/.test(authority)) throw new VaultError('invalid');
  try {
    const url = new URL('https://' + authority);
    const hostname = url.hostname;
    const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
    if (hostname.length > 253 || (!hostname.startsWith('[') && !hostname.split('.').every(label => dnsLabel.test(label)))) {
      throw new Error();
    }
    return url.origin;
  } catch { throw new VaultError('invalid'); }
}

const CONTROL = /[\u0000-\u001f\u007f]/;

export function normalizeVaultAccountText(input: string, max: number, required: boolean): string {
  if (typeof input !== 'string' || input.length > max * 4) throw new VaultError('invalid');
  const text = input.trim();
  if (text.length > max || CONTROL.test(text) || (required && !text)) throw new VaultError('invalid');
  return text;
}

function validatedEntries(values: unknown): readonly VaultEntry[] {
  if (!Array.isArray(values) || values.length > 1000) throw new VaultError('invalid');
  const seen = new Set<string>();
  return Object.freeze(values.map((item): VaultEntry => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) throw new VaultError('invalid');
    const { kind = 'website', ...rest } = item as Record<string, unknown>;
    const account = VAULT_ACCOUNT_KINDS.find(value => value === kind);
    if ((!account && kind !== 'website') || !exactKeys(rest, account ? ['id', 'name', 'address', 'username', 'password'] : ['id', 'origin', 'username', 'password'])
        || typeof rest.id !== 'string' || !UUID.test(rest.id) || seen.has(rest.id)
        || typeof rest.username !== 'string' || rest.username.length > 1024
        || typeof rest.password !== 'string' || !rest.password.length || rest.password.length > 4096) throw new VaultError('invalid');
    seen.add(rest.id);
    const login = { id: rest.id, username: rest.username, password: rest.password };
    if (!account) {
      if (typeof rest.origin !== 'string') throw new VaultError('invalid');
      return Object.freeze({ ...login, kind: 'website' as const, origin: normalizeVaultOrigin(rest.origin) });
    }
    if (typeof rest.name !== 'string' || typeof rest.address !== 'string') throw new VaultError('invalid');
    return Object.freeze({ ...login, kind: account, name: normalizeVaultAccountText(rest.name, 200, true), address: normalizeVaultAccountText(rest.address, 2048, false) });
  }));
}

// Website logins keep the original four-field record, so a vault that holds only
// websites stays byte-compatible with the first format. Other kinds add their own fields.
function stored(entries: readonly VaultEntry[]) {
  return entries.map(entry => entry.kind === 'website'
    ? { id: entry.id, origin: entry.origin, username: entry.username, password: entry.password }
    : { id: entry.id, kind: entry.kind, name: entry.name, address: entry.address, username: entry.username, password: entry.password });
}

function envelope(snapshot: string): Envelope {
  if (typeof snapshot !== 'string' || snapshot.length > MAX_SERIALIZED) throw new VaultError('corrupt');
  try {
    const parsed: unknown = JSON.parse(snapshot);
    if (!exactKeys(parsed, ['v', 'salt', 'iv', 'ciphertext']) || parsed.v !== 1) throw new Error();
    decode(parsed.salt, 16);
    decode(parsed.iv, 12);
    decode(parsed.ciphertext, 16, MAX_PLAINTEXT + 16);
    return parsed as unknown as Envelope;
  } catch { throw new VaultError('corrupt'); }
}

async function derive(passphrase: string, salt: Uint8Array<ArrayBuffer>, creating = false): Promise<CryptoKey> {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_VAULT_PASSPHRASE_LENGTH || passphrase.length > 1024
      || !passphrase.trim() || /\p{Surrogate}/u.test(passphrase)) throw new VaultError('invalid');
  // Earlier vaults counted UTF-16 units. Enforce the code-point minimum only on creation
  // so an existing passphrase with supplementary characters can still decrypt its vault.
  if (creating && [...passphrase].length < MIN_VAULT_PASSPHRASE_LENGTH) throw new VaultError('invalid');
  const bytes = utf8.encode(passphrase);
  try {
    const material = await crypto.subtle.importKey('raw', bytes, 'PBKDF2', false, ['deriveKey']);
    return await crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: ITERATIONS, hash: 'SHA-256' }, material,
      { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  } finally { bytes.fill(0); }
}

const signingParams = { name: 'ECDSA', namedCurve: 'P-256' };

async function encrypt(key: CryptoKey, storageKey: string, salt: string, privateJwk: JsonWebKey, entries: readonly VaultEntry[]): Promise<string> {
  const bytes = utf8.encode(JSON.stringify({ privateJwk, entries: stored(entries) }));
  try {
    if (bytes.length > MAX_PLAINTEXT) throw new VaultError('invalid');
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8.encode(storageKey) }, key, bytes);
    return JSON.stringify({ v: 1, salt, iv: encode(iv), ciphertext: encode(new Uint8Array(encrypted)) });
  } finally { bytes.fill(0); }
}

async function decrypt(snapshot: string, storageKey: string, key: CryptoKey) {
  const { iv, ciphertext } = envelope(snapshot);
  let result: ArrayBuffer;
  try {
    result = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decode(iv, 12), additionalData: utf8.encode(storageKey) },
      key, decode(ciphertext, 16, MAX_PLAINTEXT + 16));
  } catch { throw new VaultError('unlock'); }
  const bytes = new Uint8Array(result);
  try {
    const parsed: unknown = JSON.parse(decoder.decode(bytes));
    if (!exactKeys(parsed, ['privateJwk', 'entries'])) throw new Error();
    const jwk = parsed.privateJwk;
    if (!exactKeys(jwk, ['key_ops', 'ext', 'kty', 'x', 'y', 'crv', 'd']) || jwk.kty !== 'EC' || jwk.crv !== 'P-256'
        || jwk.ext !== true || !Array.isArray(jwk.key_ops) || jwk.key_ops.length !== 1 || jwk.key_ops[0] !== 'sign') throw new Error();
    for (const coordinate of [jwk.x, jwk.y, jwk.d]) decode(coordinate, 32);
    return { privateJwk: jwk as JsonWebKey, entries: validatedEntries(parsed.entries) };
  } catch { throw new VaultError('corrupt'); } finally { bytes.fill(0); }
}

async function install(storageKey: string, previous: string | null, next: string, active?: () => void) {
  try {
    await navigator.locks.request(storageKey, () => {
      active?.();
      if (read(storageKey) !== previous) throw new VaultError(previous === null ? 'exists' : 'conflict');
      window.localStorage.setItem(storageKey, next);
    });
  } catch (error) {
    if (error instanceof VaultError) throw error;
    throw new VaultError('storage');
  }
}

function live(session: VaultSession): UnlockedState {
  const state = sessions.get(session);
  if (!state) throw new VaultError('locked');
  return state;
}

async function open(storageKey: string, snapshot: string, aes: CryptoKey, restore: boolean): Promise<VaultSession> {
  const { salt } = envelope(snapshot);
  const { privateJwk, entries } = await decrypt(snapshot, storageKey, aes);
  let signing: CryptoKey;
  let publicKey: string;
  try {
    signing = await crypto.subtle.importKey('jwk', privateJwk, signingParams, false, ['sign']);
    const verification = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: privateJwk.x, y: privateJwk.y }, signingParams, true, ['verify']);
    publicKey = encode(new Uint8Array(await crypto.subtle.exportKey('spki', verification)));
  } catch { throw new VaultError('corrupt'); }
  if (restore) await install(storageKey, null, snapshot);
  else if (read(storageKey) !== snapshot) throw new VaultError('conflict');
  const lifetime = new AbortController();
  const session: VaultSession = Object.freeze({ publicKey, signal: lifetime.signal, get entries() { return sessions.get(session)?.entries ?? []; } });
  sessions.set(session, { lifetime, storageKey, snapshot, salt, aes, signing, entries });
  return session;
}

export async function createVault(scope: VaultScope, passphrase: string): Promise<VaultSession> {
  requireEnvironment();
  const storageKey = vaultStorageKey(scope);
  if (read(storageKey) !== null) throw new VaultError('exists');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const aes = await derive(passphrase, salt, true);
  const pair = await crypto.subtle.generateKey(signingParams, true, ['sign', 'verify']);
  // Persist only the curve coordinates and fixed usages. Native JWK exports
  // may contain optional implementation-specific fields.
  const { x, y, d } = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const privateJwk = { kty: 'EC', crv: 'P-256', x, y, d, ext: true, key_ops: ['sign'] };
  const snapshot = await encrypt(aes, storageKey, encode(salt), privateJwk, []);
  return open(storageKey, snapshot, aes, true);
}

export async function unlockVault(scope: VaultScope, passphrase: string): Promise<VaultSession> {
  requireEnvironment();
  const storageKey = vaultStorageKey(scope);
  const snapshot = read(storageKey);
  if (snapshot === null) throw new VaultError('missing');
  const aes = await derive(passphrase, decode(envelope(snapshot).salt, 16));
  return open(storageKey, snapshot, aes, false);
}

export async function saveVault(session: VaultSession, values: readonly VaultEntry[]): Promise<void> {
  const state = live(session);
  const { snapshot, storageKey, aes, salt } = state;
  const entries = validatedEntries(values);
  // The signing handle stays non-extractable. Retrieve its backup representation
  // from the authenticated envelope only for the lifetime of this write.
  const { privateJwk } = await decrypt(snapshot, storageKey, aes);
  const next = await encrypt(aes, storageKey, salt, privateJwk, entries);
  await install(storageKey, snapshot, next, () => { live(session); });
  state.snapshot = next;
  state.entries = entries;
}

export function lockVault(session: VaultSession): void {
  const state = sessions.get(session);
  sessions.delete(session);
  state?.lifetime.abort();
}

export async function signVaultChallenge(session: VaultSession, canonical: string): Promise<string> {
  const state = live(session);
  if (typeof canonical !== 'string' || !canonical.length || canonical.length > 65536) throw new VaultError('invalid');
  if (read(state.storageKey) !== state.snapshot) throw new VaultError('conflict');
  const result = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, state.signing, utf8.encode(canonical));
  live(session);
  if (read(state.storageKey) !== state.snapshot) throw new VaultError('conflict');
  return encode(new Uint8Array(result));
}

export function generateVaultPassword(): string {
  if (!globalThis.crypto?.getRandomValues) throw new VaultError('unsupported');
  // Exactly 64 symbols means each gets four of the 256 possible byte values.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  return Array.from(crypto.getRandomValues(new Uint8Array(24)), byte => alphabet[byte & 63]).join('');
}

export function exportVaultBackup(scope: VaultScope): string {
  requireEnvironment();
  const snapshot = read(vaultStorageKey(scope));
  if (snapshot === null) throw new VaultError('missing');
  envelope(snapshot);
  return snapshot;
}

/** Read an authenticated legacy snapshot for an explicit server import. Its signing
 * key and passphrase stay on the device, and importing never changes the snapshot. */
export async function readLegacyLogins(scope: VaultScope, passphrase: string, backup?: string): Promise<readonly VaultEntry[]> {
  requireEnvironment();
  const storageKey = vaultStorageKey(scope);
  const snapshot = backup ?? read(storageKey);
  if (snapshot === null) throw new VaultError('missing');
  const aes = await derive(passphrase, decode(envelope(snapshot).salt, 16));
  const { entries } = await decrypt(snapshot, storageKey, aes);
  if (backup === undefined && read(storageKey) !== snapshot) throw new VaultError('conflict');
  return entries;
}

export async function restoreVaultBackup(scope: VaultScope, backup: string, passphrase: string): Promise<VaultSession> {
  requireEnvironment();
  const storageKey = vaultStorageKey(scope);
  if (read(storageKey) !== null) throw new VaultError('exists');
  const aes = await derive(passphrase, decode(envelope(backup).salt, 16));
  return open(storageKey, backup, aes, true);
}
