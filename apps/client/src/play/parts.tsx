import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React from 'react';
import { StateView } from '../wellness/ui';
import { formatCount, formatPercent } from './logic';

/** A row of headline numbers. The value is the figure; the note says what it is measured against. */
export interface Tile { key: string; label: string; value: string; note?: string }
export function Tiles({ tiles, label }: { tiles: Tile[]; label: string }) {
  return <dl className="pa-tiles" aria-label={label}>
    {tiles.map(tile => <div key={tile.key} className="pa-tile" data-testid={`play-tile-${tile.key}`}>
      <dt>{tile.label}</dt>
      <dd>{tile.value}</dd>
      {tile.note && <dd className="pa-tile-note">{tile.note}</dd>}
    </div>)}
  </dl>;
}

export interface BarRow { key: string; label: string; count: number; /** Marked with a glyph and words — never by colour alone. */ flag?: string; hint?: string }
/**
 * Parts of one whole as rows: a name, a bar and one figure, bars on one baseline. Bars are scaled to the
 * largest row; every row's share is in its label for assistive tech and in its hover title.
 */
export function BarList({ title, summary, rows, unit, testId, denominator }: { denominator?: number | null; title: string; summary?: React.ReactNode; rows: BarRow[]; unit: (count: number) => string; testId: string }) {
  useLocale();
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  const max = Math.max(1, ...rows.map(row => row.count));
  return <figure className="wl-card pa-bars" data-testid={testId}>
    <figcaption className="wl-chart-titles">
      <h3>{title}</h3>
      {summary && <p>{summary}</p>}
    </figcaption>
    {total === 0 ? <p className="wl-muted">{t('Nothing to show in this view.')}</p> : <ol className="pa-bar-list">
      {rows.map(row => {
        const share = denominator === null ? null : formatPercent(row.count / (denominator ?? total));
        const reading = `${row.label}: ${unit(row.count)}${share ? `, ${share}` : ''}`;
        return <li key={row.key} className="pa-bar-row" title={row.hint ? `${reading}. ${row.hint}` : reading} aria-label={row.flag ? `${reading} (${row.flag})` : reading}>
          <span className="pa-bar-name" aria-hidden="true">
            {row.label}
            {row.flag && <span className="pa-flag"><span aria-hidden="true">! </span>{row.flag}</span>}
          </span>
          <span className="pa-bar-track" aria-hidden="true">{row.count > 0 && <span className="pa-bar-fill" style={{ width: `${Math.max(1.5, (row.count / max) * 100)}%` }} />}</span>
          <span className="pa-bar-value" aria-hidden="true">{formatCount(row.count)}</span>
        </li>;
      })}
    </ol>}
  </figure>;
}

/**
 * "Nothing here, and this is what to do." The Health empty state wraps its message in one paragraph and wears
 * that workspace's glyph; these pages need steps and their own mark, so the same frame is drawn here.
 */
export function PlayEmpty({ title, children, action }: { title: string; children?: React.ReactNode; action?: React.ReactNode }) {
  return <div className="wl-state is-empty pa-empty" role="status">
    <span className="wl-state-glyph" aria-hidden="true">▷</span>
    <strong>{title}</strong>
    {children && <div className="pa-empty-body">{children}</div>}
    {action && <div className="wl-state-action">{action}</div>}
  </div>;
}

export function PlayLoadError({ error, onRetry, back }: { error: Error; onRetry(): void; back?: React.ReactNode }) {
  useLocale();
  const status = (error as Error & { status?: number }).status;
  if (status === 404) {
    return <PlayEmpty title={t('This game is not in an account you can open')} action={back}>
      <p>{t('It may have been removed, or it belongs to an account you are not a member of.')}</p>
    </PlayEmpty>;
  }
  return <StateView kind="error" title={t('Play analytics could not be loaded')} message={error.message}
    action={<button type="button" className="wl-btn" onClick={onRetry}>{t('Try again')}</button>} />;
}
