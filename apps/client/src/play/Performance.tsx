import React, { useState } from 'react';
import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import { formatCount, formatLength } from './logic';
import { decimal, Metrics, Rate, SectionLink } from './metrics';
import type { PlayAnalysis, PlayPerformanceRow } from './analysis.types';

function Breakdown({ title, testId, rows, fps }: { title: string; testId: string; rows: PlayPerformanceRow[]; fps?: boolean }) {
  useLocale();
  const groups: Record<string, string> = { low: t('Low frame rate'), normal: t('30 fps or higher'), unknown: t('No frame data') };
  return <Metrics title={title} testId={testId}
    headers={[title, t('Sessions'), t('Typical session'), t('Median fps'), t('Hitches'), t('Low frame rate'), t('Ended abnormally'), 'D1']}
    rows={rows.map(row => ({
      key: row.name,
      cells: [fps ? groups[row.name] : row.name || t('Unknown'), formatCount(row.sessions), formatLength(row.median_active_ms),
        row.median_fps === null ? '—' : decimal(row.median_fps), row.hitches == null ? '—' : formatCount(row.hitches), <Rate value={row.low_fps} />, <Rate value={row.abnormal} />, <Rate value={row.d1} />],
    }))} />;
}

type Props = { data: PlayAnalysis; open(id: string): void };

export function Performance({ data, open }: Props) {
  useLocale();
  return <div className="wl-stack" data-testid="play-performance">
    <p className="wl-note">{t('A session has a low frame rate when its 5th percentile falls below 30 fps. Sessions without measurements are excluded from that rate.')}</p>
    <Breakdown title={t('Frame rate')} testId="play-fps" rows={data.performance.fps} fps />
    <Metrics title={t('Low frame rate by section')} testId="play-section-fps"
      headers={[t('Section (game)'), t('Low frame rate'), t('Abnormal stops')]}
      rows={data.sections.map(row => ({
        key: row.section_id, section: row.section_id,
        cells: [<SectionLink row={row} open={open} />, <Rate value={row.low_fps} bar />, formatCount(row.abnormal_stops)],
      }))} />
    <Breakdown title={t('System')} testId="play-os" rows={data.performance.os} />
    <Breakdown title={t('Graphics')} testId="play-gpu" rows={data.performance.gpu} />
    <Breakdown title={t('Resolution')} testId="play-screen" rows={data.performance.screen} />
  </div>;
}

export function Versions({ data, open, clear }: Props & { clear?: () => void }) {
  useLocale();
  const [left, setLeft] = useState(0);
  const [right, setRight] = useState(1);
  const versions = data.versions;
  const pair = [versions[left], versions[right]].filter(Boolean);
  const label = (row: PlayPerformanceRow) => row.name || t('Unknown');
  const choose = (value: number, other: number, set: (i: number) => void, title: string) => <label className="wl-select-label">{title}
    <select className="wl-input wl-select" value={value} onChange={event => set(Number(event.target.value))}>
      {versions.map((row, index) => <option key={row.name} value={index} disabled={index === other}>{label(row)}</option>)}
    </select>
  </label>;
  return <div className="wl-stack" data-testid="play-versions">
    {versions.length > 1 ? <div className="wl-filter-row pa-filters-pair">
      {choose(left, right, setLeft, t('First version'))}
      {choose(right, left, setRight, t('Second version'))}
    </div> : <div className="wl-section-head">
      <p className="wl-note">{t('Two versions are needed for a comparison. Try a longer period or clear the version filter.')}</p>
      {clear && <button className="wl-btn" type="button" onClick={clear}>{t('All versions')}</button>}
    </div>}
    <Breakdown title={t('Version')} testId="play-version-totals" rows={pair} />
    {pair.length > 1 && <Metrics title={t('Section completion and median visit')} testId="play-version-sections"
      headers={[t('Section (game)'), ...pair.map(label)]}
      rows={data.sections.map(row => ({
        key: row.section_id, section: row.section_id,
        cells: [<SectionLink row={row} open={open} />, ...pair.map(item => {
          const version = row.versions.find(v => v.version === item.name);
          return version ? <><Rate value={version.completion} /><span className="pa-sub">{formatLength(version.median_active_ms)}</span></> : '—';
        })],
      }))} />}
  </div>;
}
