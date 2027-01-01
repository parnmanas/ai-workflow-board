import { HttpException } from '@nestjs/common';
import { XlsxReadError } from '../../../common/xlsx-read';
import { digest } from '../contact-names';
import { cleanLine, cleanLog, cleanNext, cleanNote, cleanPerson, isEmptyPerson, type PersonData, type PersonLog, type PersonNext } from '../contact-types';
import { readCsv, readTable, readWorkbook, type ColumnField, type FileColumn } from './people-table';
import { readVcards } from './vcard';

export interface FilePhoto { bytes: Uint8Array }
export interface FilePerson {
  /** The file's own id of the person; empty when it has none. */
  uid: string;
  /** Written by AWB: `uid` is a person here, and `own` is what the owner wrote about them. */
  backup: boolean;
  data: PersonData;
  photo?: FilePhoto;
  own?: { memo?: string; tags?: string[]; favorite?: boolean; next?: PersonNext; logs?: PersonLog[] };
}
export interface PeopleFile {
  format: 'vcf' | 'csv' | 'xlsx';
  people: FilePerson[];
  /** Entries without a name, number, mail address or company. */
  empty: number;
  /** For tables: what each column was taken for. */
  columns: FileColumn[];
}

/** Larger files are no address book. */
export const MAX_FILE_PEOPLE = 20_000, MAX_FILE_LOGS = 100_000;
/** So many times of being in touch with one person are in a backup, the newest ones. */
export const MAX_BACKUP_LOGS = 1000;

/** An id of a length a database can look up. */
const idOf = (uid: string): string => { const id = cleanLine(uid, uid.length); return id.length > 200 ? digest(id) : id; };

function cleanOwn({ memo, tags, favorite, next, logs }: NonNullable<FilePerson['own']>): NonNullable<FilePerson['own']> {
  const date = next && cleanNext(next);
  const kept = logs?.slice(0, MAX_BACKUP_LOGS).flatMap(log => cleanLog(log) ?? []);
  return { ...(memo ? { memo: cleanNote(memo) } : {}), ...(tags ? { tags: tags.map(tag => cleanLine(tag)) } : {}), ...(favorite ? { favorite } : {}), ...(date ? { next: date } : {}), ...(kept?.length ? { logs: kept } : {}) };
}

/** Reads an address book in any of the forms phones, Google, Remember and Excel write. What it is, its content tells. */
export function readPeopleFile(bytes: Buffer, chosen?: Map<number, ColumnField>): PeopleFile {
  let format: PeopleFile['format']; let people: FilePerson[]; let columns: FileColumn[] = [];
  if (bytes.subarray(0, 4).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]))) throw new HttpException('contact_file_old_excel', 400);
  if (bytes.subarray(0, 2).toString('latin1') === 'PK') {
    format = 'xlsx';
    try { ({ people, columns } = readTable(readWorkbook(bytes), chosen)); }
    catch (error) { throw new HttpException(error instanceof XlsxReadError && error.message === 'encrypted' ? 'contact_file_locked' : 'contact_file_unreadable', 400); }
  } else if (/BEGIN:VCARD/i.test(bytes.subarray(0, 4096).toString('latin1').replace(/\0/g, ''))) {
    format = 'vcf';
    people = readVcards(bytes);
  } else {
    format = 'csv';
    ({ people, columns } = readTable(readCsv(bytes), chosen));
  }
  if (people.length > MAX_FILE_PEOPLE) throw new HttpException('contact_file_too_many', 413);
  if (people.reduce((sum, person) => sum + (person.own?.logs?.length ?? 0), 0) > MAX_FILE_LOGS) throw new HttpException('contact_file_too_many', 413);
  const all = people.map(({ uid, own, ...person }) => ({ ...person, uid: idOf(uid), data: cleanPerson(person.data), ...(own ? { own: cleanOwn(own) } : {}) }));
  const kept = all.filter(person => !isEmptyPerson(person.data));
  if (!kept.length) throw new HttpException('contact_file_nobody', 400);
  return { format, people: kept, empty: all.length - kept.length, columns };
}
