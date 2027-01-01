import React, { useEffect, useMemo, useRef } from 'react';
import { Link } from 'react-router-dom';
import { t } from '../../i18n/core';
import { Button } from '../common/Button';
import { ErrorState } from '../common/ErrorState';
import type { ContactFilters, ContactRow } from './contactsApi';
import { Avatar, Icon, SourceBadges } from './contactParts';
import { callLink, jobLine } from './contactText';
import { EVERYBODY, type ContactListData, type ListQuery } from './useContacts';

/** Everybody, by name: to find, to filter and to call. */
export function ContactList({ list, query, typed, filters, chosen, same, onTyped, onQuery, onCheck, onEmptyTrash, link }: {
  list: ContactListData;
  query: ListQuery;
  /** What stands in the search field; the query follows a moment later. */
  typed: string;
  filters: ContactFilters;
  /** The open person. */
  chosen: string;
  /** Pairs that may be one person. */
  same: number;
  onTyped: (text: string) => void;
  onQuery: (query: ListQuery) => void;
  onCheck: () => void;
  onEmptyTrash: () => void;
  link: (id: string) => Omit<React.ComponentProps<typeof Link>, 'ref'>;
}) {
  const scroll = useRef<HTMLDivElement>(null), end = useRef<HTMLDivElement>(null), search = useRef<HTMLInputElement>(null);
  const { people, total, counts, ready, problem, more } = list;
  const { q, state, favorite, company, tag } = query;
  const all = !favorite && !company && !tag;
  const filter = (values: Partial<ListQuery>) => onQuery({ ...query, favorite: false, company: '', tag: '', ...values });

  useEffect(() => { scroll.current?.scrollTo?.(0, 0); }, [query]);
  // Who was opened by address or search stands somewhere in the list. Who was opened here is in sight already.
  useEffect(() => {
    const row = scroll.current?.querySelector<HTMLElement>('[data-chosen]');
    if (!row || !scroll.current) return;
    const at = row.getBoundingClientRect(), box = scroll.current.getBoundingClientRect();
    if (at.top < box.top || at.bottom > box.bottom) row.scrollIntoView?.({ block: 'center' });
  }, [chosen, people.length > 0]);
  useEffect(() => {
    if (!end.current || typeof IntersectionObserver === 'undefined') return;
    const watch = new IntersectionObserver(([at]) => { if (at.isIntersecting) void more(); }, { root: scroll.current, rootMargin: '600px' });
    watch.observe(end.current);
    return () => watch.disconnect();
  }, [people.length, total, more]);

  // The best match comes first while searching, so letters say nothing there.
  const lettered = !q && state !== 'trash';
  const groups = useMemo(() => {
    const groups: { letter: string; rows: ContactRow[] }[] = [];
    for (const row of people) {
      const letter = lettered ? row.group : '';
      if (groups.length && groups[groups.length - 1].letter === letter) groups[groups.length - 1].rows.push(row); else groups.push({ letter, rows: [row] });
    }
    return groups;
  }, [people, lettered]);

  const pick = (title: string, value: string, choices: { key: string; name: string; count: number }[], onPick: (key: string) => void) => <span className="contact-chip" data-chosen={!!value || undefined}>
    <span aria-hidden="true">{choices.find(({ key }) => key === value)?.name ?? title}</span><span aria-hidden="true">▾</span>
    <select value={value} aria-label={title} onChange={event => onPick(event.target.value)}><option value="">{t('All')}</option>{choices.map(({ key, name, count }) => <option key={key} value={key}>{name} ({count})</option>)}</select>
  </span>;
  const numbers = /\d{2}/.test(q);
  const row = (person: ContactRow) => <li key={person.id} className="contact-row" data-chosen={person.id === chosen || undefined}>
    <Link {...link(person.id)} aria-current={person.id === chosen || undefined}>
      <Avatar person={person} />
      <span className="contact-who"><strong>{person.name}</strong><span>{(numbers && person.phone) || jobLine(person) || person.phone || person.email}</span></span>
      <SourceBadges sources={person.sources} />
    </Link>
    {person.phone && state !== 'trash' && <a className="contact-call" href={callLink(person.phone)} aria-label={t('Call {name}', { name: person.name })}><Icon name="call" size={22} /></a>}
  </li>;

  return <section className="contact-list" aria-label={t('List')}>
    <label className="contact-find"><Icon name="find" size={18} />
      <input ref={search} type="search" value={typed} onChange={event => onTyped(event.target.value)} placeholder={t('Name, company, last digits')} aria-label={t('Search contacts')} enterKeyHint="search" autoComplete="off"
        onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) scroll.current?.querySelector<HTMLElement>('.contact-row > a')?.click(); }} />
      {typed && <button type="button" className="contact-tool" aria-label={t('Clear the search')} onClick={() => { onTyped(''); search.current?.focus(); }}><Icon name="close" size={17} /></button>}
    </label>
    {state === 'active' ? <div className="contact-chips" role="group" aria-label={t('Filter')}>
      <button type="button" className="contact-chip" aria-pressed={all} onClick={() => filter({})}>{t('All')}</button>
      <button type="button" className="contact-chip" aria-pressed={favorite} onClick={() => filter({ favorite: !favorite })}><span aria-hidden="true">★</span> {t('Favorites')}</button>
      {filters.companies.length > 0 && pick(t('Company'), company, filters.companies, company => filter({ company }))}
      {filters.tags.length > 0 && pick(t('Tags'), tag, filters.tags.map(tag => ({ ...tag, key: tag.name })), tag => filter({ tag }))}
    </div> : <div className="contact-mode">
      <span><strong>{state === 'trash' ? t('Trash') : t('Gone from their source')}</strong><small>{state === 'trash' ? t('Deleted for good after 30 days.') : t('They stay here because you wrote something about them.')}</small></span>
      {state === 'trash' && people.length > 0 && <Button size="sm" variant="danger" onClick={onEmptyTrash}>{t('Empty the trash')}</Button>}
      <button type="button" className="contact-tool" aria-label={t('Back to everybody')} onClick={() => onQuery({ ...EVERYBODY, q })}><Icon name="close" size={18} /></button>
    </div>}
    <div ref={scroll} className="contact-scroll" aria-busy={!ready}>
      {state === 'active' && !q && all && <>
        {same > 0 && <div className="contact-banner" data-tone="ask"><span>{t('These may be the same person · {n}', { n: same })}</span><Button size="sm" variant="secondary" onClick={onCheck}>{t('Have a look')}</Button></div>}
        {!!counts?.gone && <div className="contact-banner"><span>{t('Gone from their source · {n}', { n: counts.gone })}</span><Button size="sm" variant="secondary" onClick={() => onQuery({ ...EVERYBODY, state: 'gone' })}>{t('Show them')}</Button></div>}
      </>}
      {problem && (people.length ? <p className="contact-problem" role="alert">{problem}</p> : <ErrorState message={problem} onRetry={() => void list.load()} />)}
      {!ready && <p className="contact-quiet contact-wait" role="status">{t('Loading…')}</p>}
      {ready && !problem && !people.length && <p className="contact-quiet contact-nobody">{q || !all ? t('Nobody matches.') : state === 'trash' ? t('The trash is empty.') : t('Nobody here.')}</p>}
      {groups.map(({ letter, rows }, at) => letter ? <section key={`${letter}${at}`} aria-label={letter}><h2 className="contact-letter">{letter}</h2><ul className="contact-rows">{rows.map(row)}</ul></section> : <ul key={at} className="contact-rows">{rows.map(row)}</ul>)}
      {people.length < total && <div ref={end} className="contact-end"><Button variant="secondary" onClick={() => void more()}>{t('Show more')}</Button></div>}
    </div>
  </section>;
}
