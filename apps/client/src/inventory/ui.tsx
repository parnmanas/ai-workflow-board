import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React, { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from 'react';
import { rawResourceUrl } from '../api';
import { useDialogFocus } from '../components/useDialogFocus';
import { newIdempotencyKey } from './api';
import { formatQuantity, monogram } from './logic';

// ─── Context ──────────────────────────────────────────────────────────────

export interface InventoryContextValue {
  /** The account chosen in the header account menu; new records are created there. */
  accountId: string;
  /** inventory.manage — recording any change. Reading needs only account access. */
  canWrite: boolean;
}
export const InventoryContext = createContext<InventoryContextValue | null>(null);
export function useInventory(): InventoryContextValue {
  const value = useContext(InventoryContext);
  if (!value) throw new Error('Inventory screens render inside InventoryApp');
  return value;
}

// ─── Data hooks ───────────────────────────────────────────────────────────

export interface Loaded<T> { data: T | null; error: Error | null; loading: boolean; reload(): void; setData(value: T): void }

/** Loads on mount and when `deps` change; a stale response never overwrites a newer one. */
export function useLoad<T>(load: () => Promise<T>, deps: React.DependencyList): Loaded<T> {
  const [state, setState] = useState<{ data: T | null; error: Error | null; loading: boolean }>({ data: null, error: null, loading: true });
  const [tick, setTick] = useState(0);
  const sequence = useRef(0);
  useEffect(() => {
    const mine = ++sequence.current;
    setState(previous => ({ ...previous, loading: true, error: null }));
    load().then(
      data => { if (sequence.current === mine) setState({ data, error: null, loading: false }); },
      error => { if (sequence.current === mine) setState(previous => ({ data: previous.data, error: error instanceof Error ? error : new Error(String(error)), loading: false })); },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  const reload = useCallback(() => setTick(n => n + 1), []);
  const setData = useCallback((data: T) => setState({ data, error: null, loading: false }), []);
  return { ...state, reload, setData };
}

/**
 * One idempotency key per intended change: created when the form opens, kept across retries of the
 * same submission (a lost response is replayed by the server, not applied twice).
 */
export function useSubmission() {
  const key = useRef(newIdempotencyKey());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = useCallback(async <T,>(work: (key: string) => Promise<T>): Promise<T | null> => {
    setBusy(true); setError('');
    try {
      return await work(key.current);
    } catch (e) {
      const err = e as Error & { status?: number };
      // The server rejected this request and recorded nothing — a corrected request may reuse the key.
      // A 409 "same key, different request" means an earlier attempt did go through: start fresh.
      if (err.status === 409 && /idempotency_key/.test(err.message)) key.current = newIdempotencyKey();
      setError(err.message || t('The change was not saved.'));
      return null;
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, setError, run };
}

// ─── Visual primitives ────────────────────────────────────────────────────

export function Thumb({ photoId, name, size = 'md' }: { photoId: string | null | undefined; name: string; size?: 'sm' | 'md' | 'lg' }) {
  const [broken, setBroken] = useState(false);
  if (photoId && !broken) {
    return <img className={`inv-thumb inv-thumb-${size}`} src={rawResourceUrl(photoId)} alt="" loading="lazy" onError={() => setBroken(true)} />;
  }
  return <span className={`inv-thumb inv-thumb-${size} inv-thumb-empty`} aria-hidden="true">{monogram(name)}</span>;
}

export function Qty({ label, value, unit, emphasis = false, tone }: { label: string; value: number; unit?: string; emphasis?: boolean; tone?: 'danger' }) {
  return <div className={`inv-qty${emphasis ? ' is-primary' : ''}${tone ? ` is-${tone}` : ''}`}>
    <span className="inv-qty-label">{label}</span>
    <span className="inv-qty-value">{formatQuantity(value)}{unit && <small> {unit}</small>}</span>
  </div>;
}

export function Tag({ glyph, children, tone = 'neutral' }: { glyph?: string; children: React.ReactNode; tone?: 'neutral' | 'ok' | 'out' | 'muted' | 'alert' | 'accent' }) {
  return <span className={`inv-tag is-${tone}`}>{glyph && <span className="inv-tag-glyph" aria-hidden="true">{glyph}</span>}{children}</span>;
}

export function PageHeader({ title, description, actions, back }: { title: string; description?: string; actions?: React.ReactNode; back?: React.ReactNode }) {
  return <header className="inv-page-header">
    {back}
    <div className="inv-page-heading">
      <h1>{title}</h1>
      {description && <p>{description}</p>}
    </div>
    {actions && <div className="inv-page-actions">{actions}</div>}
  </header>;
}

export function StateView({ kind, title, message, action }: { kind: 'loading' | 'empty' | 'error' | 'denied'; title: string; message?: string; action?: React.ReactNode }) {
  useLocale();
  const glyph = { loading: '◌', empty: '▦', error: '!', denied: '⊘' }[kind];
  return <div className={`inv-state is-${kind}`} role={kind === 'error' ? 'alert' : 'status'} aria-busy={kind === 'loading' || undefined}>
    <span className="inv-state-glyph" aria-hidden="true">{glyph}</span>
    <strong>{title}</strong>
    {message && <p>{message}</p>}
    {action && <div className="inv-state-action">{action}</div>}
  </div>;
}

export function LoadError({ error, onRetry }: { error: Error; onRetry(): void }) {
  useLocale();
  const status = (error as Error & { status?: number }).status;
  if (status === 403) return <StateView kind="denied" title={t('You cannot open this account\'s inventory')} message={t('Inventory belongs to one account. Switch to an account you can access.')} />;
  if (status === 404) return <StateView kind="empty" title={t('Not found in this account')} message={t('It may belong to another account or has been removed.')} />;
  return <StateView kind="error" title={t('Inventory could not be loaded')} message={error.message} action={<button type="button" className="inv-btn" onClick={onRetry}>{t('Try again')}</button>} />;
}

export function ReadOnlyNote() {
  useLocale();
  return <p className="inv-readonly" role="note"><span aria-hidden="true">⊘</span> {t('You can view inventory. Recording changes needs the Manage Inventory permission.')}</p>;
}

export function Field({ label, hint, error, children }: { label: string; hint?: string; error?: string; children: (props: { id: string; 'aria-describedby'?: string; 'aria-invalid'?: boolean }) => React.ReactNode }) {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [hintId, errorId].filter(Boolean).join(' ') || undefined;
  return <div className="inv-field">
    <label htmlFor={id}>{label}</label>
    {children({ id, 'aria-describedby': describedBy, 'aria-invalid': error ? true : undefined })}
    {hint && <p className="inv-field-hint" id={hintId}>{hint}</p>}
    {error && <p className="inv-field-error" id={errorId}><span aria-hidden="true">! </span>{error}</p>}
  </div>;
}

export function Segmented<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: Array<{ value: T; label: string; disabled?: boolean }>; onChange(value: T): void }) {
  return <div className="inv-segmented" role="radiogroup" aria-label={label}>
    {options.map(option => <button key={option.value} type="button" role="radio" aria-checked={value === option.value} disabled={option.disabled}
      className={value === option.value ? 'is-selected' : ''} onClick={() => onChange(option.value)}>{option.label}</button>)}
  </div>;
}

// Sheets unmount when they close, so the element that opened one is remembered here and refocused on
// the way out (useDialogFocus restores focus only when a mounted dialog turns inactive).
let lastOpener: HTMLElement | null = null;
function sheetOpener(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const active = document.activeElement as HTMLElement | null;
  if (active && active !== document.body && !active.closest('.inv-sheet')) lastOpener = active;
  return lastOpener;
}

/** Modal sheet: centred on wide screens, a bottom sheet within thumb reach on phones. */
export function Sheet({ title, description, onClose, children, footer }: { title: string; description?: string; onClose(): void; children: React.ReactNode; footer?: React.ReactNode }) {
  useLocale();
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const opener = useRef<HTMLElement | null | undefined>(undefined);
  if (opener.current === undefined) opener.current = sheetOpener();
  useEffect(() => () => {
    // A sheet that swaps its body (loading → form) mounts a new Sheet in the same commit: only refocus
    // the opener once no sheet is left on the page.
    const target = opener.current;
    setTimeout(() => {
      if (document.querySelector('.inv-sheet')) return;
      lastOpener = null;
      if (target && target.isConnected) target.focus();
    }, 0);
  }, []);
  useDialogFocus({ active: true, trap: true, containerRef: ref });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return <div className="inv-sheet-layer">
    <div className="inv-sheet-scrim" onClick={onClose} aria-hidden="true" />
    <div className="inv-sheet" role="dialog" aria-modal="true" aria-labelledby={titleId} ref={ref} tabIndex={-1}>
      <div className="inv-sheet-head">
        <div>
          <h2 id={titleId}>{title}</h2>
          {description && <p>{description}</p>}
        </div>
        <button type="button" className="inv-icon-btn" onClick={onClose} aria-label={t('Close')}>×</button>
      </div>
      <div className="inv-sheet-body">{children}</div>
      {footer && <div className="inv-sheet-foot">{footer}</div>}
    </div>
  </div>;
}

export function FormError({ message }: { message: string }) {
  if (!message) return null;
  return <p className="inv-form-error" role="alert"><span aria-hidden="true">! </span>{message}</p>;
}
