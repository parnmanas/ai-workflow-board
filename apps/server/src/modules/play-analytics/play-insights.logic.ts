import type { PlayAnalysis, PlayInsight, PlayRate } from './play-analysis.types';
import type { Session } from './play-analysis.logic';
import { median, PLAY_ABNORMAL_ENDS } from './play-rollup.logic';

const pct = (x: number) => (100 * x).toFixed(1) + '%';
/** Two-sided pooled two-proportion test. Small groups and degenerate comparisons cannot trigger a finding. */
function different(a: PlayRate, b: PlayRate) {
  if (a.small || b.small || a.rate == null || b.rate == null) return false;
  const p = (a.count + b.count) / (a.n + b.n);
  return Math.abs(a.rate - b.rate) > 1.96 * Math.sqrt(p * (1 - p) * (1 / a.n + 1 / b.n));
}

export function playInsights(data: PlayAnalysis, sessions: Session[]): PlayInsight[] {
  const items: PlayInsight[] = [];
  const eligible = data.sections.filter(s => s.installs >= 30 && s.source !== 'retired');
  const main = eligible.filter(s => s.lane === 'main' && !s.churn.small);
  const baseline = median(main.map(s => s.churn.rate!));
  const failures = median(eligible.map(s => s.fails / s.visits));
  const abnormal = sessions.filter(s => PLAY_ABNORMAL_ENDS.some(reason => s.end_reason === reason)).length / sessions.length;
  const byVersion = [...new Set(sessions.map(s => s.version))].filter(Boolean).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const [previous, version] = byVersion.slice(-2);
  const early = data.early_exit;
  if (!early.small && early.rate! >= 0.2) {
    items.push({ rule: 'early', section: null, n: early.n, score: early.count * early.rate!,
      params: { value: early.rate!, baseline: 0.2 }, text: pct(early.rate!) + ' of first sessions ended within five active minutes.' });
  }
  for (const s of eligible) {
    const push = (rule: PlayInsight['rule'], n: number, affected: number, value: number, base: number, text: string,
      extra: Partial<PlayInsight['params']> = {}, gap = Math.abs(value - base)) => {
      if (n < 30) return;
      items.push({ rule, section: s.section_id, n, score: Math.min(s.installs, affected) * gap,
        params: { value, baseline: base, ...extra }, text: s.section_id + ' — ' + text });
    };
    const churn = s.churn.rate;
    if (s.lane === 'main' && baseline != null && churn != null && churn >= 1.5 * baseline && churn >= baseline + 0.1) {
      push('churn', s.churn.n, s.churn.count, churn, baseline,
        pct(s.stopped.rate!) + ' stopped here on arrival day. Of resolved stops, ' + pct(churn) + ' did not return in ' + data.churn_days + ' days.');
    }
    const a = s.reached_d1, b = s.missed_d1;
    if (s.lane === 'main' && different(a, b) && Math.abs(a.rate! - b.rate!) >= 0.1) {
      push('d1', a.n + b.n, Math.min(a.n, b.n), a.rate!, b.rate!,
        'D1 was ' + pct(a.rate!) + ' with first-session reach and ' + pct(b.rate!) + ' without it.');
    }
    const perVisit = s.fails / s.visits;
    if (failures != null && perVisit > 0 && perVisit >= 2 * failures) {
      const cause = s.fail_causes[0]?.name;
      push('fail', s.visits, s.fails, perVisit, failures,
        perVisit.toFixed(2) + ' failures per visit.' + (cause ? ' Top cause was ' + cause + '.' : ''), { cause }, Math.min(1, perVisit - failures));
    }
    if (s.stuck.rate != null && s.stuck.rate >= 0.2) {
      push('stuck', s.stuck.n, s.stuck.count, s.stuck.rate, 0.2,
        pct(s.stuck.rate) + ' went over ' + s.stuck_threshold_ms / 1000 + ' active seconds without progress.', {}, s.stuck.rate);
    }
    const target = (s.expect_seconds ?? 0) * 1000;
    const typical = s.median_active_ms!;
    if (target && (typical > target * 1.5 || typical < target * 0.5)) {
      push('duration', s.visits, s.installs, typical, target,
        'Median active time was ' + typical / 1000 + 's against a target of ' + target / 1000 + 's.', {}, Math.min(1, Math.abs(typical / target - 1)));
    }
    const tech = s.abnormal_stops / s.stopped.count;
    if (tech > 0 && tech >= 2 * abnormal) {
      push('abnormal', s.stopped.count, s.abnormal_stops, tech, abnormal,
        pct(tech) + ' of first-day stops ended abnormally vs ' + pct(abnormal) + ' of all sessions.');
    }
    if (s.low_fps.rate != null && s.low_fps.rate >= 0.2) {
      push('fps', s.low_fps.n, s.low_fps.count, s.low_fps.rate, 0.2,
        '5th percentile FPS fell below 30 in ' + pct(s.low_fps.rate) + ' of measured sessions.', {}, s.low_fps.rate);
    }
    const old = s.versions.find(r => r.version === previous)?.completion;
    const next = s.versions.find(r => r.version === version)?.completion;
    if (old && next && different(old, next) && next.rate! < old.rate!) {
      push('regression', next.n, next.n - next.count, next.rate!, old.rate!,
        'Completion fell from ' + pct(old.rate!) + ' in ' + previous + ' to ' + pct(next.rate!) + ' in ' + version + '.', { version, previous });
    }
  }
  return items.sort((a, b) => b.score - a.score || a.rule.localeCompare(b.rule)).slice(0, 5);
}
