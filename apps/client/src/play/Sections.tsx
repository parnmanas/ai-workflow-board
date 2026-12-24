import React, { useState } from 'react';
import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import { endLabel, formatCount, formatLength, formatPercent, laneLabel, lengthBands, outcomeLabel } from './logic';
import { decimal, Metrics, Rate, SectionLink, sectionName } from './metrics';
import { BarList, Tiles } from './parts';
import type { PlayAnalysis, PlayInsight, PlayRank, PlaySectionStats } from './analysis.types';

function insightText(item: PlayInsight, days: number, section?: PlaySectionStats) {
  const { value, baseline, version, previous, cause } = item.params;
  const share = formatPercent(value);
  const reference = formatPercent(baseline);
  switch (item.rule) {
    case 'churn': return t('{stopped} stopped here on their first day in this section. Among resolved stops, {share} did not return within {days} days.', {
      stopped: formatPercent(section?.stopped.rate), share, days,
    });
    case 'd1': return t('Next-day return was {share} for those who reached this in their first session and {reference} for those who missed it.', { share, reference });
    case 'fail': return t('Players failed {n} times per visit on average. The most frequent cause was {cause}.', { n: decimal(value), cause: cause || t('Unknown') });
    case 'stuck': return t('{share} of visits went over {time} without progress.', { share, time: formatLength(section?.stuck_threshold_ms) });
    case 'duration': return t('The median visit lasted {time} against a target of {target}.', { time: formatLength(value), target: formatLength(baseline) });
    case 'early': return t('{share} of first sessions ended before five minutes of play.', { share });
    case 'abnormal': return t('{share} of first-day stops ended abnormally, compared with {reference} of all sessions.', { share, reference });
    case 'regression': return t('Completion fell from {reference} in {previous} to {share} in {version}.', { reference, previous, share, version });
    case 'fps': return t('In {share} of measured sessions the 5th percentile fell below 30 fps.', { share });
  }
}

export function Insights({ data, open, showAll }: { data: PlayAnalysis; open(id: string): void; showAll(): void }) {
  useLocale();
  const byId = new Map(data.sections.map(row => [row.section_id, row]));
  const insights = data.insights.slice(0, 5);
  return <section className="wl-card pa-insights" data-testid="play-insights">
    <div className="wl-section-head">
      <h2>{t('Where to investigate')}</h2>
      <button type="button" className="pa-section-link" onClick={showAll}>{t('See all sections')} →</button>
    </div>
    {insights.length > 0 && <ol>
      {insights.map((item, i) => {
        const row = item.section ? byId.get(item.section) : undefined;
        return <li key={i}>
          {row ? <SectionLink row={row} open={open} /> : <strong>{t('First session')}</strong>}
          <p>{insightText(item, data.churn_days, row)}</p>
          <span className="pa-sub">{t('Sample of {n}', { n: formatCount(item.n) })}</span>
        </li>;
      })}
    </ol>}
    <p className="wl-source-summary">{insights.length
      ? t('Use these patterns to choose what to playtest. Check crashes and low frame rates before drawing conclusions about enjoyment.')
      : t('No pattern meets the criteria yet. We need at least 30 observations and time to track returns.')}</p>
  </section>;
}

const noReturn = (days: number) => t('No return in {days} days', { days });
const stopNote = (days: number) => t('First-day stops count players who ended a session here the day they first reached this section. The non-return rate includes only stops at least {days} days ago.', { days });

export function Sections({ data, sectionId, open }: { data: PlayAnalysis; sectionId: string | null; open(id: string): void }) {
  useLocale();
  const [byLoss, setByLoss] = useState(false);
  const selected = data.sections.find(row => row.section_id === sectionId);
  if (selected) return <Detail row={selected} days={data.churn_days} back={() => open('')} />;
  const byLane = (lane: string) => data.sections.filter(row => row.lane === lane);
  const main = byLane('main');
  if (byLoss) main.sort((a, b) => b.churn.count - a.churn.count);
  const places = byLane('place');
  const placeTime = places.reduce((sum, row) => sum + row.active_ms_sum, 0);
  const sides = byLane('side');
  return <>
    {sectionId && <p className="wl-note">{t('That section has no data for these filters.')}</p>}
    <Metrics title={t('Main path')} testId="play-funnel" actions={<div className="wl-segmented">
      <button type="button" aria-pressed={!byLoss} className={!byLoss ? 'is-selected' : ''} onClick={() => setByLoss(false)}>{t('Path order')}</button>
      <button type="button" aria-pressed={byLoss} className={byLoss ? 'is-selected' : ''} onClick={() => setByLoss(true)}>{t('Most non-returns')}</button>
    </div>} note={stopNote(data.churn_days)}
      headers={[t('Section (game)'), t('Reached'), t('Completion'), t('Median visit'), t('First-day stops'), noReturn(data.churn_days)]}
      rows={main.map(row => ({
        key: row.section_id, section: row.section_id, cells: [
          <SectionLink row={row} open={open} />, <Rate value={row.reach} bar />, <Rate value={row.completion} />,
          formatLength(row.median_active_ms), <Rate value={row.stopped} />, <Rate value={row.churn} pending={row.pending} bar />,
        ],
      }))} />
    {sides.length > 0 && <Metrics title={laneLabel('side')} testId="play-side"
      headers={[t('Section (game)'), t('Visits'), t('Completion'), t('Gave up (section)'), t('Fails'), t('Median visit')]}
      rows={sides.map(row => ({
        key: row.section_id, section: row.section_id, cells: [
          <SectionLink row={row} open={open} />, formatCount(row.visits), <Rate value={row.completion} />,
          formatCount(row.outcomes.find(item => item.name === 'abandoned')?.count ?? 0), formatCount(row.fails), formatLength(row.median_active_ms),
        ],
      }))} />}
    {places.length > 0 && <Metrics title={laneLabel('place')} testId="play-places"
      headers={[t('Section (game)'), t('Players'), t('Play time'), t('Share of time'), t('First-day stops'), noReturn(data.churn_days)]}
      rows={places.map(row => ({
        key: row.section_id, section: row.section_id, cells: [
          <SectionLink row={row} open={open} />, formatCount(row.installs), formatLength(row.active_ms_sum),
          formatPercent(placeTime ? row.active_ms_sum / placeTime : null), <Rate value={row.stopped} />, <Rate value={row.churn} pending={row.pending} />,
        ],
      }))} />}
  </>;
}

const ranks = (rows: PlayRank[], label = (name: string) => name) => rows.map(item => ({ key: item.name, label: label(item.name), count: item.count }));

function Detail({ row, days, back }: { row: PlaySectionStats; days: number; back(): void }) {
  useLocale();
  const bands = lengthBands(row.length.edges_ms);
  return <div className="wl-stack pa-detail" data-testid="play-section-detail">
    <div className="wl-section-head">
      <h2>{sectionName(row)} <span className="pa-sub wl-mono">{row.section_id}</span></h2>
      <button type="button" className="wl-btn" onClick={back}>← {t('All sections')}</button>
    </div>
    <Metrics title={t('What happened after the first visit')} note={stopNote(days)} testId="play-section-stops"
      headers={[t('First arrivals'), t('First-day stops'), t('Returned within 1 day'), t('Returned within 7 days'), noReturn(days), t('Abnormal stops')]}
      rows={[{ key: 'stops', cells: [
        formatCount(row.first_reaches), <Rate value={row.stopped} />, formatCount(row.returned_1d), formatCount(row.returned_7d),
        <Rate value={row.churn} pending={row.pending} />, formatCount(row.abnormal_stops),
      ] }]} />
    {row.churn.count > 0 && (row.lost_steps.length > 0 || row.lost_causes.length > 0) && <section className="wl-card pa-loss" data-testid="play-lost">
      <div className="wl-section-head">
        <h2>{t('Before a {days}-day absence', { days })}</h2>
        <span className="wl-source-summary">{t('{n} players', { n: formatCount(row.churn.count) })}
          {row.churn.count < 30 && <> · {t('Small sample')}</>}
        </span>
      </div>
      <p className="wl-source-summary">{t('Only first-day stops with no return in that window. These events show where to investigate, but cannot tell us why someone left.')}</p>
      <div className="pa-bars-grid">
        <BarList title={t('Last recorded progress')} rows={ranks(row.lost_steps)} testId="play-lost-steps" unit={n => t('{n} players', { n: formatCount(n) })} denominator={row.churn.count} />
        <BarList title={t('Failures during that visit')} rows={ranks(row.lost_causes)} testId="play-lost-causes" unit={n => t('{n} players', { n: formatCount(n) })} denominator={row.churn.count} />
      </div>
    </section>}
    <Metrics title={t('Signs of difficulty')} testId="play-section-friction"
      note={t('A visit counts as stuck after {time} of active play without progress.', { time: formatLength(row.stuck_threshold_ms) })}
      headers={[t('Completion'), t('Stuck'), t('Low frame rate'), t('D1 if reached'), t('D1 if missed')]}
      rows={[{ key: 'friction', cells: [
        <Rate value={row.completion} />, <Rate value={row.stuck} />, <Rate value={row.low_fps} />,
        <Rate value={row.reached_d1} />, <Rate value={row.missed_d1} />,
      ] }]} />
    <Tiles label={t('Visits')} tiles={[
      { key: 'visits', label: t('Visits'), value: formatCount(row.visits), note: t('{n} repeat visits', { n: formatCount(row.revisits) }) },
      { key: 'typical', label: t('Median visit'), value: formatLength(row.median_active_ms), note: row.expect_seconds ? t('Target of {time}', { time: formatLength(row.expect_seconds * 1000) }) : undefined },
      { key: 'long', label: t('Long visit'), value: formatLength(row.p90_active_ms), note: t('9 in 10 are this long or shorter') },
      { key: 'total', label: t('Play time'), value: formatLength(row.active_ms_sum) },
    ]} />
    <div className="pa-bars-grid">
      <BarList title={t('Last steps before stopping')} rows={ranks(row.last_steps)} testId="play-last-steps" unit={formatCount} />
      <BarList title={t('Failure causes')} rows={ranks(row.fail_causes)} testId="play-failures" unit={formatCount} />
      <BarList title={t('How sessions ended')} rows={ranks(row.end_reasons, endLabel)} testId="play-section-ends" unit={formatCount} />
      <BarList title={t('Outcome')} rows={ranks(row.outcomes, name => outcomeLabel(name === 'open' ? '' : name))} testId="play-outcomes" unit={formatCount} />
      <BarList title={t('Visit length')} testId="play-visit-length" unit={formatCount}
        rows={row.length.buckets.map((count, i) => ({ key: String(i), count, label: bands[i] }))} />
    </div>
    <Metrics title={t('By version')} testId="play-section-versions"
      headers={[t('Version'), t('Visits'), t('Completion'), t('Median visit')]}
      rows={row.versions.map(item => ({ key: item.version, cells: [
        item.version || t('Unknown'), formatCount(item.visits), <Rate value={item.completion} />, formatLength(item.median_active_ms),
      ] }))} />
  </div>;
}

export function FirstMinutes({ data }: { data: PlayAnalysis }) {
  useLocale();
  const bands = lengthBands(data.gaps.edges_ms);
  return <section className="wl-section">
    <h2>{t('First 15 minutes')}</h2>
    <div className="pa-bars-grid">
      <BarList title={t('Reached in 15 min')} testId="play-early" unit={formatCount} denominator={data.new_installs}
        summary={t('{n} new in this period', { n: formatCount(data.new_installs) })}
        rows={data.sections.filter(row => row.lane === 'main').map(row => ({ key: row.section_id, label: sectionName(row), count: row.first_15m.count }))} />
      <BarList title={t('First-session progress steps')} testId="play-steps" denominator={null} rows={ranks(data.first_steps)} unit={formatCount} />
      <BarList title={t('Longest gap between events')} testId="play-gaps" unit={formatCount}
        summary={t('{n} sessions', { n: formatCount(data.event_sessions) })}
        rows={data.gaps.buckets.map((count, i) => ({ key: String(i), count, label: bands[i] }))} />
    </div>
  </section>;
}
