import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { SiteActionGrant, SiteOperation } from '../../entities/SiteActionGrant';
import type { SiteTypingRequest, TypingField } from '../../entities/SiteTypingRequest';

export interface SiteOwner { userId: string; accountId: string }
export interface SiteRuntime { accountId: string; hostId: string; runtimeKeyId: string; runtimeIdentity: string }
export interface SiteGrantInput {
  connectionId: string;
  repoOwner: string;
  repo: string;
  hostId: string;
  runtimeKeyId: string;
  operation: SiteOperation;
}

export const GRANT_MS = 10 * 60_000;
export const APPROVAL_MS = 3 * 60_000;
export const DRAFT_MS = 2 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function isSiteId(id: unknown): id is string { return typeof id === 'string' && UUID.test(id); }
const GITHUB_OWNER = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/;
const GITHUB_REPO = /^[a-zA-Z0-9._-]{1,100}$/;

function exactKeys(value: unknown, keys: string[]): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
}

export function checkInput(input: SiteGrantInput) {
  if (!exactKeys(input, ['connectionId', 'repoOwner', 'repo', 'runtimeKeyId', 'hostId', 'operation'])
    || ![input.connectionId, input.hostId, input.runtimeKeyId].every(isSiteId)
    || typeof input.repoOwner !== 'string' || !GITHUB_OWNER.test(input.repoOwner)
    || typeof input.repo !== 'string' || !GITHUB_REPO.test(input.repo) || input.repo === '.' || input.repo === '..'
    || !['read_repository', 'star_repository'].includes(input.operation)) throw new BadRequestException('invalid_site_target');
}

export function checkPublicKey(text: string) {
  try {
    if (typeof text !== 'string' || !/^[A-Za-z0-9_-]{80,160}$/.test(text)) throw new Error();
    const key = createPublicKey({ key: Buffer.from(text, 'base64url'), format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
      || key.export({ format: 'der', type: 'spki' }).toString('base64url') !== text) throw new Error();
    return key;
  } catch {
    throw new BadRequestException('invalid_site_owner_key');
  }
}

export function requireSignature(publicKey: string, canonical: string, signature: string) {
  if (typeof signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(signature)) throw new ForbiddenException('invalid_site_signature');
  const bytes = Buffer.from(signature, 'base64url');
  if (bytes.length !== 64 || bytes.toString('base64url') !== signature
    || !verify('sha256', Buffer.from(canonical, 'utf8'), { key: checkPublicKey(publicKey), dsaEncoding: 'ieee-p1363' }, bytes)) {
    throw new ForbiddenException('invalid_site_signature');
  }
}

export function grantTarget(row: SiteActionGrant) {
  return {
    origin: 'https://api.github.com', connectionId: row.connection_id, repoOwner: row.repo_owner, repo: row.repo_name,
    hostId: row.host_id, runtimeKeyId: row.runtime_key_id, runtimeIdentity: row.runtime_identity, operation: row.operation,
  };
}

export function deadline(row: SiteActionGrant, purpose: 'grant' | 'read' | 'star') {
  const limit = purpose === 'grant' ? row.created_at.getTime() + DRAFT_MS : row.approval_expires_at?.getTime() ?? 0;
  return new Date(Math.min(row.expires_at.getTime(), limit));
}

export function canonicalIntent(row: SiteActionGrant, purpose: 'grant' | 'read' | 'star'): string {
  const read = row.operation === 'read_repository';
  return JSON.stringify({
    protocol: 'awb-site-access-v1', purpose, id: row.id, generation: row.generation,
    userId: row.user_id, accountId: row.account_id, grantExpiresAt: row.expires_at.toISOString(), expiresAt: deadline(row, purpose).toISOString(),
    target: grantTarget(row), method: read ? 'GET' : 'PUT',
    path: `${read ? '/repos' : '/user/starred'}/${row.repo_owner}/${row.repo_name}`, body: null,
  });
}

export function checkedResult(operation: SiteOperation, value: NonNullable<SiteActionGrant['result']>) {
  if (exactKeys(value, ['outcome']) && (value.outcome === 'failed' || value.outcome === 'unknown'
    || (operation === 'star_repository' && value.outcome === 'success'))) return { outcome: value.outcome };
  if (operation === 'read_repository' && exactKeys(value, ['outcome', 'stars', 'private', 'archived']) && value.outcome === 'success'
    && typeof value.stars === 'number' && Number.isSafeInteger(value.stars) && value.stars >= 0
    && typeof value.private === 'boolean' && typeof value.archived === 'boolean') {
    return { outcome: value.outcome, stars: value.stars, private: value.private, archived: value.archived };
  }
  throw new BadRequestException('invalid_site_result');
}

// ── Typing a vault login into a host window ──────────────────────────────

export interface SiteHost { accountId: string; hostId: string }
export interface TypingApproval { field: TypingField; sealed: string; signature: string }
export const TYPING_MS = 5 * 60_000;
/** The host may still report the outcome, and the agent read it, shortly after approval expires. */
export const TYPING_RESULT_MS = 2 * 60_000;
export const TYPING_FIELDS: readonly TypingField[] = ['username', 'password', 'username_password'];

/** Window titles and agent notes are shown to the owner: one line, no control characters. */
export function typingText(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length > 4096) throw new BadRequestException('invalid_site_typing_request');
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim().slice(0, max);
}

/** 65-byte ephemeral P-256 point, 12-byte IV, then at least the 16-byte GCM tag. */
export function checkSealed(sealed: unknown): string {
  if (typeof sealed !== 'string' || sealed.length < 126 || sealed.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(sealed)
    || Buffer.from(sealed, 'base64url').toString('base64url') !== sealed) throw new BadRequestException('invalid_site_typing_request');
  return sealed;
}

/** What the owner signs: this request, this host key and window, the chosen field and exactly this ciphertext. */
export function typingIntent(row: SiteTypingRequest, field: TypingField, sealed: string): string {
  return JSON.stringify({
    protocol: 'awb-site-access-v1', purpose: 'type', id: row.id, generation: row.generation,
    userId: row.user_id, accountId: row.account_id, expiresAt: row.expires_at.toISOString(),
    hostId: row.host_id, hostKey: row.host_key, windowTitle: row.window_title, note: row.note,
    field, sealed: createHash('sha256').update(sealed).digest('base64url'),
  });
}
