import type { Contact } from '../../../entities/Contact';
import type { ContactRecord } from '../../../entities/ContactRecord';
import type { ContactWrite } from '../../../entities/ContactWrite';
import type { ContactBook } from '../contact-book';
import { digest, nameKey } from '../contact-names';
import { cleanPerson, type PersonData } from '../contact-types';
import { buildView, isByAwb, isTyped, keysOf, keysSaid, writtenFor, type Card, type ContactView } from '../contact-view';
import { flat, isSaid, KEYS, keysIn, keysOfSteps, LIST_FIELDS, LISTS, sameType, solar, stepsFor, stepsForNew, valueOf, viewOf, type ListField, type Said, type WriteStep, type WriteValue, type WriteView } from './google-write';

/** Whose word counts where AWB and Google both know somebody (docs/contacts.md): which words of AWB go into which entry, and what follows when the owner changes one at Google. */

/** Changes with everything AWB itself says about somebody, and not with what is only left in their entries of somebody else. */
export const markOf = (records: ContactRecord[], { name = '', hidden = [], strange = new Map() }: Card): string =>
  digest(JSON.stringify([records.filter(isByAwb).map(({ source, data }) => [source, data]), [...strange.values()].includes(name) ? '' : name, hidden.filter(key => !strange.has(key)).sort()]));
/** In the place of a mark: the owner has seen in a list what will be written, and it is not there yet. */
export const SHOWN = 'shown';

/** One entry of somebody at a Google account: what AWB says for it, and how it differs from that. */
export interface Side { record: ContactRecord; said: Said; steps: WriteStep[] }

const isRemember = (record: ContactRecord): boolean => record.source === 'remember';
/** Whose the entries of a card are (`ContactBook.homeOf`). */
const homesOn = ({ of }: Card) => ({ home_id, contact_id }: ContactRecord): string => of?.has(home_id) ? home_id : contact_id;
const typedName = ({ names: [name] }: ContactView): string => name?.sources[0] === 'manual' ? name.value : '';
/** What kind of value a key names: `phone`, `birthday`, … */
const kindOf = (key: string): string => key.slice(0, key.indexOf(':'));

/**
 * The entries of somebody at one Google account. What was typed about a person goes into the entry they had before they were
 * joined with others, so that it is right when they are taken apart again. The words about somebody without an entry go into the
 * first one, as long as no other has them. Remember's cards come last: another program writes them. What was taken away here goes
 * from each.
 */
export function sidesOf(records: ContactRecord[], card: Card, connection: string): Side[] {
  const ours = records.filter(isByAwb), hidden = new Set(card.hidden), homeOf = homesOn(card);
  const entries = records.filter(record => record.connection_id === connection && !record.missing_at && !record.dropped).sort((a, b) => Number(isRemember(a)) - Number(isRemember(b)))
    .map(record => { const data = JSON.parse(record.data) as PersonData, has = viewOf(data), there = keysOf(has); return { record, data, has, there, goes: new Set([...there].filter(key => hidden.has(key)).map(kindOf)) }; });
  const [first] = entries;
  if (!first) return [];
  const words = (of: ContactRecord[]) => buildView(of.map(({ source, data }) => ({ source, data: JSON.parse(data) as PersonData })), { hidden: card.hidden });
  const all = words(ours);
  /** Where the words about one of them go: into their first entry, or the one in which they take the place of something. */
  const placeOf = (home: string, kind = '') => {
    const theirs = entries.filter(({ record }) => homeOf(record) === home && isRemember(record) === isRemember(first.record));
    return theirs.find(entry => entry.goes.has(kind)) ?? theirs[0] ?? first;
  };
  const sides = entries.map(entry => {
    const home = homeOf(entry.record), called = KEYS.name({ value: entry.has.name });
    const mine = ours.every(other => homeOf(other) === home) ? all : words(ours.filter(other => homeOf(other) === home));
    // Somebody who was joined with them and is not at this account.
    const guests = entry === first ? ours.filter(other => homeOf(other) !== home && placeOf(homeOf(other)) === entry) : [];
    return { ...entry, mine, keys: new Set([...keysOf(mine)].filter(key => placeOf(home, kindOf(key)) === entry)), guests: guests.length ? words(guests) : null, name: (placeOf(home) === entry && (card.of?.get(home)?.name || typedName(mine))) || (card.strange?.get(called) && writtenFor(entry.record)[called]?.was) || '' };
  });
  // AWB shows one name for all of them. It is enough when one entry has it: the others are called what they were.
  const chosen = card.name || typedName(all), [front, ...others] = sides;
  if (chosen && !others.some(side => side.has.name === chosen || side.name === chosen)) front.name = chosen;

  return sides.map(side => {
    const { record, data, has, mine, guests, name } = side;
    const rest = sides.filter(other => other !== side), theirs = guests && keysOf(guests);
    const takes = (key: string): boolean => side.keys.has(key) ? !rest.some(other => other.there.has(key) && !other.keys.has(key)) : !!theirs?.has(key) && !rest.some(other => other.there.has(key) || other.keys.has(key));
    const one = (...items: (ContactView['birthday'] | undefined)[]) => items.find(item => item && takes(item.key))?.value ?? '';
    // Google has one nickname. That of somebody they were joined with does not take the place of their own.
    const [now] = has.nicknames, other = guests?.nicknames[0];
    const free = !now || hidden.has(now.key) || now.key === other?.key;
    const lists = Object.fromEntries(LIST_FIELDS.map(field => {
      const own = mine[LISTS[field]] as WriteView[];
      return [LISTS[field], mine === all ? own : [...own, ...(all[LISTS[field]] as WriteView[]).filter(item => !own.some(known => known.key === item.key))]];
    })) as unknown as Said['view'];
    const said: Said = { view: lists, name, nickname: one(mine.nicknames[0], free ? other : null), birthday: solar(one(mine.birthday, guests?.birthday)), hidden, takes };
    return { record, said, steps: stepsFor(data, said).map(step => about(step, homeOf(record), ours, card, record)) };
  });
}

/** Somebody who is not at Google yet, with everything that AWB shows of them (`view`). */
export const newSteps = (person: Contact, records: ContactRecord[], card: Card, view: ContactView): WriteStep[] => stepsForNew(view).map(step => about(step, person.id, records, card));

/**
 * Notes about whom a step is: the person whose entry it is (`home`), another one on the same card, or nobody where it was decided
 * for all of them together. And what is noted about the value that goes.
 */
function about(step: WriteStep, home: string, says: ContactRecord[], card: Card, entry?: ContactRecord): WriteStep {
  const { field, from, to } = step, of = from && entry && writtenFor(entry)[KEYS[field](from)];
  const whose = (): string => {
    // What is nobody's here goes for whose entry it is.
    if (!card.of || (of && !to && !card.of.has(of.home))) return home;
    if (!to) return card.of.get(home)?.hidden?.includes(KEYS[field](from!)) ? home : '';
    const key = KEYS[field](to), homes = says.filter(record => keysSaid([record]).has(key)).map(homesOn(card));
    if (homes.includes(home) || (field === 'name' && card.of.get(home)?.name === to.value)) return home;
    return homes[0] ?? (field === 'name' && to.value === card.name ? card.namesakes?.find(id => id !== home) : '') ?? '';
  };
  return { ...step, for: whose(), ...(of ? { of } : {}) };
}

/** What AWB has put into an entry, and about whom it is (`ContactRecord.written_for`), once these steps are done there or taken back. */
export function written(entry: ContactRecord, steps: WriteStep[], back = false): string {
  const notes = writtenFor(entry), has = keysSaid([entry]);
  const keys = (field: WriteStep['field'], to: WriteValue | null) => keysOfSteps([{ field, from: null, to }]);
  for (const { field, from, to, for: home = '', of } of steps) {
    if (back) { if (of) for (const key of keys(field, from)) notes[key] = of; continue; }
    const was = keys(field, from);
    for (const key of keys(field, to)) if (!was.has(key)) notes[key] = { home, ...(field === 'name' && from ? { was: of?.was ?? from.value } : {}) };
  }
  return JSON.stringify(Object.fromEntries(Object.entries(notes).filter(([key]) => has.has(key))));
}

// ── When something is at Google ──

/** AWB still says all that a write put there. That something went which is nobody's here is right, whatever the owner has changed since. */
export const stillSaid = (book: ContactBook, card: Contact, said: Said, steps: WriteStep[]): boolean => isSaid(said, steps.flatMap(step =>
  !step.of || book.isOn(card, step.of.home) ? [step] : step.to && step.to.value !== step.of.was ? [{ ...step, from: null }] : []));

/**
 * A write is there, and `entry` is as Google has it now. What the owner has changed, joined or taken apart while it was on its way is
 * not what was written: a change goes back before the next one (then the answer is `undo`), and of somebody new AWB takes away what it
 * does not say any more.
 */
export function arrived(book: ContactBook, entry: ContactRecord, { kind, mark }: Pick<ContactWrite, 'kind' | 'mark'>, steps: WriteStep[]): 'done' | 'undo' {
  const person = book.people.get(entry.contact_id);
  const [records, card] = person?.state === 'active' ? [book.recordsOf(person), book.cardOf(person)] : [[], {}];
  const side = sidesOf(records, card, entry.connection_id).find(side => side.record === entry);
  const late = !!side && markOf(records, card) !== mark && (kind === 'new' || !stillSaid(book, person!, side.said, steps));
  Object.assign(entry, { written_mark: late ? '' : mark, written_for: written(entry, steps) });
  book.changes.records.add(entry);
  if (late && kind === 'new') disown(book, entry, keysOfSteps(steps));
  if (person) book.touch(person);
  return late && kind === 'change' ? 'undo' : 'done';
}

// ── When the owner changes something at Google ──

/**
 * The owner changed an entry at Google that AWB agreed with: theirs is the newer word. AWB's own copy of what went or changed there
 * goes as well, or AWB would bring it back with the next change. What AWB has not written yet stays.
 */
export function release(book: ContactBook, entry: ContactRecord, before: PersonData, now: PersonData): void {
  const person = book.people.get(entry.contact_id)!;
  const [old, next] = [viewOf(before), viewOf(now)];
  const [hadKeys, hasKeys] = [keysOf(old), keysOf(next)];
  const records = book.recordsOf(person).filter(record => record.source === 'manual' || record.source === 'card');
  const called = book.cardOf(person).name || typedName(buildView(records.map(({ source, data }) => ({ source, data: JSON.parse(data) as PersonData }))));
  /** It was AWB's name, in whatever writing Google shows it, and the owner has changed it there. */
  const renamed = (name = '') => !!name && nameKey(name) === nameKey(old.name) && ![old.name, name].includes(next.name);
  const home = book.people.get(book.homeOf(entry))!, { name: theirs } = book.ownOf(home);
  for (const record of records) {
    const data = JSON.parse(record.data) as PersonData;
    if (record.source === 'manual') {
      // They are called something else together. What one of the others is called stays their own.
      if (renamed(data.name) && book.homeOf(record) === home.id) delete data.name;
      if (data.nickname && data.nickname === old.nicknames[0]?.value && data.nickname !== next.nicknames[0]?.value) delete data.nickname;
      if (data.birthday && data.birthday === old.birthday?.value && data.birthday !== next.birthday?.value) delete data.birthday;
    }
    for (const field of LIST_FIELDS) {
      const key = (item: object) => KEYS[field](field === 'job' ? { ...item, value: (item as { company?: string }).company ?? '' } : item as WriteValue);
      const [was, is] = [old, next].map(view => new Map((view[LISTS[field]] as WriteView[]).map(item => [item.key, item])));
      const items = (data[LISTS[field]] ?? []) as object[];
      (data as Record<string, unknown>)[LISTS[field]] = items.flatMap(item => {
        const [a, b] = [was.get(key(item)), is.get(key(item))];
        return !a ? [item] : !b ? [] : [follow(field, item, a, b)];
      });
    }
    const clean = cleanPerson(data);
    if (JSON.stringify(clean) !== record.data) book.write(record, clean);
  }
  book.unhide(home, new Set([...hasKeys].filter(key => !hadKeys.has(key))));
  if (renamed(called)) book.call(person, home.id, undefined);
  // Where another name comes first, it is AWB that keeps the one of the owner's choice.
  if (renamed(called) && next.name && book.viewOf(person).name !== next.name) book.call(person, home.id, next.name);
  else if (home !== person && renamed(theirs)) book.decide(home, { ...book.ownOf(home), name: next.name || undefined });
  for (const record of records) if (record.source === 'manual' && record.data === '{}' && book.recordsOf(person).length > 1) book.remove(record);
}

/**
 * The owner entered somebody at Google who is here already. What is in the new entry they have just written: it is there again
 * if it was taken away here, and a job is as it says.
 */
export function welcome(book: ContactBook, entry: ContactRecord): void {
  const view = viewOf(JSON.parse(entry.data)), { jobs } = view;
  book.unhide(book.people.get(book.homeOf(entry))!, keysOf(view));
  for (const record of book.recordsOf(book.people.get(entry.contact_id)!).filter(isByAwb)) {
    const data = JSON.parse(record.data) as PersonData;
    data.jobs = data.jobs?.map(job => { const now = jobs.find(({ key }) => key === KEYS.job({ ...job, value: job.company ?? '' })); return now ? { ...job, department: now.department || job.department, title: now.title || job.title } : job; });
    const clean = cleanPerson(data);
    if (JSON.stringify(clean) !== record.data) book.write(record, clean);
  }
}

/**
 * AWB has added somebody with these values (`keys`), and the owner has changed something in the meantime. What nobody else on the card
 * says any more is taken away from them, and so from Google with the next change.
 */
function disown(book: ContactBook, entry: ContactRecord, keys: Iterable<string>): void {
  const card = book.people.get(entry.contact_id);
  if (!card) return;
  const { name = '', hidden = [] } = book.cardOf(card), home = book.people.get(book.homeOf(entry))!, own = book.ownOf(home);
  const view = (of: ContactRecord[]) => buildView(of.filter(other => other !== entry).map(({ source, data, kept }) => ({ source, data: JSON.parse(data), kept })), { hidden });
  const has = keysIn(JSON.parse(entry.data)), known = keysOf(view(book.recordsOf(card))).add(KEYS.name({ value: name }));
  const gone = [...keys].filter(key => has.has(key) && !known.has(key) && !hidden.includes(key));
  if (!gone.length) return;
  // They are called what another source calls them.
  const wrong = gone.find(key => key.startsWith('name:'));
  if (wrong && (!own.name || KEYS.name({ value: own.name }) === wrong)) own.name = view(book.recordsOf(card).filter(record => book.homeOf(record) === home.id)).names[0]?.value;
  book.decide(home, { ...own, hidden: [...new Set([...own.hidden ?? [], ...gone])] });
}

/** AWB's copy of a value takes over what changed of it at Google, where the two said the same before. */
function follow(field: ListField, item: Record<string, any>, was: WriteView, is: WriteView): object {
  if ('company' in was && 'company' in is) {
    const parts = (['company', 'department', 'title'] as const).filter(part => (item[part] ?? '') === was[part] && is[part] !== was[part]);
    return { ...item, ...Object.fromEntries(parts.map(part => [part, is[part]])) };
  }
  const [a, b] = [valueOf(was), valueOf(is)];
  const typed = sameType(field, a, item as WriteValue) && !sameType(field, a, b) ? { type: b.type, label: b.label } : {};
  return { ...item, ...typed, ...(field === 'address' && flat(item.value) === flat(a.value) ? { value: b.value } : {}) };
}
