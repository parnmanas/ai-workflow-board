import type { Contact } from '../../entities/Contact';
import type { ContactBook } from './contact-book';
import { companyKey, isFullName, nameParts } from './contact-names';

/** Why two people may be one: the same number or mail, or the same name. */
export interface Suggestion { a: string; b: string; reason: 'phone' | 'email' | 'name'; score: number }

/** More people than this behind one number or name means a shared number or a common name, and asking about each pair helps nobody. */
const CROWD = 4;
const MAX_PAIRS = 1000;

/**
 * Pairs that only the owner can judge (docs/contacts.md): one mobile number under two names, one name with two numbers, a name
 * with and without a title. What is certain was joined already (ContactBook.settle); whom the owner called different is left out.
 */
export function suggestPairs(book: ContactBook): Suggestion[] {
  interface Traits { person: Contact; keys: Set<string>; lines: Set<string>; mobiles: boolean; companies: Set<string>; bases: Set<string>; words: Set<string> }
  const all: Traits[] = book.active().map(person => {
    const view = book.viewOf(person);
    const names = [...new Set([...view.names.map(item => item.value), view.name])].filter(Boolean).map(nameParts);
    const keys = new Set(book.personalKeys(view));
    return {
      person, keys, lines: new Set(view.phones.map(phone => phone.key).filter(key => !keys.has(key))), mobiles: [...keys].some(key => key.startsWith('phone:')),
      companies: new Set(view.jobs.map(job => companyKey(job.company)).filter(Boolean)),
      bases: new Set(names.map(name => name.base).filter(isFullName)), words: new Set(names.filter(name => name.words.length > 1).flatMap(name => name.words).filter(isFullName)),
    };
  });
  const group = (keysOf: (traits: Traits) => Iterable<string>) => {
    const groups = new Map<string, Traits[]>();
    for (const traits of all) for (const key of keysOf(traits)) { const members = groups.get(key); if (members) members.push(traits); else groups.set(key, [traits]); }
    return groups;
  };
  const found = new Map<string, Suggestion>();
  const shares = (a: Set<string>, b: Set<string>) => [...a].some(item => b.has(item));
  const add = (a: Traits, b: Traits, reason: Suggestion['reason']) => {
    const [first, second] = a.person.id < b.person.id ? [a, b] : [b, a];
    const id = `${first.person.id}|${second.person.id}`;
    if (a === b || found.has(id) || book.isApart(a.person, b.person)) return;
    const named = shares(a.bases, b.bases) || shares(a.bases, b.words) || shares(b.bases, a.words);
    const score = (shares(a.keys, b.keys) ? 4 : a.mobiles && b.mobiles ? -1 : 0) + (named ? 3 : 0) + (shares(a.companies, b.companies) ? 2 : 0)
      + (shares(a.lines, b.lines) ? 1 : 0) + (a.person.sources.split(',').some(source => b.person.sources.includes(source)) ? 0 : 1);
    found.set(id, { a: first.person.id, b: second.person.id, reason, score });
  };
  const pairs = (members: Traits[], reason: Suggestion['reason']) => {
    if (members.length > CROWD) return;
    members.forEach((one, at) => members.slice(at + 1).forEach(other => add(one, other, reason)));
  };
  for (const [key, members] of group(traits => traits.keys)) pairs(members, key.startsWith('email:') ? 'email' : 'phone');
  const named = group(traits => traits.bases);
  for (const members of named.values()) pairs(members, 'name');
  // "가람상사 김철수 과장": the person is one word of it, and the company tells that it is this 김철수.
  for (const traits of all) for (const word of traits.words) for (const other of (named.get(word) ?? []).slice(0, CROWD)) {
    const rest = [...traits.words].filter(item => item !== word);
    if (shares(traits.companies, other.companies) || rest.some(item => other.companies.has(companyKey(item))) || shares(traits.lines, other.lines)) add(traits, other, 'name');
  }
  return [...found.values()].sort((a, b) => b.score - a.score || (a.a + a.b < b.a + b.b ? -1 : 1)).slice(0, MAX_PAIRS);
}
