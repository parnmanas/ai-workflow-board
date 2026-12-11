import type { RuntimeSpecDraft } from './runtime/runtimeSpec';
export type BusinessStage = 'formation' | 'trademark' | 'banking' | 'payments' | 'accounting' | 'support' | 'growth';
export type BusinessTaskStatus = 'todo' | 'in_progress' | 'waiting' | 'done';
export interface BusinessCompany {
  agent_runtime?: RuntimeSpecDraft | null; formation_task_id?: string | null;
  self_service?: Record<string, { answers: Record<string, boolean>; version: string; confirmed_at: string; actor_id: string }>;
  /** 'operating' was registered as an already running company: the formation stage does not apply. Older rows may omit it. */
  origin?: BusinessCompanyOrigin; profile?: BusinessCompanyProfile;
  /** '' means not entered yet. */
  id: string; account_id: string; name: string; entity_type: 'LLC' | 'CCorp' | 'other' | ''; country: string;
  service_choices: Partial<Record<BusinessStage, { provider: string; plan: string }>>;
  jurisdiction: string; description: string; campaign_ids: string[]; revision: number;
  created_at: string; updated_at: string; task_count?: number; done_count?: number;
}
export interface BusinessTask {
  id: string; company_id: string; account_id: string; title: string; stage: BusinessStage; status: BusinessTaskStatus;
  description: string; notes: string; owner: string; due_on: string | null; depends_on: string[]; blocked_by: string[];
  ticket_id: string | null; ticket: { id: string; title: string; status: string } | null; position: number;
}
export type BusinessTaskEntryKind = 'progress' | 'result' | 'decision' | 'request' | 'resolution' | 'change';
export interface BusinessTaskEntry {
  id: string; task_id: string; kind: BusinessTaskEntryKind; content: string;
  actor_id: string; author: string; author_type: string; revision: number; created_at: string;
  resolves_entry_id: string | null;
  request?: Pick<BusinessTaskEntry, 'id' | 'content' | 'author' | 'created_at'> | null;
  changes: Record<string, { before: unknown; after: unknown }> | null;
}
export interface BusinessTaskJournal {
  task: BusinessTask; company_revision: number; entries: BusinessTaskEntry[]; next_before: number | null;
  runs?: BusinessTaskRun[];
  execution_messages?: Array<{ id: string; content: string; type: string; created_at: string }>;
  /** 이 업무가 이어 쓰는 Agent Session. 없으면 null(아직 실행 전이거나 예전 실행 대화로 돈 업무). */
  session?: { manager_id: string; cli: string; session_id: string } | null;
  result: BusinessTaskEntry | null; decision: BusinessTaskEntry | null; open_requests: BusinessTaskEntry[];
}
export interface BusinessTaskEntryInput {
  request_id: string; kind: Exclude<BusinessTaskEntryKind, 'change'>; content: string; resolves_entry_id?: string | null;
}
export interface ServiceOffering {
  best_for: string; features: string[]; api_access: 'public' | 'mcp' | 'partner' | 'unverified' | 'not_applicable'; api_note: string; external_steps: string[];
  pricing: { plans: Array<{ id: string; name: string; price: string; detail: string }>; extra: string; url: string; checked_at: string };
}
export interface BusinessConnector {
  offering?: ServiceOffering;
  /** Provider-hosted MCP server; the owner signs in with the provider account. */
  mcp?: { url: string; client: { kind: 'dynamic' } | { kind: 'public'; client_id: string; loopback_only: true }; owner_only_tools: string[] };
  id: string; name: string; stage: BusinessStage; color: string; monogram: string; mode: 'api' | 'mcp' | 'handoff' | 'manual';
  summary: string; capabilities: string[]; setup_note: string; docs_url: string; portal_url: string;
  credential_provider?: string; secret_fields: string[];
  fields: Array<{ key: string; label: string; placeholder: string }>; environments: Array<'live' | 'sandbox'>;
}
export interface BusinessSnapshot {
  metrics: Array<{ label: string; value: string | number; amount_minor?: number; currency?: string }>;
  records: Array<{ id: string; label: string; status: string; date?: string; amount_minor?: number; currency?: string }>;
  note: string;
}
export interface BusinessConnection {
  id: string; company_id: string; provider: string; credential_id: string; environment: 'live' | 'sandbox';
  config: Record<string, string>; status: 'configured' | 'syncing' | 'connected' | 'error';
  snapshot: BusinessSnapshot | null; last_error: string; synced_at: string | null; attempted_at: string | null; revision: number;
}
export type BusinessCompanyOrigin = 'formation' | 'operating';
export type BusinessProfileField = 'entity_type' | 'country' | 'jurisdiction' | 'description';
export interface BusinessCompanyProfile { origin: BusinessCompanyOrigin; formation_stage: 'tracked' | 'not_applicable'; missing_fields: BusinessProfileField[] }
export interface BusinessDetail {
  profile?: BusinessCompanyProfile;
  formation_work?: BusinessTaskRun | null;
  company: BusinessCompany; tasks: BusinessTask[]; connections: BusinessConnection[];
  campaigns: Array<{ id: string; name: string; status: string; goal: string; cycle_count: number; next_cycle_at: string | null }>;
  events: Array<{ id: string; message: string; kind: string; created_at: string }>;
}
export type BusinessCompanyInput = Pick<BusinessCompany, 'name' | 'entity_type' | 'country' | 'jurisdiction' | 'description' | 'campaign_ids'>;
/** Registering an operating company sends only what the owner entered; the server keeps the rest empty. */
export type BusinessCompanyCreate = (BusinessCompanyInput & { origin?: 'formation' }) | { origin: 'operating'; name: string };
export type BusinessTaskInput = Partial<Pick<BusinessTask, 'title' | 'stage' | 'status' | 'description' | 'notes' | 'owner' | 'due_on' | 'depends_on' | 'ticket_id'>>;

export interface SelfServiceAssessment {
  residency: Array<{ subject: string; status: string; condition: string }>;
  provider: string; plan: string; checked_at: string; scope: string; eligible: boolean; stale: boolean; company_revision: number; confirmed_at: string | null;
  questions: Array<{ key: string; label: string; detail: string; required_yes: boolean }>;
  answers: Record<string, boolean>; unanswered: string[]; blockers: string[]; notices: string[];
  ein_route: 'online' | 'international' | 'ss4' | 'unknown' | null;
  steps: Array<{ title: string; where: string; detail: string; url: string }>;
  sources: Array<{ label: string; url: string }>;
}
export type CashKind = 'income' | 'expense' | 'capital_in' | 'capital_out' | 'loan_in' | 'loan_out' | 'transfer_in' | 'transfer_out' | 'refund_in' | 'refund_out';
export interface CashEntryInput { request_id: string; date: string; kind: CashKind; amount_minor: number; currency: 'USD'; description: string; evidence: string }
export interface CashEntry extends CashEntryInput { id: string; reconciled: boolean; voided: boolean; void_reason: string }
export interface CashPeriod { month: string; opening_minor: number; closing_minor: number; statement_reference: string; closed: boolean; closed_at: string; reopen_reason: string }
export interface Cashbook {
  month: string; currency: 'USD'; company_revision: number; entries: CashEntry[]; period: CashPeriod | null; note: string;
  summary: { inflow_minor: number; outflow_minor: number; net_minor: number; operating_in_minor: number; operating_out_minor: number; active_count: number; unreconciled_count: number };
}

export interface BusinessMcpTool { name: string; title: string; description: string; read_only: boolean; owner_only: boolean }
export interface BusinessMcpConnection {
  provider: string; status: 'disconnected' | 'authorizing' | 'connected' | 'error';
  connected_at: string | null; tools_synced_at: string | null; last_error: string; pending_mode: 'redirect' | 'paste' | null;
  tools: BusinessMcpTool[];
}

export type TrademarkPhase = 'preparing' | 'counsel' | 'contract' | 'filing' | 'examination' | 'registered';
export type TrademarkMailKind = 'quote' | 'engagement' | 'filing' | 'status' | 'office_action';
export interface TrademarkInput {
  mark: string; mark_type: 'word' | 'design'; owner_name: string; domicile_country: string;
  goods_services: string; classes: number[]; filing_basis: 'undecided' | 'use' | 'intent' | 'foreign' | 'madrid';
  evidence_notes: string; phase: TrademarkPhase; attorney_name: string; attorney_email: string; attorney_notes: string;
  engagement_url: string; serial_number: string; registration_number: string; next_due_on: string; deadline_source: string; notes: string;
}
export interface BusinessTrademark extends TrademarkInput {
  id: string; account_id: string; company_id: string; revision: number; created_at: string; updated_at: string;
}
export interface TrademarkMailPayload { from: string; to: string; reply_to: string; subject: string; text: string }
export interface TrademarkMail {
  id: string; company_id: string; trademark_id: string; trademark_revision: number; provider: string; credential_id: string;
  payload_digest: string; revision: number; status: 'draft' | 'sending' | 'sent' | 'uncertain'; subject: string; to: string;
  provider_message_id: string; delivery_status: string; checked_at: string | null; first_attempted_at: string | null;
  attempted_at: string | null; last_error: string; created_at: string;
}
export interface TrademarkMailReview { mail: TrademarkMail; payload: TrademarkMailPayload }
export interface TrademarkList { cases: BusinessTrademark[]; mail: TrademarkMail[] }

export interface TrademarkConnectorDefinition {
  id: string; name: string; icon: string; credential_provider: string; secret_fields: string[];
  auth: 'oauth' | 'api_key'; capabilities: string[]; setup: string; docs_url: string;
  fields: Array<{ key: string; label: string; placeholder?: string; options?: string[] }>;
  action?: 'mail' | 'contract'; webhook?: string;
}
export interface TrademarkIntegration {
  id: string; provider: string; credential_id: string; config: Record<string, string>; identity: Record<string, string> | null;
  status: 'configured' | 'connected' | 'error' | 'disconnected'; ready: boolean; auto_sync: boolean; interval_minutes: number;
  synced_at: string | null; next_sync_at: string | null; last_error: string; revision: number; summary: string;
  callback_url: string; webhook_url: string; reply_address: string; public_url_configured: boolean;
}
export interface TrademarkIntegrationInput { provider: string; credential_id: string; config: Record<string, string>; auto_sync: boolean; interval_minutes: number; revision?: number }
export interface TrademarkSourceRecord {
  id: string; integration_id: string; source_id: string; kind: 'email' | 'contract' | 'matter' | 'document' | 'deadline' | 'status';
  title: string; status: string; date?: string; text?: string; from?: string; to?: string[]; url?: string; details?: Record<string, string>;
}
export interface TrademarkIntegrationAction {
  id: string; integration_id: string; kind: 'mail' | 'contract'; status: 'draft' | 'sending' | 'sent' | 'uncertain'; external_id: string; external_status: string;
  payload_digest: string; revision: number; attempted_at: string | null; last_error: string; created_at: string; title: string;
  review?: { subject: string; from?: string; to?: string; reply_to?: string; text?: string; roles?: Array<{ role: string; name: string; email: string }>; template_name?: string; template_id?: string; documents?: string[] };
}
export interface TrademarkIntegrationsView { connectors: TrademarkConnectorDefinition[]; connections: TrademarkIntegration[]; records: TrademarkSourceRecord[]; actions: TrademarkIntegrationAction[] }

export interface BusinessRunInput { request_id: string; content: string; agent_runtime?: Record<string, unknown> }
export interface BusinessTaskRun {
  id: string; task_id: string; status: 'queued' | 'running' | 'needs_input' | 'completed' | 'failed';
  agent_runtime: RuntimeSpecDraft; room_id: string; summary: string; question: string; last_error: string;
  created_at: string; started_at: string | null; completed_at: string | null;
}
