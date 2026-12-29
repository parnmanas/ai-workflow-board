import React, { useId, useRef, useState } from 'react';
import { getLocaleTag, t } from '../../i18n/core';
import { Button } from '../common/Button';
import { Modal } from '../common/Modal';
import { memoApi, memoProblem, type MemoLock } from './memoApi';

const PASSWORD_MIN = 4;
const PASSWORD_MAX = 64;

/** `open`: type it to see locked memos. `create`: there is none yet. `change`: replace it; `reset`: without knowing the old one. */
export type PasswordTask = 'open' | 'create' | 'change' | 'reset';

const timeOf = (iso: string) => new Date(iso).toLocaleTimeString(getLocaleTag(), { hour: 'numeric', minute: '2-digit' });

/** The second password: it opens locked memos on this screen until they were not used for 10 minutes. */
export function MemoPasswordForm({ task: first, lock, onLock, onDone }: {
  task: PasswordTask;
  lock: MemoLock | null;
  onLock: (lock: MemoLock) => void;
  /** The password was right, or is set now. */
  onDone: () => void;
}) {
  const [task, setTask] = useState(first);
  const [shown, setShown] = useState(false);
  const [help, setHelp] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const current = useRef<HTMLInputElement>(null);
  const password = useRef<HTMLInputElement>(null);
  const id = useId();
  const fresh = task !== 'open';

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const typed = password.current?.value ?? '';
    if (!typed || busy) return;
    setBusy(true);
    setProblem('');
    try {
      const { ok, lock: now } = fresh ? await memoApi.setPassword(typed, task === 'change' ? current.current?.value ?? '' : undefined) : await memoApi.openLock(typed);
      onLock(now);
      if (ok) return onDone();
      setProblem(now.retry_at ? t('Too many wrong tries. Try again after {time}.', { time: timeOf(now.retry_at) })
        : task === 'reset' ? t('Sign out and in again first; then this works for 10 minutes.') : t('That is not the memo password.'));
      (task === 'change' ? current : password).current?.select();
    } catch (error) {
      setProblem(memoProblem(error));
    } finally {
      setBusy(false);
    }
  }

  const field = (name: string, ref: React.RefObject<HTMLInputElement>, label: string, focus: boolean, limits: object) => <label className="memo-password-field" htmlFor={`${id}-${name}`}>
    {label}
    <input ref={ref} id={`${id}-${name}`} type={shown ? 'text' : 'password'} autoComplete={fresh && name === 'new' ? 'new-password' : 'off'} autoCapitalize="none" spellCheck={false} required autoFocus={focus} {...limits} />
  </label>;
  return <form className="memo-password" onSubmit={event => void submit(event)} autoComplete="off">
    {task === 'change' && field('current', current, t('Current memo password'), true, {})}
    {field('new', password, fresh ? t('New memo password ({min} characters or more)', { min: PASSWORD_MIN }) : t('Memo password'), task !== 'change', fresh ? { minLength: PASSWORD_MIN, maxLength: PASSWORD_MAX } : {})}
    <label className="memo-password-show"><input type="checkbox" checked={shown} onChange={() => setShown(!shown)} />{t('Show password')}</label>
    {problem && <p role="alert">{problem}</p>}
    <div className="memo-password-actions">
      <Button type="submit" loading={busy}>{fresh ? t('Save') : t('Open')}</Button>
      {!fresh && lock?.can_reset && <Button type="button" variant="secondary" onClick={() => { setTask('reset'); setProblem(''); }}>{t('Set a new password')}</Button>}
      <button type="button" className="memo-help" aria-expanded={help} aria-controls={`${id}-help`} aria-label={t('About the memo password')} onClick={() => setHelp(!help)}>?</button>
    </div>
    <p id={`${id}-help`} className="memo-password-help" hidden={!help}>
      {t('Locked memos show only their title until you type this password. They close again after 10 minutes without use. Your agents can read them without it.')}
      {' '}{t('Forgot it? Sign out and in again; then you can set a new one for 10 minutes.')}
    </p>
  </form>;
}

export function MemoPasswordDialog({ task, onClose, ...form }: { task: PasswordTask; lock: MemoLock | null; onLock: (lock: MemoLock) => void; onDone: () => void; onClose: () => void }) {
  return <Modal isOpen onClose={onClose} title={task === 'open' ? t('Memo password') : task === 'change' ? t('Change the memo password') : t('Set a memo password')} maxWidth={420}>
    <MemoPasswordForm task={task} {...form} />
  </Modal>;
}
