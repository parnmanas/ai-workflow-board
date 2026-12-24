import React from 'react';
import { getLocale, getLocaleTag, t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import { formatCount, formatPercent } from './logic';
import type { PlayRate, PlaySectionStats } from './analysis.types';

export function sectionName(section: PlaySectionStats) {
  const titles = section.titles;
  return titles[getLocale()] || titles[getLocaleTag()] || titles[getLocale().split('-')[0]] || titles.en || section.section_id;
}

export function decimal(n: number) {
  return new Intl.NumberFormat(getLocaleTag(), { maximumFractionDigits: 1 }).format(n);
}

export function SectionLink({ row, open }: { row: PlaySectionStats; open(id: string): void }) {
  const title = sectionName(row);
  return <button type="button" className="pa-section-link" onClick={() => open(row.section_id)}>
    {title}
    {title !== row.section_id && <span className="pa-sub wl-mono">{row.section_id}</span>}
  </button>;
}

/** Samples remain visible beside the percentage. A pending denominator must never look like 0% returned. */
export function Rate({ value, pending = 0, bar = false }: { value: PlayRate; pending?: number; bar?: boolean }) {
  useLocale();
  const interval = value.low == null || value.high == null ? undefined
    : t('95% interval from {low} to {high}', { low: formatPercent(value.low), high: formatPercent(value.high) });
  return <span className="pa-rate" title={interval}>
    <strong>{formatPercent(value.rate)}</strong>
    {bar && value.rate !== null && <span className="pa-meter" aria-hidden="true"><span style={{ width: `${value.rate * 100}%` }} /></span>}
    {value.n > 0 && <span className="pa-sub">{formatCount(value.count)} / {formatCount(value.n)}
      {value.small && <span className="pa-small"> · {t('Small sample')}</span>}
    </span>}
    {pending > 0 && <span className="pa-sub">{t('{n} pending', { n: formatCount(pending) })}</span>}
    {interval && <span className="wl-visually-hidden">{interval}</span>}
  </span>;
}

type MetricRow = { key: string; section?: string; day?: string; cells: React.ReactNode[] };

/** The first column names the row. Each other column carries its own label when the table stacks. */
export function Metrics({ title, testId, headers, rows, note, actions }: {
  title: string; testId: string; headers: string[]; rows: MetricRow[]; note?: React.ReactNode; actions?: React.ReactNode;
}) {
  useLocale();
  return <section className="wl-section pa-metrics">
    <div className="wl-section-head"><h2>{title}</h2>{actions}</div>
    {note && <p className="wl-source-summary">{note}</p>}
    {rows.length === 0 ? <p className="wl-muted">{t('Nothing to show in this view.')}</p>
      : <div className="pa-table-wrap">
        <table className="wl-table pa-sessions pa-metric-table" data-testid={testId} aria-label={title}>
          <thead><tr>{headers.map((label, i) => <th key={i} scope="col" className={i ? 'is-num' : ''}>{label}</th>)}</tr></thead>
          <tbody>{rows.map(row => <tr key={row.key} data-section={row.section} data-day={row.day}>
            <th scope="row" data-label={headers[0]}>{row.cells[0]}</th>
            {row.cells.slice(1).map((cell, i) => <td key={i} className="is-num" data-label={headers[i + 1]}><span>{cell}</span></td>)}
          </tr>)}</tbody>
        </table>
      </div>}
  </section>;
}
