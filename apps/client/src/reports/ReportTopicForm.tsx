import React, { useEffect, useId, useMemo, useState } from 'react';
import { t as translate } from '../i18n/core';
import { useLocale } from '../i18n/react';
import RuntimeSpecEditor from '../components/runtime/RuntimeSpecEditor';
import RuntimeModelSelect from '../components/runtime/RuntimeModelSelect';
import EffortSelect from '../components/runtime/EffortSelect';
import { Select } from '../components/common';
import { cliEffortKeys, cliLabel } from '../cli/catalog';
import { effortAfterModelChange } from '../cli/hostEfforts';
import { useHostNames } from '../runtime/useHostNames';
import { useRuntimeHosts } from '../runtime/useRuntimeHosts';
import { emptyRuntimeSpec, isRuntimeSpecComplete, specSummary, type RuntimeSpecDraft } from '../runtime/runtimeSpec';
import { assigneeDisplayName } from '../tickets/assignee';
import { reportsApi } from './api';
import {
  defaultScheduleForm, describeSchedule, reportErrorText, scheduleFormFrom, scheduleFormProblem, scheduleInput, timezoneOptions, weekdayName, writingTimeLabel,
  type ScheduleForm,
} from './logic';
import type { ReportAgentChoices, ReportAgentSettings, ReportScheduleKind, ReportTopic, ReportTopicInput } from './types';

/**
 * The report topic form (docs/reports.md): name, what to report on, the cadence and the writer agent.
 * Used to create a topic and, on the topic's Settings tab, to change one. The owner edits the whole agent (it runs
 * on their Runtime Host); an editor changes its CLI, model and effort on that host. The server checks everything again.
 */

const KINDS: Array<{ kind: ReportScheduleKind; label: () => string }> = [
  { kind: 'daily', label: () => translate('Daily') },
  { kind: 'weekly', label: () => translate('Weekly') },
  { kind: 'monthly', label: () => translate('Monthly') },
  { kind: 'cron', label: () => translate('Custom') },
];
/** Monday first, the way people plan a week. */
const WEEK = [1, 2, 3, 4, 5, 6, 0];
const TIMEOUT_PRESETS = [30, 60, 120, 240, 480];
const MONTH_DAYS = Array.from({ length: 28 }, (_, i) => i + 1);

/** `cli · model · effort` — the parts that are set. */
function agentLine(cli: string, model: string | null | undefined, effort: string | null | undefined): string {
  return [cli, model, effort ? translate('Effort {0}', { 0: effort }) : ''].filter(Boolean).join(' · ');
}

/** The owner's view of an agent spec: its display name and `Host/cli:model @folder`. */
export function AgentSpecLabel({ spec, empty }: { spec: Record<string, any> | null | undefined; empty: string }) {
  useLocale();
  const hostNames = useHostNames();
  if (!spec) return <span className="rp-hint">{empty}</span>;
  const hostName = spec.manager_agent_id ? hostNames[spec.manager_agent_id] : undefined;
  const summary = specSummary(spec, hostName);
  const effort = spec.runtime_config?.extra?.effort;
  return (
    <span className="rp-agent">
      <strong>{assigneeDisplayName(spec, hostNames) || summary}</strong>
      <span className="rp-hint">{typeof effort === 'string' && effort ? `${summary} · ${translate('Effort {0}', { 0: effort })}` : summary}</span>
    </span>
  );
}

/** Anyone's view of the agent: the server's `<Host>/<label>` and the CLI, model and effort. */
export function AgentText({ agent }: { agent: ReportTopic['agent'] }) {
  useLocale();
  if (!agent) return <span className="rp-hint">{translate('No agent chosen')}</span>;
  return (
    <span className="rp-agent">
      <strong>{agent.label}</strong>
      <span className="rp-hint">{agentLine(agent.cli, agent.model, agent.effort)}</span>
    </span>
  );
}

/**
 * The writer's CLI, model and effort for an editor: the choices of the owner's Runtime Host, read through the topic
 * (an editor of another Account cannot open that host). Same model and effort pickers as every agent form.
 */
function WriterSettingsFields({ topicId, accountId, value, onChange, disabled }: {
  topicId: string;
  accountId: string | null;
  value: ReportAgentSettings;
  onChange(value: ReportAgentSettings): void;
  disabled: boolean;
}) {
  useLocale();
  const ids = useId();
  const [choices, setChoices] = useState<ReportAgentChoices | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setError(null);
    reportsApi.agentChoices(accountId, topicId).then(
      (result) => { if (!cancelled) setChoices(result); },
      (err) => { if (!cancelled) setError(reportErrorText(err)); },
    );
    return () => { cancelled = true; };
  }, [accountId, topicId]);
  const view = choices?.models ?? null;
  const clis = choices?.clis ?? [value.cli];
  const set = (patch: Partial<ReportAgentSettings>) => onChange({ ...value, ...patch });
  return (
    <div className="rp-agent-fields">
      <Select id={`${ids}-cli`} label="CLI" value={value.cli} disabled={disabled || !choices} options={[
        ...clis.map((cli) => ({ value: cli, label: cliLabel(cli) })),
      ]} onChange={(e: React.ChangeEvent<HTMLSelectElement>) => set({ cli: e.target.value, model: null, effort: null })} />
      <RuntimeModelSelect models={view?.models[value.cli] ?? []} labels={view?.labels?.[value.cli] ?? {}}
        label={translate('Model')} value={value.model} disabled={disabled || !choices} style={{ width: '100%' }}
        onChange={(model) => set({ model: model || null, effort: effortAfterModelChange(view, value.cli, model || null, value.effort) })} />
      <EffortSelect id={`${ids}-effort`} view={view} cli={value.cli} model={value.model} value={value.effort}
        disabled={disabled || !choices} launch={cliEffortKeys(value.cli).includes('effort')} loading={!choices && !error}
        onChange={(effort) => set({ effort })} />
      {error && <div className="ui-callout" data-tone="warn" role="alert">{error}</div>}
    </div>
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
  children,
}: {
  children?: React.ReactNode;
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
  const initialMinutes = topic?.run_timeout_minutes ?? null;
  const [timeoutChoice, setTimeoutChoice] = useState(initialMinutes == null ? '' : TIMEOUT_PRESETS.includes(initialMinutes) ? String(initialMinutes) : 'custom');
  const [customMinutes, setCustomMinutes] = useState(String(initialMinutes ?? ''));
  const [schedule, setSchedule] = useState<ScheduleForm>(() => (topic ? scheduleFormFrom(topic.schedule) : defaultScheduleForm()));
  // The owner edits the agent in place: the draft is what Save sends (no separate "use these settings" step).
  const initialDraft = useMemo<RuntimeSpecDraft>(() => ({ ...emptyRuntimeSpec(), ...(initialAgent ?? {}) }), [initialAgent]);
  const [draft, setDraft] = useState<RuntimeSpecDraft>(initialDraft);
  const [editingAgent, setEditingAgent] = useState(owner && !initialAgent);
  // An editor changes the writer's CLI, model and effort only.
  const initialSettings = useMemo<ReportAgentSettings | null>(() => (topic?.agent
    ? { cli: topic.agent.cli, model: topic.agent.model ?? null, effort: topic.agent.effort ?? null } : null), [topic]);
  const [settings, setSettings] = useState<ReportAgentSettings | null>(initialSettings);
  const [problem, setProblem] = useState<string | null>(null);
  const zones = useMemo(() => timezoneOptions(schedule.timezone), [schedule.timezone]);
  const agentAccount = topic?.account_id ?? accountId;
  const { hosts, loading: hostsLoading, error: hostsError } = useRuntimeHosts(owner && editingAgent && !!agentAccount, agentAccount ?? undefined);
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
    const minutes = timeoutChoice === '' ? null : Number(timeoutChoice === 'custom' ? customMinutes : timeoutChoice);
    if (!issue && minutes != null && (!Number.isInteger(minutes) || minutes < 10 || minutes > 1440)) {
      issue = translate('Enter a whole number of minutes from 10 to 1440.');
    }
    if (!issue && owner && editingAgent && !isRuntimeSpecComplete(draft)) {
      issue = initialAgent ? translate('Host·CLI·절대경로를 모두 입력하세요') : translate('Choose the agent that writes the report.');
    }
    setProblem(issue);
    if (issue) return;
    const input: ReportTopicInput = { name: name.trim(), instructions: instructions.trim(), schedule: scheduleInput(schedule) };
    if (minutes !== initialMinutes) input.run_timeout_minutes = minutes;
    if (owner && editingAgent && (!topic || JSON.stringify(draft) !== JSON.stringify(initialDraft))) input.agent_runtime = draft;
    if (!owner && settings && JSON.stringify(settings) !== JSON.stringify(initialSettings)) input.agent_settings = settings;
    onSubmit(input);
  };

  const toggleDay = (day: number) => set({
    weekdays: schedule.weekdays.includes(day) ? schedule.weekdays.filter((d) => d !== day) : [...schedule.weekdays, day],
  });

  const fields = (
    <>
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

      <div className="ui-field rp-schedule" role="group" aria-labelledby={`${ids}-schedule`}>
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

      <div className="ui-field rp-timeout">
        <div className="rp-row">
          <div className="ui-field">
            <label htmlFor={`${ids}-timeout`}>{translate('Writing time limit')}</label>
            <select id={`${ids}-timeout`} className="ui-select" value={timeoutChoice} disabled={busy}
              onChange={(e) => { setTimeoutChoice(e.target.value); setProblem(null); }}>
              <option value="">{writingTimeLabel(null)}</option>
              {TIMEOUT_PRESETS.map((minutes) => <option key={minutes} value={minutes}>{writingTimeLabel(minutes)}</option>)}
              <option value="custom">{translate('Custom')}</option>
            </select>
          </div>
          {timeoutChoice === 'custom' && (
            <div className="ui-field">
              <label htmlFor={`${ids}-minutes`}>{translate('Minutes (10–1440)')}</label>
              <input id={`${ids}-minutes`} className="ui-input" type="number" inputMode="numeric" min={10} max={1440} step={1}
                value={customMinutes} disabled={busy} onChange={(e) => { setCustomMinutes(e.target.value); setProblem(null); }} />
            </div>
          )}
        </div>
        <span className="rp-hint">{translate('Changes apply from the next run.')}</span>
      </div>

      <div className="ui-field rp-writer" role="group" aria-labelledby={`${ids}-agent`}>
        <div className="rp-agent-head">
          <span id={`${ids}-agent`} className="rp-label">{translate('Writer agent')}</span>
          {owner && initialAgent && (
            <button type="button" className="ui-link" disabled={busy} onClick={() => {
              // Leaving the editor drops the draft — what is saved stays the agent.
              if (editingAgent) setDraft(initialDraft);
              setEditingAgent(!editingAgent);
              setProblem(null);
            }}>{editingAgent ? translate('Keep current agent') : translate('Change')}</button>
          )}
        </div>
        {owner ? (
          <>
            {!editingAgent && <AgentSpecLabel spec={initialAgent} empty={translate('Not chosen yet')} />}
            {editingAgent && (agentAccount ? (
              <RuntimeSpecEditor value={draft} onChange={(next) => { setDraft(next); setProblem(null); }}
                hosts={hosts} hostsLoading={hostsLoading} hostsError={hostsError} accountId={agentAccount} disabled={busy} />
            ) : (
              <div className="ui-callout" data-tone="warn">{translate('Choose an account first.')}</div>
            ))}
            <span className="rp-hint">{translate('Runs on your Runtime Host and hands the report in through AWB MCP, so choose a CLI that has AWB MCP.')}</span>
          </>
        ) : (
          <>
            {topic?.agent && settings
              ? <span className="rp-agent"><strong>{topic.agent.label}</strong></span>
              : <AgentText agent={topic?.agent ?? null} />}
            {topic && settings && (
              <WriterSettingsFields topicId={topic.id} accountId={accountId} value={settings} disabled={busy}
                onChange={(next) => { setSettings(next); setProblem(null); }} />
            )}
            <span className="rp-hint">{translate('Runs on the owner’s Runtime Host — its host, folder and login stay as the owner set them.')}</span>
          </>
        )}
      </div>
    </>
  );

  return (
    <form className="rp-form" onSubmit={submit} noValidate>
      <div className="rp-form-scroll">
        <div className="rp-fields">{fields}</div>
        {children}
      </div>
      {(problem || error) && <div className="ui-callout" data-tone="fail" role="alert">{problem || error}</div>}
      <div className="rp-actions">
        {onCancel && <button type="button" className="ui-btn" onClick={onCancel} disabled={busy}>{translate('Cancel')}</button>}
        <button type="submit" className="ui-btn ui-btn-primary" disabled={busy}>{busy ? translate('Saving…') : submitLabel}</button>
      </div>
    </form>
  );
}
