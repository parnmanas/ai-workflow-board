import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { t as translate } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import type { WorkspaceId } from '../../modes/registry';

/**
 * Workspace page template and shared pieces (docs/app-modes.md "디자인 시스템").
 * Every workspace home and representative screen is built from these, so the
 * workspaces differ by template class (density, surfaces) and accent only.
 */

export function WorkspacePage({
  workspace,
  eyebrow,
  title,
  description,
  actions,
  children,
  testId,
}: {
  workspace: WorkspaceId;
  eyebrow?: React.ReactNode;
  title: string;
  description?: string;
  actions?: React.ReactNode;
  children: React.ReactNode;
  testId?: string;
}) {
  return (
    <div className={`ui-page ws-${workspace}`} data-testid={testId}>
      <header className="ui-page-head">
        <div style={{ minWidth: 0 }}>
          {eyebrow && <div className="ui-page-eyebrow">{eyebrow}</div>}
          <h1>{title}</h1>
          {description && <p>{description}</p>}
        </div>
        {actions && <div className="ui-page-actions">{actions}</div>}
      </header>
      <div className="ui-page-body">{children}</div>
    </div>
  );
}

export function Section({
  title,
  count,
  link,
  action,
  children,
  testId,
  note,
}: {
  title: string;
  count?: number | null;
  link?: { to: string; label: string };
  /** What the section offers to do, at the end of its heading (a `ui-link` button). */
  action?: React.ReactNode;
  children: React.ReactNode;
  testId?: string;
  note?: React.ReactNode;
}) {
  const id = `section-${title.replace(/[^A-Za-z0-9가-힣]+/g, '-').toLowerCase()}`;
  return (
    <section className="ui-section" aria-labelledby={id} data-testid={testId}>
      <div className="ui-section-head">
        <h2 id={id}>{title}</h2>
        {typeof count === 'number' && <span className="ui-count">{count}</span>}
        {link && <Link className="ui-link" to={link.to}>{link.label}</Link>}
        {action}
      </div>
      {note && <div className="ui-section-note">{note}</div>}
      <div className="ui-section-body">{children}</div>
    </section>
  );
}

export type StatusTone = 'plan' | 'run' | 'wait' | 'fail' | 'alert' | 'done' | 'info';
/** `alert` needs a person's attention without having failed (e.g. low stock). */
const TONE_ICON: Record<StatusTone, string> = { plan: '○', run: '▶', wait: '⏸', fail: '✕', alert: '!', done: '✓', info: '•' };

/** Status is icon + text; colour is only a third cue (WCAG 1.4.1). */
export function StatusBadge({ tone, label }: { tone: StatusTone; label: string }) {
  return (
    <span className="ui-status" data-tone={tone}>
      <span aria-hidden="true">{TONE_ICON[tone]}</span>
      {label}
    </span>
  );
}

export function RowLink({
  to,
  title,
  meta,
  aside,
  state,
}: {
  to: string;
  title: React.ReactNode;
  meta?: React.ReactNode;
  aside?: React.ReactNode;
  state?: unknown;
}) {
  return (
    <li>
      <Link className="ui-row" to={to} state={state}>
        <span className="ui-row-title">{title}</span>
        {aside ? <span>{aside}</span> : <span />}
        {meta && <span className="ui-row-meta">{meta}</span>}
      </Link>
    </li>
  );
}

export function LoadingRows({ label }: { label?: string }) {
  useLocale();
  return (
    <div className="ui-state" role="status" aria-live="polite">
      <span>{label ?? translate('Loading…')}</span>
      <span className="ui-skeleton" style={{ width: '60%' }} aria-hidden="true" />
      <span className="ui-skeleton" style={{ width: '40%' }} aria-hidden="true" />
    </div>
  );
}

export function EmptyRows({ title, action }: { title: string; action?: React.ReactNode }) {
  return (
    <div className="ui-state">
      <span>{title}</span>
      {action}
    </div>
  );
}

export function ErrorRows({ message, onRetry }: { message: string; onRetry?: () => void }) {
  useLocale();
  return (
    <div className="ui-state" role="alert">
      <strong>{translate('Could not load this')}</strong>
      <span>{message}</span>
      {onRetry && <button type="button" className="ui-btn" onClick={onRetry}>{translate('다시 시도')}</button>}
    </div>
  );
}

export function NoPermissionRows({ message }: { message?: string }) {
  useLocale();
  return (
    <div className="ui-state" role="note">
      <strong><span aria-hidden="true">🔒 </span>{translate('접근 권한이 없습니다')}</strong>
      <span>{message ?? translate('Your role cannot open this. Ask an admin if you need it.')}</span>
    </div>
  );
}

export type Loadable<T> =
  | { state: 'loading' }
  | { state: 'ready'; data: T }
  | { state: 'error'; message: string; forbidden: boolean }
  | { state: 'off' };

function errorText(err: unknown): { message: string; forbidden: boolean } {
  const e = err as { status?: number; message?: string } | null;
  const message = e?.message || translate('문제가 발생했습니다');
  return { message, forbidden: e?.status === 403 || /forbidden|permission/i.test(message) };
}

/** Load once (and on demand) with loading / error / no-permission states. `enabled=false` → 'off'. */
export function useLoad<T>(load: () => Promise<T>, deps: React.DependencyList, enabled = true): [Loadable<T>, () => void] {
  const [value, setValue] = useState<Loadable<T>>(enabled ? { state: 'loading' } : { state: 'off' });
  const seq = useRef(0);
  const run = useCallback(() => {
    if (!enabled) { setValue({ state: 'off' }); return; }
    const mine = ++seq.current;
    setValue({ state: 'loading' });
    load().then(
      (data) => { if (seq.current === mine) setValue({ state: 'ready', data }); },
      (err) => { if (seq.current === mine) setValue({ state: 'error', ...errorText(err) }); },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, ...deps]);
  useEffect(() => { run(); return () => { seq.current += 1; }; }, [run]);
  return [value, run];
}

/** Standard rendering of a Loadable list: loading, error, no permission, empty, rows. */
export function LoadableList<T>({
  value,
  retry,
  empty,
  children,
}: {
  value: Loadable<T[]>;
  retry?: () => void;
  empty: string;
  children: (rows: T[]) => React.ReactNode;
}) {
  if (value.state === 'off') return <NoPermissionRows />;
  if (value.state === 'loading') return <LoadingRows />;
  if (value.state === 'error') return value.forbidden ? <NoPermissionRows /> : <ErrorRows message={value.message} onRetry={retry} />;
  if (value.data.length === 0) return <EmptyRows title={empty} />;
  return <ul className="ui-list">{children(value.data)}</ul>;
}

export function relativeTime(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const diff = Math.round((t - now) / 1000);
  const abs = Math.abs(diff);
  if (abs < 60) return diff < 0 ? translate('just now') : translate('in under a minute');
  const past = diff < 0;
  if (abs < 3600) { const n = Math.round(abs / 60); return past ? translate('{0}m ago', { 0: n }) : translate('in {0}m', { 0: n }); }
  if (abs < 86400) { const n = Math.round(abs / 3600); return past ? translate('{0}h ago', { 0: n }) : translate('in {0}h', { 0: n }); }
  const n = Math.round(abs / 86400);
  return past ? translate('{0}d ago', { 0: n }) : translate('in {0}d', { 0: n });
}
