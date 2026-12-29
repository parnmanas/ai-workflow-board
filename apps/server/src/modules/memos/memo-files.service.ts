import { HttpException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { Brackets, DataSource, EntityManager, In } from 'typeorm';
import { z } from 'zod';
import { flushSqljs } from '../../db';
import { Memo } from '../../entities/Memo';
import { MemoFile } from '../../entities/MemoFile';
import { MemoFileChunk } from '../../entities/MemoFileChunk';
import { isSealed, packBytes, unpackBytes } from './memo-file-bytes';

/** Small enough for every proxy on the way (Cloudflare refuses requests over 100 MB), large enough for few round trips. */
export const MEMO_CHUNK_BYTES = 2 * 1024 * 1024;
export const MEMO_FILE_MAX_BYTES = 200 * 1024 * 1024;
const FILES_PER_MEMO = 200;
const THUMB_MAX_BYTES = 200 * 1024;

const count = z.number().int().min(1).max(100_000).nullish();
export const memoFileInput = z.object({
  name: z.string().trim().min(1).max(255).transform(name => name.replace(/[\u0000-\u001f\u007f/\\]/g, '_')),
  mime: z.string().max(127).regex(/^[\w.+-]+\/[\w.+-]+$/).catch('application/octet-stream'),
  size: z.number().int().min(1),
  width: count, height: count, duration: count, pages: count,
});
export type MemoFileInput = z.input<typeof memoFileInput>;

/** Everything but the picture, which lists do not need. */
export const MEMO_FILE_COLUMNS: (keyof MemoFile)[] = [
  'id', 'account_id', 'memo_id', 'name', 'mime', 'size', 'chunk_size', 'ready', 'width', 'height', 'duration', 'pages', 'has_thumb', 'unused_since', 'created_at',
];

export function memoFileView(file: MemoFile) {
  const { id, name, mime, size, chunk_size, ready, width, height, duration, pages, has_thumb } = file;
  return { id, name, mime, size, chunk_size, ready, width, height, duration, pages, has_thumb };
}

/** The bytes of memo files (docs/memos.md). They arrive and leave in parts, so a video never sits in memory as a whole. */
@Injectable()
export class MemoFilesService {
  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  /** Registers a file whose parts follow. It is deleted a day later unless the memo's text names it by then. */
  async begin(memo: Pick<Memo, 'id' | 'account_id'>, input: MemoFileInput): Promise<MemoFile> {
    const parsed = memoFileInput.safeParse(input);
    if (!parsed.success) throw new HttpException('memo_file_input', 400);
    if (parsed.data.size > MEMO_FILE_MAX_BYTES) throw new HttpException('memo_file_too_large', 413);
    const files = this.ds.getRepository(MemoFile);
    if (await files.countBy({ memo_id: memo.id }) >= FILES_PER_MEMO) throw new HttpException('memo_too_many_files', 409);
    const file = files.create({
      ...parsed.data, id: randomUUID(), account_id: memo.account_id, memo_id: memo.id,
      chunk_size: MEMO_CHUNK_BYTES, unused_since: new Date().toISOString(),
    });
    await files.insert(file);
    return { ...file, ready: false, has_thumb: false };
  }

  /** Stores one part; sending it again replaces it. The file is ready with its last missing part. */
  async putChunk(file: MemoFile, seq: number, bytes: Buffer): Promise<{ ready: boolean }> {
    const total = Math.ceil(file.size / file.chunk_size);
    if (!Number.isInteger(seq) || seq < 0 || seq >= total) throw new HttpException('memo_file_part', 400);
    if (bytes.length !== Math.min(file.chunk_size, file.size - seq * file.chunk_size)) throw new HttpException('memo_file_part', 400);
    const ready = await this.ds.transaction(async manager => {
      // Parts arrive side by side; whoever holds the row counts them, so the last one always sees all others.
      const row = await manager.findOne(MemoFile, {
        where: { id: file.id }, select: MEMO_FILE_COLUMNS,
        ...(this.ds.options.type === 'postgres' ? { lock: { mode: 'pessimistic_write' as const } } : {}),
      });
      if (!row) throw new HttpException('memo_file_not_found', 404);
      if (row.ready) return true;
      const memo = await manager.findOne(Memo, { where: { id: row.memo_id }, select: ['id', 'locked'] });
      const sealed = !!memo?.locked;
      await manager.delete(MemoFileChunk, { file_id: file.id, seq });
      await manager.insert(MemoFileChunk, { file_id: file.id, seq, sealed, data: packBytes(bytes, sealed) });
      if (await manager.countBy(MemoFileChunk, { file_id: file.id }) < total) return false;
      await manager.update(MemoFile, { id: file.id }, { ready: true });
      return true;
    });
    if (ready) await this.flush();
    return { ready };
  }

  /** A file that is already here as a whole. */
  async add(memo: Memo, input: Omit<MemoFileInput, 'size'>, bytes: Buffer): Promise<MemoFile> {
    const file = await this.begin(memo, { ...input, size: bytes.length });
    for (let seq = 0; seq * file.chunk_size < bytes.length; seq++) {
      await this.putChunk(file, seq, bytes.subarray(seq * file.chunk_size, (seq + 1) * file.chunk_size));
    }
    return { ...file, ready: true };
  }

  async setThumb(file: MemoFile, jpeg: Buffer): Promise<void> {
    if (jpeg.length > THUMB_MAX_BYTES || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new HttpException('memo_file_thumb', 400);
    const memo = await this.ds.getRepository(Memo).findOne({ where: { id: file.memo_id }, select: ['id', 'locked'] });
    await this.ds.getRepository(MemoFile).update({ id: file.id }, { thumb: packBytes(jpeg, !!memo?.locked), has_thumb: true });
    await this.flush();
  }

  async thumb(file: MemoFile): Promise<Buffer | null> {
    const row = await this.ds.getRepository(MemoFile).findOne({ where: { id: file.id }, select: ['id', 'thumb'] });
    return row?.thumb ? unpackBytes(row.thumb) : null;
  }

  async find(accountIds: string[], id: string): Promise<{ file: MemoFile; memo: Memo }> {
    const file = accountIds.length ? await this.ds.getRepository(MemoFile).findOne({ where: { id, account_id: In(accountIds) }, select: MEMO_FILE_COLUMNS }) : null;
    const memo = file && await this.ds.getRepository(Memo).findOneBy({ id: file.memo_id });
    if (!file || !memo) throw new HttpException('memo_file_not_found', 404);
    return { file, memo };
  }

  /** The bytes from `start` to `end`, both included, read part by part as the receiver takes them. */
  async *read(file: MemoFile, start = 0, end = file.size - 1): AsyncGenerator<Buffer> {
    for (let seq = Math.floor(start / file.chunk_size); seq * file.chunk_size <= end; seq++) {
      const chunk = await this.ds.getRepository(MemoFileChunk).findOneBy({ file_id: file.id, seq });
      if (!chunk) throw new Error(`Part ${seq} of memo file ${file.id} is missing`);
      const from = seq * file.chunk_size;
      yield unpackBytes(chunk.data).subarray(Math.max(0, start - from), end + 1 - from);
    }
  }

  async readAll(file: MemoFile): Promise<Buffer> {
    const parts: Buffer[] = [];
    for await (const part of this.read(file)) parts.push(part);
    return Buffer.concat(parts);
  }

  /** Files the text names are kept; the others start their last day. */
  async syncUsed(manager: EntityManager, memoId: string, used: string[]): Promise<void> {
    const files = await manager.find(MemoFile, { where: { memo_id: memoId }, select: ['id', 'unused_since'] });
    const named = files.filter(file => file.unused_since && used.includes(file.id)).map(file => file.id);
    const dropped = files.filter(file => !file.unused_since && !used.includes(file.id)).map(file => file.id);
    if (named.length) await manager.update(MemoFile, { id: In(named) }, { unused_since: null });
    if (dropped.length) await manager.update(MemoFile, { id: In(dropped) }, { unused_since: new Date().toISOString() });
  }

  async remove(manager: EntityManager, files: Pick<MemoFile, 'id'>[]): Promise<void> {
    const ids = files.map(file => file.id);
    if (!ids.length) return;
    await manager.delete(MemoFileChunk, { file_id: In(ids) });
    await manager.delete(MemoFile, { id: In(ids) });
  }

  async removeUnused(before: Date): Promise<number> {
    const files = await this.ds.getRepository(MemoFile).createQueryBuilder('f').select(['f.id'])
      .where('f.unused_since < :before', { before: before.toISOString() }).getMany();
    if (files.length) await this.ds.transaction(manager => this.remove(manager, files));
    return files.length;
  }

  /**
   * Encrypts the files of locked memos and decrypts those of opened ones, one part at a time after the memo itself was changed.
   * Reading works in between, and the hourly pass finishes what a restart cut off.
   */
  async reseal(memoId?: string): Promise<void> {
    const chunks = this.ds.getRepository(MemoFileChunk);
    const files = this.ds.getRepository(MemoFile);
    const ofMemo = memoId ? 'm.id = :memoId' : '1 = 1';
    const parts = await chunks.createQueryBuilder('c').select('c.id', 'id').addSelect('m.locked', 'locked')
      .innerJoin(MemoFile, 'f', 'CAST(f.id AS varchar) = c.file_id')
      .innerJoin(Memo, 'm', 'CAST(m.id AS varchar) = f.memo_id')
      .where('c.sealed <> m.locked').andWhere(ofMemo, { memoId }).getRawMany<{ id: string; locked: boolean | number }>();
    for (const { id, locked } of parts) {
      const chunk = await chunks.findOneBy({ id });
      if (chunk) await chunks.update({ id }, { sealed: !!locked, data: packBytes(unpackBytes(chunk.data), !!locked) });
    }
    const thumbs = await files.createQueryBuilder('f').select('f.id', 'id').addSelect('f.thumb', 'thumb').addSelect('m.locked', 'locked')
      .innerJoin(Memo, 'm', 'CAST(m.id AS varchar) = f.memo_id')
      .where('f.has_thumb = :yes', { yes: true }).andWhere(ofMemo, { memoId })
      .andWhere(new Brackets(q => q
        .where("(m.locked = :yes AND f.thumb NOT LIKE 'encb:%')").orWhere("(m.locked = :no AND f.thumb LIKE 'encb:%')", { no: false })))
      .getRawMany<{ id: string; thumb: string; locked: boolean | number }>();
    for (const { id, thumb, locked } of thumbs) {
      if (isSealed(thumb) !== !!locked) await files.update({ id }, { thumb: packBytes(unpackBytes(thumb), !!locked) });
    }
    if (parts.length || thumbs.length) await this.flush();
  }

  private async flush(): Promise<void> {
    if (this.ds.options.type === 'sqljs' && this.ds.options.location) await flushSqljs(this.ds, true);
  }
}
