import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useConfirm } from '../../contexts/ConfirmContext';
import { useToast } from '../../contexts/ToastContext';
import { t } from '../../i18n/core';
import { localDay } from '../../inventory/logic';
import { awaitsResult } from '../../voice/phoneText';
import { companyPath } from '../business/CompanyContext';
import { Button } from '../common/Button';
import { addDays, awayText, dayText, historyText, logKindName, nextMonth, nextText, repeatName } from './contactDays';
import { Icon } from './contactParts';
import { contactProblem, contactsApi, LOG_KINDS, REPEATS, type Contact, type ContactHistory as History, type DueItem, type HistoryItem, type LogKind, type Repeat } from './contactsApi';

/** The last ones are what matters most of the time. */
const FEW = 5, MORE = 50;
const UNDO_MS = 15_000;
/** While a call of the AI goes on. */
const CALL_MS = 10_000;

/** One change at a time; what goes wrong is said where it was made. */
export function useChange() {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const change = async (work: () => Promise<void>) => {
    setBusy(true);
    setProblem('');
    try { await work(); } catch (error) { setProblem(contactProblem(error)); } finally { setBusy(false); }
  };
  return { busy, change, problem: problem ? <p className="contact-problem" role="alert">{problem}</p> : null };
}

/** Tomorrow, next week, in a month: most dates are one of these. */
function NearDays({ chosen, disabled, onChoose }: { chosen?: string; disabled?: boolean; onChoose: (day: string) => void }) {
  const today = localDay();
  const days = { [t('Tomorrow')]: addDays(today, 1), [t('Next week')]: addDays(today, 7), [t('In a month')]: nextMonth(today) };
  return <>{Object.entries(days).map(([name, day]) => <button key={name} type="button" className="contact-chip" aria-pressed={chosen === undefined ? undefined : chosen === day} disabled={disabled} onClick={() => onChoose(day)}>{name}</button>)}</>;
}

interface FormProps { person: Contact; onPerson: (person: Contact) => void; onClose: () => void }

/** A meeting or call to write down, or one that is corrected. */
function LogForm({ person, entry, onPerson, onClose }: FormProps & { entry?: HistoryItem }) {
  const confirm = useConfirm();
  const { busy, change, problem } = useChange();
  const [day, setDay] = useState(entry?.day ?? localDay());
  const [kind, setKind] = useState<LogKind>(entry?.kind ?? 'meet');
  const [note, setNote] = useState(entry?.text ?? '');
  const kinds: readonly LogKind[] = entry?.kind === 'contact' ? [...LOG_KINDS, 'contact'] : LOG_KINDS;
  const save = (event: React.FormEvent) => {
    event.preventDefault();
    void change(async () => {
      const log = { day, kind, note: note.trim() };
      onPerson(entry ? await contactsApi.changeLog(person.id, entry.id, log) : await contactsApi.addLog(person.id, log));
      onClose();
    });
  };
  const remove = async () => {
    if (!(await confirm({ title: t('Delete this entry?'), confirmLabel: t('Delete') }))) return;
    await change(async () => { await contactsApi.removeLog(person.id, entry!.id); onPerson(await contactsApi.get(person.id)); onClose(); });
  };
  return <form className="contact-inline" onSubmit={save}>
    <div className="contact-inline-row">
      <input type="date" required value={day} max={localDay()} aria-label={t('Date')} onChange={event => setDay(event.target.value)} />
      <select value={kind} aria-label={t('How you were in touch')} onChange={event => setKind(event.target.value as LogKind)}>{kinds.map(kind => <option key={kind} value={kind}>{logKindName(kind)}</option>)}</select>
    </div>
    <textarea autoFocus rows={2} value={note} maxLength={500} aria-label={t('What it was about')} placeholder={t('What it was about')} onChange={event => setNote(event.target.value)} />
    {problem}
    <div className="contact-buttons">{entry && <button type="button" className="contact-link contact-remove" disabled={busy} onClick={() => void remove()}>{t('Delete')}</button>}
      <Button type="button" variant="secondary" onClick={onClose}>{t('Cancel')}</Button><Button type="submit" loading={busy}>{t('Save')}</Button></div>
  </form>;
}

/** When to get in touch again, why, and how often. */
function NextForm({ person, onPerson, onClose }: FormProps) {
  const { next } = person, today = localDay();
  const { busy, change, problem } = useChange();
  const [on, setOn] = useState(next && next.on >= today ? next.on : addDays(today, 7));
  const [reason, setReason] = useState(next?.reason ?? '');
  const [repeat, setRepeat] = useState<Repeat>(next?.repeat ?? '');
  const set = (next: { on: string; reason: string; repeat: Repeat } | null) => void change(async () => { onPerson(await contactsApi.setNext(person.id, next)); onClose(); });
  return <form className="contact-inline" onSubmit={event => { event.preventDefault(); set({ on, reason: reason.trim(), repeat }); }}>
    <div className="contact-near"><NearDays chosen={on} onChoose={setOn} /></div>
    <div className="contact-inline-row">
      <input type="date" required value={on} min={today} aria-label={t('Date')} onChange={event => setOn(event.target.value)} />
      <select value={repeat} aria-label={t('How often')} onChange={event => setRepeat(event.target.value as Repeat)}>{REPEATS.map(repeat => <option key={repeat} value={repeat}>{repeatName(repeat)}</option>)}</select>
    </div>
    <input value={reason} maxLength={200} autoComplete="off" aria-label={t('What it is about')} placeholder={t('What it is about')} onChange={event => setReason(event.target.value)} />
    {problem}
    <div className="contact-buttons">{next && <button type="button" className="contact-link contact-remove" disabled={busy} onClick={() => set(null)}>{t('Delete')}</button>}
      <Button type="button" variant="secondary" onClick={onClose}>{t('Cancel')}</Button><Button type="submit" loading={busy}>{t('Save')}</Button></div>
  </form>;
}

/** When the two were in touch, and when the owner wants to be again. */
export function ContactHistory({ person, onPerson }: { person: Contact; onPerson: (person: Contact) => void }) {
  const [found, setFound] = useState<History | null>(null);
  const [problem, setProblem] = useState('');
  const [shown, setShown] = useState(FEW);
  /** What is being written: something new, the next day, or the entry with this id. */
  const [open, setOpen] = useState('');
  const turn = useRef(0);
  const [again, setAgain] = useState(0);
  const { id, next, state } = person;
  // Every change made here or elsewhere brings another `person`.
  useEffect(() => {
    const mine = ++turn.current;
    contactsApi.history(id, shown).then(found => { if (mine === turn.current) { setFound(found); setProblem(''); } }, error => { if (mine === turn.current) setProblem(contactProblem(error)); });
  }, [id, shown, person, again]);
  const calling = found?.items.some(({ call }) => call && awaitsResult(call.status));
  useEffect(() => {
    if (!calling) return;
    const timer = setTimeout(() => setAgain(again => again + 1), CALL_MS);
    return () => clearTimeout(timer);
  }, [calling, found]);

  const close = useCallback(() => setOpen(''), []);
  const form = { person, onPerson, onClose: close };
  const kept = state === 'active';
  const items = found?.items ?? [], left = (found?.total ?? 0) - items.length;
  if (!kept && !items.length) return null;

  const row = (item: HistoryItem) => {
    const { what, about } = historyText(item);
    const words = <><span className="contact-label">{dayText(item.day)}</span><span className="contact-past"><b>{what}</b>{about && ` · ${about}`}</span></>;
    if (item.from === 'mail') return <Link className="contact-line" to={companyPath(`/business/mail?message=${item.id}`, item.company_id ?? undefined)}>{words}</Link>;
    if (item.from !== 'written' || !kept) return <div className="contact-line">{words}</div>;
    return open === item.id ? <LogForm {...form} entry={item} /> : <button type="button" className="contact-line" title={t('Edit')} onClick={() => setOpen(item.id)}>{words}</button>;
  };
  return <section className="contact-card" aria-label={t('Past contact')}>
    <div className="contact-card-top">
      <h3>{t('Past contact')}{found?.last && <small>{awayText(found.last.day)}</small>}</h3>
      {kept && <span className="contact-links">
        {!next && open !== 'next' && <button type="button" className="contact-link" onClick={() => setOpen('next')}>{t('Plan the next time')}</button>}
        {open !== 'new' && <button type="button" className="contact-link" onClick={() => setOpen('new')}>{t('Note a meeting')}</button>}
      </span>}
    </div>
    {open === 'next' && <NextForm {...form} />}
    {next && kept && open !== 'next' && <div className="contact-line contact-next"><span className="contact-label">{t('Next time')}</span><span className="contact-past">{nextText(next)}</span><button type="button" className="contact-link" onClick={() => setOpen('next')}>{t('Change')}</button></div>}
    {open === 'new' && <LogForm {...form} />}
    {problem && <p className="contact-problem" role="alert">{problem}</p>}
    {items.length > 0 && <ul className="contact-pasts">{items.map(item => <li key={`${item.from}${item.id}`}>{row(item)}</li>)}</ul>}
    {found && !items.length && !next && !open && <p className="contact-memo contact-quiet">{t('Nothing yet.')}</p>}
    {left > 0 && <button type="button" className="contact-link contact-pasts-more" onClick={() => setShown(shown + MORE)}>{t('{n} more', { n: left })}</button>}
  </section>;
}

/** Both answers to a day that is waiting: it is done, or it is another day's. `onDone` comes after every change, also when it is taken back. */
export function DueAnswers({ id, name, item, onDone }: { id: string; name: string; item: DueItem; onDone: (person: Contact) => void }) {
  const { showToast } = useToast();
  const { busy, change, problem } = useChange();
  const [later, setLater] = useState(false);
  const [day, setDay] = useState('');
  const birthday = item.what === 'birthday';
  const done = () => change(async () => {
    const { entry, ...person } = await contactsApi.addLog(id, { kind: 'contact', note: birthday ? t('Birthday') : item.reason });
    const undo = async () => { try { await contactsApi.removeLog(id, entry, true); onDone(await contactsApi.get(id)); } catch (error) { showToast(contactProblem(error), 'error'); } };
    showToast(t('{name}: written down as done. Tap here to undo.', { name }), 'success', { durationMs: UNDO_MS, onClick: () => void undo() });
    onDone(person);
  });
  const putOff = (on: string) => change(async () => onDone(await contactsApi.setNext(id, { on })));
  const skip = () => change(async () => { await contactsApi.skipDue([id]); onDone(await contactsApi.get(id)); });
  return <div className="contact-answers">
    {problem}
    {later ? <div className="contact-near">
      <NearDays disabled={busy} onChoose={day => void putOff(day)} />
      <input type="date" value={day} min={addDays(localDay(), 1)} aria-label={t('Another day')} onChange={event => setDay(event.target.value)} />
      {day && <Button size="sm" loading={busy} onClick={() => void putOff(day)}>{t('Save')}</Button>}
      <button type="button" className="contact-tool" aria-label={t('Cancel')} onClick={() => setLater(false)}><Icon name="close" size={18} /></button>
    </div> : <div className="contact-buttons">
      <Button variant="secondary" disabled={busy} onClick={() => birthday ? void skip() : setLater(true)}>{birthday ? t('Skip') : t('Put off')}</Button>
      <Button loading={busy} onClick={() => void done()}>{t('Got in touch')}</Button>
    </div>}
  </div>;
}
