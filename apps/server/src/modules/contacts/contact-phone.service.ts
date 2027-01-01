import { HttpException, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { In } from 'typeorm';
import { z } from 'zod';
import type { ContactConnection } from '../../entities/ContactConnection';
import { ContactRecord } from '../../entities/ContactRecord';
import { keyedDigest } from '../../services/encryption.service';
import type { Incoming } from './contact-book';
import { sentCalls, storeCalls, type SentCalls } from './contact-calls';
import { ContactLinkError, ContactLinksService } from './contact-links.service';
import { ContactPhotosService, photoDigest } from './contact-photos.service';
import { cleanPerson, contactInput, isEmptyPerson, type PersonData } from './contact-types';
import { MAX_FILE_PEOPLE } from './files/people-file';

export const PHONE_TOKEN = /^awbc_[A-Za-z0-9_-]{40,60}$/;
const PART_MS = 10 * 60_000;
const PER_MINUTE = 120;
/** Characters of one snapshot, kept in memory until it is complete: 20,000 people with long notes. */
const MAX_SNAPSHOT = 64 * 1024 * 1024;
/** How long the owner's "yes, they are gone" on the screen waits for the phone. */
const CONFIRM_MS = 24 * 60 * 60_000;

const list = z.array(z.looseObject({})).max(200).optional();
/** An id or mark of the phone, as a column can keep it. */
const mark = (max: number) => z.string().max(max).regex(/^[^\u0000-\u001f\u007f]*$/);
const person = z.looseObject({ id: mark(300).min(1), phones: list, emails: list, jobs: list, addresses: list, urls: list, extras: list, groups: z.array(z.string()).max(200).optional(), starred: z.boolean().optional(), photo: mark(200).optional() });
/** The contract with the app (docs/contacts.md): everybody on the phone, in parts, then the pictures the answer asks for; and by itself when the phone was used to be in touch. */
const sent = z.union([
  z.object({ version: z.literal(1), device: z.object({ name: z.string().max(80) }).optional(), snapshot: z.string().min(8).max(100), part: z.number().int().min(0).max(1000), last: z.boolean(), people: z.array(person).max(5000) }),
  z.object({ version: z.literal(1), photos: z.array(z.object({ id: mark(300).min(1), photo: mark(200).min(1), data: z.string().max(2_900_000) })).min(1).max(100) }),
  sentCalls,
]);
type Sent = z.output<typeof sent>;
type Snapshot = Extract<Sent, { snapshot: string }>;

interface PhoneData { confirmed_until?: number }
interface Parts { snapshot: string; next: number; people: Map<string, Incoming>; marks: Map<string, string>; size: number; at: number }

/** Phones that send their address book themselves (docs/contacts.md). A phone signs in with a token that can do nothing else. */
@Injectable()
export class ContactPhoneService {
  /** Snapshots under way. They name people, so they stay in memory until they are complete. */
  private readonly parts = new Map<string, Parts>();
  private readonly hits = new Map<string, number[]>();

  constructor(private readonly links: ContactLinksService, private readonly photos: ContactPhotosService) {}

  /** Connects a phone, or the same one again with a new token. The token is shown this one time. */
  async connect(accountId: string, input: unknown) {
    const { device_id, label } = contactInput(z.object({ device_id: z.string().trim().min(8).max(100), label: z.string().trim().max(80).default('') }), input);
    const before = await this.links.rows().findOneBy({ account_id: accountId, provider: 'phone', external_account: device_id });
    const token = `awbc_${randomBytes(32).toString('base64url')}`;
    const id = await this.links.connect({ account_id: accountId, provider: 'phone', external_account: device_id }, before, {
      label: label || before?.label || '', encrypted_data: '', ingest_token_hash: keyedDigest('contact-ingest', token), status: before?.synced_at ? 'connected' : 'pending', auto_sync: false, last_error: '', failures: 0,
    });
    await this.links.books.flush();
    await this.links.books.emit(accountId, 'connections');
    return { id, token };
  }

  /** The owner knows that most people are gone from the phone: the next snapshot may say so. */
  async confirm(row: ContactConnection): Promise<void> {
    await this.links.rows().update({ id: row.id }, { encrypted_data: this.links.seal({ confirmed_until: Date.now() + CONFIRM_MS } satisfies PhoneData), last_error: '' });
    await this.links.books.flush();
    await this.links.books.emit(row.account_id, 'connections');
  }

  async receive(token: string, body: unknown) {
    const row = PHONE_TOKEN.test(token) ? await this.links.rows().findOneBy({ ingest_token_hash: keyedDigest('contact-ingest', token) }) : null;
    if (!row || row.status === 'disconnected' || !(await this.links.ownerIsActive(row.account_id))) throw new HttpException('contact_token', 401);
    const recent = (this.hits.get(row.id) ?? []).filter(at => at > Date.now() - 60_000);
    if (recent.length >= PER_MINUTE) throw new HttpException('contact_too_often', 429);
    this.hits.set(row.id, [...recent, Date.now()]);
    const input = contactInput(sent, body);
    return 'photos' in input ? this.takePhotos(row, input.photos) : 'snapshot' in input ? this.takePart(row, input) : this.takeCalls(row, input);
  }

  /** Snapshots whose next part never came. */
  forgetParts(): void { for (const [id, open] of this.parts) if (open.at < Date.now() - PART_MS) this.parts.delete(id); }

  private async takePart(row: ContactConnection, input: Snapshot) {
    this.forgetParts();
    let open = this.parts.get(row.id);
    if (input.part === 0) this.parts.set(row.id, open = { snapshot: input.snapshot, next: 0, people: new Map(), marks: new Map(), size: 0, at: 0 });
    // A part is missing, or AWB was restarted in between: the phone begins again.
    if (!open || open.snapshot !== input.snapshot || open.next !== input.part) { this.parts.delete(row.id); throw new HttpException('contact_snapshot_restart', 409); }
    for (const { id, starred, photo = '', ...values } of input.people) {
      const data = cleanPerson(values as PersonData);
      if (isEmptyPerson(data)) continue;
      open.people.set(id, { external_id: id, source: 'phone', data, ...(starred ? { own: { favorite: true } } : {}) });
      open.marks.set(id, photo);
      open.size += JSON.stringify(data).length;
    }
    if (open.people.size > MAX_FILE_PEOPLE || open.size > MAX_SNAPSHOT) { this.parts.delete(row.id); throw new HttpException('contact_file_too_many', 413); }
    Object.assign(open, { next: input.part + 1, at: Date.now() });
    if (!input.last) return { ok: true, part: input.part };
    this.parts.delete(row.id);
    return this.takeAll(row, open, input.device?.name.trim() ?? '');
  }

  private takeAll(row: ContactConnection, { people, marks }: Parts, device: string) {
    return this.links.alone(row, async () => {
      const known = await this.links.entries(row);
      const wanted: string[] = [];
      for (const item of people.values()) {
        const mark = marks.get(item.external_id)!;
        if (!mark) item.photo = { id: null, src: '' };
        else if (mark !== known.get(item.external_id)?.photo_src) wanted.push(item.external_id);
      }
      const confirmed = (this.links.read<PhoneData>(row).confirmed_until ?? 0) > Date.now();
      try {
        const counts = await this.links.take(row, [...people.values()], null, confirmed, book => ({ after: () => {
          // What a file from this phone said before is the same address book, only older.
          for (const record of [...book.records.values()]) {
            if (record.connection_id !== 'file:phone') continue;
            const owner = book.people.get(record.contact_id);
            if (!owner || !book.recordsOf(owner).some(other => other.connection_id === row.id)) continue;
            book.remove(record);
            book.touch(owner);
          }
        } }));
        await this.links.rows().update({ id: row.id }, {
          status: 'connected', last_error: '', failures: 0, synced_at: new Date().toISOString(), last_result: { ...counts }, encrypted_data: '', ...(device && !row.label ? { label: device } : {}),
        });
        return { ok: true, ...counts, photos: wanted };
      } catch (error) {
        const code = error instanceof ContactLinkError ? error.code : 'failed';
        await this.links.rows().update({ id: row.id }, { status: 'error', last_error: code, failures: row.failures + 1 });
        this.links.logger.warn(`phone snapshot failed connection=${row.id} code=${code}`);
        throw new HttpException(`contact_${code}`, code === 'many_gone' ? 409 : 500);
      }
    }).finally(() => this.links.books.emit(row.account_id, 'connections'));
  }

  private async takeCalls(row: ContactConnection, input: SentCalls) {
    const stored = await storeCalls(this.links.ds, row, (await this.links.books.settings(row.account_id)).notice_zone, input);
    if (stored) await this.links.books.emit(row.account_id, 'history');
    return { ok: true, stored };
  }

  private async takePhotos(row: ContactConnection, photos: Extract<Sent, { photos: unknown }>['photos']) {
    const records = await this.links.ds.getRepository(ContactRecord).find({ where: { account_id: row.account_id, connection_id: row.id, external_id: In(photos.map(photo => photo.id)) }, select: ['id', 'external_id', 'contact_id'] });
    const pictures = photos.map(photo => ({ ...photo, bytes: Buffer.from(photo.data, 'base64') }));
    let stored = 0;
    await this.links.books.change(row.account_id, [...new Set(records.map(record => record.contact_id))].filter(Boolean), async (book, manager) => {
      const ids = await this.photos.store(row.account_id, pictures.map(picture => picture.bytes), manager);
      for (const { id, photo, bytes } of pictures) {
        const record = [...book.records.values()].find(item => item.connection_id === row.id && item.external_id === id);
        const picture = ids.get(photoDigest(bytes));
        if (!record || !picture) continue;
        Object.assign(record, { photo_id: picture, photo_src: photo });
        book.changes.records.add(record);
        const owner = book.people.get(record.contact_id);
        if (owner) book.touch(owner);
        stored++;
      }
    });
    return { ok: true, photos: stored };
  }
}
