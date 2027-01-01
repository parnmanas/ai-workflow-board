import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useBoardStreamEvent } from '../../contexts/BoardStreamContext';
import { t } from '../../i18n/core';
import { Button } from '../common/Button';
import { dayText, dueText, repeatName } from './contactDays';
import { DueAnswers, useChange } from './ContactHistory';
import { Avatar, ContactSheet, useHelp } from './contactParts';
import { contactProblem, contactsApi, type DayRow, type DueList, type NoticeSettings } from './contactsApi';

const SOON = 8;
const TYPED_MS = 800;
const AHEAD = [0, 1, 3, 7] as const;
const aheadName = (days: typeof AHEAD[number]) => days === 0 ? t('Only on the day') : days === 1 ? t('Also the day before') : days === 7 ? t('Also a week before') : t('Also {n} days before', { n: days });

/** When AWB says whose day it is, and about which birthdays. */
function Notice({ notice, onSaved }: { notice: NoticeSettings; onSaved: () => void }) {
  const { busy, change, problem } = useChange();
  const save = (values: Partial<NoticeSettings>) => change(async () => { await contactsApi.setNotice(values); onSaved(); });
  const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [time, setTime] = useState(notice.time);
  // A time is typed digit by digit, and every one of them makes a time of its own.
  const typed = useRef<{ time: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  const send = () => { if (!typed.current) return; const { time, timer } = typed.current; clearTimeout(timer); typed.current = null; void save({ time, zone: here }); };
  const last = useRef(send);
  last.current = send;
  useEffect(() => () => last.current(), []);
  const type = (time: string) => { setTime(time); clearTimeout(typed.current?.timer); typed.current = time ? { time, timer: setTimeout(() => last.current(), TYPED_MS) } : null; };
  const help = useHelp(t('About the daily notice'), t('Once a day AWB says in one line whose birthday it is and with whom you wanted to get in touch. Open AWB pages and the phone app show it. Whoever you do not answer stays in this list.'));
  return <section className="contact-card" aria-label={t('Daily notice')}>
    <div className="contact-card-top"><h3>{t('Daily notice')}</h3>{help.button}</div>
    {help.text}
    {problem}
    <label className="contact-setting"><span>{t('Every day at')}{notice.zone !== here && <small>{notice.zone}</small>}</span><input type="time" value={time} onChange={event => type(event.target.value)} onBlur={send} /></label>
    <label className="contact-setting"><span>{t('Birthdays')}</span><select value={notice.birthdays} disabled={busy} onChange={event => void save({ birthdays: event.target.value as NoticeSettings['birthdays'] })}>
      <option value="all">{t('Everybody')}</option><option value="favorite">{t('Favorites only')}</option><option value="none">{t('No birthdays')}</option>
    </select></label>
    {notice.birthdays !== 'none' && <label className="contact-setting"><span>{t('Birthdays in advance')}</span><select value={notice.ahead} disabled={busy} onChange={event => void save({ ahead: Number(event.target.value) as NoticeSettings['ahead'] })}>
      {AHEAD.map(days => <option key={days} value={days}>{aheadName(days)}</option>)}
    </select></label>}
  </section>;
}

/** "People to think of": who is waiting for an answer, whose day comes next, and when AWB says so. */
export function ContactDue({ onClose, onOpen, onChanged }: { onClose: () => void; onOpen: (id: string) => void; onChanged: () => void }) {
  const [list, setList] = useState<DueList | null>(null);
  const [problem, setProblem] = useState('');
  const [all, setAll] = useState(false);
  const turn = useRef(0);
  const show = (list: DueList) => { turn.current++; setList(list); setProblem(''); };
  const read = useCallback(async () => {
    const mine = ++turn.current;
    try { const list = await contactsApi.due(); if (mine === turn.current) show(list); } catch (error) { if (mine === turn.current) setProblem(contactProblem(error)); }
  }, []);
  useEffect(() => { void read(); }, [read]);
  useBoardStreamEvent('contact_update', ({ change }: { change: string }) => { if (change !== 'connections') void read(); });

  const changed = () => { void read(); onChanged(); };
  const birthdays = list?.due.filter(({ what }) => what === 'birthday') ?? [];
  const skipAll = () => contactsApi.skipDue(birthdays.map(({ id }) => id)).then(list => { show(list); onChanged(); }, error => setProblem(contactProblem(error)));
  const who = (row: DayRow, line: React.ReactNode) => <button type="button" className="contact-waiting-who" onClick={() => onOpen(row.id)}>
    <Avatar person={row} /><span className="contact-who"><strong>{row.name}{row.company && <small>{row.company}</small>}</strong><span>{line}</span></span>
  </button>;
  const soon = list?.soon.slice(0, all ? undefined : SOON) ?? [];
  return <ContactSheet title={t('People to think of')} onClose={onClose}>
    {problem && <p className="contact-problem" role="alert">{problem}</p>}
    {!list ? !problem && <p className="contact-quiet" role="status">{t('Loading…')}</p> : <>
      {list.due.length ? <ul className="contact-card contact-waiting" aria-label={t('Waiting')}>{list.due.map(row => <li key={`${row.id}${row.what}`}>
        {who(row, dueText(row, list.today))}
        <DueAnswers id={row.id} name={row.name} item={row} onDone={changed} />
      </li>)}</ul> : <p className="contact-quiet contact-nobody">{t('Nobody is waiting.')}</p>}
      {birthdays.length > 1 && <p className="contact-foot"><button type="button" className="contact-link" onClick={() => void skipAll()}>{t('Skip all {n} birthdays', { n: birthdays.length })}</button></p>}
      {soon.length > 0 && <section className="contact-card" aria-label={t('The next 30 days')}>
        <div className="contact-card-top"><h3>{t('The next 30 days')}</h3></div>
        <ul className="contact-pasts">{soon.map(row => <li key={`${row.id}${row.what}`}><button type="button" className="contact-line" onClick={() => onOpen(row.id)}>
          <span className="contact-label">{dayText(row.on, { weekday: true, today: list.today })}</span>
          <span className="contact-past"><b>{row.name}</b> · {row.what === 'birthday' ? t('Birthday') : [row.reason || t('Day to get in touch'), row.repeat && repeatName(row.repeat)].filter(Boolean).join(' · ')}</span>
        </button></li>)}</ul>
        {list.soon.length > soon.length && <button type="button" className="contact-link contact-pasts-more" onClick={() => setAll(true)}>{t('{n} more', { n: list.soon.length - soon.length })}</button>}
      </section>}
      <Notice key={`${list.notice.time} ${list.notice.zone}`} notice={list.notice} onSaved={changed} />
    </>}
  </ContactSheet>;
}
