import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ChartCard, ChartTable, TrendChart, type SeriesPoint } from '../wellness/charts';
import { relativeAge } from '../wellness/logic';
import { PageHeader, StateView, Tag, useLoad } from '../wellness/ui';
import { playApi } from './api';
import {
  channelLabel, endHint, endLabel, endRows, formatCount, formatLength, formatPercent, formatStart, formatUtcOffset, lengthBands, PLAY_RANGES, PLAY_VIEWS,
  selectionOf, selectionQuery, viewHint, viewLabel, type PlaySelection,
} from './logic';
import { BarList, PlayEmpty, PlayLoadError, Tiles, type Tile } from './parts';
import SessionSheet from './SessionSheet';
import type { PlayFacets, PlayOverview, PlaySessionRow, PlaySessions } from './types';
import { FirstMinutes, Insights, Sections } from './Sections';
import { Retention, RetentionSummary } from './Retention';
import { Performance, Versions } from './Performance';
import Settings from './Settings';

const TABS = ['overview', 'sections', 'retention', 'sessions', 'performance', 'versions', 'settings'] as const;
type Tab = typeof TABS[number];
const tabLabel = (tab: Tab) => ({
  overview: t('Overview'), sections: t('Sections (game)'), retention: t('Retention (play)'), sessions: t('Sessions'),
  performance: t('Performance'), versions: t('Versions'), settings: t('Settings'),
})[tab];

function SiblingApps({ appId, projectId }: { appId: string; projectId: string }) {
  useLocale();
  const navigate = useNavigate();
  const apps = useLoad(playApi.apps, []);
  const siblings = apps.data?.filter(app => app.project_id === projectId) ?? [];
  if (siblings.length < 2) return null;
  return <label className="wl-select-label">{t('Game')}
    <select className="wl-input wl-select" value={appId} onChange={event => navigate(`/play/${event.target.value}`)}>
      {siblings.map(app => <option key={app.id} value={app.id}>{app.name} · {app.app_key}</option>)}
    </select>
  </label>;
}

/** One game: a filter row that scopes everything under it, then the chosen tab. */
export default function AppPage() {
  useLocale();
  const { appId = '' } = useParams();
  return <Game key={appId} appId={appId} />;
}

function Game({ appId }: { appId: string }) {
  useLocale();
  const [params, setParams] = useSearchParams();
  const tab = TABS.find(item => params.get('tab') === item) ?? 'overview';
  const selection = selectionOf(params);
  const today = new Date().toISOString().slice(0, 10);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const request = useMemo(() => selectionQuery(selection), [selection.range, selection.view, selection.version, selection.os, today]);
  const key = JSON.stringify(request);
  const isSessions = tab === 'sessions';
  const overview = useLoad<PlayOverview | null>(() => !isSessions ? playApi.overview(appId, request) : Promise.resolve(null), [appId, isSessions, key]);
  const sessions = useLoad<PlaySessions | null>(() => isSessions ? playApi.sessions(appId, request) : Promise.resolve(null), [appId, isSessions, key]);
  const analysis = useLoad(() => playApi.analysis(appId, request), [appId, key]);
  const report = (analysis.loading && tab !== 'settings') || analysis.error ? null : analysis.data;
  const current = isSessions ? sessions : overview;
  const data = current.data;
  // The header keeps the name it last learned while a tab or a filter reloads.
  const [known, setKnown] = useState<{ name: string; appKey: string; projectId: string | null; lastEventAt: string | null; facets: PlayFacets } | null>(null);
  useEffect(() => {
    if (data) setKnown({ name: data.app.name, appKey: data.app.app_key, projectId: data.app.project_id, lastEventAt: data.app.last_event_at, facets: data.facets });
  }, [data]);

  // Router transitions may still be rendering the previous tab when the next control changes.
  const latest = useRef(params);
  useLayoutEffect(() => { latest.current = params; }, [params]);
  const update = (changes: Record<string, string>) => {
    const next = new URLSearchParams(latest.current);
    for (const [name, value] of Object.entries(changes)) { if (value) next.set(name, value); else next.delete(name); }
    latest.current = next;
    setParams(next, { replace: true });
  };
  const open = (section: string) => {
    update({ tab: 'sections', section });
    document.getElementById('play-tab-panel')?.scrollIntoView?.({ block: 'start' });
  };
  const back = <Link className="wl-back" to="/play"><span aria-hidden="true">←</span>{t('All games')}</Link>;

  return <div className="wl-page" data-testid="play-app">
    <PageHeader back={back} actions={known?.projectId && <SiblingApps appId={appId} projectId={known.projectId} />} title={known?.name ?? t('Play analytics')}
      description={known && <>
        <span className="wl-mono">{known.appKey}</span>
        {' · '}{known.lastEventAt ? t('last received {age}', { age: relativeAge(known.lastEventAt) }) : t('nothing received yet')}
      </>} />
    <div className="pa-tabs" role="tablist" aria-label={t('Play analytics views')}>
      {TABS.map(item => <button key={item} type="button" role="tab" id={`play-tab-${item}`} aria-selected={tab === item} aria-controls="play-tab-panel"
        className={tab === item ? 'is-selected' : ''} onClick={() => update({ tab: item === 'overview' ? '' : item, section: '' })}>{tabLabel(item)}</button>)}
    </div>
    <Filters selection={selection} facets={known?.facets ?? null} update={update} />
    <div id="play-tab-panel" role="tabpanel" aria-labelledby={`play-tab-${tab}`} className="pa-panel">
      {current.error ? <PlayLoadError error={current.error} onRetry={current.reload} back={<Link className="wl-btn" to="/play">{t('All games')}</Link>} />
        : !data || (current.loading && tab !== 'settings') ? <StateView kind="loading" title={t('Loading play analytics…')} />
          : data.totals.sessions === 0 && tab !== 'settings' ? <NoSessions selection={selection} facets={data.facets} received={!!data.app.last_event_at} update={update} />
            : <div className="wl-stack" key={key} aria-busy={analysis.loading || undefined}>
              {analysis.error ? <PlayLoadError error={analysis.error} onRetry={analysis.reload} />
                : !report && <StateView kind="loading" title={t('Loading play analytics…')} />}
              {report?.partial && <p className="wl-note" role="status">{t('Only part of the data could be analyzed. Narrow the period or filters to see the full picture.')}</p>}
              {tab === 'overview' && report && <>
                <Insights data={report} open={open} showAll={() => open('')} />
                <section className="wl-section">
                  <h2>{t('Return after first play')}</h2>
                  <RetentionSummary data={report} />
                </section>
              </>}
              {tab === 'overview' && overview.data && <OverviewTab data={overview.data} />}
              {tab === 'sections' && report && <Sections data={report} sectionId={params.get('section')} open={open} />}
              {tab === 'retention' && report && <Retention data={report} open={open} expand={selection.range < 90 ? () => update({ range: '90' }) : undefined} />}
              {tab === 'sessions' && sessions.data && <SessionsTab appId={appId} data={sessions.data} request={request} first={report && <FirstMinutes data={report} />} />}
              {tab === 'performance' && report && <Performance data={report} open={open} />}
              {tab === 'versions' && report && <Versions data={report} open={open} clear={selection.version ? () => update({ version: '' }) : undefined} />}
              {tab === 'settings' && report && <Settings app={data.app} data={report} changed={() => { current.reload(); analysis.reload(); }} />}
            </div>}
    </div>
  </div>;
}

function Filters({ selection, facets, update }: { selection: PlaySelection; facets: PlayFacets | null; update(changes: Record<string, string>): void }) {
  useLocale();
  // A chosen value stays in its list even when the period no longer has it, so the control never shows a blank.
  const options = (list: Array<{ value: string; sessions: number }> | undefined, chosen: string) => {
    const known = (list ?? []).filter(item => item.value);
    return chosen && !known.some(item => item.value === chosen) ? [{ value: chosen, sessions: 0 }, ...known] : known;
  };
  return <div className="pa-filters">
    <div className="wl-filter-row">
      <div className="wl-segmented" role="radiogroup" aria-label={t('Period')}>
        {PLAY_RANGES.map(days => <button key={days} type="button" role="radio" aria-checked={selection.range === days} className={selection.range === days ? 'is-selected' : ''}
          onClick={() => update({ range: days === 30 ? '' : String(days) })}>{t('{n} days', { n: days })}</button>)}
      </div>
      <label className="wl-select-label">{t('Counted (who)')}
        <select className="wl-input wl-select" value={selection.view} data-testid="play-filter-who" onChange={event => update({ who: event.target.value === 'players' ? '' : event.target.value })}>
          {PLAY_VIEWS.map(view => <option key={view} value={view}>{viewLabel(view)}</option>)}
        </select>
      </label>
      <label className="wl-select-label">{t('Version')}
        <select className="wl-input wl-select pa-select-narrow" value={selection.version} data-testid="play-filter-version" onChange={event => update({ version: event.target.value })}>
          <option value="">{t('All versions')}</option>
          {options(facets?.versions, selection.version).map(item => <option key={item.value} value={item.value}>{item.value}</option>)}
        </select>
      </label>
      <label className="wl-select-label">{t('System')}
        <select className="wl-input wl-select pa-select-narrow" value={selection.os} data-testid="play-filter-os" onChange={event => update({ os: event.target.value })}>
          <option value="">{t('All systems')}</option>
          {options(facets?.os, selection.os).map(item => <option key={item.value} value={item.value}>{item.value}</option>)}
        </select>
      </label>
    </div>
    <p className="wl-muted wl-filter-note">{viewHint(selection.view)}</p>
  </div>;
}

/** Nothing in this view. Says whether anything arrived at all, and where it is if so. */
function NoSessions({ selection, facets, received, update }: { selection: PlaySelection; facets: PlayFacets; received: boolean; update(changes: Record<string, string>): void }) {
  useLocale();
  const narrowed = !!selection.version || !!selection.os;
  if (facets.sessions > 0 && (selection.view !== 'everyone' || narrowed)) {
    return <PlayEmpty title={t('No sessions in this view')}
      action={<button type="button" className="wl-btn is-primary" onClick={() => update({ who: 'everyone', version: '', os: '' })}>{t('Show everything received')}</button>}>
      <p>{t('{n} sessions arrived in this period, but none match what is counted here — they came from other builds, team machines, agents, or another version or system.', { n: formatCount(facets.sessions) })}</p>
    </PlayEmpty>;
  }
  if (!received) {
    return <PlayEmpty title={t('Nothing has arrived from this game yet')}>
      <p>{t('Run a build that has the play analytics SDK and this game\'s ingest key. The first session appears here within a minute.')}</p>
    </PlayEmpty>;
  }
  return <PlayEmpty title={t('No sessions in this period')}
    action={selection.range < 90 ? <button type="button" className="wl-btn" onClick={() => update({ range: '90' })}>{t('{n} days', { n: 90 })}</button> : undefined}>
    <p>{selection.range < 90 ? t('Pick a longer period.') : t('Nothing was played in the last 90 days.')}</p>
  </PlayEmpty>;
}

function OverviewTab({ data }: { data: PlayOverview }) {
  useLocale();
  const { totals } = data;
  const tiles: Tile[] = [
    { key: 'sessions', label: t('Sessions'), value: formatCount(totals.sessions) },
    { key: 'players', label: t('Players'), value: formatCount(totals.active_installs), note: t('{n} new in this period', { n: formatCount(totals.new_installs) }) },
    { key: 'play-time', label: t('Play time'), value: formatLength(totals.active_ms_sum), note: t('Active play, all sessions together') },
    { key: 'median', label: t('Typical session'), value: formatLength(totals.median_active_ms), note: t('Half are shorter, half longer') },
    { key: 'per-player', label: t('Play time per player'), value: formatLength(totals.active_ms_per_install) },
    { key: 'abnormal', label: t('Ended abnormally'), value: formatPercent(totals.abnormal_rate), note: t('{n} of {total} sessions', { n: formatCount(totals.abnormal_sessions), total: formatCount(totals.sessions) }) },
  ];
  // The request reaches one day past today for players ahead of UTC; an empty day there is not drawn.
  const today = new Date().toISOString().slice(0, 10);
  const days = data.days.filter((day, index) => !(index === data.days.length - 1 && day.day > today && day.sessions === 0));
  const longest = Math.max(0, ...days.map(day => day.active_ms_sum));
  const inHours = longest >= 2 * 3_600_000;
  const unitMs = inHours ? 3_600_000 : 60_000;
  const charts: Array<{ key: string; title: string; summary: string; points: SeriesPoint[]; format(value: number): string; unit: string }> = [
    {
      key: 'sessions', title: t('Sessions per day'), summary: t('{n} in total', { n: formatCount(totals.sessions) }),
      points: days.map(day => ({ date: day.day, value: day.sessions })), format: formatCount, unit: '',
    },
    {
      key: 'players', title: t('Players per day'), summary: t('{n} different players in this period', { n: formatCount(totals.active_installs) }),
      points: days.map(day => ({ date: day.day, value: day.active_installs })), format: formatCount, unit: '',
    },
    {
      key: 'play-time', title: t('Play time per day'), summary: t('{value} in total', { value: formatLength(totals.active_ms_sum) }),
      // Unrounded: the table and the hover print this value back as a length, to the second.
      points: days.map(day => ({ date: day.day, value: day.active_ms_sum / unitMs })),
      format: value => formatLength(value * unitMs), unit: inHours ? t('hours (axis unit)') : t('min (axis unit)'),
    },
    {
      key: 'new-players', title: t('New players per day'), summary: t('{n} in total', { n: formatCount(totals.new_installs) }),
      points: days.map(day => ({ date: day.day, value: day.new_installs })), format: formatCount, unit: '',
    },
  ];
  return <>
    <Tiles tiles={tiles} label={t('Headline numbers')} />
    <div className="wl-chart-grid">
      {charts.map(chart => <ChartCard key={chart.key} title={chart.title} summary={chart.summary} testId={`play-chart-${chart.key}`}
        table={<ChartTable title={chart.title} points={chart.points} format={chart.format} />}>
        <TrendChart title={chart.title} points={chart.points} format={chart.format} unit={chart.unit} valueLabel={false} />
      </ChartCard>)}
    </div>
    <Definitions />
  </>;
}

function Definitions() {
  useLocale();
  return <ul className="wl-footnote pa-definitions">
    <li>{t('A player is one install of the game: an anonymous random id made on first run. Two devices are two players; nobody is identified.')}</li>
    <li>{t('Play time and session length count active play only. Time spent idle, paused or in the background is left out.')}</li>
    <li>{t('A day is the player\'s own calendar day, not the server\'s.')}</li>
  </ul>;
}

function SessionsTab({ appId, data, request, first }: { first: React.ReactNode; appId: string; data: PlaySessions; request: Record<string, string | undefined> }) {
  useLocale();
  const { totals } = data;
  const [rows, setRows] = useState<PlaySessionRow[]>(data.list);
  const [next, setNext] = useState<string | null>(data.next_before);
  const [more, setMore] = useState<{ loading: boolean; error: string }>({ loading: false, error: '' });
  const [open, setOpen] = useState<string | null>(null);
  const loadMore = async () => {
    if (!next || more.loading) return;
    setMore({ loading: true, error: '' });
    try {
      const page = await playApi.sessions(appId, { ...request, before: next });
      setRows(previous => [...previous, ...page.list.filter(row => !previous.some(item => item.session_id === row.session_id))]);
      setNext(page.next_before);
      setMore({ loading: false, error: '' });
    } catch (error) {
      setMore({ loading: false, error: error instanceof Error ? error.message : String(error) });
    }
  };
  const tiles: Tile[] = [
    { key: 'sessions', label: t('Sessions'), value: formatCount(totals.sessions) },
    { key: 'median', label: t('Typical session'), value: formatLength(totals.median_active_ms), note: t('Half are shorter, half longer') },
    { key: 'p90', label: t('Long session'), value: formatLength(totals.p90_active_ms), note: t('9 in 10 are this long or shorter') },
    { key: 'play-time', label: t('Play time'), value: formatLength(totals.active_ms_sum), note: t('Active play, all sessions together') },
    { key: 'abnormal', label: t('Ended abnormally'), value: formatCount(totals.abnormal_sessions), note: t('{share} of sessions', { share: formatPercent(totals.sessions ? totals.abnormal_sessions / totals.sessions : null) }) },
  ];
  const bands = lengthBands(data.length.edges_ms);
  const sessionsUnit = (count: number) => t('{n} sessions', { n: formatCount(count) });
  const playersUnit = (count: number) => t('{n} players', { n: formatCount(count) });
  return <>
    <Tiles tiles={tiles} label={t('Headline numbers')} />
    <div className="pa-bars-grid">
      <BarList testId="play-length" title={t('Session length')} summary={t('Active play per session')} unit={sessionsUnit}
        rows={data.length.buckets.map((count, index) => ({ key: String(index), label: bands[index] ?? String(index), count }))} />
      <BarList testId="play-ends" title={t('How sessions ended')} summary={t('Marked ends are the ones the game did not close itself')} unit={sessionsUnit}
        rows={endRows(totals.end_reasons).map(row => ({ key: row.reason, label: endLabel(row.reason), count: row.count, flag: row.abnormal ? t('abnormal') : undefined, hint: endHint(row.reason) }))} />
      <BarList testId="play-per-player" title={t('Sessions per player')} unit={playersUnit}
        summary={data.per_install.median_sessions === null ? undefined : t('A typical player had {n} in this period', { n: formatCount(data.per_install.median_sessions) })}
        rows={[
          { key: 'one', label: t('1 session'), count: data.per_install.one }, { key: 'two', label: t('2 sessions'), count: data.per_install.two },
          { key: 'few', label: t('3 to 5 sessions'), count: data.per_install.three_to_five }, { key: 'many', label: t('6 or more sessions'), count: data.per_install.six_or_more },
        ]} />
    </div>
    {first}
    <section className="wl-section" aria-labelledby="play-latest-title">
      <div className="wl-section-head">
        <h2 id="play-latest-title">{t('Latest sessions')}</h2>
        <p className="wl-muted">{t('{shown} of {total}, newest first', { shown: formatCount(rows.length), total: formatCount(totals.sessions) })}</p>
      </div>
      <div className="pa-table-wrap">
        <table className="wl-table pa-sessions" data-testid="play-sessions-table">
          <thead><tr>
            <th scope="col">{t('Started (player\'s time)')}</th><th scope="col" className="is-num">{t('Played')}</th><th scope="col">{t('Ended (session)')}</th>
            <th scope="col">{t('Build')}</th><th scope="col">{t('System')}</th><th scope="col">{t('Reached (section)')}</th><th scope="col" className="is-num">{t('Fails')}</th>
          </tr></thead>
          <tbody>
            {rows.map(row => {
              const abnormal = ['crash', 'abnormal', 'unknown'].includes(row.end_reason);
              return <tr key={row.session_id}>
                <th scope="row" data-label={t('Started (player\'s time)')}>
                  <button type="button" className="pa-row-open" onClick={() => setOpen(row.session_id)}
                    aria-label={t('Session started {when}: details', { when: formatStart(row.started_at, row.tz_min) })}>
                    {formatStart(row.started_at, row.tz_min)}
                  </button>
                  <span className="pa-sub">{formatUtcOffset(row.tz_min)}</span>
                </th>
                <td className="is-num" data-label={t('Played')}>{formatLength(row.active_ms)}</td>
                <td data-label={t('Ended (session)')}>
                  <Tag tone={abnormal ? 'alert' : row.end_reason ? 'neutral' : 'wait'} glyph={abnormal ? '!' : row.end_reason ? undefined : '…'} title={endHint(row.end_reason) || undefined}>{endLabel(row.end_reason)}</Tag>
                </td>
                <td data-label={t('Build')}><span className="pa-cell">{row.version || '—'}<span className="pa-sub">{channelLabel(row.channel)}</span></span></td>
                <td data-label={t('System')}>{row.os || '—'}</td>
                <td data-label={t('Reached (section)')}>{row.end_main ? <span className="wl-mono">{row.end_main}</span> : '—'}</td>
                <td className="is-num" data-label={t('Fails')}>{formatCount(row.fails)}</td>
              </tr>;
            })}
          </tbody>
        </table>
      </div>
      {more.error && <p className="wl-form-error" role="alert"><span aria-hidden="true">! </span>{more.error}</p>}
      {next && <button type="button" className="wl-btn wl-load-more" onClick={loadMore} disabled={more.loading}>{more.loading ? t('Loading…') : t('Show older sessions')}</button>}
    </section>
    <Definitions />
    {open && <SessionSheet key={open} appId={appId} sessionId={open} onClose={() => setOpen(null)} />}
  </>;
}
