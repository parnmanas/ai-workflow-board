import { fetchOk, request, type ApiError } from '../../api';
import { t } from '../../i18n/core';
import { addressWithLogin } from '../../loginCookie';
import { getApiBase } from '../../serverConfig';

export type ContactSource = 'manual' | 'google' | 'phone' | 'remember' | 'file';
export const PHONE_TYPES = ['mobile', 'work', 'home', 'main', 'work_fax', 'home_fax', 'pager', 'other'] as const;
export const PLACE_TYPES = ['home', 'work', 'other'] as const;
export type PhoneType = typeof PHONE_TYPES[number];
export type PlaceType = typeof PLACE_TYPES[number];
/** `gone`: people their source no longer has, kept because something is written about them here. */
export type ContactListState = 'active' | 'trash' | 'gone';

/** A person as the list shows them. */
export interface ContactRow {
  id: string; name: string; company: string; title: string; phone: string; email: string; sources: ContactSource[];
  photo: string | null;
  /** The heading it stands under: a Hangul initial, a letter, あ, 漢 or #. */
  group: string;
  favorite: boolean; tags: string[]; notice: '' | 'gone'; trashed_at: string | null;
}
export interface ContactQuery { q?: string; state?: ContactListState; favorite?: boolean; tag?: string; company?: string; limit?: number; offset?: number }
export interface ContactListPage { people: ContactRow[]; total: number; next_offset: number | null; counts: Record<ContactListState, number> }
export interface ContactFilters { companies: { key: string; name: string; count: number }[]; tags: { name: string; count: number }[]; favorites: number }

/** A value and who knows it. `key` names it whatever its writing is, e.g. to take it away. */
interface Sourced { key: string; sources: ContactSource[] }
export interface PhoneValue extends Sourced { value: string; type: PhoneType; label?: string }
export interface PlaceValue extends Sourced { value: string; type: PlaceType; label?: string }
export interface JobValue extends Sourced { company: string; department: string; title: string }
export interface TextValue extends Sourced { value: string }
export interface ExtraValue extends Sourced { label: string; value: string }
export interface ContactValues {
  name: string; names: TextValue[]; nicknames: TextValue[]; reading: string; phones: PhoneValue[]; emails: PlaceValue[]; jobs: JobValue[]; addresses: PlaceValue[]; urls: PlaceValue[];
  birthday: TextValue | null; extras: ExtraValue[]; notes: TextValue[]; groups: TextValue[];
}
/** What one source says about a person. */
export interface SourceEntry { id: string; source: ContactSource; from: string; missing: boolean; name: string; company: string; phone: string; email: string }
export interface Contact {
  id: string; state: 'active' | 'trash'; revision: number; name: string; company: string; title: string; phone: string; email: string; view: ContactValues;
  memo: string; tags: string[]; favorite: boolean; photo: string | null; own_photo: boolean; notice: '' | 'gone'; trashed_at: string | null; trash_reason: string; records: SourceEntry[];
}
/** Listed values are added or replace the same one; `removed` names those to take away. */
export interface ContactChanges {
  name?: string; nickname?: string; birthday?: string;
  phones?: { value: string; type: PhoneType; label?: string }[];
  emails?: { value: string; type: PlaceType; label?: string }[];
  addresses?: { value: string; type: PlaceType; label?: string }[];
  urls?: { value: string; type: PlaceType; label?: string }[];
  jobs?: { company: string; department: string; title: string }[];
  memo?: string; tags?: string[]; favorite?: boolean; removed?: string[];
  /** 409 `contact_changed` when the person was changed since. */
  revision?: number;
}

/** Two people who may be one; the first stays when they are joined. */
export interface SamePair { people: [Contact, Contact]; reason: 'phone' | 'email' | 'name' }

export interface ImportCounts { added: number; joined: number; changed: number; same: number; trashed: number; removed: number; kept: number }
export type AgentAccess = 'all' | 'operator' | 'none';
export type FileSource = 'phone' | 'remember' | 'file';
export interface ContactConnection {
  id: string; provider: 'google' | 'phone'; label: string; status: 'pending' | 'connected' | 'error' | 'disconnected'; last_error: string; synced_at: string | null; last_result: ImportCounts | null;
  busy: boolean; device_id: string; people: number;
}
export interface FileImport { id: string; source: FileSource; state: string; counts: ImportCounts; created_at: string; can_undo: boolean }
export interface ContactSources {
  google_ready: boolean; google: ContactConnection[]; phones: ContactConnection[]; files: Record<FileSource, { people: number; latest: FileImport | null }>;
  /** All business cards of Remember, and how many people came by its group in Google. */
  remember_cards: number; remember_by_google: number; agent_access: AgentAccess;
}

export const COLUMN_FIELDS = ['name', 'family', 'given', 'nickname', 'company', 'department', 'title', 'mobile', 'work_phone', 'home_phone', 'main_phone', 'fax', 'phone', 'email', 'address', 'birthday', 'url', 'note', 'group', 'extra', 'skip'] as const;
export type ColumnField = typeof COLUMN_FIELDS[number];
export interface FileColumn { index: number; header: string; sample: string; field: ColumnField; known: boolean }
export interface PreviewPerson { outcome: 'added' | 'joined' | 'changed' | 'trashed'; name: string; company: string; phone: string; email: string; with?: { name: string; company: string; sources: ContactSource[] } }
/** What an import would do. At most 200 people are listed. */
export interface ImportPreview { format: string; columns: FileColumn[]; empty: number; total: number; counts: ImportCounts; people: PreviewPerson[] }

const call = <T>(path: string, method = 'GET', body?: unknown) => request<T>(`/contacts${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const one = (id: string) => `/${encodeURIComponent(id)}`;
/** A file as it is. Its name may name a person, so it is not sent. */
const sendBytes = async <T>(path: string, method: string, bytes: Blob): Promise<T> => (await fetchOk(`/contacts${path}`, { method, body: bytes, contentType: 'application/octet-stream' })).json();
const fileQuery = (source: FileSource, columns: Map<number, ColumnField>) =>
  `?${new URLSearchParams({ source, ...(columns.size ? { map: [...columns].map(([index, field]) => `${index}:${field}`).join(',') } : {}) })}`;

/** Contacts of the signed-in user (docs/contacts.md). Methods live on one object so tests can replace them, like `api`. */
export const contactsApi = {
  search: (query: ContactQuery) => call<ContactListPage>('/search', 'POST', query),
  filters: () => call<ContactFilters>('/filters'),
  get: (id: string) => call<Contact>(one(id)),
  /** `existed`: the same name and number were here already, and the values were added to that person. */
  create: (fields: ContactChanges) => call<Contact & { existed: boolean }>('', 'POST', fields),
  update: (id: string, changes: ContactChanges) => call<Contact>(one(id), 'PATCH', changes),
  setPhoto: (id: string, picture: Blob | null) => picture ? sendBytes<Contact>(`${one(id)}/photo`, 'PUT', picture) : call<Contact>(`${one(id)}/photo`, 'DELETE'),
  photoUrl: (photo: string) => addressWithLogin(`${getApiBase()}/contacts/photos/${photo}`),

  trash: (id: string) => call<{ ok: true }>(one(id), 'DELETE'),
  restore: (id: string) => call<Contact>(`/trash${one(id)}/restore`, 'POST'),
  /** Deletes for good: one person in the trash, or everybody there. */
  purge: (id?: string) => call<{ deleted: number }>(`/trash${id ? one(id) : ''}`, 'DELETE'),
  /** The source no longer has this person; they stay here. */
  keep: (id: string) => call<Contact>(`${one(id)}/keep`, 'POST'),

  suggestions: (offset = 0) => call<{ total: number; pairs: SamePair[] }>(`/suggestions?offset=${offset}`),
  /** `drop` names values to leave out; `joined_records` undoes it with `split`. */
  merge: (ids: string[], name: string, drop: string[]) => call<{ person: Contact; joined_records: string[] }>('/merge', 'POST', { ids, name, drop }),
  separate: (ids: [string, string]) => call<{ ok: true }>('/separate', 'POST', { ids }),
  split: (id: string, records: string[]) => call<{ person: Contact; other: Contact }>(`${one(id)}/split`, 'POST', { records }),

  sources: () => call<ContactSources>('/sources'),
  setAgentAccess: (access: AgentAccess) => call<ContactSources>('/settings', 'PATCH', { agent_access: access }),
  startGoogle: (locale: string) => call<{ url: string }>('/google/start', 'POST', { locale }),
  connectPhone: (device: string, label: string) => call<{ id: string; token: string }>('/connections', 'POST', { device_id: device, label }),
  sync: (connection: string, confirm = false) => call<ContactSources>(`/connections${one(connection)}/sync`, 'POST', { confirm }),
  disconnect: (connection: string, purge: boolean) => call<ContactSources>(`/connections${one(connection)}${purge ? '?purge=1' : ''}`, 'DELETE'),

  preview: (file: Blob, source: FileSource, columns: Map<number, ColumnField>) => sendBytes<ImportPreview>(`/import/preview${fileQuery(source, columns)}`, 'POST', file),
  import: (file: Blob, source: FileSource, columns: Map<number, ColumnField>) => sendBytes<{ id: string | null; counts: ImportCounts }>(`/import${fileQuery(source, columns)}`, 'POST', file),
  undoImport: (id: string) => call<{ removed: number; kept: number }>(`/imports${one(id)}/undo`, 'POST'),
  backup: async (format: 'vcf' | 'xlsx', locale: string): Promise<Blob> => (await fetchOk(`/contacts/export.${format}?locale=${encodeURIComponent(locale)}`)).blob(),

  /** For the live voice assistant: who matches, in a few lines. */
  brief: (q: string) => call<{ text: string }>('/assistant', 'POST', { q }),
};

/** What went wrong, for a person. */
export function contactProblem(error: unknown): string {
  const { code = '', status, message } = error as ApiError;
  switch (code) {
    case 'contact_empty': return t('Enter a name, number or mail address.');
    case 'contact_phone': return t('Check the phone number.');
    case 'contact_email': return t('Check the mail address.');
    case 'contact_birthday': return t('Check the birthday.');
    case 'contact_photo': return t('This picture cannot be used.');
    case 'contact_changed': return t('This contact was changed meanwhile. Save again to add what you entered.');
    case 'contact_not_found': return t('This contact was deleted.');
    case 'contact_not_in_trash': return t('This contact is no longer in the trash.');
    case 'contact_split': return t('At least one entry has to stay.');
    case 'contact_owner_only': return t('Only the owner of this account sees its contacts.');
    case 'contact_import_undone': return t('This import can no longer be undone.');
    case 'contact_connection_not_found': return t('This connection is gone.');
    case 'contact_syncing': return t('An import is running. Try again in a moment.');
    case 'contact_closed': return t('The contacts are closed to assistants.');
    case 'contact_file_old_excel': return t('This is an old Excel file (.xls). Save it as .xlsx or CSV first.');
    case 'contact_file_locked': return t('This file has a password. Save it without one first.');
    case 'contact_file_too_many': return t('This file has too many people.');
    case 'contact_file_nobody': return t('There is nobody in this file.');
    case 'contact_file_unreadable': return t('This file could not be read. VCF, CSV and Excel files work.');
    default:
      if (code.startsWith('contact_google_')) return connectionProblem(code.slice('contact_google_'.length));
      if (status === 413) return t('This file is too large.');
      if (code.startsWith('contact_') || (status && status >= 500)) return t('That did not work. Try again.');
      return status ? message : t('No connection to AWB.');
  }
}

/** Why a connection brings nobody (`last_error`, and the way back from Google). */
export function connectionProblem(code: string): string {
  switch (code) {
    case 'reconnect': return t('Google asks you to connect again.');
    case 'scope': return t('AWB did not get the permission to read contacts. Connect again and leave it ticked.');
    case 'missing': return t('The Google connection is not set up yet.');
    case 'client': return t('Google does not accept the client ID or secret. Check them in the settings.');
    case 'api_disabled': return t('The People API is off in the Google project. Turn it on there.');
    case 'rate_limited': return t('Google asked to wait. The import continues by itself.');
    case 'unavailable': return t('Google does not answer. The import continues by itself.');
    case 'many_gone': return t('More than half of the people are gone there, so nothing was changed here.');
    case 'denied': return t('The connection to Google was cancelled.');
    case 'expired': return t('That took too long. Connect again.');
    default: return t('The import did not work. Try again.');
  }
}
