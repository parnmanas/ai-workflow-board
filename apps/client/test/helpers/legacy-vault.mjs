import { createCipheriv, generateKeyPairSync, pbkdf2Sync, randomBytes } from 'node:crypto';

// The envelope produced by the retired browser implementation. Build it independently
// of the production reader so the migration stays compatible with existing backups.
export function makeLegacyVault(origin, owner, passphrase, entries) {
  const storageKey = 'awb.personalVault.v1.' + JSON.stringify([origin, owner.userId, owner.accountId]);
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = pbkdf2Sync(passphrase, salt, 600_000, 32, 'sha256');
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const privateJwk = { ...privateKey.export({ format: 'jwk' }), ext: true, key_ops: ['sign'] };
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(storageKey));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify({ privateJwk, entries })), cipher.final(), cipher.getAuthTag()]);
  return { storageKey, backup: JSON.stringify({ v: 1, salt: salt.toString('base64url'), iv: iv.toString('base64url'), ciphertext: ciphertext.toString('base64url') }) };
}
