import type { Incoming } from '../contact-book';
import { cleanPerson, isEmptyPerson, type PersonData, type PersonExtra } from '../contact-types';
import { fullName, phoneTypeOf, placeTypeOf } from '../files/vcard';

/** What people.connections.list is asked for. The sync token belongs to this list: a change here makes the next sync a full one. */
export const PERSON_FIELDS = 'names,nicknames,phoneNumbers,emailAddresses,organizations,addresses,birthdays,biographies,urls,events,relations,imClients,userDefined,memberships,photos,metadata';

interface Field { metadata?: { primary?: boolean; source?: { type?: string } }; type?: string; formattedType?: string; value?: string }
interface GoogleDate { year?: number; month?: number; day?: number }
export interface GooglePerson {
  resourceName: string;
  metadata?: { deleted?: boolean; previousResourceNames?: string[]; sources?: { type?: string; updateTime?: string }[] };
  names?: (Field & { displayName?: string; familyName?: string; givenName?: string; middleName?: string; honorificPrefix?: string; honorificSuffix?: string; phoneticFullName?: string; phoneticFamilyName?: string; phoneticGivenName?: string })[];
  nicknames?: Field[]; phoneNumbers?: Field[]; emailAddresses?: Field[]; biographies?: Field[]; urls?: Field[];
  organizations?: (Field & { name?: string; department?: string; title?: string; current?: boolean })[];
  addresses?: (Field & { formattedValue?: string; streetAddress?: string; city?: string; region?: string; country?: string })[];
  birthdays?: (Field & { date?: GoogleDate; text?: string })[];
  events?: (Field & { date?: GoogleDate })[];
  relations?: (Field & { person?: string })[];
  imClients?: (Field & { username?: string; protocol?: string; formattedProtocol?: string })[];
  userDefined?: (Field & { key?: string })[];
  memberships?: (Field & { contactGroupMembership?: { contactGroupResourceName?: string } })[];
  photos?: (Field & { url?: string; default?: boolean })[];
}
export interface GoogleGroup { resourceName: string; name?: string; groupType?: string }

/** Remember keeps the people of its business cards in Google in a group of its own name. */
const REMEMBER = /^(?:remember|리멤버)$/i;
const STARRED = 'contactGroups/starred';

/** What the owner wrote in Google; what Google knows from the person's own profile is none of it. */
const written = <T extends Field>(fields: T[] | undefined): T[] => (fields ?? []).filter(field => !field.metadata?.source?.type || field.metadata.source.type === 'CONTACT');
const primaryFirst = <T extends Field>(fields: T[]): T[] => [...fields].sort((a, b) => Number(!!b.metadata?.primary) - Number(!!a.metadata?.primary));
const dayOf = (date: GoogleDate | undefined) => date?.month && date.day ? `${date.year ? String(date.year).padStart(4, '0') : '-'}-${String(date.month).padStart(2, '0')}-${String(date.day).padStart(2, '0')}` : '';
const words = (field: Field) => [field.type ?? '', field.type ? '' : field.formattedType ?? ''].filter(Boolean);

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
    name: name && fullName({ family: name.familyName, given: name.givenName, middle: name.middleName, prefix: name.honorificPrefix, suffix: name.honorificSuffix }, name.displayName),
    reading: name && (name.phoneticFullName || [name.phoneticFamilyName, name.phoneticGivenName].filter(Boolean).join(' ')),
    nickname: written(person.nicknames)[0]?.value,
    phones: primaryFirst(written(person.phoneNumbers)).map(phone => ({ value: phone.value ?? '', ...phoneTypeOf(words(phone)) })),
    emails: primaryFirst(written(person.emailAddresses)).map(mail => ({ value: mail.value ?? '', ...placeTypeOf(words(mail)) })),
    jobs: [...primaryFirst(written(person.organizations))].sort((a, b) => Number(b.current !== false) - Number(a.current !== false)).map(job => ({ company: job.name, department: job.department, title: job.title })),
    addresses: written(person.addresses).map(address => ({ value: address.formattedValue || [address.streetAddress, address.city, address.region, address.country].filter(Boolean).join(', '), ...placeTypeOf(words(address)) })),
    urls: written(person.urls).map(url => ({ value: url.value ?? '', ...placeTypeOf(words(url)) })),
    birthday: dayOf(birthday?.date) || birthday?.text,
    extras, note: written(person.biographies)[0]?.value, groups: names.filter(group => !REMEMBER.test(group)),
  });
  if (isEmptyPerson(data)) return null;
  return {
    external_id: person.resourceName, previous_ids: person.metadata?.previousResourceNames ?? [], source: names.some(group => REMEMBER.test(group)) ? 'remember' : 'google', data,
    ...(memberOf.includes(STARRED) ? { own: { favorite: true } } : {}),
  };
}
