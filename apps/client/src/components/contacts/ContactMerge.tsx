import React, { useCallback, useEffect, useId, useLayoutEffect, useState } from 'react';
import { useToast } from '../../contexts/ToastContext';
import { t } from '../../i18n/core';
import { Button } from '../common/Button';
import { contactProblem, contactsApi, type Contact, type ContactRow, type ContactSource, type SamePair } from './contactsApi';
import { Avatar, ContactSheet, Icon, SourceBadges } from './contactParts';
import { birthdayText, jobLine, sourceName } from './contactText';

const UNDO_MS = 15_000;
const SEARCH_AFTER_MS = 150;

const sourcesOf = (person: Contact): ContactSource[] => [...new Set(person.records.map(record => record.source))];
interface Choice { key: string; text: string; sources: ContactSource[] }

/** The values of both, each once. */
function choicesOf([a, b]: [Contact, Contact]): { title: string; choices: Choice[] }[] {
  const join = <T extends { key: string; sources: ContactSource[] }>(pick: (person: Contact) => T[], text: (item: T) => string): Choice[] => {
    const all = new Map<string, Choice>();
    for (const item of [...pick(a), ...pick(b)]) {
      const known = all.get(item.key);
      // Of one company, the side that knows the department and title says more.
      all.set(item.key, known ? { ...known, text: text(item).length > known.text.length ? text(item) : known.text, sources: [...new Set([...known.sources, ...item.sources])] } : { key: item.key, text: text(item), sources: item.sources });
    }
    return [...all.values()];
  };
  return [
    { title: t('Phone number'), choices: join(({ view }) => view.phones, item => item.value) },
    { title: t('Company'), choices: join(({ view }) => view.jobs, item => jobLine(item)) },
    { title: t('Mail address'), choices: join(({ view }) => view.emails, item => item.value) },
    { title: t('Address'), choices: join(({ view }) => view.addresses, item => item.value) },
    { title: t('Birthday'), choices: join(({ view }) => view.birthday ? [view.birthday] : [], item => birthdayText(item.value)) },
  ].filter(part => part.choices.length);
}

/** Two people side by side and what one card of them would say. */
function Joined({ people, name, onName, left, onLeft }: { people: [Contact, Contact]; name: string; onName: (name: string) => void; left: ReadonlySet<string>; onLeft: (key: string) => void }) {
  const group = useId();
  const names = [...new Set(people.map(person => person.name))];
  return <>
    <div className="contact-pair">{people.map(person => <div key={person.id} className="contact-pair-one">
      <SourceBadges sources={sourcesOf(person)} />
      <Avatar person={person} />
      <strong>{person.name}</strong>
      <span>{jobLine(person) || t('No company')}</span>
    </div>)}</div>
    <section className="contact-card" aria-label={t('After merging')}>
      <div className="contact-card-top"><h3>{t('After merging')}</h3></div>
      <fieldset className="contact-choices"><legend>{t('Full name')}</legend>
        {names.map(text => <label key={text}><input type="radio" name={group} checked={name === text} onChange={() => onName(text)} /><span>{text}</span></label>)}
      </fieldset>
      {choicesOf(people).map(({ title, choices }) => <fieldset key={title} className="contact-choices"><legend>{title}</legend>
        {choices.map(({ key, text, sources }) => <label key={key}><input type="checkbox" checked={!left.has(key)} onChange={() => onLeft(key)} /><span>{text}</span><SourceBadges sources={sources} /></label>)}
      </fieldset>)}
    </section>
  </>;
}

/** What was chosen for a pair, and both answers. `onDone` gets who they are now, or null when they are different people. */
function usePair(people: [Contact, Contact] | null, onDone: (person: Contact | null) => void) {
  const { showToast } = useToast();
  const [name, setName] = useState('');
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState<'' | 'join' | 'part'>('');
  const pair = people?.map(person => person.id).join(' ');
  useLayoutEffect(() => { setName(people?.[0].name ?? ''); setLeft(new Set()); }, [pair]);
  const work = async (what: 'join' | 'part', run: () => Promise<Contact | null>) => {
    setBusy(what);
    try { onDone(await run()); } catch (error) { showToast(contactProblem(error), 'error'); } finally { setBusy(''); }
  };
  return {
    busy,
    join: () => work('join', async () => {
      const { person, joined } = await contactsApi.merge(people!.map(one => one.id), name, [...left]);
      const undo = () => void contactsApi.split(person.id, { people: joined }).then(() => showToast(t('Split into two contacts again.'), 'success'), error => showToast(contactProblem(error), 'error'));
      showToast(t('{name} is one contact now. Tap here to undo.', { name: person.name }), 'success', { durationMs: UNDO_MS, onClick: undo });
      return person;
    }),
    part: () => work('part', async () => { await contactsApi.separate([people![0].id, people![1].id]); return null; }),
    view: people && <Joined people={people} name={name} onName={setName} left={left} onLeft={key => setLeft(left => { const next = new Set(left); if (!next.delete(key)) next.add(key); return next; })} />,
  };
}

/** "Is this the same person?", one pair after the other. */
export function ContactCheck({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) {
  const [found, setFound] = useState<{ total: number; pairs: SamePair[] } | null>(null);
  const [problem, setProblem] = useState('');
  const [answered, setAnswered] = useState(0);
  /** Pairs put off. They stay in front, so the next question is behind them. */
  const [later, setLater] = useState(0);
  const read = useCallback((offset: number) => { setProblem(''); return contactsApi.suggestions(offset).then(setFound, error => setProblem(contactProblem(error))); }, []);
  useEffect(() => { void read(0); }, [read]);

  const current = found?.pairs[0]?.people ?? null;
  const pair = usePair(current, () => { setAnswered(answered + 1); void read(later); onChanged(); });
  const skip = () => { setLater(later + 1); void read(later + 1); };
  const at = answered + later + 1, all = answered + (found?.total ?? 0);
  return <ContactSheet title={t('Is this the same person?')} onClose={onClose}
    note={current && <span className="contact-sheet-note">{at} / {Math.max(at, all)}</span>}
    footer={current && <><Button variant="secondary" loading={pair.busy === 'part'} disabled={!!pair.busy} onClick={pair.part}>{t('Different people')}</Button><Button loading={pair.busy === 'join'} disabled={!!pair.busy} onClick={pair.join}>{t('Merge')}</Button></>}>
    {problem && <p className="contact-problem" role="alert">{problem} <button type="button" className="contact-link" onClick={() => void read(later)}>{t('Try again')}</button></p>}
    {!found && !problem && <p className="contact-quiet" role="status">{t('Loading…')}</p>}
    {pair.view}
    {current && <p className="contact-foot">{t('You can split them again later.')} <button type="button" className="contact-link" onClick={skip} disabled={!!pair.busy}>{t('Ask me later')}</button></p>}
    {found && !current && <div className="contact-empty"><Icon name="check" size={34} /><p>{later ? t('That is all for now. {n} are left for later.', { n: later }) : t('Everybody is checked.')}</p><Button onClick={onClose}>{t('Close')}</Button></div>}
  </ContactSheet>;
}

/** Joins a person with somebody the owner picks. */
export function ContactJoin({ person, onClose, onJoined }: { person: Contact; onClose: () => void; onJoined: (person: Contact) => void }) {
  const [typed, setTyped] = useState('');
  const [rows, setRows] = useState<ContactRow[] | null>(null);
  const [other, setOther] = useState<Contact | null>(null);
  const [problem, setProblem] = useState('');
  const pair = usePair(other && [person, other], joined => { if (joined) onJoined(joined); });
  useEffect(() => {
    let old = false;
    const timer = setTimeout(() => void contactsApi.search({ q: typed.trim() || person.name, limit: 30 }).then(({ people }) => { if (!old) setRows(people.filter(row => row.id !== person.id)); }, error => { if (!old) setProblem(contactProblem(error)); }), typed ? SEARCH_AFTER_MS : 0);
    return () => { old = true; clearTimeout(timer); };
  }, [typed, person]);

  return <ContactSheet title={other ? t('Merge these two?') : t('Merge {name} with…', { name: person.name })} onClose={onClose}
    footer={other && <><Button variant="secondary" disabled={!!pair.busy} onClick={() => setOther(null)}>{t('Somebody else')}</Button><Button loading={pair.busy === 'join'} onClick={pair.join}>{t('Merge')}</Button></>}>
    {problem && <p className="contact-problem" role="alert">{problem}</p>}
    {other ? <>{pair.view}<p className="contact-foot">{t('You can split them again later.')}</p></> : <>
      <label className="contact-find"><Icon name="find" size={18} /><input type="search" value={typed} onChange={event => setTyped(event.target.value)} placeholder={t('Name, company, last digits')} aria-label={t('Find somebody')} autoFocus /></label>
      <ul className="contact-rows">{rows?.map(row => <li key={row.id} className="contact-row"><button type="button" onClick={() => void contactsApi.get(row.id).then(setOther, error => setProblem(contactProblem(error)))}>
        <Avatar person={row} /><span className="contact-who"><strong>{row.name}</strong><span>{jobLine(row) || row.phone || row.email}</span></span><SourceBadges sources={row.sources} />
      </button></li>)}</ul>
      {rows?.length === 0 && <p className="contact-quiet">{typed ? t('Nobody matches.') : t('Find the contact to merge with.')}</p>}
    </>}
  </ContactSheet>;
}

/** Takes some of the sources' entries out of a person again. */
export function ContactSplit({ person, onClose, onSplit }: { person: Contact; onClose: () => void; onSplit: (person: Contact, other: Contact) => void }) {
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set(person.records.length === 2 ? [person.records[1].id] : []));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  async function split() {
    setBusy(true);
    setProblem('');
    try { const { person: now, other } = await contactsApi.split(person.id, { records: [...chosen] }); onSplit(now, other); } catch (error) { setProblem(contactProblem(error)); setBusy(false); }
  }
  return <ContactSheet title={t('Split {name}', { name: person.name })} onClose={onClose}
    footer={<><Button variant="secondary" onClick={onClose}>{t('Cancel')}</Button><Button loading={busy} disabled={!chosen.size || chosen.size === person.records.length} onClick={() => void split()}>{t('Split')}</Button></>}>
    <p className="contact-lead">{t('Tick what belongs to somebody else. It becomes a contact of its own.')}</p>
    {problem && <p className="contact-problem" role="alert">{problem}</p>}
    <section className="contact-card contact-choices">{person.records.map(({ id, source, from, name, company, phone, email }) => <label key={id}>
      <input type="checkbox" checked={chosen.has(id)} onChange={() => setChosen(chosen => { const next = new Set(chosen); if (!next.delete(id)) next.add(id); return next; })} />
      <span><strong>{name || person.name}</strong><small>{[company, phone, email].filter(Boolean).join(' · ') || from || sourceName(source)}</small></span>
      <SourceBadges sources={[source]} />
    </label>)}</section>
    <p className="contact-foot">{t('The next import keeps them separate.')}</p>
  </ContactSheet>;
}
