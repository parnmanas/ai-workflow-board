import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApiError } from '../../api';
import { contactProblem, contactsApi, type Contact, type ContactListPage, type ContactListState, type ContactRow } from './contactsApi';

/** People read with each step down the list. */
const STEP = 100;
/** The server gives this many at a time. */
const READ_MAX = 1000;
/** An import says so once, a busy agent more often: the list is read again when it is quiet for a moment. */
const READ_AGAIN_MS = 400;

export interface ListQuery { q: string; state: ContactListState; favorite: boolean; company: string; tag: string }
export const EVERYBODY: ListQuery = { q: '', state: 'active', favorite: false, company: '', tag: '' };

interface List { people: ContactRow[]; total: number; counts: ContactListPage['counts'] | null; ready: boolean; problem: string }

/** The list for a query, as far down as somebody has scrolled. */
export function useContactList(query: ListQuery) {
  const [list, setList] = useState<List>({ people: [], total: 0, counts: null, ready: false, problem: '' });
  const turn = useRef(0), loaded = useRef(0), adding = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const asked = useRef(query);
  asked.current = query;
  loaded.current = list.people.length;

  const load = useCallback(async (rows = Math.max(STEP, loaded.current)) => {
    clearTimeout(timer.current);
    const mine = ++turn.current;
    try {
      const people: ContactRow[] = [];
      let next: number | null = 0, page;
      do {
        page = await contactsApi.search({ ...asked.current, limit: Math.min(rows - people.length, READ_MAX), offset: next });
        people.push(...page.people);
        next = page.next_offset;
      } while (next !== null && people.length < rows);
      if (mine === turn.current) setList({ people, total: page.total, counts: page.counts, ready: true, problem: '' });
    } catch (error) {
      if (mine === turn.current) setList(list => ({ ...list, ready: true, problem: contactProblem(error) }));
    }
  }, []);
  const readAgain = useCallback((after = READ_AGAIN_MS) => { clearTimeout(timer.current); timer.current = setTimeout(() => void load(), after); }, [load]);
  const more = useCallback(async () => {
    if (adding.current) return;
    adding.current = true;
    const mine = turn.current;
    try {
      const page = await contactsApi.search({ ...asked.current, limit: STEP, offset: loaded.current });
      if (mine === turn.current) setList(list => {
        // Somebody new further up moves everybody down by one.
        const known = new Set(list.people.map(({ id }) => id));
        return { people: [...list.people, ...page.people.filter(({ id }) => !known.has(id))], total: page.total, counts: page.counts, ready: true, problem: '' };
      });
    } catch (error) {
      if (mine === turn.current) setList(list => ({ ...list, problem: contactProblem(error) }));
    } finally { adding.current = false; }
  }, []);

  // The old rows stay until the new ones are here; only another kind of list begins empty.
  useEffect(() => { setList(list => ({ ...list, people: [], total: 0, ready: false })); }, [query.state]);
  const { q, state, favorite, company, tag } = query;
  useEffect(() => { void load(STEP); }, [q, state, favorite, company, tag, load]);
  useEffect(() => {
    // A phone that slept has missed what changed meanwhile.
    const onBack = () => { if (document.visibilityState === 'visible') readAgain(); };
    document.addEventListener('visibilitychange', onBack);
    return () => { document.removeEventListener('visibilitychange', onBack); clearTimeout(timer.current); turn.current++; };
  }, [readAgain]);
  return { ...list, load, readAgain, more };
}
export type ContactListData = ReturnType<typeof useContactList>;

const NOBODY: { asked: string; person: Contact | null; problem: string } = { asked: '', person: null, problem: '' };

/** The open person. Asked for somebody who was merged into another, it has that one. */
export function usePerson(id: string) {
  const [found, setFound] = useState(NOBODY);
  const turn = useRef(0);
  const asked = useRef(id);
  asked.current = id;
  const fits = found.asked === id || found.person?.id === id;

  const read = useCallback(async () => {
    const mine = ++turn.current, asks = asked.current;
    if (!asks) return;
    try {
      const person = await contactsApi.get(asks);
      if (mine === turn.current) setFound({ asked: asks, person, problem: '' });
    } catch (error) {
      if (mine !== turn.current) return;
      const gone = (error as ApiError).code === 'contact_not_found';
      setFound(found => ({ asked: asks, person: !gone && (found.asked === asks || found.person?.id === asks) ? found.person : null, problem: contactProblem(error) }));
    }
  }, []);
  // Who was closed is forgotten: opened again, perhaps from the trash, this may be another state of that person.
  useEffect(() => { if (id) void read(); else setFound(NOBODY); }, [id, read]);
  /** A person after a change made here, also when that one has another id now. */
  const put = useCallback((person: Contact) => { turn.current++; setFound({ asked: asked.current || person.id, person, problem: '' }); }, []);
  return { person: fits ? found.person : null, problem: fits ? found.problem : '', read, put };
}
