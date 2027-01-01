import React, { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { t } from '../../i18n/core';
import { useCloseOnBack } from '../common/useCloseOnBack';
import { useDialogFocus } from '../useDialogFocus';
import { contactsApi, type Contact, type ContactRow, type ContactSource } from './contactsApi';
import { initialOf, sourceName, toneOf } from './contactText';

const ICONS = {
  call: 'M5 4h3.6l1.7 4.6-2.2 1.5a12 12 0 0 0 5.8 5.8l1.5-2.2L20 15.4V19a1.8 1.8 0 0 1-2 1.8A16 16 0 0 1 3.2 6 1.8 1.8 0 0 1 5 4z',
  text: 'M4 5h16v11H10l-4.5 4V16H4z',
  mail: 'M3.5 5.5h17v13h-17zM4 6.5l8 6.5 8-6.5',
  find: 'M17.5 11a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0zM16 16l4.5 4.5',
  back: 'M14.5 5l-7 7 7 7',
  close: 'M6 6l12 12M18 6L6 18',
  copy: 'M9 9h10.5v10.5H9zM15 9V4.5H4.5V15H9',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  person: 'M15.8 8.5a3.8 3.8 0 1 1-7.6 0 3.8 3.8 0 0 1 7.6 0zM4.5 20c.8-4 3.8-6 7.5-6s6.7 2 7.5 6',
  camera: 'M4 8h3.3l1.6-2.5h6.2L16.7 8H20v11H4zM15.3 13.3a3.3 3.3 0 1 1-6.6 0 3.3 3.3 0 0 1 6.6 0z',
  turn: 'M19 12.5a7 7 0 1 1-2.1-5L19.5 10M19.5 4.5V10H14',
  spark: 'M12 3.5 14 10l6.5 2-6.5 2-2 6.5L10 14l-6.5-2L10 10z',
  star: 'M12 3.6l2.6 5.3 5.8.8-4.2 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.6 9.7l5.8-.8z',
} as const;

export function Icon({ name, size = 20, filled = false }: { name: keyof typeof ICONS; size?: number; filled?: boolean }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={filled ? 1.2 : 1.9} strokeLinecap="round" strokeLinejoin="round"><path d={ICONS[name]} /></svg>;
}

/** The picture of a person, or the first letter of the name on the person's colour. */
export function Avatar({ person }: { person: Pick<Contact | ContactRow, 'name' | 'photo'> }) {
  const [broken, setBroken] = useState('');
  const { name, photo } = person;
  return <span className="contact-avatar" data-tone={toneOf(name)} aria-hidden="true">
    {photo && broken !== photo ? <img src={contactsApi.photoUrl(photo)} alt="" loading="lazy" decoding="async" onError={() => setBroken(photo)} /> : initialOf(name) || <Icon name="person" />}
  </span>;
}

/** Which sources know a value or a person. */
export function SourceBadges({ sources }: { sources: readonly ContactSource[] }) {
  return <span className="contact-sources">{sources.map(source => <span key={source} className="contact-source" data-source={source}>{sourceName(source)}</span>)}</span>;
}

/** A round "?" that opens a longer explanation below the line it stands in. */
export function useHelp(label: string, text: React.ReactNode): { button: React.ReactNode; text: React.ReactNode } {
  const [open, setOpen] = useState(false);
  const id = useId();
  return {
    button: <button type="button" className="contact-help" aria-expanded={open} aria-controls={id} aria-label={label} onClick={() => setOpen(!open)}>?</button>,
    text: <div id={id} className="contact-help-text" hidden={!open}>{text}</div>,
  };
}

/** A window takes its own step out of the history when it closes. What moves on from there waits for that. */
export const HISTORY_MS = 50;
/** A window over the page: in the middle of a wide screen, all of a phone's. */
export function ContactSheet({ title, note, wide = false, footer, onClose, children }: {
  title: string; note?: React.ReactNode; wide?: boolean; footer?: React.ReactNode; onClose: () => void; children: React.ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const id = useId();
  const close = useRef(onClose);
  close.current = onClose;
  useCloseOnBack(onClose);
  useDialogFocus({ active: true, trap: true, containerRef: box, initialFocusRef: box });
  useEffect(() => {
    // A button that took itself away leaves the focus nowhere. The keys still belong to this window.
    const onKey = (event: KeyboardEvent) => {
      if (event.target !== document.body || document.querySelector('.awb-modal-backdrop')) return;
      if (event.key === 'Escape') close.current();
      if (event.key === 'Tab') box.current?.focus();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
  return createPortal(<div className="contact-layer" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div ref={box} className="contact-sheet" data-wide={wide || undefined} role="dialog" aria-modal="true" aria-labelledby={id} tabIndex={-1}
      onKeyDown={event => { if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.stopPropagation(); onClose(); } }}>
      <header className="contact-sheet-top">
        <button type="button" className="contact-tool contact-sheet-back" aria-label={t('Close')} onClick={onClose}><Icon name="back" size={24} /></button>
        <h2 id={id}>{title}</h2>
        {note}
        <button type="button" className="contact-tool contact-sheet-close" aria-label={t('Close')} onClick={onClose}><Icon name="close" /></button>
      </header>
      <div className="contact-sheet-body">{children}</div>
      {footer && <footer className="contact-sheet-bar">{footer}</footer>}
    </div>
  </div>, document.body);
}
