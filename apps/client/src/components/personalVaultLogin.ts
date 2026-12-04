export interface VaultScope { userId: string; accountId: string }
// A website login is tied to an HTTPS origin. The other kinds are accounts that have no web
// origin: a VPN client, a desktop application such as an enterprise browser, or a company
// directory (LDAP/SSO) account. They carry a display name and an optional free-form address.
export const VAULT_ACCOUNT_KINDS = ['vpn', 'app', 'directory'] as const;
export type VaultAccountKind = typeof VAULT_ACCOUNT_KINDS[number];
export interface VaultWebsiteEntry { id: string; kind: 'website'; origin: string; username: string; password: string }
export interface VaultAccountEntry { id: string; kind: VaultAccountKind; name: string; address: string; username: string; password: string }
export type VaultEntry = VaultWebsiteEntry | VaultAccountEntry;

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
