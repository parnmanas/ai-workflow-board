import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React, { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from 'react';
import { useDialogFocus } from '../components/useDialogFocus';

// ─── Context ──────────────────────────────────────────────────────────────

export interface WellnessContextValue {
  /** The account chosen in the header account menu. Health data opens to its owner only. */
  accountId: string;
}
export const WellnessContext = createContext<WellnessContextValue | null>(null);
export function useWellness(): WellnessContextValue {
  const value = useContext(WellnessContext);
  if (!value) throw new Error('Health screens render inside WellnessApp');
  return value;
}

// ─── Data hook ────────────────────────────────────────────────────────────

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

// ─── Primitives ───────────────────────────────────────────────────────────

export function PageHeader({ title, description, actions, back }: { title: string; description?: React.ReactNode; actions?: React.ReactNode; back?: React.ReactNode }) {
  return <header className="wl-page-header">
    {back}
    <div className="wl-page-heading">
      <h1>{title}</h1>
      {description && <p>{description}</p>}
    </div>
    {actions && <div className="wl-page-actions">{actions}</div>}
  </header>;
}

export function StateView({ kind, title, message, action }: { kind: 'loading' | 'empty' | 'error' | 'denied'; title: string; message?: React.ReactNode; action?: React.ReactNode }) {
  useLocale();
  const glyph = { loading: '◌', empty: '♡', error: '!', denied: '⊘' }[kind];
  return <div className={`wl-state is-${kind}`} role={kind === 'error' ? 'alert' : 'status'} aria-busy={kind === 'loading' || undefined}>
    <span className="wl-state-glyph" aria-hidden="true">{glyph}</span>
    <strong>{title}</strong>
    {message && <p>{message}</p>}
    {action && <div className="wl-state-action">{action}</div>}
  </div>;
}

export function LoadError({ error, onRetry }: { error: Error; onRetry(): void }) {
  useLocale();
  const status = (error as Error & { status?: number }).status;
  if (status === 403) return <StateView kind="denied" title={t('Only the account owner can see health data')} message={t('Choose your own account in the header account menu.')} />;
  if (status === 404) return <StateView kind="empty" title={t('Not found in this account')} message={t('It may have been removed with its connection.')} />;
  return <StateView kind="error" title={t('Health data could not be loaded')} message={error.message} action={<button type="button" className="wl-btn" onClick={onRetry}>{t('Try again')}</button>} />;
}

export function Tag({ glyph, children, tone = 'neutral', title }: { glyph?: string; children: React.ReactNode; tone?: 'neutral' | 'ok' | 'wait' | 'alert' | 'off' | 'accent'; title?: string }) {
  return <span className={`wl-tag is-${tone}`} title={title}>{glyph && <span className="wl-tag-glyph" aria-hidden="true">{glyph}</span>}{children}</span>;
}

export function Field({ label, hint, error, children }: { label: string; hint?: React.ReactNode; error?: string; children: (props: { id: string; 'aria-describedby'?: string; 'aria-invalid'?: boolean }) => React.ReactNode }) {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [hintId, errorId].filter(Boolean).join(' ') || undefined;
  return <div className="wl-field">
    <label htmlFor={id}>{label}</label>
    {children({ id, 'aria-describedby': describedBy, 'aria-invalid': error ? true : undefined })}
    {hint && <p className="wl-field-hint" id={hintId}>{hint}</p>}
    {error && <p className="wl-field-error" id={errorId} role="alert"><span aria-hidden="true">! </span>{error}</p>}
  </div>;
}

/** A labelled on/off switch (a checkbox styled as a switch; the words say the state). */
export function Switch({ checked, onChange, label, description, disabled }: { checked: boolean; onChange(next: boolean): void; label: string; description?: React.ReactNode; disabled?: boolean }) {
  const id = useId();
  return <div className="wl-switch-row">
    <input id={id} type="checkbox" role="switch" className="wl-switch" checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)}
      aria-describedby={description ? `${id}-desc` : undefined} />
    <label htmlFor={id}>
      <span className="wl-switch-label">{label}</span>
      {description && <span className="wl-switch-desc" id={`${id}-desc`}>{description}</span>}
    </label>
  </div>;
}

export function FormError({ message }: { message: string }) {
  if (!message) return null;
  return <p className="wl-form-error" role="alert"><span aria-hidden="true">! </span>{message}</p>;
}

/** Copies a value (a receive address or a one-time token) and says so. */
export function CopyField({ label, value, secret = false }: { label: string; value: string; secret?: boolean }) {
  useLocale();
  const [copied, setCopied] = useState(false);
  const id = useId();
  const copy = async () => {
    try { await navigator.clipboard.writeText(value); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { setCopied(false); }
  };
  return <div className="wl-field">
    <label htmlFor={id}>{label}</label>
    <div className="wl-copy">
      <input id={id} className="wl-input wl-mono" readOnly value={value} onFocus={event => event.currentTarget.select()} autoComplete="off" spellCheck={false} data-secret={secret || undefined} />
      <button type="button" className="wl-btn" onClick={copy} aria-live="polite">{copied ? t('Copied') : t('Copy')}</button>
    </div>
  </div>;
}

// Sheets unmount when they close, so the element that opened one is remembered and refocused on the way out.
let lastOpener: HTMLElement | null = null;
function sheetOpener(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const active = document.activeElement as HTMLElement | null;
  if (active && active !== document.body && !active.closest('.wl-sheet')) lastOpener = active;
  return lastOpener;
}

/** Modal sheet: centred on wide screens, a bottom sheet within thumb reach on phones. */
export function Sheet({ title, description, onClose, children, footer }: { title: string; description?: React.ReactNode; onClose(): void; children: React.ReactNode; footer?: React.ReactNode }) {
  useLocale();
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const opener = useRef<HTMLElement | null | undefined>(undefined);
  if (opener.current === undefined) opener.current = sheetOpener();
  useEffect(() => () => {
    const target = opener.current;
    setTimeout(() => {
      if (document.querySelector('.wl-sheet')) return;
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
  return <div className="wl-sheet-layer">
    <div className="wl-sheet-scrim" onClick={onClose} aria-hidden="true" />
    <div className="wl-sheet" role="dialog" aria-modal="true" aria-labelledby={titleId} ref={ref} tabIndex={-1}>
      <div className="wl-sheet-head">
        <div>
          <h2 id={titleId}>{title}</h2>
          {description && <p>{description}</p>}
        </div>
        <button type="button" className="wl-icon-btn" onClick={onClose} aria-label={t('Close')}>×</button>
      </div>
      <div className="wl-sheet-body">{children}</div>
      {footer && <div className="wl-sheet-foot">{footer}</div>}
    </div>
  </div>;
}
