import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { flushSqljs } from '../../db';
import { LibraryItem } from '../../entities/LibraryItem';
import { Resource } from '../../entities/Resource';

export class LibraryError extends Error {
  constructor(readonly status: number, readonly code: string, message = code) {
    super(message);
  }
}

export type LibraryUser = { id: string; role: string };
type Publication = { title: string; description?: string; version?: string; kind?: string };
type FileSource = { resource_id: string } | { file_name: string; file_data: string; file_mimetype: string };
type FileRow = Pick<Resource, 'id' | 'file_name' | 'file_mimetype'> & {
  encoded_length: number; tail: string; chunk?: string;
};

function byteSize(file: FileRow) {
  const padding = file.tail.endsWith('==') ? 2 : file.tail.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor(file.encoded_length * 3 / 4) - padding);
}

function metadata(item: LibraryItem, file?: FileRow) {
  return {
    id: item.id, account_id: item.account_id, resource_id: item.resource_id,
    title: item.title, description: item.description, version: item.version, kind: item.kind,
    file_name: file?.file_name || '', file_mimetype: file?.file_mimetype || '',
    size: file ? byteSize(file) : 0,
    download_path: file?.encoded_length ? `/api/resources/${file.id}/raw?download=1` : null,
    created_by: item.created_by, created_at: item.created_at, updated_at: item.updated_at,
  };
}

/** REST와 MCP가 공유한다. 호출자가 검증한 계정으로 자료와 파일 양쪽을 한정한다. */
@Injectable()
export class LibraryService {
  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  // APK 전체를 목록에 올리지 않고 길이와 마지막 패딩만 읽는다. SUBSTR은 SQLite와 PostgreSQL 모두 1부터 센다.
  private files(m: EntityManager, accountId: string, ids: string[]) {
    return m.createQueryBuilder(Resource, 'r')
      .select('r.id', 'id').addSelect('r.file_name', 'file_name').addSelect('r.file_mimetype', 'file_mimetype')
      .addSelect('LENGTH(r.file_data)', 'encoded_length')
      .addSelect('SUBSTR(r.file_data, LENGTH(r.file_data) - 1, 2)', 'tail')
      .where('r.account_id = :accountId AND r.id IN (:...ids)', { accountId, ids });
  }

  async list(accountId: string, { kind, limit = 200, offset = 0 }: { kind?: string; limit?: number; offset?: number } = {}) {
    const items = await this.ds.getRepository(LibraryItem).find({
      where: { account_id: accountId, ...(kind ? { kind } : {}) },
      order: { created_at: 'DESC', id: 'DESC' }, take: limit + 1, skip: offset,
    });
    const next_offset = items.length > limit ? offset + limit : null;
    const page = items.slice(0, limit);
    const files = page.length ? await this.files(this.ds.manager, accountId, page.map(i => i.resource_id)).getRawMany<FileRow>() : [];
    const byId = new Map(files.map(f => [f.id, f]));
    return { items: page.map(i => metadata(i, byId.get(i.resource_id))), next_offset };
  }

  async latestApp(accountId: string) {
    const { items } = await this.list(accountId, { kind: 'app', limit: 1 });
    if (!items.length) throw new LibraryError(404, 'no_app_published', 'No app published yet.');
    return items[0];
  }

  async get(accountId: string, id: string, range?: { offset: number; limit: number }) {
    const item = await this.ds.getRepository(LibraryItem).findOneBy({ id, account_id: accountId });
    if (!item) throw new LibraryError(404, 'not_found');
    const query = this.files(this.ds.manager, accountId, [item.resource_id]);
    // Base64의 4자 경계까지 넓혀 가져온 뒤 요청한 바이트만 다시 인코딩한다.
    if (range) {
      query.addSelect('SUBSTR(r.file_data, :start, :count)', 'chunk').setParameters({
        start: Math.floor(range.offset / 3) * 4 + 1,
        count: Math.ceil((range.offset % 3 + range.limit) / 3) * 4,
      });
    }
    const file = await query.getRawOne<FileRow>();
    if (!file?.encoded_length) throw new LibraryError(404, 'resource_not_found');
    const info = metadata(item, file);
    if (!range) return info;
    const { offset, limit } = range;
    if (offset >= info.size) throw new LibraryError(416, 'offset_out_of_range');
    const skip = offset % 3;
    const bytes = Buffer.from(file.chunk || '', 'base64').subarray(skip, skip + limit);
    if (!bytes.length) throw new LibraryError(400, 'invalid_file_data');
    const end = offset + bytes.length;
    return { ...info, offset, next_offset: end < info.size ? end : null, file_data: bytes.toString('base64') };
  }

  private async write<T>(work: (manager: EntityManager) => Promise<T>) {
    const result = await this.ds.transaction(work);
    if (this.ds.options.type === 'sqljs' && this.ds.options.location) await flushSqljs(this.ds, true);
    return result;
  }

  // Serialize publication and last-reference cleanup on the same file.
  private publicationFile(m: EntityManager, accountId: string, id: string) {
    const query = this.files(m, accountId, [id]);
    if (this.ds.options.type === 'postgres') query.setLock('pessimistic_write');
    return query;
  }

  async create(accountId: string, user: LibraryUser, input: Publication, source: FileSource) {
    const title = typeof input.title === 'string' ? input.title.trim().slice(0, 200) : '';
    if (!accountId || !title || ('resource_id' in source && !source.resource_id)) {
      throw new LibraryError(400, 'account_id_resource_id_title_required', 'account_id, resource_id and title are required.');
    }
    return this.write(async m => {
      let file: FileRow;
      if ('resource_id' in source) {
        const existing = await this.publicationFile(m, accountId, source.resource_id).getRawOne<FileRow>();
        if (!existing?.encoded_length) throw new LibraryError(400, 'resource_not_found', 'No such uploaded file in this account.');
        file = existing;
      } else {
        const resource = await m.save(Resource, m.create(Resource, {
          account_id: accountId, type: 'library_file', name: source.file_name,
          file_name: source.file_name, file_mimetype: source.file_mimetype, file_data: source.file_data,
        }));
        file = { id: resource.id, file_name: resource.file_name, file_mimetype: resource.file_mimetype,
          encoded_length: source.file_data.length, tail: source.file_data.slice(-2) };
      }
      const item = await m.save(LibraryItem, m.create(LibraryItem, {
        // Preserve millisecond order for rapid uploads on SQLite (CURRENT_TIMESTAMP has second precision).
        account_id: accountId, resource_id: file.id, title, created_by: user.id, created_at: new Date(),
        description: typeof input.description === 'string' ? input.description.slice(0, 2000) : '',
        version: typeof input.version === 'string' ? input.version.slice(0, 64) : '',
        kind: input.kind === 'app' || input.kind === 'file' ? input.kind : /\.apk$/i.test(file.file_name) ? 'app' : 'file',
      }));
      return metadata(item, file);
    });
  }

  async remove(accountId: string, user: LibraryUser, id: string) {
    return this.write(async m => {
      const item = await m.findOneBy(LibraryItem, { id, account_id: accountId });
      if (!item) throw new LibraryError(404, 'not_found');
      if (user.id !== item.created_by && user.role !== 'admin') throw new LibraryError(403, 'only_uploader_or_admin');
      const reference = { account_id: accountId, resource_id: item.resource_id };
      const file = await this.publicationFile(m, accountId, item.resource_id)
        .select('r.id', 'id').andWhere('r.type = :type', { type: 'library_file' }).getRawOne<{ id: string }>();
      const deleted = await m.delete(LibraryItem, { id, ...reference });
      if (!deleted.affected) throw new LibraryError(404, 'not_found');
      if (file && !await m.existsBy(LibraryItem, reference)) {
        await m.delete(Resource, { id: file.id, account_id: accountId, type: 'library_file' });
      }
      return { success: true, id };
    });
  }
}
