import { HttpException, Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { Brackets, DataSource, In } from 'typeorm';
import { z } from 'zod';
import { cleanTags, MAX_TAGS, MAX_TAG_LENGTH } from '../../common/tags';
import { flushSqljs } from '../../db';
import { Account } from '../../entities/Account';
import { Memo } from '../../entities/Memo';
import { MemoFile } from '../../entities/MemoFile';
import { MemoLock } from '../../entities/MemoLock';
import { activityEvents } from '../../services/activity.service';
import { decryptStrict, encrypt } from '../../services/encryption.service';
import { MEMO_FILE_COLUMNS, MemoFilesService, memoFileView } from './memo-files.service';
import { checkCount, excerptOf, memoFileIds, setCheck } from './memo-text';

export const MEMO_BODY_MAX = 200_000;
export const MEMO_COLORS = ['', 'red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink', 'gray'] as const;
/** Memos in the trash, and files no memo names any more, are deleted after this time. */
export const MEMO_TRASH_DAYS = 30;
const UNUSED_FILE_HOURS = 24;
const HOUR_MS = 60 * 60_000;

const label = z.string().trim().min(1).max(MAX_TAG_LENGTH);
const memoFields = z.object({
  title: z.string().max(200).transform(text => text.replace(/\s+/g, ' ').trim()),
  body: z.string().max(MEMO_BODY_MAX).transform(text => text.replace(/\r\n?/g, '\n')),
  color: z.enum(MEMO_COLORS),
  labels: z.array(label).max(MAX_TAGS).transform(cleanTags),
  pinned: z.boolean(),
  locked: z.boolean(),
  state: z.enum(['active', 'archived', 'trash']),
}).partial();
export const memoCreateInput = memoFields.omit({ state: true }).strict();
export const memoUpdateInput = memoFields.extend({ revision: z.number().int().min(1).optional() }).strict();
export const memoListInput = z.object({
  state: z.enum(['active', 'archived', 'trash']).default('active'),
  q: z.string().max(200).default(''),
  label: z.string().max(MAX_TAG_LENGTH).default(''),
  limit: z.coerce.number().int().min(1).max(200).default(60),
  offset: z.coerce.number().int().min(0).default(0),
});

/** Whose memos these are, and which agent writes; `agent` is empty when the owner does. */
export interface MemoWriter { userId: string; agent: string }

export function memoInput<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new HttpException('memo_input', 400);
  return parsed.data;
}

const labelsOf = (memo: Memo): string[] => { try { return JSON.parse(memo.labels); } catch { return []; } };
export const bodyOf = (memo: Memo): string => memo.locked ? decryptStrict(memo.encrypted_body) : memo.body;
const like = (text: string) => `%${text.toLowerCase().replace(/[\\%_]/g, '\\$&')}%`;

/** What a card shows. `body` is null when the text of a locked memo must not be shown; then only its title and labels are. */
function cardView(memo: Memo, body: string | null, files: MemoFile[]) {
  const named = memoFileIds(body ?? '');
  return {
    id: memo.id, title: memo.title, color: memo.color, labels: labelsOf(memo), pinned: !!memo.pinned, locked: !!memo.locked,
    state: memo.state, trashed_at: memo.trashed_at, edited_at: memo.edited_at, edited_by: memo.edited_by, revision: memo.revision,
    ...excerptOf(body ?? ''), checks: checkCount(body ?? ''),
    files: named.flatMap(id => files.filter(file => file.id === id && file.ready)).map(memoFileView),
  };
}
export type MemoCard = ReturnType<typeof cardView>;

/** Memos (docs/memos.md): the screen and the MCP tools both write through here. */
@Injectable()
export class MemoService implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;

  constructor(@InjectDataSource() private readonly ds: DataSource, private readonly files: MemoFilesService) {}

  onModuleInit(): void {
    this.timer = setInterval(() => void this.sweep().catch(() => { /* The next hour tries again. */ }), HOUR_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** The accounts a user owns; memos are private to the owner. */
  async accountsOf(userId: string): Promise<string[]> {
    const rows = await this.ds.getRepository(Account).find({ where: { owner_user_id: userId }, select: ['id'] });
    return rows.map(row => row.id);
  }

  /** `reveal` also shows and searches the text of locked memos: agents need no second password. */
  async list(accountIds: string[], input: unknown, reveal = false) {
    const { state, q, label: named, limit, offset } = memoInput(memoListInput, input);
    if (!accountIds.length) return { memos: [], next_offset: null };
    const memos = this.ds.getRepository(Memo);
    const query = memos.createQueryBuilder('m').where('m.account_id IN (:...accountIds) AND m.state = :state', { accountIds, state });
    if (named) query.andWhere("m.labels LIKE :named ESCAPE '\\'", { named: `%${JSON.stringify(named).replace(/[\\%_]/g, '\\$&')}%` });
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length) {
      const hidden = !reveal ? [] : (await memos.find({ where: { account_id: In(accountIds), state, locked: true } }))
        .filter(memo => { const text = `${memo.title}\n${memo.labels}\n${bodyOf(memo)}`.toLowerCase(); return words.every(word => text.includes(word)); })
        .map(memo => memo.id);
      query.andWhere(new Brackets(either => {
        either.where(new Brackets(all => words.forEach((word, i) => all.andWhere(
          `(LOWER(m.title) LIKE :w${i} ESCAPE '\\' OR LOWER(m.labels) LIKE :w${i} ESCAPE '\\' OR LOWER(m.body) LIKE :w${i} ESCAPE '\\')`, { [`w${i}`]: like(word) }))));
        if (hidden.length) either.orWhere('m.id IN (:...hidden)', { hidden });
      }));
    }
    if (state === 'trash') query.orderBy('m.trashed_at', 'DESC');
    else query.orderBy('m.pinned', 'DESC').addOrderBy('m.edited_at', 'DESC');
    const rows = await query.addOrderBy('m.id', 'ASC').skip(offset).take(limit + 1).getMany();
    const page = rows.slice(0, limit);
    const files = await this.filesOf(page.filter(memo => reveal || !memo.locked).map(memo => memo.id));
    return {
      memos: page.map(memo => cardView(memo, memo.locked && !reveal ? null : bodyOf(memo), files.filter(file => file.memo_id === memo.id))),
      next_offset: rows.length > limit ? offset + limit : null,
    };
  }

  /** The labels in use, most used first. */
  async labels(accountIds: string[]): Promise<{ name: string; count: number }[]> {
    const rows = accountIds.length
      ? await this.ds.getRepository(Memo).find({ where: { account_id: In(accountIds), state: In(['active', 'archived']) }, select: ['id', 'labels'] }) : [];
    const counts = new Map<string, number>();
    for (const name of rows.flatMap(labelsOf)) counts.set(name, (counts.get(name) ?? 0) + 1);
    return [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }

  async find(accountIds: string[], id: string): Promise<Memo> {
    const memo = accountIds.length && z.string().uuid().safeParse(id).success
      ? await this.ds.getRepository(Memo).findOneBy({ id, account_id: In(accountIds) }) : null;
    if (!memo) throw new HttpException('memo_not_found', 404);
    return memo;
  }

  /** The whole memo with its text. The caller has checked that a locked one may be shown. */
  async view(memo: Memo) {
    const body = bodyOf(memo);
    return { ...cardView(memo, body, await this.filesOf([memo.id])), body, created_at: memo.created_at };
  }

  async create(accountId: string, input: unknown, writer: MemoWriter): Promise<Memo> {
    const { labels, body = '', locked = false, ...rest } = memoInput(memoCreateInput, input);
    if (locked) await this.requirePassword(writer);
    const memo = await this.ds.getRepository(Memo).save(this.ds.getRepository(Memo).create({
      ...rest, ...sealedBody(body, locked), account_id: accountId, labels: JSON.stringify(labels ?? []),
      edited_at: new Date().toISOString(), edited_by: writer.agent, revision: 1, state: 'active',
    }));
    await this.flush();
    this.emit(memo, 'created', writer);
    return memo;
  }

  /**
   * Changes the given fields. With `revision` a change of title or text is refused (409) when somebody else changed them since;
   * `rewrite` computes the new text from the newest one instead. With `keepPlace` the memo does not move to the front.
   */
  async update(memo: Memo, input: unknown, writer: MemoWriter, rewrite?: (body: string) => string, keepPlace = false): Promise<Memo> {
    const { revision, labels, body: given, title, locked, state, ...rest } = memoInput(memoUpdateInput, input);
    if (locked && !memo.locked) await this.requirePassword(writer);
    const saved = await this.ds.transaction(async manager => {
      const row = await manager.findOne(Memo, {
        where: { id: memo.id }, ...(this.ds.options.type === 'postgres' ? { lock: { mode: 'pessimistic_write' as const } } : {}),
      });
      if (!row) throw new HttpException('memo_not_found', 404);
      const before = bodyOf(row);
      const body = rewrite ? memoInput(memoFields, { body: rewrite(before) }).body! : given ?? before;
      const edited = body !== before || (title !== undefined && title !== row.title);
      if (edited && revision !== undefined && revision !== row.revision) throw new HttpException('memo_changed', 409);
      Object.assign(row, rest, sealedBody(body, locked ?? row.locked));
      if (labels) row.labels = JSON.stringify(labels);
      if (state) Object.assign(row, { state, trashed_at: state === 'trash' ? row.trashed_at ?? new Date().toISOString() : null });
      if (edited) Object.assign(row, { title: title ?? row.title, revision: row.revision + 1, edited_by: writer.agent });
      if (edited && !keepPlace) row.edited_at = new Date().toISOString();
      await manager.save(Memo, row);
      if (body !== before) await this.files.syncUsed(manager, row.id, memoFileIds(body));
      return row;
    });
    await this.flush();
    this.emit(saved, 'updated', writer);
    // The memo itself is closed or open from now on; its files are rewritten after the answer.
    if (locked !== undefined && locked !== memo.locked) void this.files.reseal(memo.id).catch(() => { /* The hourly pass finishes it. */ });
    return saved;
  }

  /** Checks one row from a card. The card stays where it is, or it would jump away under the finger. */
  check(memo: Memo, input: unknown, writer: MemoWriter): Promise<Memo> {
    const { line, text, checked } = memoInput(z.object({ line: z.number().int().min(0), text: z.string().max(1000), checked: z.boolean() }), input);
    return this.update(memo, {}, writer, body => {
      const next = setCheck(body, line, text, checked);
      if (next === null) throw new HttpException('memo_changed', 409);
      return next;
    }, true);
  }

  /** Deletes for good: a memo in the trash, or one that was left empty. */
  async remove(memo: Memo, writer: MemoWriter): Promise<void> {
    if (memo.state !== 'trash' && (memo.title || bodyOf(memo).trim())) throw new HttpException('memo_not_in_trash', 409);
    await this.destroy([memo]);
    this.emit(memo, 'deleted', writer);
  }

  async trashed(accountIds: string[]): Promise<Memo[]> {
    return accountIds.length ? this.ds.getRepository(Memo).findBy({ account_id: In(accountIds), state: 'trash' }) : [];
  }

  async destroy(memos: Memo[]): Promise<void> {
    if (!memos.length) return;
    const ids = memos.map(memo => memo.id);
    await this.ds.transaction(async manager => {
      await this.files.remove(manager, await manager.find(MemoFile, { where: { memo_id: In(ids) }, select: ['id'] }));
      await manager.delete(Memo, { id: In(ids) });
    });
    await this.flush();
  }

  /** Hourly: old trash, files nobody names, and files whose encryption does not match their memo yet. */
  async sweep(now = Date.now()): Promise<void> {
    const before = new Date(now - MEMO_TRASH_DAYS * 24 * HOUR_MS).toISOString();
    await this.destroy(await this.ds.getRepository(Memo).createQueryBuilder('m')
      .where("m.state = 'trash' AND m.trashed_at < :before", { before }).getMany());
    if (await this.files.removeUnused(new Date(now - UNUSED_FILE_HOURS * HOUR_MS))) await this.flush();
    await this.files.reseal();
  }

  emit(memo: Memo, action: 'created' | 'updated' | 'deleted', writer: MemoWriter): void {
    activityEvents.emit('memo_update', { user_id: writer.userId, memo_id: memo.id, action, revision: memo.revision, timestamp: new Date().toISOString() });
  }

  private filesOf(memoIds: string[]): Promise<MemoFile[]> {
    return memoIds.length ? this.ds.getRepository(MemoFile).find({ where: { memo_id: In(memoIds) }, select: MEMO_FILE_COLUMNS }) : Promise.resolve([]);
  }

  private async requirePassword(writer: MemoWriter): Promise<void> {
    if (!(await this.ds.getRepository(MemoLock).existsBy({ user_id: writer.userId }))) throw new HttpException('memo_password_missing', 409);
  }

  private async flush(): Promise<void> {
    if (this.ds.options.type === 'sqljs' && this.ds.options.location) await flushSqljs(this.ds, true);
  }
}

/** A locked memo keeps its text encrypted only. */
const sealedBody = (body: string, locked: boolean) => ({ locked, body: locked ? '' : body, encrypted_body: locked ? encrypt(body) : '' });
