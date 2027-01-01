import { HttpException, Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { z } from 'zod';
import { Contact } from '../../entities/Contact';
import type { ContactConnection } from '../../entities/ContactConnection';
import { ContactBookService } from './contact-book.service';
import { forgetCalls } from './contact-calls';
import { ContactDaysService } from './contact-days.service';
import { ContactImportService } from './contact-import.service';
import { ContactLinksService } from './contact-links.service';
import { ContactPhoneService } from './contact-phone.service';
import { ContactPhotosService } from './contact-photos.service';
import { contactInput } from './contact-types';
import { ContactsService } from './contacts.service';
import { ContactGoogleWriterService } from './google/contact-google-writer.service';
import { ContactGoogleService } from './google/contact-google.service';

/** People in the trash are deleted for good after this time. */
export const CONTACT_TRASH_DAYS = 30;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** Where people come from, in one answer for the "import and connect" window, and what has to happen by itself (docs/contacts.md). */
@Injectable()
export class ContactSourcesService implements OnModuleInit, OnModuleDestroy {
  private readonly timers: NodeJS.Timeout[] = [];

  constructor(
    private readonly books: ContactBookService, private readonly contacts: ContactsService, private readonly links: ContactLinksService, private readonly imports: ContactImportService,
    private readonly google: ContactGoogleService, private readonly writer: ContactGoogleWriterService, private readonly phones: ContactPhoneService, private readonly photos: ContactPhotosService, private readonly days: ContactDaysService,
  ) {}

  onModuleInit(): void {
    const every = (ms: number, work: () => Promise<unknown>) => { const timer = setInterval(() => void work().catch(() => { /* The next time tries again. */ }), ms); timer.unref(); this.timers.push(timer); };
    every(MINUTE_MS, async () => { this.phones.forgetParts(); await this.google.tick(); await this.writer.tick(); });
    every(MINUTE_MS, () => this.days.tick());
    every(HOUR_MS, () => this.sweep());
  }

  onModuleDestroy(): void { this.timers.forEach(clearInterval); }

  async list(accountId: string) {
    const [settings, rows, people, latest, client] = [
      await this.books.settings(accountId), await this.links.rows().find({ where: { account_id: accountId }, order: { created_at: 'ASC' } }), await this.links.people(accountId), await this.imports.latest(accountId), await this.google.client(),
    ];
    const count = (fits: (row: { connection: string; source: string }) => boolean) => people.filter(fits).reduce((sum, row) => sum + row.entries.size, 0);
    const view = (row: ContactConnection) => ({
      id: row.id, provider: row.provider, label: row.label, status: row.status, last_error: row.last_error, synced_at: row.synced_at, last_result: row.last_result, busy: row.lease_until > new Date().toISOString(),
      // The app finds the connection of its own phone by the id it made up.
      device_id: row.provider === 'phone' ? row.external_account : '', people: count(item => item.connection === row.id),
    });
    const google = rows.filter(row => row.provider === 'google');
    // What AWB does there is told apart from what comes from there.
    const accounts = await Promise.all(google.map(async row => { const known = view(row); return { ...known, busy: known.busy && !row.lease_token.startsWith('write:'), write: await this.writer.status(row) }; }));
    // A card that came through Google and in a file is one card.
    const cards = new Map<string, number>();
    for (const row of people) if (row.source === 'remember') for (const [person, entries] of row.entries) cards.set(person, Math.max(cards.get(person) ?? 0, entries));
    const file = (source: 'phone' | 'remember' | 'file') => ({ people: count(item => item.connection === `file:${source}`), latest: latest.find(item => item.source === source) ?? null });
    return {
      google_ready: !!client, google: accounts, phones: rows.filter(row => row.provider === 'phone').map(view),
      files: { phone: file('phone'), remember: file('remember'), file: file('file') },
      remember_cards: [...cards.values()].reduce((sum, entries) => sum + entries, 0),
      /** People who came by Remember's group in Google. */
      remember_by_google: count(item => item.source === 'remember' && google.some(row => row.id === item.connection)),
      agent_access: settings.agent_access,
    };
  }

  /** Who may look at the contacts, and the notice of the day. */
  async update(accountId: string, input: unknown) {
    const { agent_access, notice } = contactInput(z.strictObject({ agent_access: z.enum(['all', 'operator', 'none']), notice: z.unknown() }).partial(), input);
    if (notice !== undefined) await this.days.setNotice(accountId, notice);
    if (agent_access) await this.books.set(accountId, { agent_access }, 'connections');
    return this.list(accountId);
  }

  /** Imports from a connection now. With `confirm` also when most of its people are gone there. */
  async sync(accountId: string, id: string, input: unknown) {
    const { confirm } = contactInput(z.strictObject({ confirm: z.boolean().default(false) }), input ?? {});
    const row = await this.links.owned(accountId, id);
    // While AWB writes there, the import is the next thing it does.
    if (row.provider === 'google' && row.lease_token.startsWith('write:') && row.lease_until > new Date().toISOString()) await this.links.rows().update({ id }, { next_sync_at: new Date().toISOString() });
    else if (row.provider === 'google') await this.google.sync(accountId, id, confirm);
    else if (confirm) await this.phones.confirm(row);
    else throw new HttpException('contact_input', 400);
    return this.list(accountId);
  }

  async disconnect(accountId: string, id: string, purge: boolean) {
    const row = await this.links.owned(accountId, id);
    if (row.provider === 'google') await this.writer.leave(row, purge);
    // Refused while an import runs: Google is told only when it is done here.
    await this.links.disconnect(accountId, id, purge);
    if (row.provider === 'google' && row.status !== 'disconnected') await this.google.revoke(row).catch(() => { /* Our keys are gone either way. */ });
    return this.list(accountId);
  }

  /** Hourly: old trash, pictures nobody shows, calls with nobody who is here, and imports and writes that are too old to take back. */
  async sweep(now = Date.now()): Promise<void> {
    const before = new Date(now - CONTACT_TRASH_DAYS * 24 * HOUR_MS).toISOString();
    const accounts = await this.links.ds.getRepository(Contact).createQueryBuilder('c').select('DISTINCT c.account_id', 'account_id').where("c.state = 'trash' AND c.trashed_at < :before", { before }).getRawMany();
    for (const { account_id } of accounts) await this.contacts.removeTrashed(account_id, { before });
    await this.photos.removeUnused(new Date(now - 24 * HOUR_MS));
    await this.imports.forgetUndo(now);
    await this.writer.forget(now);
    await forgetCalls(this.links.ds);
    await this.books.flush();
  }
}
