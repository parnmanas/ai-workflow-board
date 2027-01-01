import React, { useEffect, useRef, useState } from 'react';
import type { ApiError } from '../../api';
import { t } from '../../i18n/core';
import { Button } from '../common/Button';
import { TagField } from '../common/Tags';
import { CardPicker, CardPictures, SameSheet, type CardSide } from './ContactCard';
import { contactProblem, contactsApi, PHONE_TYPES, PLACE_TYPES, type CardReading, type Contact, type ContactChanges, type PhoneType, type PlaceType, type SamePerson } from './contactsApi';
import { CALENDARS, cardPicture, changesOf, formOf, formOfCard, KEEP_EDGE, newJob, newValue, squarePicture, type BirthdayCalendar, type ContactFormValues, type FormList } from './contactForm';
import { Avatar, HISTORY_MS, Icon } from './contactParts';
import { phoneTypeName, placeTypeName } from './contactText';

/** A person's values to fill in: of somebody new, or of `person`. */
export function ContactForm({ person, tag = '', onDirty, onCancel, onSaved }: {
  person: Contact | null;
  /** A new person gets the tag the list is filtered by. */
  tag?: string;
  /** Whether something would be lost by leaving. */
  onDirty: (dirty: boolean) => void;
  onCancel: () => void;
  onSaved: (person: Contact, existed: boolean) => void;
}) {
  const [form, setForm] = useState<ContactFormValues>(() => ({ ...formOf(person), ...(tag ? { tags: [tag] } : {}) }));
  const [picture, setPicture] = useState<{ blob: Blob | null; url: string } | null>(null);
  const [more, setMore] = useState(() => !!(form.nickname || form.birthday || form.addresses.length || form.urls.length));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  /** Somebody new is typed in, or comes from a business card: first its pictures are chosen, then they stand beside the filled form. */
  const [way, setWay] = useState<'type' | 'card' | 'filled'>('type');
  const [sides, setSides] = useState<CardSide[]>([]);
  const [same, setSame] = useState<SamePerson | null>(null);
  /** What the person was when it was read last; another change in between makes the next save ask once more. */
  const revision = useRef(person?.revision);
  const before = useRef(person);
  const first = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const file = useRef<HTMLInputElement>(null);

  const set = (values: Partial<ContactFormValues>) => { setForm(form => ({ ...form, ...values })); onDirty(true); };
  useEffect(() => { if (!person) first.current?.focus({ preventScroll: true }); }, [person]);
  useEffect(() => () => onDirty(false), [onDirty]);
  useEffect(() => () => { if (picture?.url) URL.revokeObjectURL(picture.url); }, [picture]);
  const shown = useRef(sides);
  const putSides = (next: CardSide[]) => {
    for (const old of shown.current) if (!next.includes(old)) URL.revokeObjectURL(old.url);
    shown.current = next;
    setSides(next);
    onDirty(true);
  };
  useEffect(() => () => shown.current.forEach(side => URL.revokeObjectURL(side.url)), []);
  /** Nothing when the owner fills in the form on their own. */
  function onRead(card: CardReading | null) {
    if (card) setForm(form => formOfCard(card, form));
    if (card?.addresses.length || card?.urls.length) setMore(true);
    setWay('filled');
  }
  // The button that was pressed is gone.
  useEffect(() => { if (way === 'filled') heading.current?.focus({ preventScroll: true }); }, [way]);

  async function pick(files: FileList | null) {
    const [chosen] = files ?? [];
    if (!chosen) return;
    try {
      const blob = await squarePicture(chosen);
      setPicture({ blob, url: URL.createObjectURL(blob) });
      onDirty(true);
      setProblem('');
    } catch { setProblem(t('This picture cannot be used.')); }
  }

  /** `to` is the answer to whether a card is of somebody who is here. */
  async function save(to?: string) {
    if (busy || way === 'card') return;
    const changes: ContactChanges = changesOf(before.current, form);
    if (!Object.keys(changes).length && !picture) {
      if (person) return onCancel();
      setProblem(t('Enter a name, number or mail address.'));
      first.current?.focus();
      return;
    }
    setBusy(true);
    setProblem('');
    try {
      let existed = false, saved = before.current;
      // What is stored counts at once: when only the picture fails, the next save goes on from here and adds nobody twice.
      const stored = (now: Contact) => { before.current = now; revision.current = now.revision; return now; };
      if (!saved) {
        const answer = way === 'filled' ? await contactsApi.addCard(changes, await Promise.all(sides.map(side => cardPicture(side.file, side.turns, KEEP_EDGE))), to) : await contactsApi.create(changes);
        if (answer.same) { setSame(answer.same); setBusy(false); return; }
        const { existed: known, same: _, ...created } = answer;
        existed = known;
        saved = stored(created);
      }
      else if (Object.keys(changes).length) saved = stored(await contactsApi.update(saved.id, { ...changes, revision: revision.current }));
      if (picture) saved = await contactsApi.setPhoto(saved.id, picture.blob);
      onDirty(false);
      onSaved(saved, existed);
    } catch (error) {
      setProblem(contactProblem(error));
      // Saved over the newest version, this adds to it and takes away only what was taken away here.
      if ((error as ApiError).code === 'contact_changed' && before.current) await contactsApi.get(before.current.id).then(now => { revision.current = now.revision; }, () => { /* The next save says what is wrong. */ });
      setBusy(false);
    }
  }

  const field = (label: string, name: 'name' | 'nickname', options: React.InputHTMLAttributes<HTMLInputElement> & { inputRef?: React.Ref<HTMLInputElement> } = {}) => {
    const { inputRef, ...input } = options;
    return <label className="contact-field"><span>{label}</span><input ref={inputRef} value={form[name]} maxLength={200} autoComplete="off" onChange={event => set({ [name]: event.target.value })} {...input} /></label>;
  };
  /** A value the card was hard to read for. The mark goes as soon as the value is corrected. */
  const unsure = (id: string | number, check = false) => ({
    mark: { 'data-check': check || undefined }, by: { 'aria-describedby': check ? `contact-check-${id}` : undefined },
    words: check && <small id={`contact-check-${id}`} className="contact-check">{t('Compare this with the picture')}</small>,
  });
  const lines = (list: FormList, title: string, add: string, input: React.InputHTMLAttributes<HTMLInputElement>) => {
    const types: readonly string[] = list === 'phones' ? PHONE_TYPES : PLACE_TYPES;
    const typeName = (type: string) => list === 'phones' ? phoneTypeName(type as PhoneType) : placeTypeName(list === 'emails' ? 'email' : 'address', type as PlaceType);
    const change = (id: number, values: object) => set({ [list]: form[list].map(item => item.id === id ? { ...item, ...values } : item) });
    return <fieldset className="contact-lines"><legend>{title}</legend>
      {form[list].map(item => { const { mark, by, words } = unsure(item.id, item.check); return <div key={item.id} className="contact-entry" {...mark}>
        {list !== 'urls' && <select value={item.label ? 'own' : item.type} aria-label={t('Kind of {what}', { what: title })} onChange={event => change(item.id, { type: event.target.value, label: '' })}>
          {item.label && <option value="own">{item.label}</option>}
          {types.map(type => <option key={type} value={type}>{typeName(type)}</option>)}
        </select>}
        {list === 'addresses' ? <textarea rows={2} value={item.value} maxLength={500} aria-label={title} onChange={event => change(item.id, { value: event.target.value, check: false })} {...by} />
          : <input value={item.value} maxLength={500} autoComplete="off" aria-label={title} onChange={event => change(item.id, { value: event.target.value, check: false })} {...input} {...by} />}
        <button type="button" className="contact-tool" aria-label={t('Remove {what}', { what: item.value || title })} onClick={() => set({ [list]: form[list].filter(({ id }) => id !== item.id) })}><Icon name="close" size={18} /></button>
        {words}
      </div>; })}
      <button type="button" className="contact-link" onClick={() => set({ [list]: [...form[list], newValue(list)] })}>+ {add}</button>
    </fieldset>;
  };

  const name = unsure('name', form.checkName);
  const fields = <div className="contact-form-fields">
    {way === 'type' && <div className="contact-form-photo">
      {picture?.url ? <span className="contact-avatar" aria-hidden="true"><img src={picture.url} alt="" /></span> : <Avatar person={{ name: form.name, photo: picture ? null : person?.photo ?? null }} />}
      <button type="button" className="contact-link" onClick={() => file.current?.click()}>{t('Choose a picture')}</button>
      {picture?.url && <button type="button" className="contact-link" onClick={() => setPicture(null)}>{t('Remove the picture')}</button>}
      {!picture && person?.own_photo && <button type="button" className="contact-link" onClick={() => { setPicture({ blob: null, url: '' }); onDirty(true); }}>{t('Remove the picture')}</button>}
      <input ref={file} type="file" accept="image/*" hidden onChange={event => { void pick(event.target.files); event.target.value = ''; }} />
    </div>}
    <div className="contact-named" {...name.mark}>{field(t('Full name'), 'name', { inputRef: first, onChange: event => set({ name: event.target.value, checkName: false }), ...name.by })}{name.words}</div>
    {lines('phones', t('Phone number'), t('Add a number'), { type: 'tel', inputMode: 'tel', maxLength: 60 })}
    {lines('emails', t('Mail address'), t('Add a mail address'), { type: 'email', inputMode: 'email' })}
    <fieldset className="contact-lines"><legend>{t('Company')}</legend>
      {form.jobs.map(job => { const { mark, by, words } = unsure(job.id, job.check); return <div key={job.id} className="contact-entry contact-job" {...mark}>
        {(['company', 'department', 'title'] as const).map(part => <input key={part} value={job[part]} maxLength={200} autoComplete="off"
          aria-label={part === 'company' ? t('Company') : part === 'department' ? t('Department') : t('Job title')} placeholder={part === 'company' ? t('Company') : part === 'department' ? t('Department') : t('Job title')}
          onChange={event => set({ jobs: form.jobs.map(item => item.id === job.id ? { ...item, [part]: event.target.value, check: false } : item) })} {...by} />)}
        <button type="button" className="contact-tool" aria-label={t('Remove {what}', { what: job.company || t('Company') })} onClick={() => set({ jobs: form.jobs.filter(({ id }) => id !== job.id) })}><Icon name="close" size={18} /></button>
        {words}
      </div>; })}
      <button type="button" className="contact-link" onClick={() => set({ jobs: [...form.jobs, newJob()] })}>+ {t('Add a company')}</button>
    </fieldset>
    {!person && <>
      <label className="contact-field"><span>{t('Memo')}</span><textarea rows={3} value={form.memo} maxLength={20_000} onChange={event => set({ memo: event.target.value })} /></label>
      <div className="contact-field"><span>{t('Tags')}</span><TagField kind="contact" value={form.tags} onChange={tags => set({ tags })} /></div>
    </>}
    {more ? <>
      {field(t('Nickname'), 'nickname')}
      <fieldset className="contact-lines"><legend>{t('Birthday')}</legend>
        <div className="contact-entry">
          <select value={form.calendar} aria-label={t('Calendar of the birthday')} onChange={event => set({ calendar: event.target.value as BirthdayCalendar })}>
            {CALENDARS.map(calendar => <option key={calendar} value={calendar}>{calendar === 'solar' ? t('Solar calendar') : calendar === 'lunar' ? t('Lunar calendar') : t('Lunar, leap month')}</option>)}
          </select>
          <input value={form.birthday} maxLength={40} autoComplete="off" aria-label={t('Birthday')} placeholder={t('1990-01-02, or 01-02 without the year')} onChange={event => set({ birthday: event.target.value })} />
        </div>
      </fieldset>
      {lines('addresses', t('Address'), t('Add an address'), {})}
      {lines('urls', t('Website'), t('Add a website'), { type: 'url', inputMode: 'url' })}
    </> : <button type="button" className="contact-link contact-more" onClick={() => setMore(true)}>{t('Nickname, birthday, address, website')}</button>}
  </div>;
  return <form className="contact-form" onSubmit={event => { event.preventDefault(); void save(); }} noValidate>
    <header className="contact-form-top">
      <h2 ref={heading} tabIndex={-1}>{person ? t('Edit contact') : t('New contact')}</h2>
      <Button type="button" variant="secondary" onClick={onCancel}>{t('Cancel')}</Button>
      {way !== 'card' && <Button type="submit" loading={busy}>{t('Save')}</Button>}
    </header>
    {problem && <p className="contact-problem" role="alert">{problem}</p>}
    {!person && way !== 'filled' && <div className="contact-ways">
      <button type="button" className="contact-chip" aria-pressed={way === 'type'} onClick={() => setWay('type')}>{t('Type it in')}</button>
      <button type="button" className="contact-chip" aria-pressed={way === 'card'} onClick={() => setWay('card')}>{t('Photo of a business card')}</button>
    </div>}
    {way === 'card' ? <CardPicker sides={sides} onSides={putSides} onRead={onRead} /> : way === 'type' ? fields : <div className="contact-beside">
      <CardPictures urls={sides.map(side => side.url)}><button type="button" className="contact-link" onClick={() => setWay('card')}>{t('Choose again')}</button></CardPictures>
      {fields}
    </div>}
    {same && <SameSheet person={same} onClose={() => setSame(null)} onAnswer={to => { setSame(null); setTimeout(() => void save(to), HISTORY_MS); }} />}
  </form>;
}
