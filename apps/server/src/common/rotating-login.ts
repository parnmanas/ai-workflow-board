/**
 * Rotating CLI logins — the server half of the write-back.
 *
 * A Codex subscription credential is an `auth.json` holding an access token
 * (valid ~10 days) and a single-use refresh token. AWB copies it into a private
 * cli-home on every Runtime Host, and each Codex process rotates its own copy.
 * Without a way back, AWB kept serving the pair from the day the credential was
 * saved: a host with no live Codex at the moment the token expired was left with
 * a refresh token another host had already spent, and every later open failed
 * with "Authentication required" until someone logged in again.
 *
 * A host now uploads the pair its Codex just rotated to
 * (`POST api/agent-manager/credentials/:id/rotated-login`) and AWB adopts it
 * when it passes `evaluateRotatedLogin`. The manager mirror of the comparison
 * is `apps/agent-manager/src/lib/rotating-login-sync.ts`.
 */
import { createHash } from 'crypto';
import { normalizeCredentialField } from './credential-fields';

/** Providers whose stored login rotates on the host, and the field that holds it. */
export const ROTATING_LOGIN_FIELDS: Readonly<Record<string, string>> = {
  codex_subscription: 'auth_json',
};

/** A pasted auth.json is ~4-7 KiB; anything far larger is not one. */
export const ROTATED_LOGIN_MAX_BYTES = 64 * 1024;

export interface RotatingLogin {
  /** ChatGPT account the tokens belong to (`tokens.account_id`). */
  accountId: string;
  /** `last_refresh` as epoch ms. */
  lastRefreshMs: number;
}

/** Null when `raw` is not a complete subscription login. */
export function readRotatingLogin(raw: string): RotatingLogin | null {
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const tokens = parsed?.tokens;
  if (!tokens || typeof tokens !== 'object') return null;
  const accountId = typeof tokens.account_id === 'string' ? tokens.account_id : '';
  const lastRefreshMs = Date.parse(typeof parsed.last_refresh === 'string' ? parsed.last_refresh : '');
  if (!accountId || !tokens.refresh_token || !tokens.access_token || !Number.isFinite(lastRefreshMs)) return null;
  return { accountId, lastRefreshMs };
}

export function rotatingLoginSha256(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

export type RotatedLoginVerdict =
  | { ok: true; fields: Record<string, string>; sha256: string; from: number; to: number }
  | { ok: false; status: number; error: string };

/**
 * Decide whether an uploaded login replaces the stored one.
 *
 * `baseSha256` is the hash of the copy the host was last given. It must equal
 * the hash of what is stored now: only a host that was served this credential
 * can know it, so it carries the same authority as the read routes without
 * repeating their binding rules, and a host that rotated from a copy another
 * host has since replaced is told to take the newer one first (409) instead of
 * overwriting it. The upload must be for the same ChatGPT account and strictly
 * newer, so a stale or foreign login can never displace a working one.
 */
export function evaluateRotatedLogin(
  provider: string,
  storedFields: Record<string, string>,
  baseSha256: string,
  uploadedRaw: string,
): RotatedLoginVerdict {
  const field = ROTATING_LOGIN_FIELDS[provider];
  if (!field) return { ok: false, status: 422, error: 'provider_not_rotating' };
  const uploaded = String(normalizeCredentialField(field, uploadedRaw) ?? '');
  if (!uploaded || Buffer.byteLength(uploaded, 'utf8') > ROTATED_LOGIN_MAX_BYTES) {
    return { ok: false, status: 422, error: 'invalid_login' };
  }
  const stored = String(normalizeCredentialField(field, storedFields[field] ?? '') ?? '');
  if (!stored || rotatingLoginSha256(stored) !== String(baseSha256 || '').toLowerCase()) {
    return { ok: false, status: 409, error: 'base_mismatch' };
  }
  const next = readRotatingLogin(uploaded);
  if (!next) return { ok: false, status: 422, error: 'invalid_login' };
  const current = readRotatingLogin(stored);
  if (!current) return { ok: false, status: 409, error: 'stored_login_unreadable' };
  if (next.accountId !== current.accountId) return { ok: false, status: 409, error: 'account_mismatch' };
  if (!(next.lastRefreshMs > current.lastRefreshMs)) return { ok: false, status: 409, error: 'not_newer' };
  return {
    ok: true,
    fields: { ...storedFields, [field]: uploaded },
    sha256: rotatingLoginSha256(uploaded),
    from: current.lastRefreshMs,
    to: next.lastRefreshMs,
  };
}
