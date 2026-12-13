import React, { useId, useMemo, useState } from 'react';
import { t as translate } from '../i18n/core';
import { useLocale } from '../i18n/react';
import DeclareRuntimeSection from '../components/runtime/DeclareRuntimeSection';
import { useHostNames } from '../runtime/useHostNames';
import { specSummary } from '../runtime/runtimeSpec';
import { assigneeDisplayName } from '../tickets/assignee';
import {
  defaultScheduleForm, describeSchedule, scheduleFormFrom, scheduleFormProblem, scheduleInput, timezoneOptions, weekdayName,
  type ScheduleForm,
} from './logic';
import type { ReportScheduleKind, ReportTopic, ReportTopicInput } from './types';

/**
 * The report topic form (docs/reports.md): name, what to report on, the cadence and the writer agent.
 * Used to create a topic and, on the topic's Settings tab, to change one. Only the owner picks the agent
 * — it runs on the owner's Runtime Host — so an editor sees it read-only. The server checks everything again.
 */

const KINDS: Array<{ kind: ReportScheduleKind; label: () => string }> = [
  { kind: 'daily', label: () => translate('Daily') },
  { kind: 'weekly', label: () => translate('Weekly') },
  { kind: 'monthly', label: () => translate('Monthly') },
  { kind: 'cron', label: () => translate('Custom') },
];
/** Monday first, the way people plan a week. */
const WEEK = [1, 2, 3, 4, 5, 6, 0];
const MONTH_DAYS = Array.from({ length: 28 }, (_, i) => i + 1);

/** The owner's view of an agent spec: its display name and `Host/cli:model @folder`. */
export function AgentSpecLabel({ spec, empty }: { spec: Record<string, any> | null | undefined; empty: string }) {
  useLocale();
  const hostNames = useHostNames();
  if (!spec) return <span className="rp-hint">{empty}</span>;
  const hostName = spec.manager_agent_id ? hostNames[spec.manager_agent_id] : undefined;
  const summary = specSummary(spec, hostName);
  return (
    <span className="rp-agent">
      <strong>{assigneeDisplayName(spec, hostNames) || summary}</strong>
      <span className="rp-hint">{summary}</span>
    </span>
  );
}

/** Anyone's view of the agent: the server's `<Host>/<label>` and the CLI and model. */
export function AgentText({ agent }: { agent: ReportTopic['agent'] }) {
  useLocale();
  if (!agent) return <span className="rp-hint">{translate('No agent chosen')}</span>;
  return (
    <span className="rp-agent">
      <strong>{agent.label}</strong>
      <span className="rp-hint">{agent.model ? `${agent.cli} · ${agent.model}` : agent.cli}</span>
    </span>
  );
}

export function ReportTopicForm({
  topic,
  accountId,
  busy,
  error,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  /** The topic being changed; absent when creating one. */
  topic?: ReportTopic | null;
  /** Account a new topic (and its agent) belongs to. */
  accountId: string | null;
  busy: boolean;
  /** What the server said about the last save. */
  error?: string | null;
  submitLabel: string;
  onSubmit(input: ReportTopicInput): void;
  onCancel?(): void;
}) {
  useLocale();
  const ids = useId();
  const owner = !topic || topic.access === 'owner';
  const initialAgent = topic?.agent_runtime ?? null;
  const [name, setName] = useState(topic?.name ?? '');
  const [instructions, setInstructions] = useState(topic?.instructions ?? '');
  const [schedule, setSchedule] = useState<ScheduleForm>(() => (topic ? scheduleFormFrom(topic.schedule) : defaultScheduleForm()));
  const [agent, setAgent] = useState<Record<string, any> | null>(initialAgent);
  const [problem, setProblem] = useState<string | null>(null);
  const zones = useMemo(() => timezoneOptions(schedule.timezone), [schedule.timezone]);
  const agentAccount = topic?.account_id ?? accountId;
  const set = (patch: Partial<ScheduleForm>) => { setSchedule((current) => ({ ...current, ...patch })); setProblem(null); };

  const preview = scheduleFormProblem(schedule) ? '' : describeSchedule({
    kind: schedule.kind, cron: schedule.cron, timezone: schedule.timezone, time: schedule.time, weekdays: schedule.weekdays, month_day: schedule.monthDay,
  }, schedule.timezone);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    let issue: string | null = null;
    if (!name.trim()) issue = translate('Give the topic a name.');
    else if (!instructions.trim()) issue = translate('Say what the report should cover.');
    else issue = scheduleFormProblem(schedule);
    if (!issue && owner && !agent) issue = translate('Choose the agent that writes the report.');
    setProblem(issue);
    if (issue) return;
    const input: ReportTopicInput = { name: name.trim(), instructions: instructions.trim(), schedule: scheduleInput(schedule) };
    if (owner && agent && (!topic || JSON.stringify(agent) !== JSON.stringify(initialAgent))) input.agent_runtime = agent;
    onSubmit(input);
  };

  const toggleDay = (day: number) => set({
    weekdays: schedule.weekdays.includes(day) ? schedule.weekdays.filter((d) => d !== day) : [...schedule.weekdays, day],
  });

  return (
    <form className="rp-form" onSubmit={submit} noValidate>
      <div className="ui-field">
        <label htmlFor={`${ids}-name`}>{translate('Topic')}</label>
        <input id={`${ids}-name`} className="ui-input" value={name} maxLength={120} autoComplete="off"
          placeholder={translate('e.g. AI industry news')} onChange={(e) => { setName(e.target.value); setProblem(null); }} />
      </div>

      <div className="ui-field">
        <label htmlFor={`${ids}-instructions`}>{translate('What to report on')}</label>
        <textarea id={`${ids}-instructions`} className="ui-textarea" rows={6} value={instructions}
          placeholder={translate('What to research, which sources to prefer, and how the report should read.')}
          onChange={(e) => { setInstructions(e.target.value); setProblem(null); }} />
        <span className="rp-hint">{translate('The agent also reads the previous reports, so it can say what changed.')}</span>
      </div>

      <div className="ui-field" role="group" aria-labelledby={`${ids}-schedule`}>
        <span id={`${ids}-schedule`} className="rp-label">{translate('Frequency')}</span>
        <div className="rp-segment">
          {KINDS.map(({ kind, label }) => (
            <button key={kind} type="button" className="ui-chip" aria-pressed={schedule.kind === kind} onClick={() => set({ kind })}>
              {label()}
            </button>
          ))}
        </div>
        {schedule.kind === 'weekly' && (
          <div className="rp-segment" role="group" aria-label={translate('Days')}>
            {WEEK.map((day) => (
              <button key={day} type="button" className="ui-chip rp-day" aria-pressed={schedule.weekdays.includes(day)}
                aria-label={weekdayName(day, 'long')} onClick={() => toggleDay(day)}>
                {weekdayName(day)}
              </button>
            ))}
          </div>
        )}
        <div className="rp-row">
          {schedule.kind === 'cron' ? (
            <div className="ui-field">
              <label htmlFor={`${ids}-cron`}>{translate('Cron expression')}</label>
              <input id={`${ids}-cron`} className="ui-input rp-mono" value={schedule.cron} autoComplete="off" spellCheck={false}
                placeholder="0 9 * * 1-5" onChange={(e) => set({ cron: e.target.value })} />
            </div>
          ) : (
            <div className="ui-field rp-time">
              <label htmlFor={`${ids}-time`}>{translate('Time')}</label>
              <input id={`${ids}-time`} className="ui-input" type="time" value={schedule.time} onChange={(e) => set({ time: e.target.value })} />
            </div>
          )}
          {schedule.kind === 'monthly' && (
            <div className="ui-field rp-time">
              <label htmlFor={`${ids}-day`}>{translate('Day of month')}</label>
              <select id={`${ids}-day`} className="ui-select" value={schedule.monthDay} onChange={(e) => set({ monthDay: Number(e.target.value) })}>
                {MONTH_DAYS.map((day) => <option key={day} value={day}>{day}</option>)}
              </select>
            </div>
          )}
          <div className="ui-field">
            <label htmlFor={`${ids}-zone`}>{translate('Time zone')}</label>
            <select id={`${ids}-zone`} className="ui-select" value={schedule.timezone} onChange={(e) => set({ timezone: e.target.value })}>
              {zones.map((zone) => <option key={zone} value={zone}>{zone}</option>)}
            </select>
          </div>
        </div>
        {preview && <span className="rp-hint" aria-live="polite">{preview}</span>}
        {schedule.kind === 'cron' && <span className="rp-hint">{translate('Minute, hour, day of month, month, weekday. At most once an hour.')}</span>}
      </div>

      <div className="ui-field" role="group" aria-labelledby={`${ids}-agent`}>
        <span id={`${ids}-agent`} className="rp-label">{translate('Writer agent')}</span>
        {owner ? (
          <>
            <AgentSpecLabel spec={agent} empty={translate('Not chosen yet')} />
            {agentAccount ? (
              <DeclareRuntimeSection
                // Re-open fresh once a spec is chosen or cleared, so the editor never holds a stale draft.
                key={`${agentAccount}:${agent ? 'set' : 'none'}`}
                accountId={agentAccount}
                initialValue={agent}
                defaultOpen={!agent}
                onResolved={(spec) => { setAgent(spec); setProblem(null); }}
              />
            ) : (
              <div className="ui-callout" data-tone="warn">{translate('Choose an account first.')}</div>
            )}
            <span className="rp-hint">{translate('Runs on your Runtime Host and hands the report in through AWB MCP, so choose a CLI that has AWB MCP.')}</span>
          </>
        ) : (
          <>
            <AgentText agent={topic?.agent ?? null} />
            <span className="rp-hint">{translate('Only the owner can change the agent — it runs on their Runtime Host.')}</span>
          </>
        )}
      </div>

      {(problem || error) && <div className="ui-callout" data-tone="fail" role="alert">{problem || error}</div>}
      <div className="rp-actions">
        {onCancel && <button type="button" className="ui-btn" onClick={onCancel} disabled={busy}>{translate('Cancel')}</button>}
        <button type="submit" className="ui-btn ui-btn-primary" disabled={busy}>{busy ? translate('Saving…') : submitLabel}</button>
      </div>
    </form>
  );
}
