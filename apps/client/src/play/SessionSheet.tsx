import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React from 'react';
import { Sheet, StateView, Tag, useLoad } from '../wellness/ui';
import { playApi } from './api';
import { actorLabel, channelLabel, endHint, endLabel, formatCount, formatLength, formatOffset, formatStart, formatUtcOffset, laneLabel, outcomeLabel } from './logic';
import { PlayLoadError } from './parts';
import type { PlayVisit } from './types';

function Timeline({ visits, duration }: { visits: PlayVisit[]; duration: number }) {
  useLocale();
  const span = Math.max(1, duration, ...visits.map(visit => visit.exit_ms ?? visit.enter_ms + visit.dur_ms));
  return <figure className="pa-timeline" data-testid="play-timeline">
    <figcaption>{t('Elapsed time by lane')} <span className="wl-num">{formatOffset(0)} – {formatOffset(span)}</span></figcaption>
    {['main', 'side', 'place'].map(lane => {
      const items = visits.filter(visit => visit.lane === lane);
      if (!items.length) return null;
      return <div key={lane} className="pa-lane">
        <span>{laneLabel(lane)}</span>
        <div className="pa-lane-track" aria-hidden="true">{items.map(visit => {
          const end = visit.exit_ms ?? Math.max(duration, visit.enter_ms + visit.dur_ms);
          return <span key={visit.visit} title={`${visit.section_id} · ${formatOffset(visit.enter_ms)} – ${formatOffset(end)}`}
            style={{ left: `${100 * visit.enter_ms / span}%`, width: `${100 * (end - visit.enter_ms) / span}%` }} />;
        })}</div>
      </div>;
    })}
  </figure>;
}

/** One session: what it was, how long each kind of time was, and the sections it passed through, in order. */
export default function SessionSheet({ appId, sessionId, onClose }: { appId: string; sessionId: string; onClose(): void }) {
  useLocale();
  const detail = useLoad(() => playApi.session(appId, sessionId), [appId, sessionId]);
  const session = detail.data?.session;
  const visits = detail.data?.visits ?? [];
  const abnormal = !!session && ['crash', 'abnormal', 'unknown'].includes(session.end_reason);
  const facts: Array<[string, React.ReactNode]> = session ? [
    [t('Played'), formatLength(session.active_ms)],
    [t('From start to end'), formatLength(session.dur_ms)],
    [t('Idle (play time)'), formatLength(session.idle_ms)],
    [t('Paused (play time)'), formatLength(session.pause_ms)],
    [t('In the background'), formatLength(session.bg_ms)],
    [t('Build'), <>{session.version || '—'}{session.commit_sha && <span className="pa-sub wl-mono">{session.commit_sha.slice(0, 10)}</span>}</>],
    [t('Channel (build)'), channelLabel(session.channel)],
    [t('Played by'), <>{actorLabel(session.actor_kind)}{session.internal && <span className="pa-sub">{t('team machine')}</span>}</>],
    [t('System'), <>{session.os || '—'}{session.os_ver && <span className="pa-sub">{session.os_ver}</span>}</>],
    [t('Graphics'), session.gpu || '—'],
    [t('Language'), session.locale || '—'],
    [t('Player\'s session number'), session.n ? formatCount(session.n) : '—'],
    [t('Fails'), formatCount(session.fails)],
    [t('Frame rate'), session.fps_avg === null ? '—' : t('{n} fps on average', { n: formatCount(Math.round(session.fps_avg)) })],
  ] : [];
  return <Sheet onClose={onClose} title={session ? formatStart(session.started_at, session.tz_min) : t('Session')}
    description={session ? t('Player\'s local time ({offset}) · install {install}…', { offset: formatUtcOffset(session.tz_min), install: session.install }) : undefined}
    footer={<button type="button" className="wl-btn" onClick={onClose}>{t('Close')}</button>}>
    {detail.error && !detail.data ? <PlayLoadError error={detail.error} onRetry={detail.reload} />
      : !session ? <StateView kind="loading" title={t('Loading play analytics…')} />
        : <div className="pa-session" data-testid="play-session">
          <p className="pa-session-end">
            <Tag tone={abnormal ? 'alert' : session.end_reason ? 'neutral' : 'wait'} glyph={abnormal ? '!' : session.end_reason ? undefined : '…'}>{endLabel(session.end_reason)}</Tag>
            {endHint(session.end_reason) && <span className="wl-muted">{endHint(session.end_reason)}</span>}
          </p>
          {!session.has_start && <p className="wl-note">{t('The start of this session has not arrived, so its build and system are unknown.')}</p>}
          <dl className="wl-stats is-wide pa-facts">
            {facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
          </dl>
          <section className="wl-section" aria-labelledby="play-visits-title">
            <h2 id="play-visits-title">{t('Sections passed through')}</h2>
            {visits.length === 0 ? <p className="wl-muted">{t('This session reported no sections.')}</p>
              : <>
                <Timeline visits={visits} duration={session.dur_ms} />
                <div className="pa-table-wrap">
                  <table className="wl-table pa-visits" data-testid="play-visits-table">
                    <thead><tr>
                      <th scope="col">{t('Section (game)')}</th><th scope="col" className="is-num">{t('Entered at')}</th><th scope="col" className="is-num">{t('Played')}</th>
                      <th scope="col">{t('Outcome')}</th><th scope="col" className="is-num">{t('Fails')}</th>
                    </tr></thead>
                    <tbody>
                      {visits.map(visit => <tr key={visit.visit}>
                        <th scope="row"><span className="wl-mono">{visit.section_id}</span><span className="pa-sub">{laneLabel(visit.lane)}</span></th>
                        <td className="is-num">{formatOffset(visit.enter_ms)}</td>
                        <td className="is-num">{formatLength(visit.active_ms)}</td>
                        <td>{outcomeLabel(visit.outcome)}</td>
                        <td className="is-num">{formatCount(visit.fails)}</td>
                      </tr>)}
                    </tbody>
                  </table>
                </div>
              </>}
          </section>
        </div>}
  </Sheet>;
}
