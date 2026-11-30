import { ForbiddenException, HttpException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';

import { checkPublicKey, requireSignature } from './site-access-protocol';

type Owner = { userId: string; accountId: string };
const denied = () => new ForbiddenException('Site access activation denied');

// An AWB bearer alone cannot bind a new vault key. A challenge is bound to the
// bearer session and generation, and is consumed before any password comparison.
export class SiteActivation {
  private readonly challenges = new Map<string, { canonical: string; session: string; expires: number }>();
  private readonly attempts = new Map<string, { count: number; expires: number }>();

  begin(owner: Owner, session: string, publicKey: string, generation: string | null) {
    this.cleanup();
    checkPublicKey(publicKey);
    if (!this.challenges.has(owner.userId) && this.challenges.size >= 2048) throw denied();
    const expires = Date.now() + 120_000;
    const canonical = JSON.stringify({
      protocol: 'awb-site-access-v1',
      purpose: 'activate',
      id: randomUUID(),
      userId: owner.userId,
      accountId: owner.accountId,
      generation,
      publicKey,
      expiresAt: new Date(expires).toISOString(),
    });
    this.challenges.set(owner.userId, { canonical, session: this.digest(session), expires });
    return { canonical };
  }

  async confirm(
    owner: Owner,
    session: string,
    canonical: string,
    signature: string,
    password: string,
    checkPassword: (userId: string, password: string) => Promise<boolean>,
  ) {
    this.cleanup();
    const challenge = this.challenges.get(owner.userId);
    if (!challenge || challenge.session !== this.digest(session) || challenge.canonical !== canonical)
      throw denied();
    this.challenges.delete(owner.userId);
    const data = JSON.parse(challenge.canonical);
    if (data.accountId !== owner.accountId || !/^[\w-]{86}$/.test(signature)) throw denied();
    requireSignature(data.publicKey, canonical, signature);
    let attempts = this.attempts.get(owner.userId);
    if (!attempts) {
      if (this.attempts.size >= 2048) throw denied();
      attempts = { count: 0, expires: Date.now() + 15 * 60_000 };
      this.attempts.set(owner.userId, attempts);
    }
    if (++attempts.count > 5) throw new HttpException('Wait before retrying activation', 429);
    if (!(await checkPassword(owner.userId, password)) || challenge.expires <= Date.now()) throw denied();
    return { publicKey: data.publicKey as string, generation: data.generation as string | null };
  }

  private digest(value: string) {
    return createHash('sha256').update(value).digest('hex');
  }
  private cleanup() {
    const now = Date.now();
    for (const table of [this.challenges, this.attempts]) {
      for (const [user, value] of table) if (value.expires <= now) table.delete(user);
    }
  }
}
