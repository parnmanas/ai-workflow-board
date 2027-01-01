import React, { useCallback, useEffect, useId, useState } from 'react';
import { useBoardStreamEvent } from '../../contexts/BoardStreamContext';
import { useConfirm } from '../../contexts/ConfirmContext';
import { t } from '../../i18n/core';
import { Button } from '../common/Button';
import { contactProblem, contactsApi, writeProblem, type ContactSources, type GoogleConnection, type PhoneType, type PlaceType, type WriteChange, type WriteEntry, type WriteHistory, type WritePerson, type WriteReview as Review, type WriteStep, type WriteValue } from './contactsApi';
import { ContactSheet, Icon, SourceBadges, useHelp } from './contactParts';
import { birthdayText, jobLine, phoneTypeName, placeTypeName, timeAgo } from './contactText';

/** What is changed in AWB, at Google as well (docs/contacts.md): the switch, what would change, and what was saved there. */

const PAGE = 50;
/** From so many people on, a name is typed rather than looked for. */
const MANY = 20;
/** While something goes on there; the event about it can get lost. */
const AGAIN_MS = 3_000;

const fieldName = (field: WriteStep['field']): string => {
  switch (field) {
    case 'name': return t('Full name');
    case 'nickname': return t('Nickname');
    case 'phone': return t('Phone number');
    case 'email': return t('Mail address');
    case 'job': return t('Company');
    case 'address': return t('Address');
    case 'url': return t('Website');
    default: return t('Birthday');
  }
};
/** One value of a step. What it is for is said only where that is what changes. */
function valueText({ field, from, to }: WriteStep, { value, label, type, department, title }: WriteValue): string {
  if (field === 'job') return jobLine({ company: value, department, title });
  if (field === 'birthday') return birthdayText(value);
  const kind = label || (field === 'phone' ? phoneTypeName(type as PhoneType) : field === 'email' || field === 'address' ? placeTypeName(field, type as PlaceType) : '');
  return from?.value === to?.value && kind ? `${value} (${kind})` : value;
}

/** What is different afterwards, line by line: what goes is crossed out. */
function Steps({ steps }: { steps: WriteStep[] }) {
  return <span className="contact-steps">{steps.map((step, at) => <span key={at} className="contact-step">
    <span className="contact-step-field">{step.field !== steps[at - 1]?.field && fieldName(step.field)}</span>
    <span>{step.from && <del>{valueText(step, step.from)}</del>}{step.from && step.to && <span aria-hidden="true"> → </span>}{step.to ? <ins>{valueText(step, step.to)}</ins> : <small>{t('is removed')}</small>}</span>
  </span>)}</span>;
}
const Who = ({ person, more = person.company }: { person: WritePerson; more?: string }) => <strong>{person.name}{more && <small>{more}</small>}</strong>;

/** People behind their number. They can be thousands, so they are there only while it is open. */
function Folded({ title, children }: { title: string; children: () => React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return <details className="contact-card contact-columns-card" onToggle={event => setOpen(event.currentTarget.open)}><summary>{title}</summary>{open && children()}</details>;
}

/** Reads again while something goes on there. `failed`: why the last reading did not work. */
function useReading<T>(read: () => Promise<T>, goesOn: (found: T) => boolean) {
  const [found, setFound] = useState<T | null>(null);
  const [failed, setFailed] = useState('');
  const again = useCallback(() => read().then(found => { setFound(found); setFailed(''); }, error => setFailed(contactProblem(error))), [read]);
  useEffect(() => { void again(); }, [again]);
  const waits = !!found && goesOn(found);
  useEffect(() => { if (!waits) return; const timer = setInterval(() => void again(), AGAIN_MS); return () => clearInterval(timer); }, [waits, again]);
  return { found, failed, again };
}

/** Below a Google account: whether changes made here go there too. */
export function WriteSwitch({ item, disabled, onAllow, onStop, onShow }: {
  item: GoogleConnection; disabled: boolean;
  /** Google is asked first: leads to its page. */
  onAllow: () => void;
  onStop: () => void;
  onShow: (what: 'review' | 'history') => void;
}) {
  const id = useId();
  const [asks, setAsks] = useState(false);
  const help = useHelp(t('About saving to Google'), t('What you change or add in AWB is saved in your Google contacts too, except memos and tags. Nobody is deleted or merged there. Before you turn it on you see everything that would change, and for 30 days each change can be taken back.'));
  const { mode, allowed, error, busy, left, written } = item.write;
  const turn = (on: boolean) => { if (!on) onStop(); else if (allowed) onShow('review'); else setAsks(true); };
  const state = busy ? left > 0 ? t('Saving to Google · {n} people left', { n: left }) : t('Saving to Google…') : mode === 'on' && !error ? t('What you change is there within a minute') : '';
  return <div className="contact-write">
    <div className="contact-write-top"><label htmlFor={id}>{t('Save my changes to Google too')}</label>{help.button}
      <input id={id} type="checkbox" role="switch" className="contact-switch" checked={mode === 'on'} disabled={disabled} onChange={event => turn(event.target.checked)} /></div>
    {help.text}
    {asks && <div className="contact-callout"><p>{t('Google asks once more whether AWB may change your contacts. Nothing is saved there then: first you see what would change.')}</p>
      <div className="contact-buttons"><Button variant="secondary" onClick={() => setAsks(false)}>{t('Cancel')}</Button><Button disabled={disabled} onClick={onAllow}>{t('Allow at Google')}</Button></div></div>}
    {mode === 'review' && <div className="contact-callout"><p>{t('Nothing is saved to Google yet.')}</p>
      <div className="contact-buttons"><Button disabled={disabled} onClick={() => onShow('review')}>{t('See what would change')}</Button></div></div>}
    {error && <p className="contact-problem" role="alert">{writeProblem(error)}{(error === 'scope' || error === 'reconnect') && <> <button type="button" className="contact-link" disabled={disabled} onClick={onAllow}>{t('Allow it again')}</button></>}</p>}
    {(state || written > 0) && <div className="contact-write-state"><span role="status">{state}</span>{written > 0 && <button type="button" className="contact-link" onClick={() => onShow('history')}>{t('What was saved')}</button>}</div>}
  </div>;
}

/** People who are only elsewhere: the owner picks who of them goes to Google. */
function Others({ people, isIn, onChoose }: { people: Review['others']; isIn: (person: WritePerson) => boolean; onChoose: (people: WritePerson[], on: boolean) => void }) {
  const [typed, setTyped] = useState('');
  const words = typed.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = words.length ? people.filter(({ name, company }) => words.every(word => `${name} ${company}`.toLowerCase().includes(word))) : people;
  const all = shown.length > 0 && shown.every(isIn);
  return <>
    {people.length > MANY && <label className="contact-find"><Icon name="find" size={18} /><input type="search" value={typed} onChange={event => setTyped(event.target.value)} placeholder={t('Name or company')} aria-label={t('Name or company')} /></label>}
    <div className="contact-pick-all"><span>{shown.length ? t('Tick whom to add to Google.') : t('Nobody matches.')}</span>{shown.length > 0 && <button type="button" className="contact-link" onClick={() => onChoose(shown, !all)}>{all ? t('Untick all') : t('Tick all')}</button>}</div>
    <ul className="contact-picks">{shown.map(person => <li key={person.id}><label className="contact-pick">
      <input type="checkbox" checked={isIn(person)} onChange={event => onChoose([person], event.target.checked)} /><span className="contact-pick-text"><Who person={person} /></span><SourceBadges sources={person.sources} />
    </label></li>)}</ul>
  </>;
}

/** Everything that would change at Google, before anything does. */
export function WriteReview({ item, onClose, onSaved }: { item: GoogleConnection; onClose: () => void; onSaved: (sources: ContactSources) => void }) {
  const read = useCallback(() => contactsApi.reviewWrites(item.id), [item.id]);
  const { found, failed, again } = useReading<Review>(read, found => found.busy);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState('');
  /** Whom the owner has touched: whether they are saved there. The others are as the server proposes. */
  const [chosen, setChosen] = useState<ReadonlyMap<string, boolean>>(new Map());
  useBoardStreamEvent('contact_update', ({ change }: { change: string }) => { if (change === 'connections' && found?.busy) void again(); });

  const ready = found && !found.busy ? found : null;
  const isIn = ({ id }: WritePerson, proposed: boolean) => chosen.get(id) ?? proposed;
  const choose = (people: WritePerson[], on: boolean) => setChosen(chosen => new Map([...chosen, ...people.map(({ id }) => [id, on] as const)]));
  const listed = ready ? [...ready.changes, ...ready.added] : [], picked = ready?.others.filter(person => isIn(person, false)) ?? [];
  const [stay, go] = [false, true].map(on => listed.filter(person => isIn(person, !person.out) === on));
  const count = go.length + picked.length;

  async function save() {
    setSaving(true);
    setProblem('');
    try { onSaved(await contactsApi.writeFrom(item.id, ready!.revision, stay.map(({ id }) => id), [...go.filter(({ out }) => out), ...picked].map(({ id }) => id))); }
    catch (error) { setProblem(contactProblem(error)); await again(); setSaving(false); }
  }

  const part = (title: string, people: WriteChange[]) => people.length > 0 && <section className="contact-card contact-columns-card" aria-label={title}>
    <div className="contact-card-top"><h3>{title}<small>{people.length}</small></h3></div>
    <ul className="contact-picks">{people.map(person => <li key={person.id}><label className="contact-pick">
      <input type="checkbox" checked={isIn(person, !person.out)} onChange={event => choose([person], event.target.checked)} /><span className="contact-pick-text"><Who person={person} /><Steps steps={person.steps} /></span>
    </label></li>)}</ul></section>;
  return <ContactSheet title={t('What would change at Google')} wide onClose={onClose}
    footer={<><Button variant="secondary" onClick={onClose}>{t('Not now')}</Button><Button loading={saving} disabled={!ready || saving} onClick={() => void save()}>{count ? t('Save {n} people to Google', { n: count }) : t('Turn on')}</Button></>}>
    {(problem || failed) && <p className="contact-problem" role="alert">{problem || failed}</p>}
    {!ready ? !failed && <p className="contact-quiet" role="status">{found ? t('Reading what Google has now…') : t('Loading…')}</p> : <>
      <p className="contact-lead">{listed.length ? t('Untick whoever is to stay as they are at Google.') : t('Nothing changes now. From then on, what you change in AWB is saved to Google too.')}</p>
      {ready.undecided > 0 && <p className="contact-callout">{t('{n} new people may be here already, so they are not in this list. They are saved once you have answered “Is this the same person?”.', { n: ready.undecided })}</p>}
      {part(t('People who change'), ready.changes)}
      {part(t('People who are added'), ready.added)}
      {ready.others.length > 0 && <Folded title={t('Others who are not at Google: {n}', { n: ready.others.length })}>{() => <Others people={ready.others} isIn={person => isIn(person, false)} onChoose={choose} />}</Folded>}
    </>}
  </ContactSheet>;
}

/** What AWB saved there in the last thirty days, and the way back. */
export function WriteLog({ item, onClose, onChanged }: { item: GoogleConnection; onClose: () => void; onChanged: (sources: ContactSources) => void }) {
  const confirm = useConfirm();
  const [shown, setShown] = useState(PAGE);
  const read = useCallback(() => contactsApi.writes(item.id, shown), [item.id, shown]);
  const { found, failed, again } = useReading<WriteHistory>(read, found => found.writes.some(write => write.state === 'undo'));
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  useBoardStreamEvent('contact_update', ({ change }: { change: string }) => { if (change === 'connections') void again(); });

  const run = async (work: () => Promise<ContactSources>) => {
    setBusy(true);
    setProblem('');
    try { onChanged(await work()); } catch (error) { setProblem(contactProblem(error)); }
    await again();
    setBusy(false);
  };
  const undo = async (write?: WriteEntry) => {
    if (!(await confirm({
      title: write ? t('Take back this change?') : t('Take back all {n} changes?', { n: found!.undoable }), confirmLabel: t('Take back'), danger: false,
      message: write ? t('What was saved for this person after it goes back too. From then on AWB changes nothing about them at Google.') : t('People whom AWB added stay at Google. From then on AWB changes nothing about the others there.'),
    }))) return;
    await run(() => contactsApi.undoWrites(item.id, write && [write.id]));
  };
  const answer = (write: WriteEntry) => {
    switch (write.state) {
      case 'undo': return <small role="status">{t('Going back…')}</small>;
      case 'undone': return <small>{t('Taken back')}</small>;
      case 'refused': return <small>{t('Google did not take it')}</small>;
      default: return write.kind === 'change' ? <button type="button" className="contact-link" disabled={busy} onClick={() => void undo(write)}>{t('Take back')}</button>
        : <a className="contact-link" href={`https://contacts.google.com/person/${encodeURIComponent(write.google_id)}?authuser=${encodeURIComponent(item.label)}`} target="_blank" rel="noopener noreferrer">{t('Open at Google')}</a>;
    }
  };
  const left = found ? found.total - found.writes.length : 0;
  return <ContactSheet title={t('What AWB saved to Google')} wide onClose={onClose}>
    {(problem || failed) && <p className="contact-problem" role="alert">{problem || failed}</p>}
    {!found ? !failed && <p className="contact-quiet" role="status">{t('Loading…')}</p> : <>
      <div className="contact-log-top"><span>{found.total ? t('Each change can be taken back for 30 days.') : t('Nothing was saved in the last 30 days.')}</span>
        {found.undoable > 1 && <button type="button" className="contact-link" disabled={busy} onClick={() => void undo()}>{t('Take back all')}</button>}</div>
      {found.writes.length > 0 && <section className="contact-card contact-columns-card" aria-label={t('What AWB saved to Google')}><ul className="contact-picks">{found.writes.map(write => <li key={write.id} className="contact-pick" data-over={write.state === 'undone' || write.state === 'refused' || undefined}>
        <span className="contact-pick-text"><Who person={write.person ?? { id: '', name: t('Deleted contact'), company: '', photo: null }} more={[write.kind === 'new' && t('Added there'), timeAgo(write.at)].filter(Boolean).join(' · ')} /><Steps steps={write.steps} /></span>{answer(write)}
      </li>)}</ul>{left > 0 && <button type="button" className="contact-link contact-pasts-more" onClick={() => setShown(shown * 4)}>{t('{n} more', { n: left })}</button>}</section>}
      {found.out.length > 0 && <Folded title={t('Not saved to Google: {n} people', { n: found.out.length })}>{() => <><div className="contact-pick-all"><span>{t('People who were left out or taken back, or who were changed at Google in the meantime.')}</span></div><ul className="contact-picks">{found.out.map(person => <li key={person.id} className="contact-pick">
        <span className="contact-pick-text"><Who person={person} /><Steps steps={person.steps} /></span><button type="button" className="contact-link" disabled={busy} onClick={() => void run(() => contactsApi.writeAgain(item.id, [person.id]))}>{t('Save again')}</button></li>)}</ul></>}</Folded>}
    </>}
  </ContactSheet>;
}
