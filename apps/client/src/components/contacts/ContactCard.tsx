import React, { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Link } from 'react-router-dom';
import { useAuth } from '../../contexts/AuthContext';
import { useConfirm } from '../../contexts/ConfirmContext';
import { t } from '../../i18n/core';
import { Button } from '../common/Button';
import { localDay } from '../../inventory/logic';
import { dayText } from './contactDays';
import { cardPicture, READ_EDGE } from './contactForm';
import { Avatar, ContactSheet, Icon, useHelp } from './contactParts';
import { contactProblem, contactsApi, type CardReading, type CardStatus, type Contact, type SamePerson, type SourceEntry } from './contactsApi';
import { jobLine } from './contactText';

/** One side of a business card: the picture as it was chosen, how it is turned, and what is shown and read of it. */
export interface CardSide { file: Blob; turns: number; picture: Blob; url: string }
const sideOf = async (file: Blob, turns: number): Promise<CardSide> => { const picture = await cardPicture(file, turns, READ_EDGE); return { file, turns, picture, url: URL.createObjectURL(picture) }; };
const sideName = (at: number) => at ? t('Back side') : t('Front side');

/** A card to compare with. A tap makes the place that was tapped large, and the next one shows the whole card again. */
export function CardPictures({ urls, children }: { urls: string[]; children?: React.ReactNode }) {
  const [side, setSide] = useState(0);
  const [large, setLarge] = useState(false);
  const pane = useRef<HTMLDivElement>(null);
  const at = Math.min(side, urls.length - 1);
  const middle = () => { const { current } = pane; if (current) current.scrollTop = (current.scrollHeight - current.clientHeight) / 2; };
  const zoom = ({ currentTarget: picture, clientX, clientY, detail }: React.MouseEvent<HTMLElement>) => {
    const { left, top, width, height } = picture.getBoundingClientRect();
    // A key has no place on the picture.
    const [x, y] = detail && width && height ? [(clientX - left) / width, (clientY - top) / height] : [.5, .5];
    flushSync(() => setLarge(!large));
    const { current } = pane;
    if (current) Object.assign(current, { scrollLeft: x * picture.offsetWidth - current.clientWidth / 2, scrollTop: y * picture.offsetHeight - current.clientHeight / 2 });
  };
  return <div className="contact-view">
    <div ref={pane} className="contact-view-pane" data-large={large || undefined}>
      <button type="button" aria-pressed={large} aria-label={t('Enlarge the card')} onClick={zoom}><img src={urls[at]} alt={urls.length > 1 ? sideName(at) : t('Business card')} onLoad={middle} /></button>
    </div>
    {(urls.length > 1 || children) && <div className="contact-view-tools">
      {urls.length > 1 && urls.map((url, number) => <button key={url} type="button" className="contact-chip" aria-pressed={number === at} onClick={() => setSide(number)}>{sideName(number)}</button>)}
      {children}
    </div>}
  </div>;
}

/** Chooses the pictures of a card and has them read. `onRead` gets nothing when the owner fills in the form on their own. */
export function CardPicker({ sides, onSides, onRead }: { sides: CardSide[]; onSides: (sides: CardSide[]) => void; onRead: (card: CardReading | null) => void }) {
  const { hasPermission } = useAuth();
  const [status, setStatus] = useState<CardStatus | null>(null);
  const [busy, setBusy] = useState<'' | 'picture' | 'read'>('');
  const [problem, setProblem] = useState('');
  const [failed, setFailed] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);
  useEffect(() => { contactsApi.cardStatus().then(status => { if (here.current) setStatus(status); }, error => { if (here.current) setProblem(contactProblem(error)); }); }, []);
  const help = useHelp(t('Who reads the card?'), status && t('The pictures go to OpenAI without the place they were taken at. OpenAI does not train with them and may keep them for up to 30 days to look for abuse. A card costs about one US cent, and {n} a day can be read.', { n: status.limit }));

  async function put(at: number, chosen: Blob, turns = 0) {
    setBusy('picture');
    setProblem('');
    setFailed(false);
    try {
      const side = await sideOf(chosen, turns);
      if (here.current) onSides(Object.assign([...sides], { [at]: side })); else URL.revokeObjectURL(side.url);
    } catch { setProblem(t('This picture cannot be used.')); }
    setBusy('');
  }
  async function read() {
    setBusy('read');
    setProblem('');
    try {
      const card = await contactsApi.readCard(sides.map(side => side.picture));
      if (here.current) onRead(card);
    } catch (error) { setProblem(contactProblem(error)); setFailed(true); }
    setBusy('');
  }

  if (status?.needs) return <div className="contact-callout" role="note">
    <p>{status.needs === 'right' ? t('An administrator has to let you use voice first: cards are read with the same key.') : hasPermission('admin.access') ? t('Reading a card needs an OpenAI key. Enter it in the voice settings, on the OpenAI card.') : t('Reading a card needs an OpenAI key. Ask an administrator to enter it.')}</p>
    {status.needs === 'key' && hasPermission('admin.access') && <div className="contact-buttons"><Link className="contact-button" to="/admin/voice">{t('Voice settings')}</Link></div>}
  </div>;
  return <div className="contact-scan">
    {problem && <p className="contact-problem" role="alert">{problem} {failed && <button type="button" className="contact-link" onClick={() => onRead(null)}>{t('Type it in beside the picture')}</button>}</p>}
    <div className="contact-scan-sides">
      {sides.map((side, at) => <figure key={at} aria-label={sideName(at)}>
        <img src={side.url} alt={sideName(at)} />
        <figcaption>{sideName(at)}
          <button type="button" className="contact-tool" aria-label={t('Turn {what}', { what: sideName(at) })} title={t('Turn')} disabled={!!busy} onClick={() => void put(at, side.file, side.turns + 1)}><Icon name="turn" size={18} /></button>
          <button type="button" className="contact-tool" aria-label={t('Remove {what}', { what: sideName(at) })} disabled={!!busy} onClick={() => onSides(sides.filter(old => old !== side))}><Icon name="close" size={18} /></button>
        </figcaption>
      </figure>)}
      {sides.length < 2 && <button type="button" className="contact-scan-add" disabled={!!busy || !status} onClick={() => file.current?.click()}><Icon name="camera" size={26} /><span>{sideName(sides.length)}</span>{sides.length > 0 && <small>{t('If something is on it')}</small>}</button>}
    </div>
    <input ref={file} type="file" accept="image/*" hidden onChange={event => { const [chosen] = event.target.files ?? []; event.target.value = ''; if (chosen) void put(sides.length, chosen); }} />
    <div className="contact-scan-go">
      <Button type="button" loading={busy === 'read'} disabled={!sides.length || busy === 'picture'} onClick={() => void read()}>{busy === 'read' ? t('Reading…') : t('Read the card')}</Button>
      {help.button}
    </div>
    {help.text}
  </div>;
}

/** The same name and number are here already. Is the card theirs? */
export function SameSheet({ person, onAnswer, onClose }: { person: SamePerson; onAnswer: (to: string) => void; onClose: () => void }) {
  return <ContactSheet title={t('Is this card theirs?')} onClose={onClose} footer={<>
    <Button variant="secondary" onClick={() => onAnswer('new')}>{t('No, somebody else')}</Button>
    <Button onClick={() => onAnswer(person.id)}>{t('Yes, add it')}</Button>
  </>}>
    <p className="contact-lead">{t('Somebody with the same name and number or mail is here already.')}</p>
    <div className="contact-pair-one"><Avatar person={person} /><strong>{person.name}</strong><span>{[jobLine(person), person.phone].filter(Boolean).join(' · ')}</span></div>
  </ContactSheet>;
}

const cardDay = ({ added_at }: SourceEntry) => dayText(localDay(new Date(added_at)));

/** The kept card among what is known of a person. */
export function CardLine({ record, onOpen }: { record: SourceEntry; onOpen: () => void }) {
  return <button type="button" className="contact-line contact-kept" aria-label={t('Business card added {day}', { day: cardDay(record) })} onClick={onOpen}>
    <span className="contact-label">{t('Business card')}</span>
    {record.card.map((id, at) => <img key={id} src={contactsApi.photoUrl(id)} alt={sideName(at)} loading="lazy" decoding="async" />)}
    <small>{cardDay(record)}</small>
  </button>;
}

/** The kept card of a person, large, and the way to throw its pictures away. */
export function CardSheet({ person, record, onPerson, onClose }: { person: Contact; record: SourceEntry; onPerson: (person: Contact) => void; onClose: () => void }) {
  const confirm = useConfirm();
  const [problem, setProblem] = useState('');
  async function remove() {
    if (!(await confirm({ title: t('Delete the pictures of this card?'), message: t('What was read from it stays.'), confirmLabel: t('Delete') }))) return;
    try { const now = await contactsApi.removeCard(person.id, record.id); onClose(); onPerson(now); } catch (error) { setProblem(contactProblem(error)); }
  }
  return <ContactSheet wide title={t('Business card')} note={<span className="contact-sheet-note">{cardDay(record)}</span>} onClose={onClose}>
    {problem && <p className="contact-problem" role="alert">{problem}</p>}
    <CardPictures urls={record.card.map(contactsApi.photoUrl)}>{person.state === 'active' && <button type="button" className="contact-link contact-remove" onClick={() => void remove()}>{t('Delete the pictures')}</button>}</CardPictures>
  </ContactSheet>;
}
