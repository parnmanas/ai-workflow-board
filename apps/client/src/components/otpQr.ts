import { VAULT_TOTP_ALGORITHMS, type VaultTotp } from './personalVaultLogin';

// What an authenticator QR code carries, read entirely in this browser. Two formats:
//   - otpauth://totp/Issuer:account?secret=…&issuer=…&algorithm=…&digits=…&period=…  (Key URI format)
//   - otpauth-migration://offline?data=…  (Google Authenticator "Transfer accounts", a protobuf of several)
// Errors never carry the scanned text: it holds the secret, and messages can end up in logs.

export type OtpQrProblem =
  /** Not an authenticator code at all (a web link, plain text…). */
  | 'not_otp'
  /** Counter-based codes. The vault keeps time-based (TOTP) codes only. */
  | 'hotp'
  /** An algorithm, digit count, period or key the vault cannot use. */
  | 'unsupported'
  /** Looks like an authenticator code but is damaged or incomplete. */
  | 'invalid';

export class OtpQrError extends Error {
  constructor(readonly problem: OtpQrProblem) { super('OTP QR ' + problem); this.name = 'OtpQrError'; }
}

export interface OtpQrAccount {
  issuer: string;
  account: string;
  /** Present when the vault can keep this account's codes. */
  totp?: VaultTotp;
  /** Why the vault cannot keep it, otherwise. */
  problem?: Exclude<OtpQrProblem, 'not_otp'>;
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(bytes: Uint8Array): string {
  let out = '', bits = 0, value = 0;
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) { out += BASE32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

function checkTotp(secret: string, digits: number, period: number, algorithm: string): VaultTotp | null {
  const key = secret.replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase();
  if (!/^[A-Z2-7]{16,256}$/.test(key) || ![6, 7, 8].includes(digits) || !Number.isInteger(period) || period < 15 || period > 300
    || !(VAULT_TOTP_ALGORITHMS as readonly string[]).includes(algorithm)) return null;
  return { secret: key, digits: digits as VaultTotp['digits'], period, algorithm: algorithm as VaultTotp['algorithm'] };
}

function decodeLabel(path: string): string {
  try { return decodeURIComponent(path); } catch { return path; }
}

function parseKeyUri(text: string): OtpQrAccount {
  let url: URL;
  try { url = new URL(text); } catch { throw new OtpQrError('invalid'); }
  const type = url.host.toLowerCase();
  // "Issuer:account" or just "account"; the issuer parameter wins when both are given.
  const label = decodeLabel(url.pathname.replace(/^\/+/, ''));
  const split = label.indexOf(':');
  const issuer = (url.searchParams.get('issuer') ?? (split >= 0 ? label.slice(0, split) : '')).trim();
  const account = (split >= 0 ? label.slice(split + 1) : label).trim();
  if (type === 'hotp') return { issuer, account, problem: 'hotp' };
  if (type !== 'totp') throw new OtpQrError('invalid');
  const secret = url.searchParams.get('secret') ?? '';
  if (!secret.trim()) throw new OtpQrError('invalid');
  const digits = Number(url.searchParams.get('digits') ?? 6);
  const period = Number(url.searchParams.get('period') ?? 30);
  const algorithm = (url.searchParams.get('algorithm') ?? 'SHA1').toUpperCase();
  const totp = checkTotp(secret, digits, period, algorithm);
  return totp ? { issuer, account, totp } : { issuer, account, problem: 'unsupported' };
}

// ── Minimal protobuf reader for the migration payload ────────────────────────────────────────
// message MigrationPayload { repeated OtpParameters otp_parameters = 1; int32 version = 2; … }
// message OtpParameters { bytes secret = 1; string name = 2; string issuer = 3;
//   Algorithm algorithm = 4 (1 SHA1, 2 SHA256, 3 SHA512, 4 MD5); DigitCount digits = 5 (1 six, 2 eight);
//   OtpType type = 6 (1 HOTP, 2 TOTP); int64 counter = 7; }
type Field = { number: number; varint?: number; bytes?: Uint8Array };

function readFields(data: Uint8Array): Field[] {
  const fields: Field[] = [];
  let at = 0;
  const varint = (): number => {
    let result = 0, scale = 1;
    for (let i = 0; i < 10; i += 1) {
      if (at >= data.length) throw new OtpQrError('invalid');
      const byte = data[at++];
      result += (byte & 0x7f) * scale;
      if (!(byte & 0x80)) return result;
      scale *= 128;
    }
    throw new OtpQrError('invalid');
  };
  while (at < data.length) {
    const tag = varint();
    const number = Math.floor(tag / 8), wire = tag & 7;
    if (number < 1) throw new OtpQrError('invalid');
    if (wire === 0) fields.push({ number, varint: varint() });
    else if (wire === 2) {
      const length = varint();
      if (at + length > data.length) throw new OtpQrError('invalid');
      fields.push({ number, bytes: data.subarray(at, at + length) });
      at += length;
    } else if (wire === 1) at += 8;
    else if (wire === 5) at += 4;
    else throw new OtpQrError('invalid');
    if (at > data.length) throw new OtpQrError('invalid');
  }
  return fields;
}

function base64Bytes(text: string): Uint8Array {
  // URLSearchParams turns an unescaped "+" into a space; some exporters also use the URL-safe alphabet.
  const clean = text.replace(/ /g, '+').replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  if (!/^[A-Za-z0-9+/]*$/.test(clean)) throw new OtpQrError('invalid');
  let binary: string;
  try { binary = atob(clean + '='.repeat((4 - (clean.length % 4)) % 4)); } catch { throw new OtpQrError('invalid'); }
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

const utf8 = (bytes?: Uint8Array) => bytes ? new TextDecoder().decode(bytes).trim() : '';

function parseMigration(text: string): OtpQrAccount[] {
  let url: URL;
  try { url = new URL(text); } catch { throw new OtpQrError('invalid'); }
  if (url.host.toLowerCase() !== 'offline') throw new OtpQrError('invalid');
  const data = url.searchParams.get('data');
  if (!data) throw new OtpQrError('invalid');
  const accounts = readFields(base64Bytes(data)).filter(field => field.number === 1 && field.bytes).map(field => {
    const values = readFields(field.bytes!);
    const get = (number: number) => values.find(value => value.number === number);
    const secret = get(1)?.bytes;
    const name = utf8(get(2)?.bytes);
    let issuer = utf8(get(3)?.bytes);
    // Google keeps the label as "Issuer:account" in name, with the issuer repeated or empty.
    const split = name.indexOf(':');
    const account = split >= 0 ? name.slice(split + 1).trim() : name;
    if (!issuer && split >= 0) issuer = name.slice(0, split).trim();
    const type = get(6)?.varint ?? 2;
    if (type === 1) return { issuer, account, problem: 'hotp' } as OtpQrAccount;
    const algorithm = ({ 0: 'SHA1', 1: 'SHA1', 2: 'SHA256', 3: 'SHA512' } as Record<number, string>)[get(4)?.varint ?? 0] ?? 'MD5';
    const digits = ({ 0: 6, 1: 6, 2: 8 } as Record<number, number>)[get(5)?.varint ?? 0] ?? 0;
    const totp = type === 2 && secret?.length ? checkTotp(base32Encode(secret), digits, 30, algorithm) : null;
    return (totp ? { issuer, account, totp } : { issuer, account, problem: secret?.length ? 'unsupported' : 'invalid' }) as OtpQrAccount;
  });
  if (!accounts.length) throw new OtpQrError('invalid');
  return accounts;
}

/** Every account in a scanned QR code's text. Throws OtpQrError when it is not an authenticator code. */
export function parseOtpQr(input: string): OtpQrAccount[] {
  const text = String(input ?? '').trim();
  if (text.length > 8192) throw new OtpQrError('invalid');
  if (/^otpauth-migration:/i.test(text)) return parseMigration(text);
  if (/^otpauth:/i.test(text)) return [parseKeyUri(text)];
  throw new OtpQrError('not_otp');
}

/** The otpauth://totp/ link for a scanned account — what the setup-key field already accepts. */
export function otpKeyUri(account: Pick<OtpQrAccount, 'issuer' | 'account'>, totp: VaultTotp): string {
  const label = [account.issuer, account.account].filter(Boolean).map(encodeURIComponent).join(':');
  const query = new URLSearchParams({ secret: totp.secret, algorithm: totp.algorithm, digits: String(totp.digits), period: String(totp.period) });
  if (account.issuer) query.set('issuer', account.issuer);
  return `otpauth://totp/${label}?${query}`;
}
