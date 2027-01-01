import type { Contact } from '../../../entities/Contact';

/**
 * Whether AWB writes about somebody at one Google account. `no`: the owner left them out or took back what was written, or Google did
 * not take it. `gone`: they were there and are not any more, so they are not added again. `add`: they are to be added there, though
 * other sources know them as well. `contacts.google` has it by the id of the connection; whoever is not in it is written about.
 */
export type GoogleChoice = 'no' | 'gone' | 'add';
type Choices = Record<string, GoogleChoice | ''>;
type Choosing = Pick<Contact, 'google'>;

const read = (json = ''): Choices => JSON.parse(json || '{}');
const write = (choices: Choices): string => JSON.stringify(Object.fromEntries(Object.entries(choices).filter(([, what]) => what)));
const both = (a: GoogleChoice | '' = '', b: GoogleChoice | '' = ''): GoogleChoice | '' => a === 'no' || b === 'no' ? 'no' : a || b;
const idsOf = (...all: Choices[]): string[] => [...new Set(all.flatMap(choices => Object.keys(choices)))];

export const atGoogle = ({ google }: Choosing, connection: string): GoogleChoice | '' => read(google)[connection] ?? '';
export const setAtGoogle = (person: Choosing, connection: string, what: GoogleChoice | ''): void => { person.google = write({ ...read(person.google), [connection]: what }); };
/** Matches the column of whoever is to be added there. */
export const addedLike = (connection: string): string => `%"${connection}":"add"%`;

/** Of people who are one: whoever was left out somewhere stays so. */
export function joinChoices(a: string, b: string): string {
  const [one, other] = [read(a), read(b)];
  return write(Object.fromEntries(idsOf(one, other).map(id => [id, both(one[id], other[id])])));
}

/** For somebody new who is taken out of a person: left out where that one is. */
export const leftOut = ({ google }: Choosing): string => write(Object.fromEntries(Object.entries(read(google)).filter(([, what]) => what === 'no')));
