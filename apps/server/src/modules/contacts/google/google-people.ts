import type { Incoming } from '../contact-book';
import { cleanPerson, isEmptyPerson, type PersonData, type PersonExtra } from '../contact-types';
import { fullName, phoneTypeOf, placeTypeOf } from '../files/vcard';

/** What people are asked for. The sync token belongs to this list: a change here makes the next sync a full one. */
export const PERSON_FIELDS = 'names,nicknames,phoneNumbers,emailAddresses,organizations,addresses,birthdays,biographies,urls,events,relations,imClients,userDefined,memberships,photos,clientData,metadata';
/** Under this word somebody whom AWB has added at Google carries their id here. Google shows it to nobody. */
export const AWB_KEY = 'awb';

interface Field { metadata?: { primary?: boolean; source?: { type?: string } }; type?: string; formattedType?: string; value?: string }
interface GoogleDate { year?: number; month?: number; day?: number }
export interface GooglePerson {
  resourceName: string;
  etag?: string;
  metadata?: { deleted?: boolean; previousResourceNames?: string[]; sources?: { type?: string; id?: string; etag?: string; updateTime?: string }[] };
  names?: (Field & { displayName?: string; familyName?: string; givenName?: string; middleName?: string; honorificPrefix?: string; honorificSuffix?: string; phoneticFullName?: string; phoneticFamilyName?: string; phoneticGivenName?: string })[];
  nicknames?: Field[]; phoneNumbers?: Field[]; emailAddresses?: Field[]; biographies?: Field[]; urls?: Field[];
  organizations?: (Field & { name?: string; department?: string; title?: string; current?: boolean })[];
  addresses?: (Field & AddressParts)[];
  birthdays?: (Field & { date?: GoogleDate; text?: string })[];
  events?: (Field & { date?: GoogleDate })[];
  relations?: (Field & { person?: string })[];
  imClients?: (Field & { username?: string; protocol?: string; formattedProtocol?: string })[];
  userDefined?: (Field & { key?: string })[];
  memberships?: (Field & { contactGroupMembership?: { contactGroupResourceName?: string } })[];
  photos?: (Field & { url?: string; default?: boolean })[];
  clientData?: (Field & { key?: string })[];
}
export interface GoogleGroup { resourceName: string; name?: string; groupType?: string }

/** Remember keeps the people of its business cards in Google in a group of its own name. */
const REMEMBER = /^(?:remember|리멤버)$/i;
const STARRED = 'contactGroups/starred';

/** What the owner wrote in Google; what Google knows from the person's own profile is none of it. */
export const written = <T extends Field>(fields: T[] | undefined): T[] => (fields ?? []).filter(field => !field.metadata?.source?.type || field.metadata.source.type === 'CONTACT');
const primaryFirst = <T extends Field>(fields: T[]): T[] => [...fields].sort((a, b) => Number(!!b.metadata?.primary) - Number(!!a.metadata?.primary));
const dayOf = (date: GoogleDate | undefined) => date?.month && date.day ? `${date.year ? String(date.year).padStart(4, '0') : '-'}-${String(date.month).padStart(2, '0')}-${String(date.day).padStart(2, '0')}` : '';
export interface AddressParts { formattedValue?: string; streetAddress?: string; city?: string; region?: string; country?: string }
export const addressText = (address: AddressParts): string =>
  address.formattedValue || [address.streetAddress, address.city, address.region, address.country].filter(Boolean).join(', ');
const words = (field: Field) => [field.type ?? '', field.type ? '' : field.formattedType ?? ''].filter(Boolean);
/** The order AWB reads numbers, mail addresses and jobs in: the main one first, and a job that somebody has before one that they had. */
export const inOrder = <T extends Field & { current?: boolean }>(fields: T[]): T[] => primaryFirst(fields).sort((a, b) => Number(b.current !== false) - Number(a.current !== false));
/** What AWB reads from one item of a list. */
export const readItem = {
  phone: (phone: Field) => ({ value: phone.value ?? '', ...phoneTypeOf(words(phone)) }),
  email: (mail: Field) => ({ value: mail.value ?? '', ...placeTypeOf(words(mail)) }),
  job: (job: { name?: string; department?: string; title?: string }) => ({ company: job.name, department: job.department, title: job.title }),
  address: (address: Field & AddressParts) => ({ value: addressText(address), ...placeTypeOf(words(address)) }),
  url: (url: Field) => ({ value: url.value ?? '', ...placeTypeOf(words(url)) }),
};

/** What somebody is called, put together from the parts that Google keeps apart. */
export const nameOf = (name: NonNullable<GooglePerson['names']>[number]): string => fullName({ family: name.familyName, given: name.givenName, middle: name.middleName, prefix: name.honorificPrefix, suffix: name.honorificSuffix }, name.displayName);

/** When the owner last changed the entry. Google lists people in no certain order when it is asked for a sync token. */
export const changedAt = (person: GooglePerson): string => person.metadata?.sources?.find(source => source.type === 'CONTACT')?.updateTime ?? '';

/** The address of a picture without its size, by which a changed picture is noticed; empty when it is only a letter on a colour. */
export function photoOf(person: GooglePerson): string {
  const photos = (person.photos ?? []).filter(photo => photo.url && !photo.default);
  const photo = photos.find(item => item.metadata?.source?.type === 'CONTACT') ?? photos[0];
  return photo?.url?.split('?')[0] ?? '';
}

/** One person of Google's list as a source entry; null for an entry that says nothing. */
export function incomingOf(person: GooglePerson, groups: Map<string, GoogleGroup>): Incoming | null {
  const [name] = primaryFirst(written(person.names));
  const extras: PersonExtra[] = [
    ...written(person.events).map(event => ({ label: event.formattedType || event.type || 'Date', value: dayOf(event.date) })),
    ...written(person.relations).map(relation => ({ label: relation.formattedType || relation.type || 'Related', value: relation.person ?? '' })),
    ...written(person.imClients).map(im => ({ label: im.formattedProtocol || im.protocol || 'IM', value: im.username ?? '' })),
    ...written(person.userDefined).map(field => ({ label: field.key ?? '', value: field.value ?? '' })),
  ];
  const memberOf = (person.memberships ?? []).map(item => item.contactGroupMembership?.contactGroupResourceName ?? '').filter(Boolean);
  const names = memberOf.map(id => groups.get(id)).filter(group => group?.groupType === 'USER_CONTACT_GROUP' && group.name).map(group => group!.name!.trim());
  const [birthday] = written(person.birthdays);
  const data: PersonData = cleanPerson({
    name: name && nameOf(name),
    reading: name && (name.phoneticFullName || [name.phoneticFamilyName, name.phoneticGivenName].filter(Boolean).join(' ')),
    nickname: written(person.nicknames)[0]?.value,
    phones: inOrder(written(person.phoneNumbers)).map(readItem.phone), emails: inOrder(written(person.emailAddresses)).map(readItem.email), jobs: inOrder(written(person.organizations)).map(readItem.job),
    addresses: written(person.addresses).map(readItem.address), urls: written(person.urls).map(readItem.url),
    birthday: dayOf(birthday?.date) || birthday?.text,
    extras, note: written(person.biographies)[0]?.value, groups: names.filter(group => !REMEMBER.test(group)),
  });
  if (isEmptyPerson(data)) return null;
  const known = person.clientData?.find(item => item.key === AWB_KEY)?.value;
  return {
    external_id: person.resourceName, previous_ids: person.metadata?.previousResourceNames ?? [], at: changedAt(person), source: names.some(group => REMEMBER.test(group)) ? 'remember' : 'google', data,
    ...(known ? { contact_id: known } : {}),
    ...(memberOf.includes(STARRED) ? { own: { favorite: true } } : {}),
  };
}
