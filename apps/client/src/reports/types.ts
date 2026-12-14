/** Reports (docs/reports.md) — shapes of /api/reports. */

import type { HostModelsView } from '../cli/hostModels';

export type ReportAccess = 'owner' | 'edit' | 'view';
export type ReportScheduleKind = 'daily' | 'weekly' | 'monthly' | 'cron';
export type ReportStatus = 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface ReportSchedule {
  kind: ReportScheduleKind;
  cron: string;
  timezone: string;
  /** `HH:MM` for daily / weekly / monthly. */
  time: string | null;
  /** 0 (Sun) … 6 (Sat), weekly only. */
  weekdays: number[] | null;
  /** 1 … 28, monthly only. */
  month_day: number | null;
}

export interface ReportTopic {
  id: string;
  name: string;
  instructions: string;
  run_timeout_minutes: number | null;
  schedule: ReportSchedule;
  /** Plain-English cadence from the server ("every Mon at 09:00 (Asia/Seoul)") — the screen builds its own. */
  schedule_label: string;
  /** `<Host>/<label>`, CLI, model and effort of the writer agent. */
  agent: { label: string; cli: string; model: string | null; effort?: string | null } | null;
  enabled: boolean;
  next_run_at: string | null;
  last_run_at: string | null;
  last_status: ReportStatus | null;
  last_report_id: string | null;
  owner: { id: string; name: string };
  access: ReportAccess;
  link: string;
  created_at: string | null;
  updated_at: string | null;
  /** Owner only. */
  account_id?: string;
  agent_runtime?: Record<string, any> | null;
  share_count?: number;
}

export interface ReportSummary {
  id: string;
  topic_id: string;
  status: ReportStatus;
  trigger_type: 'schedule' | 'manual';
  title: string;
  summary: string;
  error: string | null;
  agent_label: string;
  model: string;
  run_timeout_ms: number | null;
  cancelled_by: string | null;
  cancelled_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string | null;
  link: string;
}

export interface ReportDetail extends ReportSummary {
  body: string;
}

export interface ReportShare {
  user_id: string;
  name: string;
  avatar_url: string | null;
  active: boolean;
  permission: 'view' | 'edit';
  created_at: string | null;
}

export interface ReportShareCandidate {
  id: string;
  name: string;
  avatar_url: string | null;
}

export interface ReportScheduleInput {
  kind: ReportScheduleKind;
  time?: string;
  weekdays?: number[];
  month_day?: number;
  cron?: string;
  timezone: string;
}

export interface ReportTopicInput {
  name?: string;
  instructions?: string;
  run_timeout_minutes?: number | null;
  schedule?: ReportScheduleInput;
  agent_runtime?: Record<string, any>;
  /** The writer's CLI, model and effort — what an editor (not only the owner) may change. */
  agent_settings?: ReportAgentSettings;
  enabled?: boolean;
}

export interface ReportAgentSettings {
  cli: string;
  model: string | null;
  effort: string | null;
}

/** `GET /api/reports/topics/:id/agent-choices` — the writer's Runtime Host lists, for editors. */
export interface ReportAgentChoices {
  host: { id: string; name: string; online: boolean };
  clis: string[];
  models: HostModelsView | null;
  current: ReportAgentSettings;
}

/** `report_update` SSE — one per user who can read the topic. Success/failure carry the notification text. */
export interface ReportUpdateEvent {
  event_type: 'report_update';
  topic_id: string;
  topic_name: string;
  report_id: string | null;
  action: string;
  report_title?: string;
  title?: string;
  body?: string;
  notification_id?: string;
  timestamp: string;
}

/** The "리포터" conversation about one report (docs/reports.md "리포터 대화") — the asker's own. */
export interface ReportConversationAgent {
  label: string;
  cli: string | null;
  model: string | null;
  /** writer — the topic's writer (the owner); previous — the agent the asker used last on this topic. */
  source: 'writer' | 'previous' | 'conversation';
}

export interface ReportConversationMessage {
  id: string;
  role: 'user' | 'agent';
  text: string;
  created_at: string | null;
}

export interface ReportConversationView {
  conversation: { id: string; report_id: string; room_id: string; agent: Omit<ReportConversationAgent, 'source'>; created_at: string | null; updated_at: string | null } | null;
  messages: ReportConversationMessage[];
  /** The last question has no answer yet (since then). */
  waiting_since: string | null;
  /** Who answers the next question, or null when the asker has to choose an agent first (`needs_agent`). */
  agent: ReportConversationAgent | null;
  needs_agent: boolean;
}

/** Where the listener stopped the reading — sent with a question so the agent knows what "this" is. */
export interface ReportReadingPosition {
  unit: number;
  total: number;
  text: string;
}
