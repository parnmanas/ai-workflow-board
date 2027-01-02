export { Account } from './Account';
export { Ticket } from './Ticket';
// Projects (docs/tickets.md) — one repository + its main clone folder per Runtime Host.
export { Project } from './Project';
export { ProjectHostFolder } from './ProjectHostFolder';
export { Comment } from './Comment';
export { User } from './User';
export { VoicePhoneCall } from './VoicePhoneCall';
// Runtime Host — 실행 정체성. manager Agent 행은 P4c-4 로 제거됐다.
export { RuntimeHost } from './RuntimeHost';
export { Channel } from './Channel';
export { ActivityLog } from './ActivityLog';
export { ApiKey } from './ApiKey';
export { ChatRoom } from './ChatRoom';
export { ChatRoomParticipant } from './ChatRoomParticipant';
export { ChatRoomMessage } from './ChatRoomMessage';
export { Resource } from './Resource';
export { LibraryItem } from './LibraryItem';
export { ResourceEmbedding } from './ResourceEmbedding';
export { SystemSetting } from './SystemSetting';
export { Credential } from './Credential';
export { AgentErrorLog } from './AgentErrorLog';
export { UserMention } from './UserMention';
export { UserChannel } from './UserChannel';
// 앱 단말 자격 — 세션이 끊겨도 앱이 다시 로그인 없이 세션을 받는다.
export { McpOAuthGrant } from './McpOAuthGrant';
export { McpOAuthActivity } from './McpOAuthActivity';
export { PersonalVaultLogin } from './PersonalVaultLogin';
export { PersonalVaultLoginHost } from './PersonalVaultLoginHost';
export { PersonalVaultAccessLog } from './PersonalVaultAccessLog';
export { PersonalVaultHandoff } from './PersonalVaultHandoff';
export { PersonalVaultOtpProposal } from './PersonalVaultOtpProposal';
export { PersonalVaultPayment } from './PersonalVaultPayment';
export { UserDevice } from './UserDevice';
export { TicketReadState } from './TicketReadState';
export { TicketAttachment } from './TicketAttachment';
export { Subagent } from './Subagent';
export { SubagentLogLine } from './SubagentLogLine';
// Persistent daily usage accumulation (ticket 8d5c6f5d, follow-up to 6dd3f968) —
// survives the 48h Subagent retention sweep; see the entity docstring for the
// disjoint-with-live invariant this table depends on.
export { AgentUsageDailyRollup } from './AgentUsageDailyRollup';
export { Action } from './Action';
export { ActionRun } from './ActionRun';
export { ActionApproval } from './ActionApproval';
// CI red-streak dedup + delivery-state row (ticket cc1c494e). Auto-DDL'd by
// TypeORM `synchronize` (D-01); no hand-written migration needed.
export { CiRedAlert } from './CiRedAlert';
export { TicketPrerequisite } from './TicketPrerequisite';
export { TicketDuplicateDecision } from './TicketDuplicateDecision';
export { BuildArtifact } from './BuildArtifact';
export { QaScenario } from './QaScenario';
export { QaRun } from './QaRun';
export { QaRunBatch } from './QaRunBatch';
export { QaSchedule } from './QaSchedule';
export { SecurityProfile } from './SecurityProfile';
export { SecurityRun } from './SecurityRun';
export { SecurityRunBatch } from './SecurityRunBatch';
export { SecuritySchedule } from './SecuritySchedule';
export { AutomationSchedule } from './AutomationSchedule';
export { WorkflowFunction } from './WorkflowFunction';
export { WorkflowFunctionRun } from './WorkflowFunctionRun';
// Deployment awareness (ticket 8ce72b18) — the current live commit per environment.
export { Deployment } from './Deployment';
export { ClaudeBackendProfile } from './ClaudeBackendProfile';
export { Skill } from './Skill';
export { SkillVersion } from './SkillVersion';
export { SkillTap } from './SkillTap';
export { RuntimeSkillAssignment } from './RuntimeSkillAssignment';
export { RunSkillSnapshot } from './RunSkillSnapshot';
export { SkillProposal } from './SkillProposal';
// AWB 가 원본인 메모리(docs/memory.md) — 항목, 프로젝트가 아닌 대상 폴더, 호스트별 동기화 상태,
// 사람이 골라야 하는 어긋남, 에이전트의 변경 제안, 바뀐 기록.
export { MemoryEntry } from './MemoryEntry';
export { MemoryFolder } from './MemoryFolder';
export { MemoryHostState } from './MemoryHostState';
export type { MemoryCopy, MemoryFolderState, MemoryKnownFile } from './MemoryHostState';
export { MemoryIssue } from './MemoryIssue';
export type { MemoryIssueHostSide } from './MemoryIssue';
export { MemoryProposal } from './MemoryProposal';
export { MemoryVersion } from './MemoryVersion';
export { ChildRun } from './ChildRun';
// External-channel outreach intake pipeline (ticket 2500fea3) — OutreachChannel
// (poll config + cursor) and OutreachInboundItem (dedupe ledger + noise/held
// audit + ticket backlink). Auto-DDL'd by TypeORM `synchronize` (D-01) exactly
// like the other tables here; no hand-written migration needed.
export { OutreachChannel } from './OutreachChannel';
export type { OutreachChannelKind, OutreachPublishPolicy } from './OutreachChannel';
export { OutreachInboundItem } from './OutreachInboundItem';
export type { OutreachClassification, OutreachItemStatus } from './OutreachInboundItem';
// Outbound idempotency ledger + approval queue (ticket d86d0c24) — see that
// entity's docstring for the claim-before-side-effect dedupe contract.
export { OutreachOutboundPost } from './OutreachOutboundPost';
export type { OutreachOutboundKind, OutreachOutboundStatus } from './OutreachOutboundPost';
// Orchestration mode (팀 기반 자율 업무 오케스트레이션) — a Team of Agents led by
// one orchestrator plans a Mission at runtime and delegates its Steps to
// members. Auto-DDL'd by TypeORM `synchronize` (D-01) exactly like the sibling
// tables above; no hand-written migration needed.
export { OrchestrationTeam } from './OrchestrationTeam';
export { OrchestrationTeamMember } from './OrchestrationTeamMember';
export { OrchestrationMission } from './OrchestrationMission';
export { OrchestrationStep } from './OrchestrationStep';
export { OrchestrationEvent } from './OrchestrationEvent';
export { OrchestrationApproval } from './OrchestrationApproval';
// Ontology Graph 스키마(ticket 6ca4894a, docs/ontology-graph/DESIGN.md 축
// 2/3) — OntologyNode/OntologyEdge. sql.js(dev) 백엔드에서는 이 둘을
// 의도적으로 db.ts의 primary `entities` 배열에서 제외하고 대신 독립적으로
// flush되는 두 번째 DataSource로 넣는다(db.ts의
// buildOntologyDataSourceOptions() 참고) — 여기서 barrel export하는 이유는
// DESIGN.md 축 3의 통합 지점에 따른 TypeScript 타입 공유 목적뿐이다.
// Postgres에서는 이 파일의 다른 모든 테이블과 마찬가지로 기존 단일
// DataSource에 그대로 synchronize된다(D-01, 손으로 쓴 마이그레이션 불요).
export { OntologyNode } from './OntologyNode';
export type { OntologyLayer, OntologyStatus, OntologyConfidenceMethod, OntologyDurability } from './OntologyNode';
export { OntologyEdge } from './OntologyEdge';
export type {
  OntologyEdgeResolution,
  OntologyEvidenceKind,
  OntologyEdgeRank,
  OntologyCompleteness,
} from './OntologyEdge';
// 역방향 참조 색인(ticket e52e7f64, DESIGN.md 축 1/4) — OntologyNode/Edge와
// 같은 자세: sql.js에서는 db.ts의 ONTOLOGY_ENTITIES를 통해 독립
// DataSource로, Postgres에서는 이 파일의 다른 테이블과 함께 기존 단일
// DataSource로.
export { OntologyReverseEdgeIndex } from './OntologyReverseEdgeIndex';
// Tier-3 재보강 대기열(ticket 964014f5, DESIGN.md 축 4) — 위 세 테이블과
// 같은 자세로 db.ts의 ONTOLOGY_ENTITIES를 통해 독립 DataSource(sql.js) /
// 기존 단일 DataSource(Postgres)에 들어간다.
export { OntologyEnrichmentQueue } from './OntologyEnrichmentQueue';
// Graph lifecycle 레지스트리(ticket d35b7b7d, DESIGN.md 축 6) — 위 네
// 테이블과 같은 자세. graph_status MCP 툴이 이 테이블로 최초 프로비저닝을
// 원자적으로 선점한다.
export { OntologyGraph } from './OntologyGraph';
export type { OntologyGraphStatus } from './OntologyGraph';
// CLI 자동 로그인(device-auth) 세션 (ticket b2e79108). Auto-DDL'd by TypeORM
// `synchronize` (D-01) exactly like the sibling tables above; no hand-written
// migration needed.
//
// NOTE: only the entity CLASS is re-exported here — database.module.ts does
// `Object.values(entitiesBarrel)` to build the TypeOrmModule.forFeature()
// list, so a non-class value export (like the TERMINAL_… status array) would
// get swept into that list and break the entities type. Import
// TERMINAL_CLI_LOGIN_SESSION_STATUSES / CliLoginSessionStatus directly from
// './CliLoginSession' instead.
export { CliLoginSession } from './CliLoginSession';
// 도착지 주도 live pull import 실행 상태 (ticket 0f638509). Auto-DDL'd by
// TypeORM `synchronize` (D-01) exactly like the sibling tables above; no
// hand-written migration needed.
export { MigrationRun } from './MigrationRun';
// Agent Session(CLI 직접 세션) CLI 설정 — Runtime Host × CLI 가 어떤 계정
// Credential 로 인증할지. 세션 내용은 저장하지 않는다(docs/agent-sessions.md).
// Auto-DDL'd by TypeORM `synchronize` (D-01).
export { AgentSessionCliSetting } from './AgentSessionCliSetting';
export { AgentSessionExecution } from './AgentSessionExecution';
export { SessionRetention } from './SessionRetention';
// 계정의 모든 세션 · 실행에 붙는 MCP 서버(docs/session-mcp-servers.md). Auto-DDL'd by TypeORM `synchronize`.
export { AccountMcpServer } from './AccountMcpServer';
// operator 가 다른 세션에 시키자고 제안한 프롬프트 — 사용자가 승인해야 보낸다(docs/voice-operator.md "작업 제안").
export { AgentSessionPromptProposal } from './AgentSessionPromptProposal';

export { AgentTemplate } from './AgentTemplate';
// 자동 개선 · 자동 QA(docs/auto-runs.md) — 맡는 에이전트 · 계정 설정 · 실행 · 프로젝트를 마지막으로 본 상태.
// Auto-DDL'd by TypeORM `synchronize`. 이관 레지스트리(MIGRATION_ENTITY_ORDER)와 한 쌍.
export { AutoAgent } from './AutoAgent';
export { AutoRunSetting } from './AutoRunSetting';
export { AutoRun } from './AutoRun';
export { AutoProjectState } from './AutoProjectState';
export type { AutoHostSighting, AutoHostTip, AutoSkipReason } from './AutoProjectState';
// Marketing(에이전트 기반 제품 마케팅 루프, docs/marketing.md). Auto-DDL'd by TypeORM
// `synchronize`. 이관 레지스트리(MIGRATION_ENTITY_ORDER)와 한 쌍.
export { MarketingCampaign } from './MarketingCampaign';
export { MarketingAuditEvent } from './MarketingAuditEvent';
export { MarketingChannel } from './MarketingChannel';
export { MarketingBudgetAllocation } from './MarketingBudgetAllocation';
export { MarketingSpendRequest } from './MarketingSpendRequest';
export { MarketingLedgerEntry } from './MarketingLedgerEntry';
export { MarketingPost } from './MarketingPost';
export { MarketingLink } from './MarketingLink';
export { MarketingMetric } from './MarketingMetric';
export { MarketingFeedback } from './MarketingFeedback';
export { MarketingContact } from './MarketingContact';
export { MarketingEmailSend } from './MarketingEmailSend';
export { MarketingCycle } from './MarketingCycle';
export { MarketingApprovalNotice } from './MarketingApprovalNotice';
export { MarketingListHold } from './MarketingListHold';
export { MarketingConsentNotice } from './MarketingConsentNotice';
export { MarketingConsentNoticeSetting } from './MarketingConsentNoticeSetting';

export { MarketingBrand } from './MarketingBrand';
export { MarketingContactConsent } from './MarketingContactConsent';

export { MarketingContactReply } from './MarketingContactReply';
export { BusinessCompany } from './BusinessCompany';
export { BusinessCashEntry } from './BusinessCashEntry';
export { BusinessCashMonth } from './BusinessCashMonth';
export { BusinessTask } from './BusinessTask';
export { BusinessTaskEntry } from './BusinessTaskEntry';
export { BusinessTaskRun } from './BusinessTaskRun';
export { BusinessConnection } from './BusinessConnection';
export { BusinessEvent } from './BusinessEvent';

export { BusinessMcpConnection } from './BusinessMcpConnection';
export { BusinessTrademark } from './BusinessTrademark';
export { BusinessTrademarkMail } from './BusinessTrademarkMail';
export { BusinessTrademarkIntegration } from './BusinessTrademarkIntegration';
export { BusinessTrademarkRecord } from './BusinessTrademarkRecord';
export { BusinessTrademarkAction } from './BusinessTrademarkAction';

export { BusinessMailConnection } from './BusinessMailConnection';
export { BusinessMailMessage } from './BusinessMailMessage';
export { BusinessMailTask } from './BusinessMailTask';

export { WorkflowEvent } from './WorkflowEvent';
export { EventSubscription } from './EventSubscription';
export { EventDelivery } from './EventDelivery';

// Inventory(물품 관리, docs/inventory.md) — Account 소유 품목·위치·개체·프로젝트 예약과 재고 원장.
// Auto-DDL'd by TypeORM `synchronize`. 이관 레지스트리(MIGRATION_ENTITY_ORDER)와 한 쌍.
export { InventoryItem } from './InventoryItem';
export { InventoryLocation } from './InventoryLocation';
export { InventoryBalance } from './InventoryBalance';
export { InventoryUnit } from './InventoryUnit';
export { InventoryReservation } from './InventoryReservation';
export { InventoryOperation } from './InventoryOperation';
export { InventoryLedgerEntry } from './InventoryLedgerEntry';

// Health(건강, docs/wellness.md) — 외부 건강·운동 앱 연결과 거기서 모은 운동·수면·지표.
// 계정 소유자만 본다. 이관 레지스트리(MIGRATION_ENTITY_ORDER)와 한 쌍.
export { WellnessConnection } from './WellnessConnection';
export { WellnessWorkout } from './WellnessWorkout';
export { WellnessSleep } from './WellnessSleep';
export { WellnessMetric } from './WellnessMetric';
// Reports(레포트, docs/reports.md) — 사용자별 레포트 주제 · 주제 공유 · 실행마다 한 줄인 레포트.
// Auto-DDL'd by TypeORM `synchronize`. 이관 레지스트리(MIGRATION_ENTITY_ORDER)와 한 쌍.
export { ReportTopic } from './ReportTopic';
export { ReportTopicShare } from './ReportTopicShare';
export { Report } from './Report';
export { ReportConversation } from './ReportConversation';
// Memos(docs/memos.md) — 메모 · 메모 파일과 그 조각 · 사용자의 메모 비밀번호.
export { Memo } from './Memo';
export { MemoFile } from './MemoFile';
export { MemoFileChunk } from './MemoFileChunk';
export { MemoLock } from './MemoLock';
// Contacts(docs/contacts.md) — 사람 · 출처마다의 원본 · 적어 둔 만남 · 휴대폰의 통화 · 연결 · 구글에 쓴 것 · 다른 사람으로 정한 짝 · 파일 가져오기 · 사진 · 계정 설정.
export { Contact } from './Contact';
export { ContactRecord } from './ContactRecord';
export { ContactLog } from './ContactLog';
export { ContactCall } from './ContactCall';
export { ContactConnection } from './ContactConnection';
export { ContactWrite } from './ContactWrite';
export { ContactSeparation } from './ContactSeparation';
export { ContactImport } from './ContactImport';
export { ContactPhoto } from './ContactPhoto';
export { ContactSettings } from './ContactSettings';
// Play analytics(플레이 분석, docs/play-analytics.md) — 게임이 보낸 세션 · 구간 이벤트와 그 집계.
// Auto-DDL'd by TypeORM `synchronize`. 이관 레지스트리(MIGRATION_ENTITY_ORDER)와 한 쌍.
export { PlayApp } from './PlayApp';
export { PlayIngestKey } from './PlayIngestKey';
export { PlaySection } from './PlaySection';
export { PlayInstall } from './PlayInstall';
export { PlaySession } from './PlaySession';
export { PlaySectionVisit } from './PlaySectionVisit';
export { PlayEvent } from './PlayEvent';
export { PlayDailyStat } from './PlayDailyStat';
export { PlaySectionDaily } from './PlaySectionDaily';
export { PlayRetentionCohort } from './PlayRetentionCohort';
export { PlaySectionChurn } from './PlaySectionChurn';
export { PlayDirtyDay } from './PlayDirtyDay';
export { PlayDeletion } from './PlayDeletion';
