export interface VaultScope { userId: string; accountId: string }
// A website login is tied to an HTTPS origin. The other kinds are accounts that have no web
// origin: a VPN client, a desktop application such as an enterprise browser, or a company
// directory (LDAP/SSO) account. They carry a display name and an optional free-form address.
export const VAULT_ACCOUNT_KINDS = ['vpn', 'app', 'directory'] as const;
export type VaultAccountKind = typeof VAULT_ACCOUNT_KINDS[number];
export const VAULT_TOTP_ALGORITHMS = ['SHA1', 'SHA256', 'SHA512'] as const;
// RFC 6238 setup key for the login's second factor. The server keeps it and hands agents codes.
export interface VaultTotp { secret: string; digits: 6 | 7 | 8; period: number; algorithm: typeof VAULT_TOTP_ALGORITHMS[number] }
// `profile` names a browser profile on each Runtime Host that keeps the signed-in session.
// `ask` marks a payment or finance account (PayPal, a bank, a broker): the owner approves each
// use. Such a login keeps no browser profile, because a session left on a host needs no asking.
export interface VaultWebsiteEntry { id: string; kind: 'website'; origin: string; username: string; password: string; totp?: VaultTotp; profile?: string; ask?: true }
export interface VaultAccountEntry { id: string; kind: VaultAccountKind; name: string; address: string; username: string; password: string; totp?: VaultTotp; profile?: string; ask?: true }
// A site signed in to with another account ("Sign in with Google"). No password: the browser
// profile keeps the session, and `providerLogin` points at the saved provider account's login.
export const VAULT_PROVIDERS = ['google', 'apple', 'microsoft', 'kakao', 'naver', 'github', 'other'] as const;
export type VaultProvider = typeof VAULT_PROVIDERS[number];
export interface VaultFederatedEntry { id: string; kind: 'federated'; origin: string; provider: VaultProvider; account: string; profile: string; providerLogin?: string }
export type VaultEntry = VaultWebsiteEntry | VaultAccountEntry | VaultFederatedEntry;
export type VaultPasswordEntry = VaultWebsiteEntry | VaultAccountEntry;
// A payment card with the billing address checkout forms ask for, and a bank account. They are
// saved like logins, but their values leave only for a payment the owner approved.
export interface VaultCardEntry {
  id: string; kind: 'card'; name: string; holder?: string; number: string; expMonth: number; expYear: number; cvc?: string; pin?: string;
  street?: string; city?: string; region?: string; postal?: string; country?: string;
}
export interface VaultBankEntry { id: string; kind: 'bank'; name: string; bank: string; holder?: string; number: string; routing?: string; pin?: string }
export type VaultPaymentMethodEntry = VaultCardEntry | VaultBankEntry;

export const VAULT_PROFILE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** A profile name from the provider and account, e.g. google-jane-doe. One Google account, one profile. */
export function suggestVaultProfile(provider: string, account: string): string {
  const local = account.split('@')[0].toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return [provider, local].filter(Boolean).join('-').slice(0, 63).replace(/-+$/, '');
}

export function vaultLoginLabel(entry: { kind: VaultEntry['kind'] | VaultPaymentMethodEntry['kind']; origin?: string; name?: string }): string {
  return (entry.kind === 'website' || entry.kind === 'federated' ? entry.origin : entry.name) ?? '';
}

/** A card number as typed or pasted, with its spaces and hyphens taken out: 12 to 19 digits. */
export function normalizeCardNumber(input: string): string {
  const digits = String(input ?? '').replace(/[\s-]/g, '');
  if (!/^\d{12,19}$/.test(digits)) throw new Error('Invalid card');
  return digits;
}

/** The check digit every large card network uses. A typo almost never passes it. */
export function cardNumberChecks(number: string): boolean {
  let sum = 0;
  for (let i = number.length - 1, double = false; i >= 0; i -= 1, double = !double) {
    const digit = Number(number[i]) * (double ? 2 : 1);
    sum += digit > 9 ? digit - 9 : digit;
  }
  return /^\d+$/.test(number) && sum % 10 === 0;
}

/** "04/31", "4/2031" or "0431", as printed on a card. */
export function parseCardExpiry(input: string): { expMonth: number; expYear: number } {
  const match = /^(\d{1,2})\s*[/.-]?\s*(\d{2}|\d{4})$/.exec(String(input ?? '').trim());
  if (!match) throw new Error('Invalid card');
  const expMonth = Number(match[1]), expYear = match[2].length === 2 ? 2000 + Number(match[2]) : Number(match[2]);
  if (expMonth < 1 || expMonth > 12 || expYear < 2000 || expYear > 2099) throw new Error('Invalid card');
  return { expMonth, expYear };
}

export const formatCardExpiry = (expMonth: number, expYear: number) => String(expMonth).padStart(2, '0') + '/' + String(expYear).slice(-2);

/** A bank account number or IBAN without spaces and hyphens, in capitals. */
export function normalizeBankNumber(input: string): string {
  const text = String(input ?? '').replace(/[\s-]/g, '').toUpperCase();
  if (!/^[0-9A-Z]{4,34}$/.test(text)) throw new Error('Invalid account');
  return text;
}

export function normalizeVaultOrigin(input: string): string {
  if (typeof input !== 'string' || input.length > 2048) throw new Error('Invalid login');
  const text = input.trim();
  const authority = text.replace(/^https:\/\//i, '').replace(/\/$/, '');
  if (!authority || /[\s\u0000-\u001f\u007f@/?#\\%]/.test(authority)) throw new Error('Invalid login');
  try {
    const url = new URL('https://' + authority);
    const hostname = url.hostname;
    const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
    if (hostname.length > 253 || (!hostname.startsWith('[') && !hostname.split('.').every(label => dnsLabel.test(label)))) {
      throw new Error();
    }
    return url.origin;
  } catch { throw new Error('Invalid login'); }
}

const CONTROL = /[\u0000-\u001f\u007f]/;

export function normalizeVaultAccountText(input: string, max: number, required: boolean): string {
  if (typeof input !== 'string' || input.length > max * 4) throw new Error('Invalid login');
  const text = input.trim();
  if (text.length > max || CONTROL.test(text) || (required && !text)) throw new Error('Invalid login');
  return text;
}

export function generateVaultPassword(): string {
  if (!globalThis.crypto?.getRandomValues) throw new Error('Secure random generator unavailable');
  // Exactly 64 symbols means each gets four of the 256 possible byte values.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  return Array.from(crypto.getRandomValues(new Uint8Array(24)), byte => alphabet[byte & 63]).join('');
}

/** A setup key as a site prints it, or the otpauth://totp/ link inside its QR code. */
export function parseVaultTotp(input: string): VaultTotp {
  const text = String(input ?? '').trim();
  if (text.length > 2048) throw new Error('Invalid TOTP');
  let secret = text;
  let digits = 6, period = 30, algorithm = 'SHA1';
  if (/^otpauth:/i.test(text)) {
    let url: URL;
    try { url = new URL(text); } catch { throw new Error('Invalid TOTP'); }
    if (url.protocol !== 'otpauth:' || url.host.toLowerCase() !== 'totp') throw new Error('Invalid TOTP');
    secret = url.searchParams.get('secret') ?? '';
    digits = Number(url.searchParams.get('digits') ?? 6);
    period = Number(url.searchParams.get('period') ?? 30);
    algorithm = (url.searchParams.get('algorithm') ?? 'SHA1').toUpperCase();
  }
  secret = secret.replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase();
  if (!/^[A-Z2-7]{16,256}$/.test(secret) || ![6, 7, 8].includes(digits) || !Number.isInteger(period) || period < 15 || period > 300
    || !(VAULT_TOTP_ALGORITHMS as readonly string[]).includes(algorithm)) throw new Error('Invalid TOTP');
  return { secret, digits: digits as VaultTotp['digits'], period, algorithm: algorithm as VaultTotp['algorithm'] };
}

function base32Bytes(secret: string): Uint8Array<ArrayBuffer> {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const out: number[] = [];
  let bits = 0, value = 0;
  for (const char of secret) {
    value = (value << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  const bytes = new Uint8Array(new ArrayBuffer(out.length));
  bytes.set(out);
  return bytes;
}

/** The current code, computed in this browser so the owner can check a key before saving it. */
export async function vaultTotpCode(config: VaultTotp, nowMs = Date.now()): Promise<{ code: string; expiresAt: number }> {
  const step = Math.floor(nowMs / 1000 / config.period);
  const counter = new Uint8Array(8);
  new DataView(counter.buffer).setBigUint64(0, BigInt(step));
  const hash = { SHA1: 'SHA-1', SHA256: 'SHA-256', SHA512: 'SHA-512' }[config.algorithm];
  const key = await crypto.subtle.importKey('raw', base32Bytes(config.secret), { name: 'HMAC', hash }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, counter));
  const offset = mac[mac.length - 1] & 0x0f;
  const binary = new DataView(mac.buffer).getUint32(offset) & 0x7fffffff;
  return { code: String(binary % 10 ** config.digits).padStart(config.digits, '0'), expiresAt: (step + 1) * config.period * 1000 };
}
