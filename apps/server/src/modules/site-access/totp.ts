import { createHmac } from 'node:crypto';
import { z } from 'zod';

// RFC 6238 time-based one-time passwords (the Google Authenticator format).
// The shared secret stays on the server; an agent only ever receives a code.

export const TOTP_ALGORITHMS = ['SHA1', 'SHA256', 'SHA512'] as const;
export interface TotpConfig { secret: string; digits: 6 | 7 | 8; period: number; algorithm: typeof TOTP_ALGORITHMS[number] }

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** Upper-case, drop spaces, hyphens and padding — the forms sites print a setup key in. */
export function normalizeTotpSecret(input: string): string {
  return input.replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase();
}

export function decodeBase32(secret: string): Buffer {
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const char of secret) {
    const index = BASE32.indexOf(char);
    if (index < 0) throw new Error('invalid base32');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export const totpInput = z.object({
  secret: z.string().max(256).transform(normalizeTotpSecret)
    .refine(value => /^[A-Z2-7]{16,}$/.test(value), 'invalid_totp_secret'),
  digits: z.union([z.literal(6), z.literal(7), z.literal(8)]).default(6),
  period: z.number().int().min(15).max(300).default(30),
  algorithm: z.enum(TOTP_ALGORITHMS).default('SHA1'),
}).strict();

export function hotp(key: Buffer, counter: number, digits: number, algorithm: TotpConfig['algorithm']): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac(algorithm.toLowerCase(), key).update(message).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const binary = mac.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** digits).padStart(digits, '0');
}

/** The code for `nowMs` and the moment it stops being current. */
export function totpCode(config: TotpConfig, nowMs = Date.now()): { code: string; expiresAt: Date } {
  const step = Math.floor(nowMs / 1000 / config.period);
  return {
    code: hotp(decodeBase32(config.secret), step, config.digits, config.algorithm),
    expiresAt: new Date((step + 1) * config.period * 1000),
  };
}
