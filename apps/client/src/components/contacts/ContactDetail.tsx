import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { ApiError } from '../../api';
import { useConfirm } from '../../contexts/ConfirmContext';
import { useToast } from '../../contexts/ToastContext';
import { t } from '../../i18n/core';
import { copyPlainText } from '../../utils/clipboard';
import { Button } from '../common/Button';
import { TagEditor } from '../common/Tags';
import SessionHeaderMenu from '../sessions/SessionHeaderMenu';
import { CallSheet, type PhoneLine } from './ContactCall';
import { CardLine, CardSheet } from './ContactCard';
import { contactProblem, contactsApi, type Contact, type ContactChanges, type ContactSource } from './contactsApi';
import { dayText, dueText } from './contactDays';
import { ContactHistory, DueAnswers } from './ContactHistory';
import { Avatar, Icon, SourceBadges } from './contactParts';
import { birthdayText, callLink, extraName, jobLine, mailLink, mainNumbers, phoneTypeName, placeTypeName, sourceList, spokenPhones, textLink, webLink } from './contactText';

const COPIED_MS = 1500;

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    if (!(await copyPlainText(text))) return;
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), COPIED_MS);
  };
  return <button type="button" className="contact-tool contact-copy" data-done={copied || undefined} aria-label={copied ? t('Copied') : t('Copy {what}', { what: label })} title={t('Copy')} onClick={() => void copy()}><Icon name={copied ? 'check' : 'copy'} size={17} /></button>;
}

/** Mail and web addresses break at their own joints, not in the middle of a word. */
const jointed = (text: string) => text.match(/@?[^@./?&=_-]*[./?&=_-]*/g)!.filter(Boolean).map((part, at) => <React.Fragment key={at}>{at > 0 && <wbr />}{part}</React.Fragment>);

interface Line { key: string; label: string; text: string; more?: string; href?: string; outside?: boolean; copy?: boolean; sources: ContactSource[] }

/** Everything known of a person, line by line. */
function linesOf({ view, birthday_on }: Contact): Line[] {
  const own = (label: string | undefined, name: string) => label || name;
  return [
    ...view.phones.map(({ key, value, type, label, sources }) => ({ key, label: own(label, phoneTypeName(type)), text: value, href: /fax/.test(type) ? undefined : callLink(value), copy: true, sources })),
    ...view.emails.map(({ key, value, type, label, sources }) => ({ key, label: own(label, placeTypeName('email', type)), text: value, href: mailLink(value), copy: true, sources })),
    ...view.jobs.map(job => ({ key: job.key, label: t('Company'), text: jobLine(job), sources: job.sources })),
    ...view.addresses.map(({ key, value, type, label, sources }) => ({ key, label: own(label, placeTypeName('address', type)), text: value, copy: true, sources })),
    ...view.urls.map(({ key, value, label, sources }) => ({ key, label: own(label, placeTypeName('url', 'other')), text: value, href: webLink(value) ?? undefined, outside: true, sources })),
    // By the moon it is another day every year.
    ...view.birthday ? [{ key: view.birthday.key, label: t('Birthday'), text: birthdayText(view.birthday.value), more: view.birthday.value.startsWith('lunar') && birthday_on ? t('Next on {day}', { day: dayText(birthday_on, { weekday: true }) }) : undefined, sources: view.birthday.sources }] : [],
    ...view.nicknames.map(({ key, value, sources }) => ({ key, label: t('Nickname'), text: value, sources })),
    // Another writing of the name stays visible: it is how this person is called somewhere.
    ...view.names.filter(({ value }) => value !== view.name).map(({ key, value, sources }) => ({ key, label: t('Also named'), text: value, sources })),
    ...view.extras.map(({ key, label, value, sources }) => ({ key, label: extraName(label), text: /^(?:\d{4}|-)-\d\d-\d\d$/.test(value) ? birthdayText(value) : value, sources })),
    ...view.groups.length ? [{ key: 'groups', label: t('Group'), text: view.groups.map(group => group.value).join(', '), sources: [...new Set(view.groups.flatMap(group => group.sources))] }] : [],
  ];
}

/** The owner's own words about a person, written in place. What is half written when another person is opened is saved as well. */
function Memo({ person, onPerson }: { person: Contact; onPerson: (person: Contact) => void }) {
  const { showToast } = useToast();
  const [text, setText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  /** The person as writing began, so that a memo written elsewhere meanwhile is not replaced without a word. */
  const before = useRef(person);
  const draft = useRef<string | null>(null);
  const write = (words: string | null) => { draft.current = words; setText(words); };
  const begin = () => { before.current = person; setProblem(''); write(person.memo); };
  const send = useCallback(async (words: string): Promise<Contact> => {
    const { id, memo, revision } = before.current;
    try { return await contactsApi.update(id, { memo: words, revision }); } catch (error) {
      if ((error as ApiError).code !== 'contact_changed') throw error;
      // Something else of this person was changed. Only another memo is a reason to ask.
      const now = before.current = await contactsApi.get(id);
      if (now.memo !== memo) throw error;
      return contactsApi.update(id, { memo: words, revision: now.revision });
    }
  }, []);
  async function save() {
    setBusy(true);
    setProblem('');
    try {
      const now = await send(text!.trim());
      write(null);
      onPerson(now);
    } catch (error) {
      setProblem((error as ApiError).code === 'contact_changed' ? t('This memo was changed meanwhile. Save again to replace it.') : contactProblem(error));
    } finally { setBusy(false); }
  }
  useEffect(() => () => {
    const words = draft.current?.trim();
    if (words !== undefined && words !== before.current.memo) send(words).catch(error => showToast(contactProblem(error), 'error'));
  }, [send, showToast]);
  const notes = person.view.notes;
  return <section className="contact-card" aria-label={t('Memo')}>
    <div className="contact-card-top"><h3>{t('Memo')}</h3>{text === null && person.state === 'active' && <button type="button" className="contact-link" onClick={begin}>{t('Write a memo')}</button>}</div>
    {text !== null ? <div className="contact-memo-edit">
      <textarea autoFocus rows={5} value={text} maxLength={20_000} aria-label={t('Memo')} onChange={event => write(event.target.value)} onFocus={event => event.target.setSelectionRange(text.length, text.length)} />
      {problem && <p className="contact-problem" role="alert">{problem}</p>}
      <div className="contact-buttons"><Button variant="secondary" onClick={() => write(null)}>{t('Cancel')}</Button><Button loading={busy} onClick={() => void save()}>{t('Save')}</Button></div>
    </div> : person.memo ? <p className="contact-memo">{person.memo}</p> : !notes.length && <p className="contact-memo contact-quiet">{t('Nothing written yet.')}</p>}
    {notes.map(note => <div key={note.key} className="contact-memo contact-note"><p>{note.value}</p><SourceBadges sources={note.sources} /></div>)}
  </section>;
}

/** One person: to call, to read and to keep in order. */
export function ContactDetail({ person, line, onPerson, onBack, onEdit, onMerge, onSplit, onMoved }: {
  person: Contact;
  /** AWB's own phone line, when the owner may use it. */
  line: PhoneLine | null;
  /** The person after a change made here. */
  onPerson: (person: Contact) => void;
  onBack: () => void;
  onEdit: () => void;
  onMerge: () => void;
  onSplit: () => void;
  /** Went to the trash, or came back from it. */
  onMoved: (to: 'trash' | 'active' | 'gone') => void;
}) {
  const { showToast } = useToast();
  const confirm = useConfirm();
  const { view, state } = person;
  const failed = (error: unknown) => showToast(contactProblem(error), 'error');
  const save = async (changes: ContactChanges) => onPerson(await contactsApi.update(person.id, changes));
  const trash = () => contactsApi.trash(person.id).then(() => onMoved('trash'), failed);
  const restore = () => contactsApi.restore(person.id).then(now => { onPerson(now); onMoved('active'); }, failed);
  async function purge() {
    if (!(await confirm({ title: t('Delete {name} for good?', { name: person.name }), message: t('This cannot be undone.'), confirmLabel: t('Delete') }))) return;
    contactsApi.purge(person.id).then(() => onMoved('gone'), failed);
  }

  /** The window over the card: the AI's call, or the business card with this id. */
  const [sheet, setSheet] = useState('');
  const main = mainNumbers(person);
  const inTrash = state === 'trash';
  const cards = person.records.filter(record => record.card.length), card = cards.find(({ id }) => id === sheet);
  const mayCall = !inTrash && !!line && spokenPhones(person).length > 0;
  // A call that was made there is part of the history.
  const closeCall = () => { setSheet(''); contactsApi.get(person.id).then(onPerson, () => { /* The card stays as it was. */ }); };
  const star = !inTrash && <button type="button" className="contact-tool contact-star" aria-pressed={person.favorite} aria-label={t('Favorite')} title={t('Favorite')}
    onClick={() => void save({ favorite: !person.favorite }).catch(failed)}><Icon name="star" filled={person.favorite} /></button>;
  const menu = !inTrash && <SessionHeaderMenu label={t('More about {name}', { name: person.name })} icon="⋯">{close => {
    const item = (label: string, work: () => void, tone?: string) => <button type="button" className="contact-menu-item" data-tone={tone} onClick={() => { close(); work(); }}>{label}</button>;
    return <div className="contact-menu">
      {item(t('Edit'), onEdit)}
      {mayCall && !line.connected && item(t('AI calls for you'), () => setSheet('call'))}
      {item(t('Merge with somebody else'), onMerge)}
      {person.records.length > 1 && item(t('Split'), onSplit)}
      {item(t('Move to the trash'), () => void trash(), 'danger')}
    </div>;
  }}</SessionHeaderMenu>;
  const lines = linesOf(person);
  // AWB's own entry is what was edited here, not another place.
  const came = person.records.filter(record => record.source !== 'manual');
  const places = new Set(came.map(record => record.source)).size;
  const merged = [t('{n} entries merged into one.', { n: came.length }), t('Merged from two places.'), t('Merged from three places.'), t('Merged from four places.')][places - 1];

  return <article className="contact-detail" aria-label={person.name}>
    <div className="contact-bar">
      <button type="button" className="contact-tool" aria-label={t('Back')} onClick={onBack}><Icon name="back" size={24} /></button>
      <span />
      {star}{menu}
    </div>
    <div className="contact-detail-body">
      {inTrash && <div className="contact-callout" role="note">
        <p>{person.trash_reason === 'owner' ? t('In the trash. Deleted for good after 30 days.') : t('Gone from where it came from, so it is in the trash. Deleted for good after 30 days.')}</p>
        <div className="contact-buttons"><Button variant="secondary" onClick={() => void restore()}>{t('Put back')}</Button><Button variant="danger" onClick={() => void purge()}>{t('Delete for good')}</Button></div>
      </div>}
      {person.notice === 'gone' && !inTrash && <div className="contact-callout" role="note">
        <p>{t('{source} no longer has this person. Your memo and tags are still here.', { source: sourceList(person.records.filter(record => record.missing)) })}</p>
        <div className="contact-buttons"><Button variant="secondary" onClick={() => void trash()}>{t('Delete')}</Button><Button onClick={() => void contactsApi.keep(person.id).then(onPerson, failed)}>{t('Keep')}</Button></div>
      </div>}
      {!inTrash && person.due.map(item => <div key={item.what} className="contact-callout contact-due" role="note"><p>{dueText(item)}</p><DueAnswers id={person.id} name={person.name} item={item} onDone={onPerson} /></div>)}
      <div className="contact-head">
        <Avatar person={person} />
        <div className="contact-title">
          <h2><span>{person.name}</span>{star}</h2>
          {view.jobs[0] && <p>{jobLine(view.jobs[0])}</p>}
        </div>
        {!inTrash && <div className="contact-tags"><TagEditor kind="contact" tags={person.tags} onSave={tags => save({ tags })} /></div>}
        {!inTrash && <div className="contact-head-tools"><Button variant="secondary" onClick={onEdit}>{t('Edit')}</Button>{menu}</div>}
      </div>
      {(main.call || main.text || main.mail) && <div className="contact-actions">
        {main.call && <a href={callLink(main.call)} data-main><Icon name="call" />{t('Call')}</a>}
        {main.text && <a href={textLink(main.text)}><Icon name="text" />{t('Text message')}</a>}
        {main.mail && <a href={mailLink(main.mail)}><Icon name="mail" />{t('Mail')}</a>}
        {mayCall && line.connected && <button type="button" aria-label={t('AI calls for you')} onClick={() => setSheet('call')}><Icon name="spark" /><span>{t('AI calls for you')}</span><span>{t('AI call')}</span></button>}
      </div>}
      {lines.length + cards.length > 0 && <section className="contact-card" aria-label={t('Numbers and addresses')}>
        {lines.map(({ key, label, text, more, href, outside, copy, sources }) => <div key={key} className="contact-line">
          <span className="contact-label">{label}</span>
          <div className="contact-known">
            <span className="contact-value" data-copy={copy}>{href ? <a href={href} {...outside ? { target: '_blank', rel: 'noopener noreferrer' } : {}}>{jointed(text)}</a> : <span>{text}</span>}{copy && <CopyButton text={text} label={label} />}{more && <small>{more}</small>}</span>
            <SourceBadges sources={sources} />
          </div>
        </div>)}
        {cards.map(record => <CardLine key={record.id} record={record} onOpen={() => setSheet(record.id)} />)}
      </section>}
      <Memo person={person} onPerson={onPerson} />
      <ContactHistory person={person} onPerson={onPerson} />
      {came.length > 1 && !inTrash && <p className="contact-foot">{merged} <button type="button" className="contact-link" onClick={onSplit}>{t('Split again')}</button></p>}
    </div>
    {sheet === 'call' && mayCall && <CallSheet person={person} line={line} onClose={closeCall} />}
    {card && <CardSheet person={person} record={card} onPerson={onPerson} onClose={() => setSheet('')} />}
  </article>;
}
