import { fetchOk, request, type ApiError } from '../../api';
import { t } from '../../i18n/core';
import { addressWithLogin } from '../../loginCookie';
import { getApiBase } from '../../serverConfig';
import type { VoicePhoneCall } from '../../types';

export type ContactSource = 'manual' | 'google' | 'phone' | 'card' | 'remember' | 'file';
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
/** What one source says about a person. `card`: the pictures of a business card, front and back. */
export interface SourceEntry { id: string; source: ContactSource; from: string; missing: boolean; added_at: string; card: string[]; name: string; company: string; phone: string; email: string }
export interface Contact {
  id: string; state: 'active' | 'trash'; revision: number; name: string; company: string; title: string; phone: string; email: string; view: ContactValues;
  memo: string; tags: string[]; favorite: boolean; photo: string | null; own_photo: boolean; notice: '' | 'gone'; trashed_at: string | null; trash_reason: string; records: SourceEntry[];
  next: NextContact | null;
  /** The next birthday as a day of our calendar; empty when nobody knows one. */
  birthday_on: string;
  due: DueItem[];
}

export const LOG_KINDS = ['meet', 'call', 'text', 'mail', 'other'] as const;
/** `contact`: written by "Got in touch", when a day was waiting. */
export type LogKind = typeof LOG_KINDS[number] | 'contact';
export interface LogEntry { day?: string; kind: LogKind; note: string }
/** One time of being in touch: written down here, a call AWB made, business mail, or all calls or messages of a day on the owner's phone. `text` is the note, the result or the subject. */
export interface HistoryItem {
  id: string; from: 'written' | 'ai' | 'mail' | 'phone'; kind: LogKind; day: string; at: string | null; text: string; way?: 'in' | 'out';
  call?: Pick<VoicePhoneCall, 'status' | 'outcome'>; company_id?: string | null;
  /** `missed`: nobody took those calls. */
  phone?: { count: number; seconds: number; missed: number };
}
export interface ContactHistory { items: HistoryItem[]; total: number; last: Pick<HistoryItem, 'day' | 'from' | 'kind' | 'way'> | null }

export const REPEATS = ['', 'month', 'quarter', 'half', 'year'] as const;
export type Repeat = typeof REPEATS[number];
/** When to get in touch again. */
export interface NextContact { on: string; reason: string; repeat: Repeat }
/** A day that came and was not dealt with. */
export interface DueItem extends NextContact { what: 'date' | 'birthday' }
export interface DayRow extends DueItem { id: string; name: string; company: string; title: string; photo: string | null }
export interface NoticeSettings { time: string; zone: string; birthdays: 'all' | 'favorite' | 'none'; ahead: 0 | 1 | 3 | 7 }
/** `people`: how many different ones are waiting. `soon` is the next 30 days. */
export interface DueList { today: string; people: number; due: DayRow[]; soon: DayRow[]; notice: NoticeSettings }
/** `was`: the key of the value that this one takes the place of. */
interface ChangedPlace { value: string; type: PlaceType; label?: string; was?: string }
/** Listed values are added or replace the same one; `removed` names those to take away. */
export interface ContactChanges {
  name?: string; nickname?: string; birthday?: string;
  phones?: { value: string; type: PhoneType; label?: string; was?: string }[];
  emails?: ChangedPlace[]; addresses?: ChangedPlace[]; urls?: ChangedPlace[];
  jobs?: { company: string; department: string; title: string; was?: string }[];
  memo?: string; tags?: string[]; favorite?: boolean; removed?: string[];
  /** 409 `contact_changed` when the person was changed since. */
  revision?: number;
}

/** `needs`: what is missing to have business cards read. */
export interface CardStatus { needs: '' | 'right' | 'key'; left: number; limit: number }
type Read<T> = T & { unsure: boolean };
/** What is printed on a business card. An unsure value has to be compared with the picture. */
export interface CardReading {
  name: Read<{ value: string }>; phones: Read<{ value: string; type: PhoneType }>[]; emails: Read<{ value: string; type: PlaceType }>[];
  jobs: Read<{ company?: string; department?: string; title?: string }>[]; addresses: Read<{ value: string; type: PlaceType }>[]; urls: Read<{ value: string; type: PlaceType }>[];
}
/** Somebody with the name and number of a card. */
export type SamePerson = Pick<Contact, 'id' | 'name' | 'company' | 'title' | 'phone' | 'photo'>;
/** Somebody after they were added. `existed`: what was sent went to a person who was here. */
export type AddedPerson = Contact & { existed: boolean; same?: undefined };

/** Two people who may be one; the first stays when they are joined. */
export interface SamePair { people: [Contact, Contact]; reason: 'phone' | 'email' | 'name' }

export interface ImportCounts { added: number; joined: number; changed: number; same: number; trashed: number; removed: number; kept: number }
export type AgentAccess = 'all' | 'operator' | 'none';
export type FileSource = 'phone' | 'remember' | 'file';
export interface ContactConnection {
  id: string; provider: 'google' | 'phone'; label: string; status: 'pending' | 'connected' | 'error' | 'disconnected'; last_error: string; synced_at: string | null; last_result: ImportCounts | null;
  busy: boolean; device_id: string; people: number;
}
/** `review`: Google allows it, and the owner has not said yes to what would change. `undoable`: how much of what was saved can be taken back. */
export interface GoogleWriting { mode: '' | 'review' | 'on'; allowed: boolean; error: string; left: number; busy: boolean; written: number; undoable: number }
export interface GoogleConnection extends ContactConnection { write: GoogleWriting }
/** For a job `value` is the company. */
export interface WriteValue { value: string; type?: string; label?: string; department?: string; title?: string }
/** One thing that is different at Google afterwards: `from` goes, `to` comes. */
export interface WriteStep { field: 'name' | 'nickname' | 'phone' | 'email' | 'job' | 'address' | 'url' | 'birthday'; from: WriteValue | null; to: WriteValue | null }
export type WritePerson = Pick<Contact, 'id' | 'name' | 'company' | 'photo'>;
/** `out`: the owner leaves this person out. */
export interface WriteChange extends WritePerson { out: boolean; steps: WriteStep[] }
/** Everything that would be different at Google. `others` are not there and go only when they are picked; `undecided` may be somebody who is here twice. */
export interface WriteReview { busy: boolean; revision: number; changes: WriteChange[]; added: WriteChange[]; others: (WritePerson & { sources: ContactSource[] })[]; undecided: number }
export interface WriteEntry { id: string; kind: 'change' | 'new'; state: 'done' | 'undo' | 'undone' | 'refused'; at: string; google_id: string; person: WritePerson | null; steps: WriteStep[] }
/** `out`: who is left out, with what Google does not have of them. */
export interface WriteHistory { total: number; undoable: number; writes: WriteEntry[]; out: WriteChange[] }
export interface FileImport { id: string; source: FileSource; state: string; counts: ImportCounts; created_at: string; can_undo: boolean }
export interface ContactSources {
  google_ready: boolean; google: GoogleConnection[]; phones: ContactConnection[]; files: Record<FileSource, { people: number; latest: FileImport | null }>;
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
const base64 = async (picture: Blob): Promise<string> => {
  let bytes = '';
  for (const byte of new Uint8Array(await new Response(picture).arrayBuffer())) bytes += String.fromCharCode(byte);
  return btoa(bytes);
};
const fileQuery = (source: FileSource, columns: Map<number, ColumnField>) =>
  `?${new URLSearchParams({ source, ...(columns.size ? { map: [...columns].map(([index, field]) => `${index}:${field}`).join(',') } : {}) })}`;

/** Contacts of the signed-in user (docs/contacts.md). Methods live on one object so tests can replace them, like `api`. */
export const contactsApi = {
  search: (query: ContactQuery) => call<ContactListPage>('/search', 'POST', query),
  filters: () => call<ContactFilters>('/filters'),
  get: (id: string) => call<Contact>(one(id)),
  /** `existed`: the same name and number were here already, and the values were added to that person. */
  create: (fields: ContactChanges) => call<AddedPerson>('', 'POST', fields),
  update: (id: string, changes: ContactChanges) => call<Contact>(one(id), 'PATCH', changes),
  setPhoto: (id: string, picture: Blob | null) => picture ? sendBytes<Contact>(`${one(id)}/photo`, 'PUT', picture) : call<Contact>(`${one(id)}/photo`, 'DELETE'),
  photoUrl: (photo: string) => addressWithLogin(`${getApiBase()}/contacts/photos/${photo}`),

  cardStatus: () => call<CardStatus>('/card'),
  /** Has AI read both sides of a business card. Nothing is saved by it. */
  readCard: async (pictures: Blob[]) => call<CardReading>('/card/read', 'POST', { pictures: await Promise.all(pictures.map(base64)) }),
  /** Saves who is on a card. `same` names somebody who is here already; then `to` says whether it is them (their id) or somebody else (`new`). */
  addCard: async (fields: ContactChanges, pictures: Blob[], to?: string) => call<AddedPerson | { same: SamePerson }>('/card', 'POST', { person: fields, pictures: await Promise.all(pictures.map(base64)), ...(to ? { to } : {}) }),
  /** The pictures go, what was read from them stays. */
  removeCard: (id: string, record: string) => call<Contact>(`${one(id)}/cards${one(record)}`, 'DELETE'),

  trash: (id: string) => call<{ ok: true }>(one(id), 'DELETE'),
  restore: (id: string) => call<Contact>(`/trash${one(id)}/restore`, 'POST'),
  /** Deletes for good: one person in the trash, or everybody there. */
  purge: (id?: string) => call<{ deleted: number }>(`/trash${id ? one(id) : ''}`, 'DELETE'),
  /** The source no longer has this person; they stay here. */
  keep: (id: string) => call<Contact>(`${one(id)}/keep`, 'POST'),

  suggestions: (offset = 0) => call<{ total: number; pairs: SamePair[] }>(`/suggestions?offset=${offset}`),
  /** `drop` names values to leave out; `joined` are the people who are one with `person` now: `split` takes them out again. */
  merge: (ids: string[], name: string, drop: string[]) => call<{ person: Contact; joined: string[] }>('/merge', 'POST', { ids, name, drop }),
  separate: (ids: [string, string]) => call<{ ok: true }>('/separate', 'POST', { ids }),
  split: (id: string, what: { records: string[] } | { people: string[] }) => call<{ person: Contact; other: Contact }>(`${one(id)}/split`, 'POST', what),

  history: (id: string, limit: number) => call<ContactHistory>(`${one(id)}/history?limit=${limit}`),
  /** Writes down that the owner was in touch. A day that was waiting for it is done; `entry` is the new line. */
  addLog: (id: string, log: LogEntry) => call<Contact & { entry: string }>(`${one(id)}/history`, 'POST', log),
  changeLog: (id: string, entry: string, log: LogEntry) => call<Contact>(`${one(id)}/history${one(entry)}`, 'PATCH', log),
  /** With `undo`, a day that was done by it waits again. */
  removeLog: (id: string, entry: string, undo = false) => call<{ ok: true }>(`${one(id)}/history${one(entry)}${undo ? '?undo=1' : ''}`, 'DELETE'),
  /** A day alone puts off what was planned; null forgets it. */
  setNext: (id: string, next: Partial<NextContact> & { on: string } | null) => next ? call<Contact>(`${one(id)}/next`, 'PUT', next) : call<Contact>(`${one(id)}/next`, 'DELETE'),
  due: () => call<DueList>('/due'),
  /** The birthdays of these people need nothing. */
  skipDue: (ids: string[]) => call<DueList>('/due/skip', 'POST', { ids }),
  setNotice: (notice: Partial<NoticeSettings>) => call<ContactSources>('/settings', 'PATCH', { notice }),

  sources: () => call<ContactSources>('/sources'),
  setAgentAccess: (access: AgentAccess) => call<ContactSources>('/settings', 'PATCH', { agent_access: access }),
  /** Where Google asks for the permission: to read, or with a connection to write there as well. */
  startGoogle: (locale: string, write = '') => call<{ url: string }>('/google/start', 'POST', { locale, ...(write ? { write } : {}) }),
  reviewWrites: (connection: string) => call<WriteReview>(`/connections${one(connection)}/writes/review`),
  stopWrites: (connection: string) => call<ContactSources>(`/connections${one(connection)}/writes`, 'PUT', { mode: '' }),
  /** Yes to what the review of this revision showed, without the people in `leave` and with those in `take`. */
  writeFrom: (connection: string, revision: number, leave: string[], take: string[]) => call<ContactSources>(`/connections${one(connection)}/writes`, 'PUT', { mode: 'on', revision, leave, take }),
  writes: (connection: string, limit: number) => call<WriteHistory>(`/connections${one(connection)}/writes?limit=${limit}`),
  /** Puts back what was there before these, or before all. */
  undoWrites: (connection: string, ids?: string[]) => call<ContactSources>(`/connections${one(connection)}/writes/undo`, 'POST', ids ? { ids } : {}),
  writeAgain: (connection: string, ids: string[]) => call<ContactSources>(`/connections${one(connection)}/writes/back`, 'POST', { ids }),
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
    case 'contact_photo_not_found': return t('This picture was deleted.');
    case 'contact_card_right': case 'contact_card_key': return t('Business cards cannot be read yet.');
    case 'contact_card_limit': return t('All the cards a day allows are read. Go on tomorrow.');
    case 'contact_card_refused': return t('OpenAI does not accept the key, or the key may not use the model. Check it in the voice settings.');
    case 'contact_card_quota': return t('The OpenAI usage limit was reached or the credit ran out. Check billing on the OpenAI platform.');
    case 'contact_card_blank': return t('There is nothing to read in this picture. Try one with sharp letters.');
    case 'contact_card_failed': return t('The card could not be read. Try again.');
    case 'contact_day': return t('Check the date.');
    case 'contact_future_day': return t('This day has not come yet.');
    case 'contact_next_day': return t('Choose a day from today on.');
    case 'contact_entry_not_found': return t('This entry was deleted.');
    case 'contact_changed': return t('This contact was changed meanwhile. Save again to add what you entered.');
    case 'contact_not_found': return t('This contact was deleted.');
    case 'contact_not_in_trash': return t('This contact is no longer in the trash.');
    case 'contact_split': return t('At least one entry has to stay.');
    case 'contact_owner_only': return t('Only the owner of this account sees its contacts.');
    case 'contact_import_undone': return t('This import can no longer be undone.');
    case 'contact_connection_not_found': return t('This connection is gone.');
    case 'contact_syncing': return t('An import is running. Try again in a moment.');
    case 'contact_review_changed': return t('Your contacts changed meanwhile. Look at it once more.');
    case 'contact_google_consent': return t('Google has to allow this first.');
    case 'contact_taking_back': return t('What AWB saved to Google is still being taken back. Try again when that is done.');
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
    case 'write_denied': return t('You did not allow it, so AWB still only reads there.');
    case 'write_scope': return t('The permission to change contacts was not ticked, so AWB still only reads there. Try again and tick it.');
    case 'write_account': return t('That was another Google account. Choose the one that is connected here.');
    case 'expired': return t('That took too long. Connect again.');
    default: return t('The import did not work. Try again.');
  }
}

/** Why nothing is written at Google (`write.error`). */
export function writeProblem(code: string): string {
  switch (code) {
    case 'reconnect': case 'scope': return t('Google does not let AWB save there any more.');
    case 'client': case 'api_disabled': return connectionProblem(code);
    case 'rate_limited': return t('Google asked to wait. Saving continues by itself.');
    case 'unavailable': return t('Google does not answer. Saving continues by itself.');
    case 'refused': return t('Google refused three changes in a row, so AWB stopped. It tries again in an hour.');
    default: return t('That could not be saved to Google. AWB tries again in an hour.');
  }
}
