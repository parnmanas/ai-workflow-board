import { HttpException, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { hasPermission, PERMISSIONS } from '../../common/types/permissions';
import { ContactSettings } from '../../entities/ContactSettings';
import { LogService } from '../../services/log.service';
import { loadVoiceConfig } from '../voice/voice-config';
import { ContactBookService } from './contact-book.service';
import { isBlank, readCard, type CardReading } from './contact-card';
import { nowIn } from './contact-days';
import { pictureType } from './contact-photos.service';
import { contactInput } from './contact-types';
import { ContactsService, SamePerson } from './contacts.service';

/** A long day at a fair, and no more than a dollar or two. */
export const CARDS_A_DAY = 100;
/** Of one picture as it is sent to be read. */
const MAX_READ_BYTES = 3 * 1024 * 1024;

/** One or two pictures: the front, then the back. */
const pictures = z.array(z.string().max(Math.ceil(MAX_READ_BYTES / 3) * 4).transform(data => Buffer.from(data, 'base64'))).min(1).max(2);
/** `to`: the person here the card belongs to, or `new` for somebody else with the same name and number. */
const saving = z.strictObject({ person: z.unknown(), pictures, to: z.union([z.string().uuid(), z.literal('new')]).optional() });

export interface CardStatus {
  /** What is missing to have cards read: the right to use the server's speech and AI keys, or an OpenAI key. */
  needs: '' | 'right' | 'key';
  left: number; limit: number;
}

/** Business cards from a photo (docs/contacts.md). AI fills in the form of a new person; what is saved, the owner has looked at. */
@Injectable()
export class ContactCardService {
  constructor(private readonly books: ContactBookService, private readonly contacts: ContactsService, private readonly logs: LogService) {}

  async status(accountId: string): Promise<CardStatus> {
    const { needs } = await this.key(accountId);
    return { needs, left: CARDS_A_DAY - await this.readToday(accountId), limit: CARDS_A_DAY };
  }

  /** What is printed on a card. Neither the pictures nor the answer are kept. */
  async read(accountId: string, input: unknown): Promise<CardReading & { left: number }> {
    const { pictures: sides } = contactInput(z.strictObject({ pictures }), input);
    if (!sides.every(pictureType)) throw new HttpException('contact_photo', 400);
    const { needs, key } = await this.key(accountId);
    if (needs) throw new HttpException(`contact_card_${needs}`, needs === 'right' ? 403 : 409);
    const left = await this.count(accountId);
    try {
      const card = await readCard(key, sides);
      if (isBlank(card)) throw new HttpException('contact_card_blank', 422);
      return { ...card, left };
    } catch (error) {
      this.logs.warn('Contacts', 'A business card was not read', { reason: error instanceof HttpException ? error.message : 'contact_card_failed' });
      throw error;
    }
  }

  /** Somebody new from a card, or a card more of somebody who is here. `same` names who that may be, and nothing is saved before `to` says so. */
  async save(accountId: string, input: unknown) {
    const { person, pictures: sides, to } = contactInput(saving, input);
    try { return await this.contacts.create(accountId, person, { card: { sides, to } }); }
    catch (error) { if (error instanceof SamePerson) return { same: error.person }; throw error; }
  }

  // ── Inside ──

  /** The key for OpenAI's own address, as `officialAudioKey` in voice-config.ts: another server with that interface is not the one the owner was told of. */
  private async key(accountId: string): Promise<{ needs: CardStatus['needs']; key: string }> {
    const owner = await this.books.owner(accountId);
    if (!owner || !hasPermission(owner.role, JSON.parse(owner.permissions || '[]'), PERMISSIONS.USE_VOICE)) return { needs: 'right', key: '' };
    const { openaiBaseUrl, keys } = await loadVoiceConfig(this.books.ds);
    const key = openaiBaseUrl === 'https://api.openai.com/v1' ? keys.openai : '';
    return { needs: key ? '' : 'key', key };
  }

  private async readToday(accountId: string): Promise<number> {
    const { cards_on, cards_read, notice_zone } = await this.books.settings(accountId);
    return cards_on === nowIn(notice_zone).day ? cards_read : 0;
  }

  /** Counts a reading before it begins: one that fails may have cost something, too. Answers how many are left. */
  private count(accountId: string): Promise<number> {
    return this.books.change(accountId, [], async (_book, manager) => {
      const { cards_on, cards_read, notice_zone } = await manager.findOneByOrFail(ContactSettings, { account_id: accountId });
      const today = nowIn(notice_zone).day, read = (cards_on === today ? cards_read : 0) + 1;
      if (read > CARDS_A_DAY) throw new HttpException('contact_card_limit', 429);
      await manager.update(ContactSettings, { account_id: accountId }, { cards_on: today, cards_read: read });
      return CARDS_A_DAY - read;
    }, null);
  }
}
