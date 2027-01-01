import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useBoardStreamEvent } from '../../contexts/BoardStreamContext';
import { useConfirm } from '../../contexts/ConfirmContext';
import { useToast } from '../../contexts/ToastContext';
import { t } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import { Button } from '../common/Button';
import PageHeader from '../PageHeader';
import { usePhoneLine } from './ContactCall';
import { ContactDetail } from './ContactDetail';
import { ContactDue } from './ContactDue';
import { ContactForm } from './ContactForm';
import { ContactList } from './ContactList';
import { ContactCheck, ContactJoin, ContactSplit } from './ContactMerge';
import { HISTORY_MS, Icon } from './contactParts';
import { contactProblem, contactsApi, type Contact, type ContactFilters } from './contactsApi';
import { ContactSources } from './ContactSources';
import { EVERYBODY, useContactList, usePerson, type ListQuery } from './useContacts';
import './contacts.css';

const SEARCH_AFTER_MS = 150;
/** Filters and pairs to ask about are worth a moment's wait: the list comes first. */
const READ_REST_MS = 800;
const UNDO_MS = 15_000;
/** A change made on this page is told to it as well, before the page has shown it. */
const TOLD_MS = 300;

/** `contactList`: the list lies behind this page in the history. `editing`: the open person's form. */
interface PageState { contactList?: boolean; editing?: boolean }
type Sheet = { kind: 'sources'; result: string } | { kind: 'check' | 'due' } | { kind: 'join' | 'split'; person: Contact };

/** Contacts (docs/contacts.md): everybody on the left, one person on the right. On a phone the person lies over the list. */
export default function ContactsPage() {
  useLocale();
  const { contactId = '' } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const { showToast } = useToast();
  const confirm = useConfirm();
  const history = (location.state ?? {}) as PageState;
  const isNew = contactId === 'new';

  const [query, setQuery] = useState<ListQuery>(EVERYBODY);
  const [typed, setTyped] = useState('');
  const [filters, setFilters] = useState<ContactFilters>({ companies: [], tags: [], favorites: 0 });
  const [same, setSame] = useState(0);
  const [due, setDue] = useState(0);
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const list = useContactList(query);
  const open = usePerson(isNew ? '' : contactId);
  const line = usePhoneLine();
  const { person } = open;
  const { readAgain } = list;
  const failed = (error: unknown) => showToast(contactProblem(error), 'error');

  useEffect(() => {
    const q = typed.trim();
    if (q === query.q) return;
    const timer = setTimeout(() => setQuery(query => ({ ...query, q })), SEARCH_AFTER_MS);
    return () => clearTimeout(timer);
  }, [typed, query.q]);
  /** Another list than the one that was searched. */
  const show = (query: ListQuery) => { setQuery(query); setTyped(query.q); };

  const rest = useRef<ReturnType<typeof setTimeout>>();
  const readRest = useCallback((after = READ_REST_MS) => {
    clearTimeout(rest.current);
    rest.current = setTimeout(() => {
      contactsApi.filters().then(filters => {
        setFilters(filters);
        // What nobody has any more cannot stay chosen.
        setQuery(query => (!query.company || filters.companies.some(({ key }) => key === query.company)) && (!query.tag || filters.tags.some(({ name }) => name === query.tag)) ? query : { ...query, company: '', tag: '' });
      }, () => { /* The list says what is wrong. */ });
      contactsApi.suggestions().then(({ total }) => setSame(total), () => { /* As above. */ });
      contactsApi.due().then(({ people }) => setDue(people), () => { /* As above. */ });
    }, after);
  }, []);
  const ready = list.ready && !list.problem;
  useEffect(() => { if (ready) readRest(0); }, [ready, readRest]);
  useEffect(() => () => clearTimeout(rest.current), []);

  const changed = () => { readAgain(0); readRest(); };
  /** An answer may come when somebody else has been opened or the form was left: then it changes the list and not what is open. */
  const now = useRef({ contactId, editing: false });
  const isStillOpen = () => now.current.contactId === contactId;
  const put = (person: Contact) => { if (isStillOpen()) open.put(person); changed(); };
  const told = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(told.current), []);
  useBoardStreamEvent('contact_update', ({ change, contact_id: id }: { change: string; contact_id: string }) => {
    if (change === 'connections') return;
    if (change === 'people') readAgain();
    if (!id || change === 'history') readRest();
    if (person && (!id || id === person.id)) { clearTimeout(told.current); told.current = setTimeout(() => void open.read(), TOLD_MS); }
  });
  // A page that stays open learns whose day it is from the notice, or when somebody looks at it again.
  useBoardStreamEvent('voice_announcement', ({ target }: { target?: { type: string } }) => { if (target?.type === 'contacts') readRest(0); });
  useEffect(() => {
    const onBack = () => { if (document.visibilityState === 'visible') readRest(); };
    document.addEventListener('visibilitychange', onBack);
    return () => document.removeEventListener('visibilitychange', onBack);
  }, [readRest]);

  // The address names who is open. Somebody who was merged is the other person now. The window that did it takes its own step out of
  // the history first, so this waits for it.
  useEffect(() => {
    if (!person || !contactId || isNew || person.id === contactId) return;
    const timer = setTimeout(() => navigate(`/contacts/${person.id}`, { replace: true, state: location.state }), HISTORY_MS);
    return () => clearTimeout(timer);
  }, [person?.id, contactId]);

  // The way back from Google ends here (`?connect=done`), and the notice of the day leads here (`?due=1`); the address is clean again at once.
  const asks = new URLSearchParams(location.search), connect = asks.get('connect'), wantsDue = asks.has('due');
  useEffect(() => {
    if (connect === null && !wantsDue) return;
    setSheet(connect === null ? { kind: 'due' } : { kind: 'sources', result: connect });
    navigate(location.pathname, { replace: true, state: location.state });
  }, [connect, wantsDue]);

  /* ─── The form. Its page is one step in the history; back asks before anything typed is lost. ─── */
  const editing = isNew || (!!history.editing && !!person && person.state === 'active');
  now.current = { contactId, editing };
  const [form, setForm] = useState<{ person: Contact | null } | null>(null);
  const dirty = useRef(false);
  const onDirty = useCallback((now: boolean) => { dirty.current = now; }, []);
  const mayLeave = async () => !dirty.current || await confirm({ title: t('Leave without saving?'), message: t('What you entered is lost.'), confirmLabel: t('Do not save'), cancelLabel: t('Keep editing') });
  useEffect(() => {
    if (editing) { setForm(form => form ?? { person: isNew ? null : person }); return; }
    // Saved while this asked, there is nothing to keep editing.
    if (form) void mayLeave().then(leave => { if (leave || !dirty.current) setForm(null); else navigate(1); });
  }, [editing]);

  const back = () => history.contactList ? navigate(-1) : navigate('/contacts', { replace: true });
  const closeForm = async () => { if (!(await mayLeave()) || !now.current.editing) return; onDirty(false); setForm(null); if (isNew) back(); else navigate(-1); };
  const onSaved = (saved: Contact, existed: boolean) => {
    setForm(null);
    put(saved);
    if (existed) showToast(t('{name} was here already. What you entered was added.', { name: saved.name }), 'info');
    if (!isStillOpen() || !now.current.editing) return;
    if (isNew) navigate(`/contacts/${saved.id}`, { replace: true, state: { contactList: history.contactList } }); else navigate(-1);
  };
  const go = (to: string) => navigate(to, { replace: !!contactId, state: { contactList: !contactId || history.contactList } });
  /** Opens somebody from the list: on top of it, or in place of who is open beside it. */
  const link = (id: string) => ({
    to: `/contacts/${id}`, replace: !!contactId, state: { contactList: !contactId || history.contactList } as PageState,
    onClick: (event: React.MouseEvent) => {
      if (!dirty.current || event.ctrlKey || event.metaKey || event.shiftKey) { if (!event.ctrlKey && !event.metaKey && !event.shiftKey) setForm(null); return; }
      event.preventDefault();
      void mayLeave().then(leave => { if (!leave) return; onDirty(false); setForm(null); go(`/contacts/${id}`); });
    },
  });
  const addNew = () => { if (!isNew) go('/contacts/new'); };
  /** Opens somebody out of a window. It takes its own step out of the history first. */
  const openFromSheet = (id: string) => {
    setSheet(null);
    setTimeout(() => void mayLeave().then(leave => { if (!leave) return; onDirty(false); setForm(null); go(`/contacts/${id}`); }), HISTORY_MS);
  };

  const onMoved = (to: 'trash' | 'active' | 'gone') => {
    changed();
    if (to === 'active') { showToast(t('Back in your contacts.'), 'success'); return; }
    const { id, name } = person!;
    if (to === 'trash') showToast(t('{name} is in the trash. Tap here to undo.', { name }), 'success', { durationMs: UNDO_MS, onClick: () => void contactsApi.restore(id).then(changed, failed) });
    if (isStillOpen()) back();
  };
  async function emptyTrash() {
    if (!(await confirm({ title: t('Empty the trash?'), message: t('{n} people are deleted for good.', { n: list.counts?.trash ?? 0 }), confirmLabel: t('Delete for good') }))) return;
    await contactsApi.purge().then(() => { if (person?.state === 'trash') back(); readAgain(0); }, failed);
  }

  const { counts } = list;
  const openSources = () => setSheet({ kind: 'sources', result: '' });
  const showsOne = !!contactId || !!form;
  const nobody = ready && !counts?.active && !showsOne && query.state === 'active' && !query.q;
  return <div className="contacts-page" data-open={showsOne || undefined}>
    <PageHeader title={t('Contacts')} note={!!counts?.active && t('{n} people', { n: counts.active })}
      actions={<><Button variant="secondary" className="contact-wide" onClick={openSources}>{t('Import and connect')}</Button><Button className="contact-wide" onClick={addNew}>+ {t('New contact')}</Button></>}
      moreActions={done => <>
        <Button variant="secondary" className="contact-narrow" onClick={() => { done(); openSources(); }}>{t('Import and connect')}</Button>
        <Button variant="secondary" onClick={() => { done(); setSheet({ kind: 'due' }); }}>{t('People to think of')}</Button>
        <Button variant="secondary" onClick={() => { done(); show({ ...EVERYBODY, state: 'trash' }); if (showsOne) back(); }}>{counts?.trash ? t('Trash ({n})', { n: counts.trash }) : t('Trash')}</Button>
      </>} />
    {nobody ? <div className="contact-start">
      <Icon name="person" size={44} />
      <h2>{t('Nobody here yet')}</h2>
      <p>{t('Bring together the people from Google, your phone and Remember.')}</p>
      <div className="contact-buttons"><Button onClick={openSources}>{t('Import and connect')}</Button><Button variant="secondary" onClick={addNew}>+ {t('New contact')}</Button></div>
    </div> : <div className="contact-columns">
      <ContactList list={list} query={query} typed={typed} filters={filters} chosen={contactId} due={due} same={same} link={link} onTyped={setTyped} onQuery={show} onDue={() => setSheet({ kind: 'due' })} onCheck={() => setSheet({ kind: 'check' })} onEmptyTrash={() => void emptyTrash()} />
      {!showsOne && <Link className="contact-fab" {...{ to: '/contacts/new', state: { contactList: true } as PageState }}>+ {t('New contact')}</Link>}
      <div className="contact-side">
        {form ? <ContactForm key={form.person?.id ?? 'new'} person={form.person} tag={form.person ? '' : query.tag} onDirty={onDirty} onCancel={() => void closeForm()} onSaved={onSaved} />
          : person ? <ContactDetail key={person.id} person={person} line={line} onPerson={put} onBack={back} onMoved={onMoved}
            onEdit={() => navigate(location.pathname, { state: { ...history, editing: true } })} onMerge={() => setSheet({ kind: 'join', person })} onSplit={() => setSheet({ kind: 'split', person })} />
            : open.problem ? <div className="contact-empty"><p role="alert">{open.problem}</p><Button variant="secondary" onClick={back}>{t('Back')}</Button></div>
              : contactId ? <p className="contact-quiet contact-wait" role="status">{t('Loading…')}</p>
                : <div className="contact-empty"><Icon name="person" size={40} /><p>{t('Choose somebody from the list.')}</p></div>}
      </div>
    </div>}
    {sheet?.kind === 'sources' && <ContactSources result={sheet.result} onClose={() => setSheet(null)} onChanged={changed} />}
    {sheet?.kind === 'due' && <ContactDue onClose={() => setSheet(null)} onOpen={openFromSheet} onChanged={() => { readRest(0); if (person) void open.read(); }} />}
    {sheet?.kind === 'check' && <ContactCheck onClose={() => setSheet(null)} onChanged={() => { changed(); if (person) void open.read(); }} />}
    {sheet?.kind === 'join' && <ContactJoin person={sheet.person} onClose={() => setSheet(null)} onJoined={joined => { setSheet(null); put(joined); }} />}
    {sheet?.kind === 'split' && <ContactSplit person={sheet.person} onClose={() => setSheet(null)} onSplit={person => { setSheet(null); put(person); showToast(t('Split into two contacts again.'), 'success'); }} />}
  </div>;
}
