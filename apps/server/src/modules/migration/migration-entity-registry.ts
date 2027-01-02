/**
 * 마이그레이션 테이블 순서 레지스트리 (ticket 0f638509).
 *
 * FK 위상 순서 — 부모가 자식보다 먼저 와야 삽입 시 FK 위반이 나지 않는다.
 * 전체 64개 이관 대상 엔티티를 전수 조사한 결과, 실제 DB 레벨 FK 제약은
 * 정확히 7개뿐이고 나머지는 앱이 관례로 지키는 평문 id 컬럼(FK
 * 미강제)이다 — 그래서 이 순서는 그 7개 제약만 정확히 지키면 되고, 나머지는
 * "대략 의존 방향"으로만 배치했다(정확도가 필요 없음 — 나머지엔 sql.js 에도
 * Postgres 에도 제약이 없다).
 *
 * 실제 FK 7개 (P4c-4: ApiKey.agent_id → Agent 실FK가 Agent 테이블과 함께,
 * 보드 제거: Board.account_id · BoardColumn.board_id · Ticket.column_id 가
 * 보드 테이블과 함께 제거됨. Project / ProjectHostFolder 는 평문 varchar 참조뿐):
 *   (ApiKey.agent_id 는 평문 varchar audit 컬럼으로 남고, host_id 가 유일한 바인딩이다)
 *   ChatRoomParticipant.room_id → ChatRoom
 *   Ticket.parent_id → Ticket (self, nullable) — ★ 아래 특별 처리 참고
 *   Comment.ticket_id → Ticket
 *   TicketAttachment.ticket_id → Ticket (nullable)
 *   TicketPrerequisite.ticket_id → Ticket
 *   TicketPrerequisite.prerequisite_ticket_id → Ticket
 *   SubagentLogLine.subagent_id → Subagent
 *
 * ★ Ticket.parent_id 자기참조: PK가 랜덤 UUID라 "id ASC" keyset pagination
 * 순서와 부모/자식 관계 사이에 아무 상관이 없다 — 그대로 페이지 단위 삽입하면
 * 자식이 부모보다 먼저 오는 페이지가 반드시 생기고, Postgres는 그 순간 FK
 * 위반으로 즉시 실패한다. sql.js 도 FK 를 강제해 같이 실패한다 — 예전엔 첫
 * flush 의 export 가 foreign_keys 를 꺼서 조용히 통과했고(ticket 7e8b1d0c),
 * 그래서 완료 기준 5의 sqlite→Postgres 시나리오에서만 터지는 버그로 보였다. 그래서
 * MigrationRunService는 Ticket 테이블 pull 시 매 행의 parent_id를 NULL로
 * 바꿔서 삽입한 뒤, 전체 pull이 끝나면 별도의 재개 가능한 backfill 패스로
 * 원래 parent_id 값을 UPDATE한다 — 이 파일은 그 사실만 문서화하고 실제 로직은
 * migration-run.service.ts의 backfillTicketParentIds()에 있다.
 *
 * Ontology Graph 5종(ontology_* 테이블)은 의도적으로 제외한다 — sql.js에서
 * 별도 세컨더리 DataSource로 분리되어 있어(db.ts ONTOLOGY_ENTITIES) 이
 * migration의 단일 primary DataSource pull loop로는 애초에 닿지 않고,
 * 재추출 가능한 파생 데이터라 v1 범위 밖으로 명시적으로 뺀다(완료 기준에
 * 온톨로지 그래프 이관 요구 없음). Postgres에서는 같은 단일 DataSource에
 * 있어 기술적으로는 닿지만, sqlite/Postgres 양쪽에서 동일하게 취급하기 위해
 * 백엔드와 무관하게 항상 제외한다.
 */
export const MIGRATION_EXCLUDED_TABLE_PREFIX = 'ontology_';

// 이관 대상 데이터가 아니라 이 기능 자신의 제어 테이블 — 소스가 자기
// DataSource의 entityMetadatas를 그대로 보고하면 이 이름도 함께 잡히는데,
// MIGRATION_ENTITY_ORDER에는 의도적으로 없으므로 필터링하지 않으면
// "entities_unknown_to_dest"에 걸려 동일 빌드끼리도 프리플라이트가 항상
// 실패한다(리뷰 라운드1 P1 — 소스/도착지 어느 쪽이든 이 이름으로 걸러야 한다).
//
// ⚠️ 여기에 이름을 추가하는 것은 "그 테이블을 인스턴스 이관에서 영구히 뺀다"는
// 뜻이다 — 새 엔티티를 등록하다 프리플라이트가 빨개졌을 때의 도피처가 아니다
// (ticket 3391b2cc). comparePreflight()가 CONTROL 이름을 **소스 쪽에서 먼저**
// 걸러내므로, 누락 엔티티를 여기 넣으면 양방향 차집합이 모두 비면서 테스트는
// 그대로 green이 되고 그 테이블만 조용히 이관에서 사라진다. 그래서 값이 아니라
// 사유까지 받는 Record로 두어(타입 레벨에서 사유 작성을 강제), 왜 이관 대상이
// 아닌지가 항상 소스에 남게 한다. test/migration-registry-completeness.test.mjs가
// 이 집합을 핀으로 고정하므로 늘리려면 레지스트리와 그 가드를 함께 고쳐야 한다.
export const MIGRATION_CONTROL_ENTITY_REASONS: Record<string, string> = {
  MigrationRun: 'migration_runs는 "이 이관 실행" 자신의 진행 상태라 이관 대상 데이터가 아니다. 도착지에서 새 run으로 다시 생성되므로 옮길 필요도 없다.',
};

export const MIGRATION_CONTROL_ENTITY_NAMES = new Set(Object.keys(MIGRATION_CONTROL_ENTITY_REASONS));

// 완료 기준 7(스킵 플래그) 대상 — MigrationRun.phase='core' 패스에서
// skip_attachments=1이면 이 목록만 건너뛰고, 이후 pull-attachments
// 엔드포인트가 이 목록만 별도로 채운다. base64 TEXT/임베딩 벡터라 용량을
// 지배하는 두 테이블.
export const ATTACHMENT_ENTITIES = ['TicketAttachment', 'ResourceEmbedding'];

// 복합 PK 엔티티 — 전체 중 유일. 제네릭 단일 컬럼 keyset pagination이
// 아니라 (ticket_id, prerequisite_ticket_id) 튜플 페이지네이션이 필요하다.
export const COMPOSITE_PK_ENTITIES = ['TicketPrerequisite'];

// 자기참조 FK 컬럼 특별 처리 대상 — entity name -> nullable self-FK column.
export const SELF_FK_BACKFILL: Record<string, string> = {
  Ticket: 'parent_id',
};

// 부모 → 자식 순서. 위 7개 실FK만 정확히 지키면 되고, 나머지는 참고용 배치.
export const MIGRATION_ENTITY_ORDER: string[] = [
  'WorkflowEvent', 'EventSubscription', 'EventDelivery',
  // 독립 루트
  'Account', 'User', 'SystemSetting', 'ClaudeBackendProfile', 'SkillTap', 'Skill',
  'Channel', 'Credential', 'WorkflowFunction', 'Resource',
  // (연성) Resource 의존 — 바이트는 Resource에 두고 겉장만 얹는다.
  'LibraryItem',
  // (연성) Account·Credential 의존. 옛 저장소 Resource 와 같은 id 로 이관된 행.
  'Project',

  // Account/Credential에 의존
  // P4c-4: Agent 테이블 삭제 — 해당 항목 제거. ApiKey.agent_id 실FK도 함께 제거됨.
  // (주의: 이 배열 본문 안의 주석에 따옴표로 감싼 엔티티명을 쓰지 말 것 —
  // completeness 테스트가 본문의 모든 따옴표 문자열을 등록명으로 파싱한다.)
  'RuntimeHost', 'PersonalVaultLogin', 'PersonalVaultLoginHost', 'PersonalVaultAccessLog', 'PersonalVaultHandoff',
  'PersonalVaultOtpProposal', 'PersonalVaultPayment',
  // (연성) Project·RuntimeHost 의존 — 호스트별 main clone 폴더.
  'ProjectHostFolder',
  'AgentTemplate',
  // 자동 개선 · 자동 QA(docs/auto-runs.md) — (연성) Account·RuntimeHost·Credential·Project 의존, 실FK 없음.
  'AutoAgent', 'AutoRunSetting', 'AutoRun', 'AutoProjectState',
  'ApiKey',
  'AgentErrorLog', 'AgentUsageDailyRollup',

  // Account 하위 설정
  'UserChannel', 'UserDevice', 'McpOAuthGrant', 'McpOAuthActivity', 'Deployment',
  'OrchestrationTeam', 'Action', 'QaScenario', 'SecurityProfile', 'OutreachChannel',
  'CliLoginSession',
  // Agent Session(CLI 직접 세션)의 Runtime Host × CLI 설정. 세션 내용은 장비의
  // CLI 홈이 원본이라 저장하지 않지만 이 바인딩은 설정이라 이관 대상이다.
  // @ManyToOne/@JoinColumn 이 없어(account_id/manager_id/cli/credential_id 전부
  // 평문 varchar) 실FK 가 없으므로 위 11개 제약과 무관하다 — (연성) 의존하는
  // Account·RuntimeHost·Credential 이 모두 앞에 있으니 여기 둔다.
  'AgentSessionCliSetting',
  'AgentSessionExecution',
  'SessionRetention',
  'AccountMcpServer', // (연성) Account·RuntimeHost 의존, 실FK 없음
  'AgentSessionPromptProposal',
  'ResourceEmbedding', // (연성) Resource 의존, 위에서 이미 삽입됨

  // Skill 체인 / 배치-런
  'SkillProposal', 'SkillVersion', 'RuntimeSkillAssignment', 'RunSkillSnapshot',
  // AWB 메모리 — (연성) Account·Project·RuntimeHost 의존, 실FK 없음. 호스트별 상태는 다음 동기화가
  // 호스트 파일에서 다시 만들지만, 무엇을 복사했는지의 기억(copies)이 있어야 호스트에서 지워진 것을 안다.
  'MemoryEntry', 'MemoryFolder', 'MemoryHostState', 'MemoryIssue', 'MemoryProposal', 'MemoryVersion',
  'QaRunBatch', 'QaSchedule', 'SecurityRunBatch', 'SecuritySchedule',

  // ChatRoom 계열
  'ChatRoom',
  'ChatRoomParticipant', // FK: ChatRoom
  'AutomationSchedule',
  'OrchestrationTeamMember', 'OrchestrationMission', 'OrchestrationStep', 'OrchestrationEvent',
  'OrchestrationApproval', // 평문 varchar 참조(mission/step/room) — 실FK 없음

  // Ticket 및 그 자식들
  'Ticket', // self-FK parent_id → 별도 backfill 패스
  'ChatRoomMessage',
  'Comment', // FK: Ticket
  'TicketAttachment', // FK: Ticket (skippable)
  'TicketPrerequisite', // FK: Ticket ×2, 복합 PK
  'TicketReadState',
  'UserMention', 'CiRedAlert', 'ActionRun',
  'ActionApproval', 'WorkflowFunctionRun',
  'Subagent',
  'SubagentLogLine', // FK: Subagent
  'ChildRun', 'QaRun', 'SecurityRun', 'BuildArtifact', 'OutreachInboundItem',
  'OutreachOutboundPost', 'TicketDuplicateDecision',

  // Marketing(docs/marketing.md) — 전부 평문 varchar 참조뿐(실FK 없음). 캠페인이 부모,
  // 나머지는 campaign_id 로 붙는다. 감사 로그는 append-only 기록이라 이관 대상이다.
  'MarketingCampaign', 'MarketingAuditEvent', 'MarketingChannel',
  'MarketingBudgetAllocation', 'MarketingSpendRequest', 'MarketingLedgerEntry', 'MarketingPost',
  'MarketingLink', 'MarketingMetric', 'MarketingFeedback', 'MarketingContact', 'MarketingBrand', 'MarketingContactConsent', 'MarketingEmailSend',
  'MarketingCycle', 'MarketingApprovalNotice', 'MarketingListHold', 'MarketingConsentNotice',
  'MarketingConsentNoticeSetting', 'MarketingContactReply',
  'BusinessCompany', 'BusinessTask', 'BusinessTaskEntry', 'BusinessTaskRun', 'BusinessConnection', 'BusinessEvent', 'BusinessMcpConnection',
  'BusinessMailConnection', 'BusinessMailMessage', 'BusinessMailTask',
  'BusinessCashEntry', 'BusinessCashMonth',
  'BusinessTrademark', 'BusinessTrademarkMail',
  'BusinessTrademarkIntegration', 'BusinessTrademarkRecord', 'BusinessTrademarkAction',
  'VoicePhoneCall',

  // Inventory(docs/inventory.md) — 전부 평문 varchar 참조뿐(실FK 없음). 품목·위치가 부모이고
  // 잔량·개체·예약·요청·원장이 item_id 등으로 붙는다. 원장은 append-only 기록이라 이관 대상이다.
  'InventoryItem', 'InventoryLocation', 'InventoryBalance', 'InventoryUnit',
  'InventoryReservation', 'InventoryOperation', 'InventoryLedgerEntry',

  // Health(docs/wellness.md) — 평문 varchar 참조뿐. 연결이 부모이고 운동·수면·지표가 connection_id 로 붙는다.
  'WellnessConnection', 'WellnessWorkout', 'WellnessSleep', 'WellnessMetric',
  // Reports(docs/reports.md) — 평문 varchar 참조뿐(실FK 없음). 주제가 부모, 공유와 레포트가 topic_id 로 붙는다.
  // 대화는 레포트(report_id)와 그 대화의 채팅방(room_id)을 가리킨다.
  'ReportTopic', 'ReportTopicShare', 'Report', 'ReportConversation',
  // Memos(docs/memos.md) — 평문 varchar 참조뿐(실FK 없음). 메모가 부모, 파일이 memo_id 로, 조각이 file_id 로 붙는다.
  'Memo', 'MemoFile', 'MemoFileChunk', 'MemoLock',
  // Contacts(docs/contacts.md) — 평문 varchar 참조뿐(실FK 없음). 사람이 부모, 원본과 적어 둔 만남과 구글에 쓴 것이 contact_id 로, 다른 사람 짝이 원본 둘로, 휴대폰의 통화가 번호로 붙는다.
  'Contact', 'ContactRecord', 'ContactLog', 'ContactConnection', 'ContactCall', 'ContactWrite', 'ContactSeparation', 'ContactImport', 'ContactPhoto', 'ContactSettings',
  // Play analytics(docs/play-analytics.md) — 평문 varchar 참조뿐(실FK 없음). 앱이 부모이고 키 · 구간 · 설치 · 세션 ·
  // 방문 · 원본 이벤트 · 집계가 app_id 로 붙는다. 다시 집계할 날짜 표시도 함께 옮겨야 이관 직후 집계가 빠지지 않는다.
  'PlayApp', 'PlayIngestKey', 'PlaySection', 'PlayInstall', 'PlaySession', 'PlaySectionVisit', 'PlayEvent',
  'PlayDailyStat', 'PlaySectionDaily', 'PlayRetentionCohort', 'PlaySectionChurn', 'PlayDirtyDay', 'PlayDeletion',

  // 완전 다형적(polymorphic)/미강제 — 어디에 있어도 안전, 맨 뒤에 배치
  'ActivityLog',
];

/** Rows per page for tables with large rows: a part of a memo's file or a person's picture is up to 2.8 MB of text. */
export const MIGRATION_PAGE_ROWS: Record<string, number> = { MemoFileChunk: 10, ContactPhoto: 10, ContactImport: 2 };

/**
 * 마이그레이션 대상 엔티티 클래스 해석. barrel에는 클래스 export 외에
 * `export type { ... }` 도 섞여 있는데, 그건 런타임에 아예 존재하지 않으므로
 * `typeof === 'function'` 체크만으로 자연히 걸러진다. 화이트리스트
 * (MIGRATION_ENTITY_ORDER)에 없는 이름은 거부 — export 컨트롤러가 임의
 * 엔티티명을 긁어가는 표면이 되지 않도록 막는다.
 */
const ALLOWED_ENTITY_NAMES = new Set(MIGRATION_ENTITY_ORDER);

export function resolveMigrationEntity(entitiesBarrel: Record<string, unknown>, entityName: string): Function | null {
  if (!ALLOWED_ENTITY_NAMES.has(entityName)) return null;
  const ctor = entitiesBarrel[entityName];
  return typeof ctor === 'function' ? ctor : null;
}

/**
 * export controller의 `GET meta`가 보고할 테이블 후보 목록 — 단일 정의를
 * 컨트롤러와 테스트가 함께 쓴다(리뷰 라운드1 P1). 온톨로지 테이블과
 * MigrationRun 자신을 제외하는 필터가 export 쪽과 preflight 비교 쪽
 * 두 군데서 따로 구현되어 있으면 한쪽만 고치고 잊어버리기 쉽다 — 실제로
 * 이 필터 자체가 여기 하나로 모이기 전엔 export 쪽에 MigrationRun 제외가
 * 아예 빠져 있어서 동일 빌드 소스/도착지끼리도 프리플라이트가 항상
 * 실패했다. row_count는 DB 접근이 필요해 여기 포함하지 않는다 — 호출자가
 * 필요하면 반환된 (entity, table) 목록으로 직접 채운다.
 */
export function listMigratableEntityMetadata(dataSource: { entityMetadatas: Array<{ name: string; tableName: string }> }): { entity: string; table: string }[] {
  const out: { entity: string; table: string }[] = [];
  for (const meta of dataSource.entityMetadatas) {
    if (meta.tableName.startsWith(MIGRATION_EXCLUDED_TABLE_PREFIX)) continue;
    if (MIGRATION_CONTROL_ENTITY_NAMES.has(meta.name)) continue;
    out.push({ entity: meta.name, table: meta.tableName });
  }
  return out;
}
