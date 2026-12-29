import { fetchOk, request, type ApiError } from '../../api';
import { t } from '../../i18n/core';
import { addressWithLogin } from '../../loginCookie';
import { getApiBase } from '../../serverConfig';

export const MEMO_COLORS = ['', 'red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink', 'gray'] as const;
export type MemoColor = typeof MEMO_COLORS[number];
export type MemoState = 'active' | 'archived' | 'trash';

export interface MemoFile {
  id: string; name: string; mime: string; size: number; chunk_size: number; ready: boolean; has_thumb: boolean;
  width: number | null; height: number | null;
  /** Seconds. */
  duration: number | null;
  /** Of a PDF. */
  pages: number | null;
}

/** What the board shows. Of a locked memo only the title and the tags are here. */
export interface MemoCard {
  id: string; title: string; color: MemoColor; labels: string[]; pinned: boolean; locked: boolean; state: MemoState;
  trashed_at: string | null; edited_at: string;
  /** The agent that wrote last; empty for the owner. */
  edited_by: string;
  /** Counts the changes of title and text. */
  revision: number;
  excerpt: string; more: boolean; checks: { done: number; total: number }; files: MemoFile[];
}
export interface Memo extends MemoCard { body: string; created_at: string }
export interface MemoTag { name: string; count: number }

/** The second password for locked memos, as it stands for this login. */
export interface MemoLock {
  set: boolean;
  open_until: string | null;
  retry_at: string | null;
  can_reset: boolean;
}
export interface MemoPage { memos: MemoCard[]; next_offset: number | null; labels: MemoTag[]; lock: MemoLock }
export type MemoFields = Partial<Pick<Memo, 'title' | 'body' | 'color' | 'labels' | 'pinned' | 'locked' | 'state'>>;
export interface MemoFileInfo { width?: number; height?: number; duration?: number; pages?: number }

const call = <T>(path: string, method = 'GET', body?: unknown, more: RequestInit = {}) =>
  request<T>(`/memos${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }), ...more });
const address = (file: string, what: string, params?: URLSearchParams) => addressWithLogin(`${getApiBase()}/memos/files/${file}/${what}`, params);
/** The browser finishes such a request even when the page is closed; it allows that only for small ones. */
const finishes = (fields: MemoFields) => ({ keepalive: (fields.body?.length ?? 0) < 15_000 });

/** Memos of the signed-in user (docs/memos.md). Methods live on one object so tests can replace them, like `api`. */
export const memoApi = {
  list: (query: { state: MemoState; q: string; label: string; limit: number; offset: number }) =>
    call<MemoPage>(`?${new URLSearchParams(Object.entries(query).map(([name, value]) => [name, String(value)]))}`),
  get: (id: string) => call<Memo>(`/${encodeURIComponent(id)}`),
  create: (fields: MemoFields) => call<Memo>('', 'POST', fields, finishes(fields)),
  /** `revision` guards title and text: 409 `memo_changed` when somebody else changed them since. */
  update: (id: string, fields: MemoFields & { revision?: number }) => call<Memo>(`/${id}`, 'PATCH', fields, finishes(fields)),
  check: (id: string, line: number, text: string, checked: boolean) => call<Memo>(`/${id}/check`, 'POST', { line, text, checked }),
  /** Deletes for good: a memo in the trash or an empty one. */
  remove: (id: string) => call<{ ok: true }>(`/${id}`, 'DELETE'),
  emptyTrash: () => call<{ deleted: number }>('/trash', 'DELETE'),

  lock: () => call<MemoLock>('/lock'),
  openLock: (password: string) => call<{ ok: boolean; lock: MemoLock }>('/lock/open', 'POST', { password }),
  keepLock: () => call<MemoLock>('/lock/keep', 'POST'),
  closeLock: () => call<MemoLock>('/lock/close', 'POST'),
  setPassword: (password: string, current?: string) => call<{ ok: boolean; lock: MemoLock }>('/lock/password', 'POST', { password, current }),

  beginFile: (memo: string, file: MemoFileInfo & { name: string; mime: string; size: number }) => call<MemoFile>(`/${memo}/files`, 'POST', file),
  putPart: async (file: string, part: number, bytes: Blob, signal?: AbortSignal): Promise<void> => {
    await fetchOk(`/memos/files/${file}/chunks/${part}`, { method: 'PUT', body: bytes, contentType: 'application/octet-stream', signal });
  },
  setThumb: (file: string, jpeg: string) => call<{ ok: true }>(`/files/${file}/thumb`, 'POST', { jpeg }),
  fileUrl: (file: string) => address(file, 'raw'),
  downloadUrl: (file: string) => address(file, 'raw', new URLSearchParams({ download: '1' })),
  thumbUrl: (file: string) => address(file, 'thumb'),
};

export const memoCard = ({ body: _body, created_at: _created, ...memo }: Memo): MemoCard => memo.locked
  ? { ...memo, excerpt: '', more: false, checks: { done: 0, total: 0 }, files: [] } : memo;

/** What went wrong, for a person. */
export function memoProblem(error: unknown): string {
  const { code, status, message } = error as ApiError;
  switch (code) {
    case 'memo_locked': return t('Open it with the memo password first.');
    case 'memo_changed': return t('This memo was changed meanwhile.');
    case 'memo_password_missing': return t('Set a memo password first.');
    case 'memo_not_found': return t('This memo was deleted.');
    case 'memo_input': return t('A memo holds up to 200,000 characters.');
    default: return status ? message : t('No connection to AWB.');
  }
}
