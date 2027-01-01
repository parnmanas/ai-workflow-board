import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, In } from 'typeorm';
import { Contact } from '../../entities/Contact';
import { ContactImport } from '../../entities/ContactImport';
import { ContactPhoto } from '../../entities/ContactPhoto';
import { ContactRecord } from '../../entities/ContactRecord';

export const MAX_PHOTO_BYTES = 2 * 1024 * 1024;

/** What kind of picture it is, by its first bytes; null for anything a browser should not be given as one. */
export function pictureType(bytes: Uint8Array): string | null {
  const text = Buffer.from(bytes.subarray(0, 12)).toString('latin1');
  if (text.startsWith('\u00ff\u00d8\u00ff')) return 'image/jpeg';
  if (text.startsWith('\u0089PNG\r\n')) return 'image/png';
  if (/^GIF8[79]a/.test(text)) return 'image/gif';
  return text.startsWith('RIFF') && text.slice(8) === 'WEBP' ? 'image/webp' : null;
}
export const photoDigest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** Pictures of people (docs/contacts.md), each stored once per account. */
@Injectable()
export class ContactPhotosService {
  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  /** Stores pictures and answers their ids by digest. What is no picture, or too large, is left out. */
  async store(accountId: string, pictures: Uint8Array[], manager: EntityManager = this.ds.manager): Promise<Map<string, string>> {
    const usable = new Map(pictures.filter(bytes => bytes.length <= MAX_PHOTO_BYTES && pictureType(bytes)).map(bytes => [photoDigest(bytes), bytes]));
    const ids = new Map<string, string>();
    const digests = [...usable.keys()];
    for (let at = 0; at < digests.length; at += 50) {
      const part = digests.slice(at, at + 50);
      const find = async () => (await manager.find(ContactPhoto, { where: { account_id: accountId, sha256: In(part) }, select: ['id', 'sha256'] })).forEach(photo => ids.set(photo.sha256, photo.id));
      await find();
      const missing = part.filter(digest => !ids.has(digest));
      if (!missing.length) continue;
      await manager.createQueryBuilder().insert().into(ContactPhoto).values(missing.map(sha256 => {
        const bytes = usable.get(sha256)!;
        return { account_id: accountId, sha256, mime: pictureType(bytes)!, size: bytes.length, data: Buffer.from(bytes).toString('base64') };
      })).orIgnore().execute();
      await find();
    }
    return ids;
  }

  async read(accountIds: string[], id: string): Promise<{ mime: string; bytes: Buffer } | null> {
    const photo = accountIds.length ? await this.ds.getRepository(ContactPhoto).findOneBy({ id, account_id: In(accountIds) }) : null;
    return photo && { mime: photo.mime, bytes: Buffer.from(photo.data, 'base64') };
  }

  async many(accountId: string, ids: string[]): Promise<Map<string, ContactPhoto>> {
    return new Map(ids.length ? (await this.ds.getRepository(ContactPhoto).find({ where: { account_id: accountId, id: In(ids) } })).map(photo => [photo.id, photo]) : []);
  }

  /**
   * Deletes pictures nobody shows any more. One that was stored a moment ago is waiting for its person, and an import that can
   * still be taken back may bring back the picture it replaced.
   */
  async removeUnused(before: Date): Promise<number> {
    const used = [[ContactRecord, 'photo_id'], [ContactRecord, 'front_id'], [ContactRecord, 'back_id'], [Contact, 'photo_id'], [Contact, 'own_photo_id']] as const;
    const unused = await used.reduce((query, [entity, column]) => query.andWhere(`CAST(p.id AS VARCHAR) NOT IN (SELECT u.${column} FROM ${this.ds.getMetadata(entity).tablePath} u WHERE u.${column} IS NOT NULL)`),
      this.ds.getRepository(ContactPhoto).createQueryBuilder('p').select(['p.id']).where('p.created_at < :before', { before }))
      .andWhere(`p.account_id NOT IN (SELECT i.account_id FROM ${this.ds.getMetadata(ContactImport).tablePath} i WHERE i.undo <> '')`).getMany();
    for (let at = 0; at < unused.length; at += 200) await this.ds.getRepository(ContactPhoto).delete({ id: In(unused.slice(at, at + 200).map(photo => photo.id)) });
    return unused.length;
  }
}
