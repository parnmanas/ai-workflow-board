import { bootApp, closeTestApp } from './boot.mjs';
import { createAccount, createAgent, createUser } from './fixtures.mjs';

const { ContactSourcesService } = await import('../../dist/modules/contacts/contact-sources.service.js');

/**
 * The real app with somebody who owns contacts, and an administrator who owns another account (docs/contacts.md).
 * Everybody in these tests is made up: 010-0000-xxxx, example.com.
 */
export async function openContacts({ ownerRole = 'user' } = {}) {
  const { app, port, modules } = await bootApp({ port: 0 });
  // What happens every minute happens when a test says so, and not in the middle of one that takes long.
  app.get(ContactSourcesService).onModuleDestroy();
  const token = modules.getDataSourceToken;
  const ds = app.get(token());
  const base = `http://127.0.0.1:${port}`;
  const owner = await createUser(app, token, { name: 'contacts-owner', role: ownerRole });
  const admin = await createUser(app, token, { name: 'contacts-admin', role: 'admin' });
  const account = await createAccount(app, token, 'contacts-mine', { ownerUserId: owner.id });
  const foreign = await createAccount(app, token, 'contacts-theirs', { ownerUserId: admin.id });
  const host = await createAgent(app, token, account.id, { type: 'manager', name: 'desk' });
  const foreignHost = await createAgent(app, token, foreign.id, { type: 'manager', name: 'other-desk' });
  const login = user => app.get(modules.AuthService).createSession(user.id);

  /** Calls the contacts' routes as somebody: `call('POST', '/search', { q: '…' })`. A Buffer goes as it is. */
  const as = (user, accountId = account.id) => {
    const session = user ? login(user) : '';
    return async (method, address, body, headers = {}) => {
      const binary = Buffer.isBuffer(body);
      const response = await fetch(`${base}/api/contacts${address}`, {
        method, redirect: 'manual', body: body === undefined || binary ? body : JSON.stringify(body),
        headers: { ...(session ? { Authorization: `Bearer ${session}` } : {}), 'X-Account-Id': accountId, ...(body === undefined ? {} : { 'Content-Type': binary ? 'application/octet-stream' : 'application/json' }), ...headers },
      });
      const json = (response.headers.get('content-type') ?? '').includes('json');
      return { status: response.status, headers: response.headers, body: json ? await response.json() : Buffer.from(await response.arrayBuffer()) };
    };
  };
  /** Nobody is here any more, in neither account. The lists in memory notice it by the revision. */
  const wipe = async () => {
    for (const table of ['ContactSeparation', 'ContactImport', 'ContactConnection', 'ContactCall', 'ContactWrite', 'ContactRecord', 'ContactLog', 'Contact', 'ContactPhoto']) await ds.getRepository(table).createQueryBuilder().delete().execute();
    await ds.getRepository('ContactSettings').createQueryBuilder().update().set({ revision: () => 'revision + 1' }).execute();
  };
  return { app, ds, modules, base, port, owner, admin, account, foreign, host, foreignHost, login, as, me: as(owner), wipe, close: () => closeTestApp(app) };
}

export const JPEG = (...tail) => Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...tail]);
export const csv = (...rows) => Buffer.from(rows.map(row => row.join(',')).join('\n') + '\n');
