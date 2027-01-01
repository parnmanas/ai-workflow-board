import { randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import { MAX_TAGS, parseTags } from '../../common/tags';
import type { Contact } from '../../entities/Contact';
import type { ContactRecord, ContactSource } from '../../entities/ContactRecord';
import { companyKey, digest, nameKey } from './contact-names';
import { isPersonalPhone, phoneKey } from './contact-phones';
import { cleanPerson, SOURCES, type PersonData, type PersonLog, type PersonNext } from './contact-types';
import { buildView, isTyped, joinedInto, keysSaid, listColumns, valueKey, writtenFor, type Alone, type Card, type ContactOwn, type ContactView, type Joined, type NextColumns } from './contact-view';
import { joinChoices, leftOut, setAtGoogle, type GoogleChoice } from './google/google-choice';

/** Mailboxes a company answers together say as little about a person as its main number does. */
const SHARED_MAIL = /^(?:info|contact|sales|help|helpdesk|support|admin|office|webmaster|postmaster|master|mail|no-?reply|service|biz|pr|hr|cs|recruit|billing|accounts?|accounting|hello|team|marketing|tax)@/;
/** Nobody has more entries than this. A file that says so would keep the server busy for minutes. */
const MAX_ENTRIES = 50;

/** A person as a source sends them. */
export interface Incoming {
  external_id: string;
  /** Ids the source used for the same person before. */
  previous_ids?: string[];
  /** When it was last changed there, where the source tells. */
  at?: string;
  source: ContactSource;
  data: PersonData;
  photo?: { id: string | null; src: string };
  /** Who it is, when the source knows a person of AWB (a backup does). */
  contact_id?: string;
  /** Only for people who are new here: starred in the source, or what the owner wrote about them in an AWB backup. */
  own?: { memo?: string; tags?: string[]; favorite?: boolean; next?: PersonNext; logs?: PersonLog[] };
}

export interface ApplyOptions {
  connection_id: string;
  /** `full`: everybody the source has; who is missing is gone. `changes`: only what changed. `add`: a file, which removes nobody. */
  mode: 'full' | 'changes' | 'add';
  deleted?: string[];
  /** A file of unknown origin adds to what an earlier one said; the newer state of a phone or of Google replaces it. */
  union?: boolean;
  /** Told about everybody, for a preview; `person` is whom they belong to. */
  each?: (item: Incoming, outcome: ApplyOutcome, person: Contact) => void;
  /** A new entry about somebody who is here, and the source does not know that it is them. */
  added?: (person: Contact, record: ContactRecord) => void;
  /** An entry says something else than before. */
  changed?: (person: Contact, before: PersonData, now: PersonData, record: ContactRecord, item: Incoming) => void;
  /** The source does not have this entry any more. */
  gone?: (person: Contact, record: ContactRecord) => void;
}
export type ApplyOutcome = 'added' | 'joined' | 'changed' | 'same' | 'trashed';

export interface ApplyCounts {
  /** New people; people who were here already, seen for the first time in this source; changed; unchanged. */
  added: number; joined: number; changed: number; same: number;
  /** In the trash, and left there. */
  trashed: number;
  /** Gone from the source: into the trash, or kept because of a memo or tag. */
  removed: number; kept: number;
}

/** What an import did, in the order needed to take it back. */
export interface ImportUndo {
  created: string[];
  changed: { id: string; hash: string; data: string; before: string; photo_id: string | null; photo_src: string }[];
  people: string[];
  /** Who was joined into somebody, and with them those they were one with already. */
  joined: (string | string[])[];
  /** What the import itself wrote about new people (`notesOf`): what a backup knew of the owner's own goes with it. */
  own?: Record<string, string>;
}

const age = (a: Contact | ContactRecord, b: Contact | ContactRecord) => +new Date(a.created_at ?? 0) - +new Date(b.created_at ?? 0);
const byId = (a: Contact | ContactRecord, b: Contact | ContactRecord) => a.id < b.id ? -1 : 1;
const byAge = (a: Contact, b: Contact) => age(a, b) || byId(a, b);
const byAgeAndSource = (a: ContactRecord, b: ContactRecord) => age(a, b) || SOURCES.indexOf(a.source) - SOURCES.indexOf(b.source) || byId(a, b);
const pair = (a: string, b: string): [string, string] => a < b ? [a, b] : [b, a];

/**
 * The people of one account in memory (docs/contacts.md): who belongs together, and what an import, a merge or a split changes.
 * It touches no database; ContactBookService loads it and stores what `changes` lists. Loaded with everybody it finds people
 * who are the same; loaded with a few it only edits those.
 */
export class ContactBook {
  readonly people = new Map<string, Contact>();
  readonly records = new Map<string, ContactRecord>();
  readonly changes = { people: new Set<Contact>(), records: new Set<ContactRecord>(), removedPeople: new Set<string>(), removedRecords: new Set<string>(), apart: new Set<string>(), together: new Set<string>(), logs: new Set<PersonLog & { contact_id: string }>(), renamed: new Set<{ connection_id: string; from: string; to: string }>(), parted: new Set<Contact>() };
  private readonly ofPerson = new Map<string, Set<ContactRecord>>();
  private readonly apart = new Map<string, Set<string>>();
  private readonly views = new Map<string, ContactView>();
  private readonly stale = new Set<Contact>();
  /** name + number or mail → people who have both. */
  private index: Map<string, Set<string>> | null = null;
  /** A file is being taken in, and files can come from anybody. */
  private fromFile = false;
  /** How many meetings are written down for somebody, with those of whom they were joined with. */
  private readonly logs = new Map<string, number>();

  constructor(
    readonly accountId: string, people: Contact[], records: ContactRecord[], separations: { record_a: string; record_b: string }[], private readonly now = new Date(), logs: Map<string, number> = new Map(),
  ) {
    for (const person of people) this.people.set(person.id, person);
    for (const record of records) { this.records.set(record.id, record); this.assign(record, record.contact_id); }
    for (const { record_a, record_b } of separations) this.link(record_a, record_b);
    for (const [id, count] of logs) { this.count(id, count); this.count(this.people.get(id)?.merged_into ?? '', count); }
  }

  // ── Reading ──

  /** The oldest first, in whatever order the database gave them: which of two names is shown must not depend on it. */
  recordsOf(person: Contact): ContactRecord[] { return [...this.ofPerson.get(person.id) ?? []].sort(byAgeAndSource); }

  ownOf(person: Contact): ContactOwn { return JSON.parse(person.own || '{}'); }

  /** Those who are one with somebody, in the order in which they came. */
  joinedWith(person: Contact): Contact[] { return joinedInto(person).flatMap(id => this.people.get(id) ?? []); }

  isOn(card: Contact, id: string): boolean { return id === card.id || (!!id && this.people.get(id)?.merged_into === card.id); }

  /** Whose an entry is: of several people on a card the one it came with. */
  homeOf(record: ContactRecord): string { const card = this.people.get(record.contact_id); return card && this.isOn(card, record.home_id) ? record.home_id : record.contact_id; }

  /**
   * Who on a card says what. What AWB wrote at Google into the entry of another one is the word of whom it is about, and nobody's
   * here when that one is not on the card any more.
   */
  sayersOf(person: Contact): Map<string, string[]> {
    const sayers = new Map<string, string[]>();
    for (const record of this.recordsOf(person)) {
      const written = writtenFor(record), home = this.homeOf(record);
      for (const key of keysSaid([record])) {
        const who = written[key]?.home ?? home;
        if (this.isOn(person, who) && !listIn(sayers, key).includes(who)) listIn(sayers, key).push(who);
      }
    }
    return sayers;
  }

  /** What AWB wrote into the entries of a card about somebody who is not on it, and nobody here says (`Card.strange`). */
  private strangeOn(person: Contact, called = ''): Map<string, string> {
    const records = this.recordsOf(person), strange = new Map(records.flatMap(record => Object.entries(writtenFor(record)).filter(([, { home }]) => !this.isOn(person, home)).map(([key, { was = '' }]) => [key, was] as const)));
    if (strange.size) for (const key of [valueKey.name(called), ...this.sayersOf(person).keys()]) strange.delete(key);
    return strange;
  }

  /** Whose name it is: of whom the owner or an entry says it. */
  private namesakes(person: Contact, name: string): string[] {
    const key = valueKey.name(name);
    return [...new Set([...this.sayersOf(person).get(key) ?? [], ...[person, ...this.joinedWith(person)].filter(one => valueKey.name(this.ownOf(one).name ?? '') === key).map(one => one.id)])];
  }

  /** What a card is called, and what is taken away on it. */
  cardOf(person: Contact): Card {
    const { hidden = [], joined, ...own } = this.ownOf(person), chosen = joined?.name || own.name, strange = this.strangeOn(person, chosen);
    const called = chosen || [...strange].find(([key, was]) => was && key.startsWith('name:'))?.[1];
    if (!joined) return { name: called, hidden: [...new Set([...hidden, ...strange.keys()])], strange };
    const of = new Map([person, ...this.joinedWith(person)].map(one => [one.id, this.ownOf(one)]));
    const gone = new Set([...of.values()].flatMap(own => own.hidden ?? []));
    // What was taken away from one of them and not from another who has it is what they have.
    if (gone.size) for (const [key, homes] of this.sayersOf(person)) if (homes.some(home => !of.get(home)?.hidden?.includes(key))) gone.delete(key);
    return { name: called, hidden: [...new Set([...gone, ...joined.left?.flatMap(({ keys }) => keys) ?? [], ...strange.keys()])], of, namesakes: called ? this.namesakes(person, called) : [], strange };
  }

  viewOf(person: Contact): ContactView {
    let view = this.views.get(person.id);
    if (!view) {
      view = this.stale.has(person) ? this.compute(person) : JSON.parse(person.view) as ContactView;
      this.views.set(person.id, view);
    }
    return view;
  }

  /** Numbers and mail addresses that belong to this person alone. */
  personalKeys(view: ContactView): string[] {
    return [...view.phones.filter(phone => isPersonalPhone(phoneKey(phone.value), phone.type)).map(phone => phone.key),
      ...view.emails.filter(mail => !SHARED_MAIL.test(mail.value.toLowerCase())).map(mail => mail.key)];
  }

  isApart(a: Contact, b: Contact): boolean {
    const others = new Set(this.recordsOf(b).map(record => record.id));
    return this.recordsOf(a).some(record => [...this.apart.get(record.id) ?? []].some(id => others.has(id)));
  }

  active(): Contact[] { return [...this.people.values()].filter(person => person.state === 'active'); }

  // ── Changing ──

  touch(person: Contact): void {
    this.views.delete(person.id);
    this.stale.add(person);
    this.changes.people.add(person);
  }

  newPerson(): Contact {
    const person = {
      id: randomUUID(), account_id: this.accountId, state: 'active', merged_into: '', name: '', company: '', title: '', phone: '', email: '', sources: '', photo_id: null,
      group_key: '', sort_key: '', company_key: '', search_text: '', view: '{}', own: '{}', memo: '', tags: '[]', favorite: false, own_photo_id: null,
      notice: '', trashed_at: null, trash_reason: '', google: '{}', next_on: '', next_reason: '', next_repeat: '', next_from: '', birthday_seen: '', revision: 1, created_at: this.now, updated_at: this.now,
    } as Contact;
    this.people.set(person.id, person);
    this.touch(person);
    return person;
  }

  /** Records without a person yet: their hash tells later whether the source changed them. */
  newRecord(source: ContactSource, connectionId: string, data: PersonData, externalId = ''): ContactRecord {
    const id = randomUUID();
    const record = {
      id, account_id: this.accountId, connection_id: connectionId, external_id: externalId || id, source, contact_id: '', home_id: '', data: '{}', hash: '',
      photo_id: null, photo_src: '', front_id: null, back_id: null, written_at: '', written_mark: '', written_for: '{}', missing_at: null, dropped: false, kept: false, created_at: this.now, updated_at: this.now,
    } as ContactRecord;
    this.records.set(id, record);
    this.write(record, data);
    return record;
  }

  write(record: ContactRecord, data: PersonData): void {
    record.data = JSON.stringify(data);
    record.hash = digest(record.source + record.data);
    if (record.written_for !== '{}') { const said = keysSaid([record]); record.written_for = JSON.stringify(Object.fromEntries(Object.entries(writtenFor(record)).filter(([key]) => said.has(key)))); }
    this.changes.records.add(record);
    const person = this.people.get(record.contact_id);
    if (person) this.touch(person);
  }

  /** The source calls an entry something else from now on. */
  rename(record: ContactRecord, externalId: string): void {
    this.changes.renamed.add({ connection_id: record.connection_id, from: record.external_id, to: externalId });
    record.external_id = externalId;
    this.changes.records.add(record);
  }

  /** What the owner decides about somebody, also as one of several on a card. */
  decide(person: Contact, own: ContactOwn): void {
    person.own = JSON.stringify(own);
    for (const one of [person, this.people.get(person.merged_into)]) if (one) this.touch(one);
  }

  /** Values that sources have of somebody and that are not theirs, or that the owner took away. */
  hide(person: Contact, keys: string[]): void {
    const own = this.ownOf(person), more = keys.filter(key => !own.hidden?.includes(key));
    if (more.length) this.decide(person, { ...own, hidden: [...own.hidden ?? [], ...more] });
  }

  /** They have these values after all. */
  unhide(person: Contact, keys: ReadonlySet<string>): void {
    const own = this.ownOf(person), without = (from: string[]) => from.filter(key => !keys.has(key));
    if (own.hidden?.some(key => keys.has(key))) this.decide(person, { ...own, hidden: without(own.hidden) });
    const card = this.people.get(person.merged_into) ?? person, { joined, ...rest } = this.ownOf(card);
    if (joined?.left?.some(part => part.keys.some(key => keys.has(key)))) this.decide(card, { ...rest, joined: { ...joined, left: joined.left.map(part => ({ ...part, keys: without(part.keys) })).filter(part => part.keys.length) } });
  }

  /** What is taken away on a card is taken away from everybody on it. */
  takeAway(card: Contact, keys: string[]): void { for (const one of [card, ...this.joinedWith(card)]) this.hide(one, keys); }

  /** What somebody is called from now on, and with them the card they are on. */
  call(card: Contact, id: string, name: string | undefined): void {
    const one = this.people.get(id)!;
    this.decide(one, { ...this.ownOf(one), name });
    const { joined, ...own } = this.ownOf(card);
    if (joined) this.decide(card, { ...own, joined: { ...joined, name } });
  }

  /** Whether AWB writes about somebody at a Google account: decided for all on a card, or only for the one (`about`) whose entry it is about. */
  choose(card: Contact, connection: string, what: GoogleChoice | '', about = ''): void {
    this.renew(card);
    const { joined, ...own } = this.ownOf(card), others = this.joinedWith(card);
    for (const one of others) if (!about || about === one.id) setAtGoogle(one, connection, what);
    if (!about || about === card.id) setAtGoogle(joined?.base ?? card, connection, what);
    if (joined) Object.assign(card, { own: JSON.stringify({ ...own, joined }), google: [joined.base, ...others].map(one => one.google).reduce(joinChoices) });
    for (const one of [card, ...others]) this.changes.people.add(one);
  }

  attach(record: ContactRecord, person: Contact): void {
    const before = this.people.get(record.contact_id);
    record.home_id ||= person.id;
    this.assign(record, person.id);
    if (this.fromFile && this.ofPerson.get(person.id)!.size > MAX_ENTRIES) throw new HttpException('contact_file_unreadable', 400);
    this.changes.records.add(record);
    if (before && before !== person) this.touch(before);
    this.touch(person);
  }

  /** Who has the same name and the same mobile number or mail as a new record; the one it goes to comes first. */
  fits(record: ContactRecord): Contact[] {
    const same = this.sameAs(buildView([{ source: record.source, data: JSON.parse(record.data) as PersonData }]));
    // Deleting somebody is a decision like any other: another source does not undo it. Of two people who were told apart and both
    // fit, the second entry of a source is the one it has not named yet.
    const active = same.filter(item => item.state === 'active');
    const first = active.find(item => !this.recordsOf(item).some(other => other !== record && other.connection_id === record.connection_id)) ?? active[0];
    return first ? [first, ...same.filter(item => item !== first)] : same;
  }

  /** Who a new record belongs to: `known`, also as one of several on a card, the person it fits, or somebody new. */
  place(record: ContactRecord, known = ''): { person: Contact; found: boolean } {
    const person = this.people.get(this.people.get(known)?.merged_into || known) ?? this.fits(record)[0];
    if (person) record.home_id ||= this.people.has(known) ? known : this.homeFor(person, record);
    this.attach(record, person ?? this.newPerson());
    if (person?.state === 'trash' && person.trash_reason === 'source') this.revive(person);
    return { person: this.people.get(record.contact_id)!, found: !!person };
  }

  /** Of people who are one by now, whom a new entry is about: the one with its name and number, or else the one whose card it is. */
  homeFor(person: Contact, record: ContactRecord): string {
    const others = this.joinedWith(person);
    if (!others.length) return person.id;
    const all = this.recordsOf(person), sayers = this.sayersOf(person), keys = [...keysSaid(all)];
    const said = (records: ContactRecord[], hidden: string[] = []) => this.pairsOf(buildView(records.map(({ source, data }) => ({ source, data: JSON.parse(data) as PersonData })), { hidden }));
    const pairs = new Set(said([record]));
    return [person, ...others].find(({ id }) => said(all.filter(other => this.homeOf(other) === id), keys.filter(key => !sayers.get(key)?.includes(id))).some(pair => pairs.has(pair)))?.id ?? person.id;
  }

  /** Brings everybody up to date, and joins who became the same person by it. */
  settle(join = true): string[][] {
    const joined: string[][] = [];
    const open = [...this.stale];
    while (open.length) {
      const person = open.pop()!;
      if (!this.people.has(person.id)) { this.stale.delete(person); continue; }
      this.refresh(person);
      if (!join || person.state !== 'active') continue;
      const twin = this.sameAs(this.viewOf(person)).find(other => other !== person && other.state === 'active' && !this.isApart(person, other));
      if (!twin) continue;
      const [kept, dropped] = this.first(person, twin);
      joined.push([dropped, ...this.joinedWith(dropped)].map(one => one.id));
      this.join(kept, dropped);
      open.push(dropped, kept);
    }
    return joined;
  }

  /** Who stays when two people are joined: the one with more written in AWB, then the older one. */
  first(a: Contact, b: Contact): [Contact, Contact] {
    const weight = (person: Contact) => Number(this.hasNotes(person));
    return weight(a) - weight(b) > 0 || (weight(a) === weight(b) && byAge(a, b) < 0) ? [a, b] : [b, a];
  }

  hasNotes(person: Contact): boolean {
    return !!(person.memo.trim() || parseTags(person.tags).length || person.favorite || person.own_photo_id || person.next_on || this.logs.get(person.id) || this.recordsOf(person).some(record => record.source === 'manual'));
  }

  /**
   * Two people are one from now on, called `name`. Whoever was one with `dropped` comes along, one after the other: each of them
   * keeps what is theirs.
   */
  join(kept: Contact, dropped: Contact, name = ''): void {
    for (const one of [kept, dropped]) this.renew(one);
    const [own, left = []] = [this.ownOf(kept), this.ownOf(dropped).joined?.left];
    const called = name || this.cardOf(kept).name || this.cardOf(dropped).name;
    const { people, ...joined }: Joined = own.joined ?? { people: [], base: aloneOf(kept) };
    const coming = [dropped, ...this.joinedWith(dropped)];
    for (const one of coming.slice(1)) this.leave(dropped, one);
    for (const one of coming) {
      const tags = parseTags(kept.tags), memo = one.memo.trim();
      // One person has one day to get in touch: of two the sooner one.
      const sooner = !!one.next_on && (!kept.next_on || one.next_on < kept.next_on);
      if (sooner) joined.day = one.id;
      Object.assign(kept, {
        memo: hasPart(kept.memo, memo) ? kept.memo : [kept.memo.trim(), memo].filter(Boolean).join('\n\n'), tags: JSON.stringify([...tags, ...parseTags(one.tags).filter(tag => !hasTag(tags, tag))].slice(0, MAX_TAGS)),
        favorite: !!(kept.favorite || one.favorite), own_photo_id: kept.own_photo_id ?? one.own_photo_id, notice: '', google: joinChoices(kept.google, one.google),
        ...(sooner ? nextOf(one) : {}), birthday_seen: kept.birthday_seen > one.birthday_seen ? kept.birthday_seen : one.birthday_seen,
      });
      this.count(kept.id, this.logs.get(one.id) ?? 0);
      for (const record of this.recordsOf(one)) this.attach(record, kept);
      Object.assign(one, { state: 'merged', merged_into: kept.id });
      this.touch(one);
    }
    const out = [...joined.left ?? [], ...left];
    this.decide(kept, { ...own, joined: { ...joined, people: [...people, ...coming.map(one => one.id)], ...(called ? { name: called } : {}), ...(out.length ? { left: out } : {}) } });
  }

  /** Values that are not shown as long as all of these people are on the card. */
  leaveOut(person: Contact, keys: string[], of: string[]): void {
    const { joined, ...own } = this.ownOf(person);
    if (joined) this.decide(person, { ...own, joined: { ...joined, left: [...joined.left ?? [], { keys, of }] } });
  }

  /** Takes somebody out of a card of several people. They are who they were, with what was decided about them since; the others keep what is theirs. */
  private leave(person: Contact, one: Contact): void {
    const { joined, ...own } = this.ownOf(person);
    if (!joined) return;
    const stay = this.joinedWith(person).filter(other => other !== one), theirs = aloneOf(one);
    const rest = [{ id: person.id, ...joined.base }, ...stay.map(other => ({ id: other.id, ...aloneOf(other) }))];
    const records = this.recordsOf(person).filter(record => this.homeOf(record) === one.id);
    // A name goes with whose name it is.
    const { name = '', day } = joined, namesakes = name ? this.namesakes(person, name) : [];
    const called = namesakes.length === 1 && namesakes[0] === one.id ? '' : name;
    // And so does the day, wherever it has moved since.
    const next = day === one.id ? rest.filter(other => other.next.next_on).sort((a, b) => a.next.next_on.localeCompare(b.next.next_on))[0] : undefined;
    if (day === one.id) { Object.assign(one, nextOf(person)); Object.assign(person, next?.next ?? { next_on: '', next_reason: '', next_repeat: '', next_from: '' }); }
    const holder = day === one.id ? next?.id : day, left = joined.left?.filter(({ of }) => !of.includes(one.id)) ?? [];
    Object.assign(person, {
      memo: withoutPart(person.memo, theirs.memo, rest.map(other => other.memo)),
      tags: JSON.stringify(parseTags(person.tags).filter(tag => !hasTag(theirs.tags, tag) || rest.some(other => hasTag(other.tags, tag)))),
      favorite: !!person.favorite && (!theirs.favorite || rest.some(other => other.favorite)),
      own_photo_id: theirs.photo && person.own_photo_id === theirs.photo ? rest.find(other => other.photo)?.photo ?? null : person.own_photo_id,
      google: rest.map(other => other.google).reduce(joinChoices),
    });
    this.count(person.id, -(this.logs.get(one.id) ?? 0));
    Object.assign(one, { state: 'active', merged_into: '' });
    for (const record of records) this.attach(record, one);
    this.touch(one);
    this.decide(person, !stay.length ? own : { ...own, joined: {
      people: stay.map(other => other.id), base: joined.base, ...(called ? { name: called } : {}), ...(holder && holder !== person.id ? { day: holder } : {}), ...(left.length ? { left } : {}),
    } });
  }

  /**
   * Takes records out of a person again: these, or all of somebody who was joined into them (`ids` names either). Whose records these
   * all are returns as they were, or a new person begins. What was typed here about one of them goes where their other entries go.
   */
  split(person: Contact, ids: string[]): Contact {
    this.renew(person);
    const all = this.recordsOf(person), homes = new Map(all.map(record => [record, this.homeOf(record)]));
    const ticked = (record: ContactRecord) => ids.includes(record.id) || ids.includes(homes.get(record)!);
    const goes = (record: ContactRecord) => {
      const others = isTyped(record) ? all.filter(other => homes.get(other) === homes.get(record) && !isTyped(other)) : [];
      return others.length && (others.every(ticked) || !others.some(ticked)) ? ticked(others[0]) : ticked(record);
    };
    const sides = (moves: (record: ContactRecord) => boolean) => [all.filter(moves), all.filter(record => !moves(record))];
    let [moving, staying] = sides(goes);
    if (!moving.length || !staying.length) [moving, staying] = sides(ticked);
    if (!moving.length || !staying.length) throw new HttpException('contact_split', 400);
    const has = (records: ContactRecord[], id: string) => records.some(record => homes.get(record) === id);
    // The same parting either way; the person's own records stay with its page, memo and tags.
    if (has(moving, person.id) && !has(staying, person.id)) [moving, staying] = [staying, moving];
    const leaving = this.joinedWith(person).filter(one => has(moving, one.id) && !has(staying, one.id)), gone = leaving.map(one => one.id);
    const { name = '' } = this.cardOf(person), { joined } = this.ownOf(person);
    const theirs = name && this.namesakes(person, name).some(id => gone.includes(id)) ? name : '';
    for (const one of leaving) this.leave(person, one);
    // Of several who leave together, the others are joined into the first again.
    const other = leaving.length ? leaving.reduce((a, b) => this.first(a, b)[0]) : this.newPerson();
    if (!leaving.length) Object.assign(other, { own: JSON.stringify({ hidden: this.ownOf(person).hidden }), google: leftOut(person) });
    for (const record of moving) if (record.contact_id === person.id) { record.home_id = other.id; this.attach(record, other); }
    for (const one of leaving) if (one !== other) this.join(other, one, theirs);
    for (const { keys, of } of joined?.left ?? []) if (of.every(id => gone.includes(id))) this.leaveOut(other, keys, of);
    // A name that was typed here goes with the entry it was typed into.
    const { name: typed, ...own } = this.ownOf(person), says = (record: ContactRecord) => (JSON.parse(record.data) as PersonData).name === typed;
    if (typed && moving.some(says) && !staying.some(says)) { this.decide(person, own); this.decide(other, { name: typed, ...this.ownOf(other) }); }
    // What they say is not what AWB wrote for both of them.
    for (const record of all) if (record.written_mark) { record.written_mark = ''; this.changes.records.add(record); }
    for (const one of [person, other]) this.changes.parted.add(one);
    for (const a of moving) for (const b of staying) this.separate(a.id, b.id);
    return other;
  }

  /** People who were joined by the first version: there the card had everything, and `absorbed` says what each of them had added. */
  private renew(person: Contact): void {
    if (!this.ownOf(person).absorbed) return;
    const { name, hidden = [] } = this.ownOf(person), others = this.joinedWith(person), all = [person, ...others], sayers = this.sayersOf(person);
    const absorbed = new Map(all.map(one => [one.id, this.ownOf(one).absorbed ?? {}]));
    /** Who was joined into somebody, without those who came along with another one. */
    const partsOf = ({ id }: Contact) => Object.entries(absorbed.get(id)!).flatMap(([other, part]) => Object.keys(absorbed.get(id)!).some(between => absorbed.get(between)?.[other]) ? [] : others.filter(one => one.id === other).map(one => ({ one, part })));
    const before = (one: Contact): Alone => {
      const had = aloneOf(one), parts = partsOf(one), longest = parts.map(({ part }) => part.memo ?? '').sort((a, b) => b.length - a.length);
      return {
        ...had, memo: longest.reduce((memo, part) => withoutPart(memo, part), had.memo), tags: had.tags.filter(tag => !parts.some(({ part }) => part.tags?.includes(tag))), favorite: had.favorite && !parts.some(({ part }) => part.favorite),
        photo: parts.some(({ one }) => one.own_photo_id === had.photo) ? null : had.photo, next: parts.find(({ part }) => part.next)?.part.next ?? had.next,
      };
    };
    const dayOf = (one: Contact): string => { const last = partsOf(one).reverse().find(({ part }) => part.next); return last ? dayOf(last.one) : one.id; };
    const left = all.flatMap(one => partsOf(one).map(({ one: other, part }) => ({ keys: part.hidden?.filter(key => hidden.includes(key)) ?? [], of: [one.id, other.id] }))).filter(({ keys }) => keys.length);
    const stay = (keys: string[] = []) => keys.filter(key => !left.some(part => part.keys.includes(key)));
    /** The name that two of them had together is not that of the one. */
    const theirs = (one: Contact, name = '') => sayers.get(valueKey.name(name))?.includes(one.id) ? { name } : {};
    const [alone, day] = [new Map(all.map(one => [one, before(one)])), dayOf(person)];
    for (const one of others) {
      const { absorbed: parts, ...own } = this.ownOf(one), { memo, tags, favorite, photo, next } = alone.get(one)!;
      if (parts) Object.assign(one, { memo, tags: JSON.stringify(tags), favorite, own_photo_id: photo, ...next, own: JSON.stringify({ hidden: stay(own.hidden), ...theirs(one, own.name) }) });
      one.google = joinChoices(one.google, person.google);
      this.hide(one, stay(hidden).filter(key => sayers.get(key)?.includes(one.id)));
      this.changes.people.add(one);
    }
    this.decide(person, {
      hidden: stay(hidden), ...theirs(person, name),
      ...(others.length ? { joined: { people: others.map(one => one.id), base: alone.get(person)!, left, ...(name ? { name } : {}), ...(day !== person.id ? { day } : {}) } } : {}),
    });
  }

  separate(a: string, b: string): void {
    const key = pair(a, b).join('|');
    if (this.apart.get(a)?.has(b)) return;
    this.link(a, b);
    this.changes.apart.add(key);
    this.changes.together.delete(key);
  }

  separatePeople(a: Contact, b: Contact): void {
    for (const one of this.recordsOf(a)) for (const other of this.recordsOf(b)) this.separate(one.id, other.id);
  }

  /** The owner joins people who were apart. */
  allowTogether(a: Contact, b: Contact): void {
    for (const one of this.recordsOf(a)) for (const other of this.recordsOf(b)) {
      if (!this.apart.get(one.id)?.delete(other.id)) continue;
      this.apart.get(other.id)?.delete(one.id);
      const key = pair(one.id, other.id).join('|');
      this.changes.apart.delete(key);
      this.changes.together.add(key);
    }
  }

  // ── Trash ──

  trash(person: Contact, reason: 'owner' | 'source'): void {
    Object.assign(person, { state: 'trash', trashed_at: this.now.toISOString(), trash_reason: reason, notice: '' });
    this.changes.people.add(person);
  }

  revive(person: Contact): void {
    Object.assign(person, { state: 'active', trashed_at: null, trash_reason: '', notice: '' });
    this.touch(person);
  }

  /** The source no longer has somebody, but the owner keeps them: from now on they are an entry of AWB. */
  keep(person: Contact): void {
    for (const record of this.recordsOf(person)) if (record.missing_at) {
      Object.assign(record, { connection_id: 'manual', external_id: record.id, source: 'manual', missing_at: null, kept: true });
      this.changes.records.add(record);
    }
    this.revive(person);
  }

  /** Deletes for good. A source that still has the person keeps an empty record, or the next import would bring them back. */
  purge(person: Contact): void {
    for (const record of this.recordsOf(person)) {
      if (this.isLive(record)) {
        Object.assign(record, { data: '{}', hash: '', contact_id: '', home_id: '', photo_id: null, photo_src: '', written_for: '{}', dropped: true });
        this.assign(record, '');
        this.changes.records.add(record);
      } else this.drop(record);
    }
    for (const other of this.people.values()) if (other === person || other.merged_into === person.id) this.forget(other);
  }

  /** Somebody deleted here for good is typed in again, and the source still has them: its entry is theirs once more. */
  again(record: ContactRecord, { source, data }: Incoming, among: ReadonlySet<string>): boolean {
    const person = this.sameAs(buildView([{ source, data }])).find(item => item.state === 'active' && among.has(item.id));
    if (!person) return false;
    Object.assign(record, { source, dropped: false });
    this.write(record, data);
    record.home_id = this.homeFor(person, record);
    this.attach(record, person);
    return true;
  }

  /** An entry goes, its person stays: whom the owner called different people stay that by the entries that are left. */
  remove(record: ContactRecord): void {
    const person = this.people.get(record.contact_id);
    const left = person ? this.recordsOf(person).filter(other => other !== record) : [];
    for (const id of this.apart.get(record.id) ?? []) if (!this.changes.removedRecords.has(id)) for (const other of left) this.separate(other.id, id);
    this.drop(record);
  }

  private drop(record: ContactRecord): void {
    this.assign(record, '');
    this.records.delete(record.id);
    this.changes.records.delete(record);
    this.changes.removedRecords.add(record.id);
  }

  forget(person: Contact): void {
    this.people.delete(person.id);
    this.stale.delete(person);
    this.changes.people.delete(person);
    this.changes.removedPeople.add(person.id);
  }

  // ── Importing ──

  apply(incoming: Incoming[], options: ApplyOptions, undo?: ImportUndo): ApplyCounts {
    const counts: ApplyCounts = { added: 0, joined: 0, changed: 0, same: 0, trashed: 0, removed: 0, kept: 0 };
    this.fromFile = options.mode === 'add';
    const known = new Map([...this.records.values()].filter(record => record.connection_id === options.connection_id).map(record => [record.external_id, record]));
    const seen = new Set<ContactRecord>();
    const unknown: Incoming[] = [];
    const count = (outcome: ApplyOutcome, item: Incoming, person: Contact) => { counts[outcome]++; options.each?.(item, outcome, person); };
    const renamed = (record: ContactRecord, externalId: string) => {
      known.delete(record.external_id);
      this.rename(record, externalId);
      known.set(externalId, record);
    };
    const update = (record: ContactRecord, item: Incoming) => {
      seen.add(record);
      const person = this.people.get(record.contact_id);
      if (record.dropped || !person) return;
      if (record.missing_at) {
        record.missing_at = null;
        this.changes.records.add(record);
        if (person.state === 'active' || person.trash_reason === 'source') this.revive(person);
      }
      const data = options.union ? unite(JSON.parse(record.data), item.data) : item.data;
      const before = { hash: record.hash, data: record.data, photo_id: record.photo_id, photo_src: record.photo_src };
      const photo = !!item.photo && item.photo.src !== record.photo_src && !(options.union && record.photo_id);
      record.source = item.source;
      if (digest(item.source + JSON.stringify(data)) === record.hash && !photo) {
        count(person.state === 'trash' ? 'trashed' : 'same', item, person);
        return;
      }
      if (photo) Object.assign(record, { photo_id: item.photo!.id, photo_src: item.photo!.src });
      this.write(record, data);
      if (record.data !== before.data) options.changed?.(person, JSON.parse(before.data), data, record, item);
      undo?.changed.push({ id: record.id, hash: record.hash, data: before.data, before: before.hash, photo_id: before.photo_id, photo_src: before.photo_src });
      count(person.state === 'trash' ? 'trashed' : 'changed', item, person);
    };

    for (const item of new Map(incoming.map(item => [item.external_id, item])).values()) {
      const record = known.get(item.external_id) ?? item.previous_ids?.map(id => known.get(id)).find(Boolean);
      if (!record || seen.has(record)) { if (!record) unknown.push(item); continue; }
      if (record.external_id !== item.external_id) renamed(record, item.external_id);
      update(record, item);
    }
    // A source may give somebody a new id, and a file has none: then name and number tell who it was. Not among `changes`, where
    // everybody who is not mentioned is still there.
    const left = new Map<string, ContactRecord[]>();
    if (options.mode !== 'changes') for (const record of known.values()) if (!seen.has(record) && !record.dropped) for (const trace of tracesOf(JSON.parse(record.data))) listIn(left, trace).push(record);
    const strangers = unknown.map(item => ({ item, traces: tracesOf(item.data) }));
    const called = new Map<string, Incoming[]>();
    let made = 0;
    for (const { item, traces } of strangers) for (const trace of traces) listIn(called, trace).push(item);
    for (const { item, traces } of strangers) {
      const record = traces.flatMap(trace => {
        const found = left.get(trace) ?? [];
        return trace.includes(NAME_ONLY) && (options.union || found.length > 1 || called.get(trace)!.length > 1) ? [] : found;
      }).find(other => !seen.has(other));
      if (record) {
        renamed(record, item.external_id);
        update(record, item);
        continue;
      }
      const created = this.newRecord(item.source, options.connection_id, item.data, item.external_id);
      // The first of a list counts as the newest: of two business cards of one person it tells the job.
      created.created_at = new Date(+this.now - made++);
      if (item.photo) Object.assign(created, { photo_id: item.photo.id, photo_src: item.photo.src });
      const { person, found } = this.place(created, item.contact_id);
      known.set(item.external_id, created);
      seen.add(created);
      undo?.created.push(created.id);
      if (found && person.state === 'active' && !item.contact_id) options.added?.(person, created);
      if (!found) {
        undo?.people.push(person.id);
        const { memo = '', tags = [], favorite = false, next, logs = [] } = item.own ?? {};
        Object.assign(person, { memo, tags: JSON.stringify(tags), favorite, ...(next ? { next_on: next.on, next_reason: next.reason, next_repeat: next.repeat, next_from: next.from } : {}) });
        for (const log of logs) this.changes.logs.add({ ...log, contact_id: person.id });
        this.count(person.id, logs.length);
        if (undo && item.own) (undo.own ??= {})[person.id] = this.notesOf(person);
      }
      count(!found ? 'added' : person.state === 'trash' ? 'trashed' : 'joined', item, person);
      // The next record of the same source can be the same person.
      this.addToIndex(person);
    }

    const gone = options.mode === 'full' ? [...known.values()].filter(record => !seen.has(record)) : (options.deleted ?? []).map(id => known.get(id)).filter((record): record is ContactRecord => !!record && !seen.has(record));
    const leaving = new Set(gone);
    for (const record of gone) {
      if (record.dropped) this.remove(record);
      else if (!record.missing_at) { options.gone?.(this.people.get(record.contact_id)!, record); counts[this.lose(record, leaving)]++; }
    }
    for (const [dropped, ...with_them] of this.settle()) undo?.joined.push(with_them.length ? [dropped, ...with_them] : dropped);
    return counts;
  }

  /** The source no longer has this person. Entries that go together do not stand in for each other: all of what they said is kept. */
  private lose(record: ContactRecord, leaving: Set<ContactRecord>): 'removed' | 'kept' | 'changed' | 'same' {
    const person = this.people.get(record.contact_id)!;
    if (this.recordsOf(person).some(other => !leaving.has(other) && other.source !== 'manual' && !other.missing_at)) {
      this.remove(record);
      this.touch(person);
      return 'changed';
    }
    record.missing_at = this.now.toISOString();
    this.changes.records.add(record);
    if (person.state !== 'active') return 'same';
    if (!this.hasNotes(person)) { this.trash(person, 'source'); return 'removed'; }
    const told = person.notice === 'gone';
    person.notice = 'gone';
    this.touch(person);
    return told ? 'same' : 'kept';
  }

  /** Takes an import back: what it joined, changed and added. Somebody with a memo or tag since then stays; answers how many did. */
  undo(undo: ImportUndo): { removed: number; kept: number } {
    for (const joined of [...undo.joined].reverse()) {
      const ids = [joined].flat(), person = this.people.get(ids[0]);
      const kept = person?.state === 'merged' ? this.people.get(person.merged_into) : undefined;
      const theirs = kept ? this.recordsOf(kept).filter(record => ids.includes(this.homeOf(record))) : [];
      if (!kept || !theirs.length || theirs.length === this.recordsOf(kept).length) continue;
      // Nobody decided that these two are different people.
      this.allowTogether(kept, this.split(kept, ids));
    }
    for (const { id, hash, data, before, photo_id, photo_src } of undo.changed) {
      const record = this.records.get(id);
      if (!record || record.hash !== hash) continue;
      Object.assign(record, { data, hash: before, photo_id, photo_src });
      this.changes.records.add(record);
      const person = this.people.get(record.contact_id);
      if (person) this.touch(person);
    }
    let [removed, kept] = [0, 0];
    const created = new Set(undo.created);
    const affected = new Set(undo.created.flatMap(id => this.people.get(this.records.get(id)?.contact_id ?? '') ?? []));
    for (const person of affected) {
      const records = this.recordsOf(person);
      const others = records.filter(record => !created.has(record.id));
      // Only what the import brought, and perhaps what the owner has written to it since.
      const alone = others.every(record => record.source === 'manual') && (!others.length || undo.people.includes(person.id));
      const untouched = !others.length && !person.own_photo_id && undo.own?.[person.id] === this.notesOf(person);
      if (alone && this.hasNotes(person) && !untouched) { kept++; continue; }
      for (const record of records) if (created.has(record.id)) this.remove(record);
      if (!alone) { this.touch(person); continue; }
      for (const other of this.people.values()) if (other === person || other.merged_into === person.id) this.forget(other);
      removed++;
    }
    this.settle(false);
    return { removed, kept };
  }

  // ── Inside ──

  private count(id: string, more: number): void { if (id && more) this.logs.set(id, (this.logs.get(id) ?? 0) + more); }

  /** What the owner has of a person besides the sources, to see later whether they have changed it. */
  private notesOf(person: Contact): string {
    const more = person.next_on || this.logs.get(person.id) ? [nextOf(person), this.logs.get(person.id) ?? 0] : [];
    return digest(JSON.stringify([person.memo, parseTags(person.tags), !!person.favorite, ...more]));
  }

  /** The record belongs to something that will be asked again. */
  private isLive(record: ContactRecord): boolean { return !record.missing_at && !/^(?:manual$|card$|file:)/.test(record.connection_id); }

  private assign(record: ContactRecord, personId: string): void {
    this.ofPerson.get(record.contact_id)?.delete(record);
    record.contact_id = personId;
    if (!personId) return;
    const records = this.ofPerson.get(personId) ?? new Set();
    records.add(record);
    this.ofPerson.set(personId, records);
  }

  private link(a: string, b: string): void {
    for (const [one, other] of [[a, b], [b, a]]) this.apart.set(one, (this.apart.get(one) ?? new Set()).add(other));
  }

  private compute(person: Contact): ContactView {
    const records = this.recordsOf(person);
    const present = records.filter(record => !record.missing_at);
    const used = present.some(record => record.source !== 'manual') ? present : records;
    return buildView(used.map(record => ({ source: record.source, data: JSON.parse(record.data), kept: record.kept })), this.cardOf(person));
  }

  /** Computes the columns of a changed person. */
  private refresh(person: Contact): void {
    this.stale.add(person);
    const view = this.viewOf(person);
    const records = this.recordsOf(person);
    const sources = SOURCES.filter(source => records.some(record => record.source === source));
    const photo = SOURCES.flatMap(source => records.filter(record => record.source === source && record.photo_id)).map(record => record.photo_id)[0] ?? null;
    Object.assign(person, { ...listColumns(view), view: JSON.stringify(view), sources: sources.join(','), photo_id: person.own_photo_id ?? photo });
    this.stale.delete(person);
    if (this.index) this.addToIndex(person);
  }

  private sameAs(view: ContactView): Contact[] {
    if (!this.index) {
      this.index = new Map();
      for (const person of this.people.values()) if (person.state !== 'merged') this.addToIndex(person);
    }
    const pairs = new Set(this.pairsOf(view));
    const ids = new Set([...pairs].flatMap(key => [...this.index!.get(key) ?? []]));
    // The index only grows; whether it still holds is looked up again.
    return [...ids].map(id => this.people.get(id)!).filter(person => person && person.state !== 'merged' && this.pairsOf(this.viewOf(person)).some(key => pairs.has(key))).sort(byAge);
  }

  private addToIndex(person: Contact): void {
    if (!this.index) return;
    for (const key of this.pairsOf(this.viewOf(person))) this.index.set(key, (this.index.get(key) ?? new Set()).add(person.id));
  }

  /** Somebody without a name goes by what is shown instead: a nickname 엄마 and a company with the same number are two. */
  private pairsOf(view: ContactView): string[] {
    const names = new Set((view.names.length ? view.names.map(item => item.value) : [view.nicknames[0]?.value || view.jobs[0]?.company || '']).map(nameKey));
    return this.personalKeys(view).flatMap(key => [...names].map(name => `${name}\n${key}`));
  }
}

const listIn = <T>(lists: Map<string, T[]>, key: string): T[] => { let list = lists.get(key); if (!list) lists.set(key, list = []); return list; };

/** When to get in touch again, as the columns of a person hold it. */
const nextOf = ({ next_on, next_reason, next_repeat, next_from }: Contact): NextColumns => ({ next_on, next_reason, next_repeat, next_from });
const aloneOf = (person: Contact): Alone => ({ memo: person.memo, tags: parseTags(person.tags), favorite: !!person.favorite, photo: person.own_photo_id, next: nextOf(person), google: person.google });

const hasTag = (tags: string[], tag: string): boolean => tags.some(other => other.toLowerCase() === tag.toLowerCase());
const paragraphs = (memo: string): string[] => memo.split(/\n\s*\n/).map(text => text.trim()).filter(Boolean);
/** Where one memo stands within another, from the end. */
const placesOf = (memo: string, part: string): number[] => { const [all, some] = [memo, part].map(paragraphs); return some.length ? all.map((_, at) => at).filter(at => some.every((text, n) => all[at + n] === text)).reverse() : []; };
const hasPart = (memo: string, part: string): boolean => !part.trim() || placesOf(memo, part).length > 0;
/** A memo without a part of it, as far as everything of the others that is in it stays whole. */
const withoutPart = (memo: string, part: string, others: string[] = []): string => {
  const whole = others.filter(other => hasPart(memo, other)), count = paragraphs(part).length;
  return placesOf(memo, part).map(at => paragraphs(memo).filter((_, n) => n < at || n >= at + count).join('\n\n')).find(left => whole.every(other => hasPart(left, other))) ?? memo;
};

/** The numbers and mail addresses of an entry that are one person's alone. */
const ownKeys = (data: PersonData): string[] => [...(data.phones ?? []).filter(phone => isPersonalPhone(phoneKey(phone.value), phone.type)).map(phone => phoneKey(phone.value)),
  ...(data.emails ?? []).map(mail => mail.value.toLowerCase()).filter(mail => !SHARED_MAIL.test(mail))];
const calledKey = (data: PersonData): string => nameKey(data.name || data.nickname || data.jobs?.[0]?.company || '');

/** Between name and company: a trace without any number. */
const NAME_ONLY = '\n\n';
/**
 * What an entry without a lasting id is known by the next time: its name with a number or mail address of its own. The number of a
 * company tells it only from others who have none of their own either, for two people of one name can work there. The name
 * alone counts within one address book, and where nobody else is called that.
 */
function tracesOf(data: PersonData): string[] {
  const own = ownKeys(data);
  const keys = own.length ? own : [...(data.phones ?? []).map(phone => phoneKey(phone.value)), ...(data.emails ?? []).map(mail => mail.value.toLowerCase())];
  return keys.length ? keys.map(key => `${calledKey(data)}\n${key}`) : [`${calledKey(data)}${NAME_ONLY}${companyKey(data.jobs?.[0]?.company ?? '')}`];
}

/** Two entries with one id can be about one person: they have a name, or a number or mail address of their own, in common. */
export function akin(a: PersonData, b: PersonData): boolean {
  const keys = ownKeys(b);
  return (!!calledKey(a) && calledKey(a) === calledKey(b)) || ownKeys(a).some(key => keys.includes(key));
}

/** Both notes, unless one says what the other does. */
const bothNotes = (a = '', b = ''): string => a.includes(b) ? a : b.includes(a) ? b : `${a}\n\n${b}`;

/** What is already known, and what is new. */
export function unite(known: PersonData, added: PersonData): PersonData {
  const list = <T>(a: T[] | undefined, b: T[] | undefined, keyOf: (item: T) => string): T[] | undefined => {
    const all = new Map([...a ?? [], ...b ?? []].reverse().map(item => [keyOf(item), item]));
    return all.size ? [...all.values()].reverse() : undefined;
  };
  const result: PersonData = {
    ...known, ...Object.fromEntries(Object.entries(added).filter(([, value]) => typeof value === 'string')),
    phones: list(known.phones, added.phones, item => phoneKey(item.value)), emails: list(known.emails, added.emails, item => item.value.toLowerCase()),
    jobs: list(known.jobs, added.jobs, item => JSON.stringify(item)), addresses: list(known.addresses, added.addresses, item => item.value),
    urls: list(known.urls, added.urls, item => item.value), extras: list(known.extras, added.extras, item => `${item.label}\n${item.value}`),
    groups: list(known.groups, added.groups, item => item), note: bothNotes(known.note, added.note),
  };
  return cleanPerson(result);
}
