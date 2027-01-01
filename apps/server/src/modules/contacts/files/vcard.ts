import { nameKey } from '../contact-names';
import { birthdayIn, birthdayParts } from '../contact-days';
import type { PersonData, PersonExtra, PersonJob, PersonLog, PersonNext, PersonPhone, PersonPlace, PhoneType, PlaceType } from '../contact-types';
import { decodeText, knownEncoding } from './text-bytes';
import type { FilePerson, FilePhoto } from './people-file';

/** One line of a card. `value` is still bytes (as latin1): each line may have an encoding of its own. */
interface Property { name: string; group: string; types: string[]; params: Record<string, string>; value: string }

const ENCODED = /;(?:ENCODING=)?(QUOTED-PRINTABLE|BASE64|B)(?=[;:])/i;
/** Where the value begins: the first colon outside quotes. */
function colonOf(line: string): number {
  let quoted = false;
  for (let at = 0; at < line.length; at++) {
    if (line[at] === '"') quoted = !quoted;
    else if (line[at] === ':' && !quoted) return at;
  }
  return -1;
}

const unquote = (text: string): Buffer => Buffer.from(text.replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))), 'latin1');
/**
 * The word for a kind of number or address. Android writes one of the owner's own as `X-CUSTOM(CHARSET=UTF-8,ENCODING=QUOTED-PRINTABLE,=EC=82=AC…)`,
 * or as `X-Label` when it is plain.
 */
function kindText(type: string): string {
  const [, charset, coded, own] = /^X-CUSTOM\((?:CHARSET=([^,]*),ENCODING=QUOTED-PRINTABLE,(.*)|(.*))\)$/is.exec(type) ?? [];
  if (coded !== undefined) return decodeText(unquote(coded), knownEncoding(charset)).trim();
  const text = own ?? type.replace(/^X-/i, '');
  return /[\u0080-\u00ff]/.test(text) ? decodeText(Buffer.from(text, 'latin1')) : text;
}

/** The properties of a card, with folded lines put together again. */
function propertiesOf(lines: string[]): Property[] {
  const found: Property[] = [];
  const to = lines.length;
  for (let at = 0; at < to;) {
    let line = lines[at++];
    // A long label of that kind is broken like any quoted-printable text, in the middle of the head. No label is longer than this.
    while (at < to && line.length < 1000 && /^[^:]*;X-CUSTOM\([^):]*=$/i.test(line)) line = line.slice(0, -1) + lines[at++];
    const parts = [line];
    const colon = colonOf(parts[0]);
    const encoding = ENCODED.exec(colon < 0 ? '' : parts[0].slice(0, colon + 1))?.[1].toUpperCase();
    if (encoding === 'QUOTED-PRINTABLE') {
      while (parts[parts.length - 1].endsWith('=') && at < to) { parts.push(parts.pop()!.slice(0, -1)); parts.push(lines[at++]); }
    }
    while (at < to && (/^[ \t]/.test(lines[at]) || (encoding && encoding !== 'QUOTED-PRINTABLE' && /^[A-Za-z0-9+/=]+$/.test(lines[at])))) parts.push(lines[at++].replace(/^[ \t]/, ''));
    if (colon < 0) continue;
    const head = parts[0].slice(0, colon);
    const [full, ...rest] = head.match(/(?:[^;"]|"[^"]*")+/g) ?? [];
    if (!full) continue;
    const dot = full.lastIndexOf('.');
    const property: Property = { name: full.slice(dot + 1).trim().toUpperCase(), group: dot < 0 ? '' : full.slice(0, dot).toLowerCase(), types: [], params: {}, value: '' };
    for (const param of rest) {
      const own = /^X-CUSTOM\(/i.test(param);
      const equals = own ? -1 : param.indexOf('=');
      const [key, value] = equals < 0 ? ['TYPE', param] : [param.slice(0, equals).trim().toUpperCase(), param.slice(equals + 1).trim().replace(/^"|"$/g, '')];
      // Version 2.1 writes TEL;CELL and ;QUOTED-PRINTABLE without a name.
      if (equals < 0 && /^(?:QUOTED-PRINTABLE|BASE64|8BIT|7BIT)$/i.test(value)) property.params.ENCODING = value;
      else if (key === 'TYPE') property.types.push(...(own ? [value] : value.split(',')).map(type => type.trim().replace(/"/g, '')).filter(Boolean).map(kindText));
      else property.params[key] = value;
    }
    property.value = [parts[0].slice(colon + 1), ...parts.slice(1)].join('');
    found.push(property);
  }
  return found;
}

function bytesOf(property: Property, raw = property.value): Buffer {
  const encoding = (property.params.ENCODING ?? '').toUpperCase();
  if (encoding === 'BASE64' || encoding === 'B') return Buffer.from(raw, 'base64');
  if (encoding === 'QUOTED-PRINTABLE') return unquote(raw);
  return Buffer.from(raw, 'latin1');
}
const unescape = (text: string) => text.replace(/\\([nN,;:\\])/g, (_, char) => char === 'n' || char === 'N' ? '\n' : char);
const textOf = (property: Property, raw = property.value) => unescape(decodeText(bytesOf(property, raw), knownEncoding(property.params.CHARSET))).trim();
/** The parts between semicolons. They are split before decoding: an encoded semicolon belongs to the text. */
const partsOf = (property: Property, separator: ';' | ',' = ';') => property.value.split(separator === ';' ? /(?<!\\);/ : /(?<!\\),/).map(part => textOf(property, part));

/** Apple keeps its own labels in a line of the same group: `item1.X-ABLabel:_$!<Mobile>!$_`. */
const labelText = (label: string) => label.replace(/^_\$!<(.*)>!\$_$/, '$1').trim();
const PHONE_WORDS: [RegExp, PhoneType][] = [
  [/fax|팩스/i, 'work_fax'], [/cell|mobile|iphone|휴대|핸드|携帯|手机/i, 'mobile'], [/pager|무선호출/i, 'pager'], [/^(?:main|대표|代表)/i, 'main'],
  [/work|company|office|business|회사|직장|사무|勤務|会社|工作|公司/i, 'work'], [/home|집|자택|自宅|住宅/i, 'home'], [/^(?:other|기타|voice|pref|その他|其他)$/i, 'other'],
];
export function phoneTypeOf(words: string[]): { type: PhoneType; label?: string } {
  const text = words.join(' ');
  const type = PHONE_WORDS.find(([pattern]) => words.some(word => pattern.test(word)))?.[1];
  if (type === 'work_fax' && /home|집|자택|自宅|住宅/i.test(text)) return { type: 'home_fax' };
  return type ? { type } : { type: 'other', ...(text ? { label: text } : {}) };
}
export function placeTypeOf(words: string[]): { type: PlaceType; label?: string } {
  const { type } = phoneTypeOf(words);
  if (type === 'work' || type === 'home') return { type };
  const own = words.filter(word => !/^(?:internet|pref|other|voice|기타|parcel|postal|dom|intl)$/i.test(word)).join(' ');
  return { type: 'other', ...(own ? { label: own } : {}) };
}

const HANGUL = /^[\uac00-\ud7a3\s]+$/;
/** A Korean name has no space between surname and name, whatever the program that wrote the card thought. */
export function fullName(parts: { family?: string; given?: string; middle?: string; prefix?: string; suffix?: string }, shown = ''): string {
  const { family = '', given = '', middle = '', prefix = '', suffix = '' } = parts;
  if (family && given && HANGUL.test(family + given) && !middle && !prefix && !suffix) return family + given;
  if (shown) return shown;
  const wide = /[\u3040-\u9fff\uac00-\ud7a3]/.test(family + given);
  const core = wide ? [family, middle, given].join('') : [given, middle, family].filter(Boolean).join(' ');
  return [prefix, core, suffix].filter(Boolean).join(' ');
}

export function addressText(parts: string[]): string {
  const [box, extended, street, city, region, postal, country] = [...parts, '', '', '', '', '', '', ''];
  const korean = /[\uac00-\ud7a3\u3040-\u9fff]/.test(parts.join(''));
  const ordered = korean ? [region, city, street, extended, box] : [box, extended, street, city, [region, postal].filter(Boolean).join(' '), country];
  const text = ordered.map(part => part.split('\n').map(line => line.trim()).filter(Boolean).join(' ')).filter(Boolean).join(korean ? ' ' : ', ');
  return korean && postal ? `(${postal}) ${text}`.trim() : text;
}

/** What Android's numbers for days and relations mean. Number 0 has a name of the owner's own behind it. */
const DAYS = ['', 'Anniversary', 'Date', 'Birthday'];
const RELATIONS = ['', 'Assistant', 'Brother', 'Child', 'Domestic partner', 'Father', 'Friend', 'Manager', 'Mother', 'Parent', 'Partner', 'Referred by', 'Relative', 'Sister', 'Spouse'];
/** The number or address the owner prefers comes first; version 4 counts them from 1. */
const preference = (property: Property): number => property.types.some(type => /^pref$/i.test(type)) ? 1 : Number(property.params.PREF) || 101;

/** What one card says about one person. */
function personOf(properties: Property[]): FilePerson {
  const data: PersonData = {};
  const own: NonNullable<FilePerson['own']> = {};
  const labels = new Map(properties.filter(item => item.name === 'X-ABLABEL' && item.group).map(item => [item.group, labelText(textOf(item))]));
  const words = (property: Property) => [...labels.has(property.group) ? [labels.get(property.group)!] : [], ...property.types.filter(type => !/^(?:pref|voice|internet)$/i.test(type))];
  const phones: PersonPhone[] = []; const emails: PersonPlace[] = []; const jobs: PersonJob[] = []; const addresses: PersonPlace[] = [];
  const urls: PersonPlace[] = []; const extras: PersonExtra[] = []; const notes: string[] = []; const groups: string[] = []; const titles: string[] = [];
  let [uid, shown, backup, moon] = ['', '', false, '']; let name: Parameters<typeof fullName>[0] = {}; let reading: string[] = []; let photo: FilePhoto | undefined;
  for (const property of [...properties].sort((a, b) => preference(a) - preference(b))) {
    const text = () => textOf(property);
    switch (property.name) {
      case 'N': { const [family, given, middle, prefix, suffix] = partsOf(property); name = { family, given, middle, prefix, suffix }; break; }
      case 'FN': shown ||= text(); break;
      case 'NICKNAME': data.nickname ||= text(); break;
      case 'X-PHONETIC-LAST-NAME': reading = [text(), ...reading]; break;
      case 'X-PHONETIC-FIRST-NAME': reading.push(text()); break;
      case 'TEL': phones.push({ value: text().replace(/^tel:/i, '').replace(/;ext=/i, ' ext. '), ...phoneTypeOf(words(property)) }); break;
      case 'EMAIL': emails.push({ value: text().replace(/^mailto:/i, ''), ...placeTypeOf(words(property)) }); break;
      case 'ORG': { const [company, ...department] = partsOf(property); jobs.push({ company, department: department.filter(Boolean).join(' ') }); break; }
      case 'TITLE': case 'ROLE': titles.push(text()); break;
      case 'ADR': addresses.push({ value: property.params.LABEL ? unescape(decodeText(Buffer.from(property.params.LABEL, 'latin1'))) : addressText(partsOf(property)), ...placeTypeOf(words(property)) }); break;
      case 'URL': urls.push({ value: text(), ...placeTypeOf(words(property)) }); break;
      case 'BDAY': data.birthday ||= text(); break;
      case 'ANNIVERSARY': case 'X-ANNIVERSARY': extras.push({ label: 'Anniversary', value: text() }); break;
      case 'X-ABDATE': extras.push({ label: labels.get(property.group) || 'Date', value: text() }); break;
      case 'X-ABRELATEDNAMES': case 'RELATED': extras.push({ label: labels.get(property.group) || property.types[0]?.toLowerCase().replace(/^./, first => first.toUpperCase()) || 'Related', value: text() }); break;
      case 'IMPP': case 'X-SOCIALPROFILE': extras.push({ label: property.params['X-SERVICE-TYPE'] || property.types[0]?.toLowerCase() || 'IM', value: text().replace(/^(?:x-apple|[a-z]+):/i, '') }); break;
      case 'X-AIM': case 'X-ICQ': case 'X-MSN': case 'X-YAHOO': case 'X-JABBER': case 'X-SKYPE': case 'X-SKYPE-USERNAME': case 'X-QQ': case 'X-GOOGLE-TALK': case 'X-SIP':
        extras.push({ label: property.name.slice(2).toLowerCase(), value: text() }); break;
      case 'X-ANDROID-CUSTOM': {
        const [kind, value = '', type = '', label = ''] = partsOf(property);
        if (kind.endsWith('/nickname')) data.nickname ||= value;
        else if (kind.endsWith('/contact_event') && type === '3') data.birthday ||= value;
        else if (kind.endsWith('/contact_event')) extras.push({ label: (Number(type) ? DAYS[Number(type)] : label) || 'Date', value });
        else if (kind.endsWith('/relation')) extras.push({ label: (Number(type) ? RELATIONS[Number(type)] : label) || 'Related', value });
        break;
      }
      case 'NOTE': notes.push(text()); break;
      case 'CATEGORIES': groups.push(...partsOf(property, ',')); break;
      case 'PHOTO': photo ??= photoOf(property); break;
      case 'UID': uid ||= text().replace(/^urn:uuid:/i, ''); break;
      // What only AWB knows, in a backup of its own.
      case 'X-AWB-CONTACT': backup = true; uid = text(); break;
      case 'X-AWB-MEMO': own.memo = text(); break;
      case 'X-AWB-TAGS': own.tags = partsOf(property, ',').filter(Boolean); break;
      case 'X-AWB-FAVORITE': own.favorite = true; break;
      case 'X-AWB-JOB': { const [company, department, title] = partsOf(property); jobs.push({ company, department, title }); break; }
      case 'X-AWB-FIELD': { const [label, value] = partsOf(property); extras.push({ label, value }); break; }
      case 'X-AWB-NOTE': data.note = text(); break;
      case 'X-AWB-GROUPS': data.groups = partsOf(property, ','); break;
      case 'X-AWB-BIRTHDAY': moon = text(); break;
      case 'X-AWB-NEXT': { const [on, repeat = '', from = '', reason = ''] = partsOf(property); own.next = { on, repeat: repeat as PersonNext['repeat'], from, reason }; break; }
      case 'X-AWB-MET': { const [day, kind = '', note = ''] = partsOf(property); (own.logs ??= []).push({ day, kind: kind as PersonLog['kind'], note }); break; }
      default: break;
    }
  }
  if (titles.length && !jobs.length) jobs.push({});
  titles.forEach((title, at) => { const job = jobs[Math.min(at, jobs.length - 1)]; job.title ||= title; });
  Object.assign(data, {
    name: fullName(name, shown), reading: reading.filter(Boolean).join(' '), phones, emails, jobs, addresses, urls, extras,
    groups: backup ? data.groups : groups, note: backup ? data.note : notes.filter(Boolean).join('\n\n'), ...(moon ? { birthday: moon } : {}),
  });
  // Programs put the company, number or mail address where a name is missing.
  const shownKey = nameKey(shown);
  if (!Object.values(name).some(Boolean) && [...jobs.map(job => job.company ?? ''), ...phones.map(phone => phone.value), ...emails.map(mail => mail.value)].some(value => value && nameKey(value) === shownKey)) data.name = '';
  return { uid, backup, data, ...(photo ? { photo } : {}), ...(Object.keys(own).length ? { own } : {}) };
}

function photoOf(property: Property): FilePhoto | undefined {
  const inline = /^data:[^,]*;base64,(.*)$/is.exec(property.value.replace(/\\,/g, ','));
  // A picture that is only an address stays where it is: the server asks nobody for it.
  const bytes = inline ? Buffer.from(inline[1], 'base64') : /^(?:B|BASE64)$/i.test(property.params.ENCODING ?? '') ? bytesOf(property) : null;
  return bytes?.length ? { bytes } : undefined;
}

/** All cards of a file, version 2.1, 3.0 or 4.0, one after the other: with photos a file can be as large as a film. */
export function readVcards(bytes: Buffer): FilePerson[] {
  const wide = (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff);
  const text = (wide ? Buffer.from(decodeText(bytes), 'utf8') : bytes).toString('latin1');
  const people: FilePerson[] = [];
  let [card, from, depth] = ['', 0, 0];
  for (const edge of text.matchAll(/(?:^|[\r\n])(?:\u00ef\u00bb\u00bf)?[ \t]*(BEGIN|END):VCARD[ \t]*(?=[\r\n]|$)/gi)) {
    const begins = edge[1].toUpperCase() === 'BEGIN';
    if (!begins && !depth) continue;
    // A card can hold the card of an assistant; only the outer one is a person of this list.
    if (depth === 1) card += text.slice(from, edge.index);
    depth += begins ? 1 : -1;
    from = edge.index + edge[0].length;
    if (depth) continue;
    people.push(personOf(propertiesOf(card.split(/\r\n|\n|\r/))));
    card = '';
  }
  return people;
}

// ── Writing ──

const escape = (text: string) => text.replace(/\\/g, '\\\\').replace(/\r\n?|\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;');
/** Lines of at most 75 bytes, cut between characters. */
function fold(line: string): string {
  if (Buffer.byteLength(line) <= 75) return line;
  const out: string[] = []; let [part, size] = ['', 0];
  for (const char of line) {
    const bytes = Buffer.byteLength(char);
    if (size + bytes > 74) { out.push(part); [part, size] = ['', 1]; }
    part += char; size += bytes;
  }
  return [...out, part].join('\r\n ');
}

const TEL: Record<PhoneType, string> = { mobile: 'CELL', work: 'WORK', home: 'HOME', main: 'MAIN', work_fax: 'WORK,FAX', home_fax: 'HOME,FAX', pager: 'PAGER', other: 'VOICE' };
const PLACE: Record<PlaceType, string> = { home: ';TYPE=HOME', work: ';TYPE=WORK', other: '' };

export interface VcardPerson { id: string; data: PersonData; memo: string; tags: string[]; favorite: boolean; next?: PersonNext; logs?: PersonLog[]; photo?: { mime: string; data: string } }

/** A card other programs can read (version 3.0), with lines only AWB reads, so that nothing is lost when it comes back. */
export function writeVcard(person: VcardPerson): string {
  const { data } = person;
  const lines = ['BEGIN:VCARD', 'VERSION:3.0', `FN:${escape(data.name || data.jobs?.[0]?.company || data.phones?.[0]?.value || data.emails?.[0]?.value || '')}`];
  const korean = /^([\uac00-\ud7a3])([\uac00-\ud7a3]{1,3})$/.exec(data.name ?? '');
  const western = /^([^\s\uac00-\ud7a3]+(?: [^\s]+)*) ([^\s\uac00-\ud7a3]+)$/.exec(data.name ?? '');
  const [family, given] = korean ? [korean[1], korean[2]] : western ? [western[2], western[1]] : ['', data.name ?? ''];
  lines.push(`N:${escape(family)};${escape(given)};;;`);
  let item = 0;
  const labelled = (label: string | undefined, line: string) => { if (!label) return lines.push(line); lines.push(`item${++item}.${line}`, `item${item}.X-ABLabel:${escape(label)}`); };
  if (data.nickname) lines.push(`NICKNAME:${escape(data.nickname)}`);
  if (data.reading) lines.push(`X-PHONETIC-FIRST-NAME:${escape(data.reading)}`);
  for (const phone of data.phones ?? []) labelled(phone.label, `TEL;TYPE=${TEL[phone.type]}:${escape(phone.value)}`);
  for (const mail of data.emails ?? []) labelled(mail.label, `EMAIL${PLACE[mail.type] || ';TYPE=INTERNET'}:${escape(mail.value)}`);
  const [job, ...jobs] = data.jobs ?? [];
  if (job?.company || job?.department) lines.push(`ORG:${[job.company ?? '', job.department].filter(part => part !== undefined).map(part => escape(part!)).join(';')}`);
  if (job?.title) lines.push(`TITLE:${escape(job.title)}`);
  for (const other of jobs) lines.push(`X-AWB-JOB:${[other.company, other.department, other.title].map(part => escape(part ?? '')).join(';')}`);
  for (const address of data.addresses ?? []) labelled(address.label, `ADR${PLACE[address.type]}:;;${escape(address.value)};;;;`);
  for (const url of data.urls ?? []) labelled(url.label, `URL${PLACE[url.type]}:${escape(url.value)}`);
  const born = birthdayParts(data.birthday ?? '');
  // Other programs know the sun only: they get the day itself, when its year is known.
  if (born?.calendar === 'solar') lines.push(`BDAY:${data.birthday}`);
  else if (born) lines.push(...born.year ? [`BDAY:${birthdayIn(born, born.year)}`] : [], `X-AWB-BIRTHDAY:${data.birthday}`);
  for (const extra of data.extras ?? []) lines.push(`X-AWB-FIELD:${escape(extra.label)};${escape(extra.value)}`);
  const groups = [...person.tags, ...data.groups ?? []];
  if (groups.length) lines.push(`CATEGORIES:${groups.map(escape).join(',')}`);
  const note = [person.memo, data.note].filter(Boolean).join('\n\n');
  if (note) lines.push(`NOTE:${escape(note)}`);
  if (person.photo) lines.push(`PHOTO;ENCODING=b;TYPE=${person.photo.mime === 'image/png' ? 'PNG' : 'JPEG'}:${person.photo.data}`);
  lines.push(`UID:${person.id}`, `X-AWB-CONTACT:${person.id}`);
  if (person.memo) lines.push(`X-AWB-MEMO:${escape(person.memo)}`);
  if (data.note) lines.push(`X-AWB-NOTE:${escape(data.note)}`);
  if (data.groups?.length) lines.push(`X-AWB-GROUPS:${data.groups.map(escape).join(',')}`);
  if (person.tags.length) lines.push(`X-AWB-TAGS:${person.tags.map(escape).join(',')}`);
  if (person.favorite) lines.push('X-AWB-FAVORITE:1');
  if (person.next) lines.push(`X-AWB-NEXT:${[person.next.on, person.next.repeat, person.next.from, escape(person.next.reason)].join(';')}`);
  for (const log of person.logs ?? []) lines.push(`X-AWB-MET:${log.day};${log.kind};${escape(log.note)}`);
  lines.push('END:VCARD');
  return lines.map(fold).join('\r\n') + '\r\n';
}
