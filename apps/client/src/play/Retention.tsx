import React, { useState } from 'react';
import { getLocaleTag, t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import { formatCount } from './logic';
import { Metrics, Rate, SectionLink } from './metrics';
import type { PlayAnalysis, PlayRetentionPoint } from './analysis.types';

export function RetentionSummary({ data, rolling = false, curve = false }: { data: PlayAnalysis; rolling?: boolean; curve?: boolean }) {
  useLocale();
  const points = data.retention.filter(point => curve || [1, 7, 30].includes(point.day));
  const values = points.map(point => rolling ? point.rolling : point);
  return <div className={curve ? 'pa-return with-curve' : 'pa-return'} data-testid="play-retention-summary">
    {points.map((point, index) => <div key={point.day} data-testid={`play-retention-d${point.day}`}>
      <span className="pa-day">D{point.day}</span>
      <Rate value={values[index]} pending={point.pending} />
    </div>)}
    {curve && values.some(value => value.n > 0) && <svg viewBox={`0 0 ${points.length * 100} 110`} preserveAspectRatio="none" aria-hidden="true">
      {[5, 55, 105].map(y => <path className="pa-grid-line" key={y} d={`M0 ${y}h${points.length * 100}`} />)}
      {values.map(({ rate }, index) => {
        if (rate === null) return null;
        const x = 50 + index * 100;
        const y = 105 - rate * 100;
        const previous = values[index - 1]?.rate;
        return <g key={index}>
          {previous != null && <line x1={x - 100} y1={105 - previous * 100} x2={x} y2={y} />}
          <circle cx={x} cy={y} r="3" />
        </g>;
      })}
    </svg>}
  </div>;
}

export function Retention({ data, open, expand }: { data: PlayAnalysis; open(id: string): void; expand?: () => void }) {
  useLocale();
  const [rolling, setRolling] = useState(false);
  const date = new Intl.DateTimeFormat(getLocaleTag(), { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const rate = (point: PlayRetentionPoint) => rolling ? point.rolling : point;
  const main = data.sections.filter(row => row.lane === 'main');
  const gap = new Intl.NumberFormat(getLocaleTag(), { signDisplay: 'exceptZero', maximumFractionDigits: 1 });
  return <>
    <section className="wl-section">
      <div className="wl-section-head">
        <h2>{t('Return after first play')}</h2>
        <div className="wl-segmented">
          <button type="button" aria-pressed={!rolling} className={!rolling ? 'is-selected' : ''} onClick={() => setRolling(false)}>{t('On that day')}</button>
          <button type="button" aria-pressed={rolling} className={rolling ? 'is-selected' : ''} onClick={() => setRolling(true)}>{t('That day or later')}</button>
        </div>
      </div>
      <p className="wl-source-summary">{t('D1 is the next local day. We wait two more days before counting a cohort. Pending players are excluded.')}</p>
      <RetentionSummary data={data} rolling={rolling} curve />
      {expand && data.retention.some(point => point.day === 30 && !point.n) && <div className="wl-section-head">
        <p className="wl-source-summary">{t('D30 needs players whose first session was at least 32 days ago.')}</p>
        <button type="button" className="wl-btn" onClick={expand}>{t('Show 90 days')}</button>
      </div>}
    </section>
    <Metrics title={t('First session and next-day return')} testId="play-d1-gaps"
      note={t('Compare players who reached each section in their first session with those who did not. The gap alone cannot explain why they returned.')}
      headers={[t('Main path'), t('Reached in 15 min'), t('D1 if reached'), t('D1 if missed'), t('D1 gap')]}
      rows={main.map(row => ({
        key: row.section_id, section: row.section_id,
        cells: [<SectionLink row={row} open={open} />, <Rate value={row.first_15m} />, <Rate value={row.reached_d1} bar />, <Rate value={row.missed_d1} bar />,
          row.reached_d1.rate !== null && row.missed_d1.rate !== null && !row.reached_d1.small && !row.missed_d1.small
            ? t('{n} pp', { n: gap.format(100 * (row.reached_d1.rate - row.missed_d1.rate)) }) : '—'],
      }))} />
    <Metrics title={t('Return by first day')} testId="play-cohorts"
      headers={[t('First day'), t('New players'), ...data.retention.map(point => `D${point.day}`)]}
      rows={[...data.cohorts].sort((a, b) => b.day.localeCompare(a.day)).map(row => ({
        key: row.day, day: row.day,
        cells: [<time dateTime={row.day}>{date.format(new Date(row.day))}</time>, formatCount(row.installs),
          ...row.points.map(point => <Rate value={rate(point)} pending={point.pending} bar />)],
      }))} />
  </>;
}
