/**
 * Central MCP tool authorization gate.
 *
 * Ticket 838f43c4 (follow-up to d6b56237) — d6b56237 fixed four specific
 * tool files (user/api-key/agent/workspace) after they shipped destructive,
 * privilege-changing operations with zero caller-identity checks. That was a
 * per-file fix; the structural hole stayed open: `registerAllTools`
 * (tools/index.ts) auto-discovers and registers every `*-tools.ts` file by
 * filename convention alone, so a FIFTH admin-grade tool file added tomorrow
 * would be exposed to every MCP session with no opt-in gate — exactly what
 * happened to the four files d6b56237 had to patch after the fact.
 *
 * This module wraps `McpServer.tool()` itself, at the one place both the
 * NestJS-integrated controller (mcp.controller.ts) and the standalone entry
 * point (mcp-server.ts) funnel through — `registerAllTools()`. Every tool
 * registration, from every tool file, passes through here before its own
 * handler ever runs:
 *
 *   - Tools explicitly listed in TOOL_AUTHZ_TABLE are checked against their
 *     assigned tier BEFORE the tool's own handler runs — redundant, on
 *     purpose. If a future edit ever drops the per-file check (the exact
 *     failure mode d6b56237 fixed), this still catches it.
 *   - Tools NOT in the table but named like a destructive operation
 *     (`delete_*` / `revoke_*`) fall back to a safe default tier — this
 *     remains 'caller' deliberately, see DEFAULT_DESTRUCTIVE_TIER below.
 *   - Every OTHER tool name is checked against KNOWN_EXISTING_TOOLS, a
 *     snapshot of every tool that existed when this gate was written. A name
 *     in the snapshot passes through untouched (today's ~163 non-tabled,
 *     non-destructive-looking tools keep their exact current behavior — this
 *     gate does not re-audit them, that stays out of this ticket's scope).
 *     A name NOT in the snapshot — i.e. a tool that did not exist yet — is
 *     UNCLASSIFIED_TIER ('deny'): rejected unconditionally, before the
 *     handler runs, independent of caller identity or scope.
 *
 *     This last branch is what review round 1 found missing entirely (the
 *     original version of this file only caught a future admin tool if its
 *     name happened to start with `delete_` / `revoke_` — anything else,
 *     e.g. `rotate_credential` / `grant_admin_role` / `set_user_role` /
 *     `purge_workspace_secrets`, fell through to `null` and ran completely
 *     ungated) and what review round 2 found still under-strict: the branch
 *     existed but resolved to the 'caller' tier, an identity floor rather
 *     than a deny — any session with a resolvable caller reached the
 *     handler regardless of scope ('read' was enough for an unclassified
 *     admin-grade tool). An allowlist gate has to default-deny an
 *     unclassified name outright, not merely require *some* caller. The
 *     snapshot inverts the default for anything outside today's known
 *     surface: an unrecognized name is now guilty (denied) until a
 *     maintainer consciously adds it to KNOWN_EXISTING_TOOLS (if it's safe)
 *     or TOOL_AUTHZ_TABLE (if it needs a specific tier), rather than
 *     innocent (ungated, or merely identity-gated) until someone happens to
 *     notice. The completeness guard in `test/mcp-tool-authz.test.mjs` fails
 *     the build the moment a real tool name drifts out of sync with this
 *     snapshot, so that decision can't be silently skipped — but the
 *     runtime default here is the actual security boundary; the test is a
 *     hygiene aid on top of it, not a substitute for it.
 *
 * Tier semantics reuse shared/authz.ts exactly so behavior never diverges
 * from what the per-file gates already enforce:
 *   - 'full'   → requireFullScopeCaller: DB-backed, full-scope, agent-bound.
 *                Only used where the tool's OWN logic already requires this
 *                unconditionally (verified directly against source, not
 *                inferred from tests — see the table comments below).
 *   - 'caller' → any resolvable MCP caller identity (getCallerAgent(extra)
 *                is non-null). The same minimal floor create_user /
 *                update_user already use — safe as a universal default
 *                because every legitimately authenticated session already
 *                has one by the time a tool handler runs; it only rejects
 *                sessionless / stale / malformed calls. DEFAULT_DESTRUCTIVE_TIER
 *                uses 'caller' rather than 'full' for the same reason the
 *                original delete_* / revoke_* fallback did: today's ~16
 *                uncovered delete_* tools run with zero caller check today,
 *                and defaulting them straight to full-scope-required would
 *                be a production-breaking behavior change out of this
 *                ticket's scope (see "범위가 아닌 것"). This does NOT apply to
 *                UNCLASSIFIED_TIER — a name that isn't even delete_ / revoke_
 *                shaped has no such existing-behavior constraint to preserve,
 *                so it denies outright instead of picking a floor.
 *   - 'deny'   → (UNCLASSIFIED_TIER) rejected unconditionally; caller/scope
 *                is never consulted. See the branch discussion above.
 *
 */

import type { ToolProfile } from './tool-profiles';
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { DataSource } from 'typeorm';
import { err } from './helpers';
import { getCallerAgent, type McpAgentContext } from './session-auth';
import { requireFullScopeCaller } from './authz';
import { checkToolOwnership } from './tool-ownership';
import { accountScopeChallenge, accountToolScopes, checkAccountAppTool } from './account-app-access';

export type AuthzTier = 'full' | 'caller';

/**
 * Tool name → required tier. Every entry has been verified against its own
 * handler source (not inferred from tests) to confirm the tier never
 * rejects a call the tool's existing logic would otherwise allow.
 */
export const TOOL_AUTHZ_TABLE: Record<string, AuthzTier> = {
  // Native session messaging additionally checks both sessions' current account/Host ownership.
  send_session_message: 'full',
  get_session_messages: 'full',
  list_event_types: 'full',
  subscribe_to_event: 'full',
  list_event_subscriptions: 'full',
  cancel_event_subscription: 'full',
  open_session: 'full',
  update_session_settings: 'full',
  start_voice_phone_call: 'full',
  list_voice_phone_calls: 'full',
  get_voice_phone_call: 'full',
  cancel_voice_phone_call: 'full',
  // Session directory: resolveSessionCaller (full-scope Host key + owner permission) on every call.
  list_session_hosts: 'full',
  set_host_tags: 'full',
  get_session_cleanup: 'full',
  set_session_cleanup: 'full',
  preview_session_cleanup: 'full',
  run_session_cleanup: 'full',
  list_session_trash: 'full',
  restore_session: 'full',
  list_session_folders: 'full',
  list_sessions: 'full',
  get_session_info: 'full',
  // Business lifecycle: shared handlers also enforce live Host/Account ownership and business.manage.
  list_business_mail_connections: 'caller',
  configure_business_mail_connection: 'full',
  sync_business_mail: 'full',
  list_business_mail: 'caller',
  get_business_mail: 'caller',
  confirm_business_mail: 'full',
  send_business_mail: 'full',
  list_business_mail_replies: 'caller',
  get_business_mail_reply: 'caller',
  start_business_mail_reply: 'full',
  submit_business_mail_reply: 'full',
  get_business_workflow_guide: 'caller',
  assess_business_self_service: 'caller',
  get_business_cashbook: 'caller',
  add_business_cashbook_entry: 'full',
  reconcile_business_cashbook_entry: 'full',
  void_business_cashbook_entry: 'full',
  close_business_cashbook_month: 'full',
  reopen_business_cashbook_month: 'full',
  list_business_connectors: 'caller',
  compare_business_services: 'caller',
  list_business_credentials: 'caller',
  list_business_companies: 'caller',
  get_business_company: 'caller',
  get_business_task: 'caller',
  add_business_task_entry: 'full',
  start_business_work: 'full',
  complete_business_task_run: 'full',
  create_business_company: 'full',
  update_business_company: 'full',
  delete_business_company: 'full',
  choose_business_service: 'full',
  save_business_task: 'full',
  delete_business_task: 'full',
  create_business_task_ticket: 'full',
  initialize_business_trademark_tasks: 'full',
  configure_business_connector: 'full',
  disconnect_business_connector: 'full',
  sync_business_connector: 'full',
  list_business_mcp_connections: 'caller',
  authorize_business_mcp_connector: 'caller',
  list_business_mcp_tools: 'caller',
  call_business_mcp_tool: 'full',
  disconnect_business_mcp_connector: 'full',
  list_business_trademarks: 'caller',
  save_business_trademark: 'full',
  draft_business_trademark_mail: 'caller',
  prepare_business_trademark_mail: 'full',
  review_business_trademark_mail: 'caller',
  discard_business_trademark_mail: 'full',
  send_business_trademark_mail: 'full',
  refresh_business_trademark_mail_delivery: 'full',
  reconcile_business_trademark_mail: 'full',
  list_business_trademark_integrations: 'caller',
  configure_business_trademark_integration: 'full',
  disconnect_business_trademark_integration: 'full',
  authorize_business_trademark_integration: 'full',
  sync_business_trademark_integration: 'full',
  get_business_trademark_integration_options: 'full',
  prepare_business_trademark_action: 'full',
  review_business_trademark_action: 'caller',
  discard_business_trademark_action: 'full',
  send_business_trademark_action: 'full',
  reconcile_business_trademark_action: 'full',
  get_business_trademark_document: 'full',
  // Read-only metadata; handlers enforce DB identity and account/global visibility.
  list_credentials: 'caller',
  get_credential: 'caller',
  site_action: 'caller',
  // Knowledge (docs/skills.md) — read-only; the handler resolves the caller's account
  // (ticket → project → key → session execution) and refuses other accounts.
  get_knowledge: 'caller',
  get_skill: 'caller',
  configure_host_session_checks: 'full',
  // Skill catalog writes (docs/skills.md "MCP로 카탈로그 관리"): every handler goes through
  // resolveSessionCaller, which unconditionally calls requireFullScopeCaller for Host keys and
  // refuses runtime (ticket-run) keys, then checks the owner's admin.agents and the native session.
  list_skills: 'full',
  save_skill: 'full',
  assign_skill: 'full',
  unassign_skill: 'full',
  // AWB memory (docs/memory.md "MCP"). Reads resolve the caller's account like get_knowledge and
  // refuse other accounts. Writes go through resolveSessionCaller (requireFullScopeCaller for Host
  // keys, refuses ticket-run keys) plus the owner's admin.agents and the native session — the same
  // boundary as save_skill, because shared memory reaches every agent's prompt.
  // propose_memory_change only records a pending proposal; the handler requires a runtime-child run.
  list_memory: 'caller',
  get_memory: 'caller',
  propose_memory_change: 'caller',
  save_memory: 'full',
  delete_memory: 'full',
  get_memory_history: 'full',
  restore_memory_version: 'full',
  set_memory_sync: 'full',
  get_memory_status: 'full',
  resolve_memory_issue: 'full',
  review_memory_proposal: 'full',
  sync_memory: 'full',
  set_memory_folder: 'full',
  // Project check (docs/project-check.md): resolveSessionCaller on every call, like the session directory.
  check_host_projects: 'full',
  // Auto runs (docs/auto-runs.md): resolveSessionCaller on every call. Changes also refuse the auto runs themselves and
  // operators outside a turn the user started; finish_auto_run accepts only the run's own Host and session.
  get_auto_runs: 'full',
  list_auto_runs: 'full',
  save_auto_agent: 'full',
  delete_auto_agent: 'full',
  set_auto_runs: 'full',
  run_project_auto_now: 'full',
  stop_auto_run: 'full',
  finish_auto_run: 'full',
  // Coordinated multi-role QA (docs/qa-multi-role.md). Same audience as the
  // other run tools (record_qa_step / complete_qa_run): any agent in the run's
  // account — the service scopes every read and write to that account.
  wait_for_qa_steps: 'caller',
  cancel_qa_run: 'caller',
  // Role/permission + credential-minting + cross-account-cascade tools —
  // d6b56237's originally-reported set. Every one of these unconditionally
  // calls requireFullScopeCaller (directly, or via
  // requireAccountScopedFullAccess whose first step is
  // requireFullScopeCaller), so 'full' here never conflicts with existing
  // behavior.
  delete_user: 'full',
  get_mcp_connection_diagnostics: 'full',
  // P4c-3b: create_agent / update_agent / delete_agent no longer exist.

  // Same file family, but their own logic deliberately allows a
  // non-full-scope caller through (e.g. a 'write'-scoped key minting a
  // 'read'-scoped key for itself) — the central gate only asserts SOME
  // resolvable caller, never anonymous/sessionless, and leaves the
  // scope-ceiling / account-match nuance to the handler that already
  // implements it.
  // 권한 상승 요청/결과 조회. 게이트는 "세션리스 caller 가 아님" 만 강제하고,
  // 진짜 인가는 두 군데에 있다: (1) 이 agent 를 감독하는 살아 있는 매니저가
  // 있는가(없으면 실행될 곳이 없다), (2) 결과는 요청을 만든 agent 만 읽는다.
  // 둘 다 호출마다 달라지는 리소스 컨텍스트라 게이트가 표현할 수 없다(런북 (d)).
  // 'full' 로 올리지 않는 이유: 요청 자체는 아무것도 실행하지 않는다 — 실행은
  // 운영자가 화면에서 승인하거나(ADMIN_ACCESS), 소유자가 비밀번호 관리자에서 이
  // 호스트의 에이전트에게 미리 허용했을 때만 일어난다. 뒤쪽은 HostSudoService 가
  // 그 호스트에 묶인 write/full 키인지 DB 에서 매번 확인한다.
  request_privileged_command: 'caller',
  get_privileged_command_result: 'caller',

  create_user: 'caller',
  update_user: 'caller',
  create_api_key: 'caller',
  update_api_key: 'caller',
  revoke_api_key: 'caller',
  delete_api_key: 'caller',

  // Orchestration discovery (ticket b7127aae). Unlike the nine pre-existing
  // orchestration tools (KNOWN_EXISTING_TOOLS below), these did not exist when
  // this gate's snapshot was taken, so they need a conscious tier — not
  // KNOWN_EXISTING_TOOLS, which is a frozen historical snapshot, never a home
  // for new registrations (see its docstring). 'caller' mirrors what each
  // handler already enforces on its own: list_orchestration_teams /
  // list_orchestration_missions filter strictly by the caller's own agent id
  // (orchestrator-of or member-of), so the tier only needs to reject an
  // unresolvable/sessionless caller — the real authorization is the identity
  // filter inside the handler, exactly like the nine tools below.
  list_orchestration_teams: 'caller',
  list_orchestration_missions: 'caller',
  create_orchestration_mission: 'caller',
  // 티켓 2dc3c62f: 신규 도구라 KNOWN_EXISTING_TOOLS에 없다. 'caller'는
  // update_orchestration_step/complete_orchestration_mission과 같은 태도다 —
  // 진짜 인가는 게이트가 아니라 runner service 안 updateCriteria()의
  // requireOrchestrator() 검사다.
  update_orchestration_criteria: 'caller',
  // 티켓 2fc8f99a: 실행 그래프 patch + 템플릿 카탈로그. 둘 다 신규 등록이라
  // KNOWN_EXISTING_TOOLS(동결 스냅샷)에 없고, 의식적으로 'caller'를 부여한다.
  //   - patch_orchestration_graph: 진짜 인가는 runner service patchGraph()의
  //     requireOrchestrator() 검사다(submit_orchestration_plan과 정확히 같은 경로).
  //     게이트는 세션리스 caller만 걸러내면 된다.
  //   - list_orchestration_graph_templates: 미션도 계정도 건드리지 않는
  //     순수 상수 카탈로그라 소유권 개념 자체가 없다. 그래도 'full'로 올리지
  //     않는 이유는 오케스트레이터 에이전트가 계획 중 읽어야 하는 값이라서다 —
  //     'caller'가 이 파일의 최소 하한선(세션리스 거부)을 그대로 적용한다.
  patch_orchestration_graph: 'caller',
  // reopen_orchestration_mission: 진짜 인가는 runner 의 reopenMission() 이 하는
  // requireOrchestrator() 다(complete/cancel 과 정확히 같은 경로). 게이트는 caller
  // 스코프 하한선만 본다 — full 스코프 키라도 남의 미션은 되살릴 수 없다.
  reopen_orchestration_mission: 'caller',
  list_orchestration_graph_templates: 'caller',
  // decide_orchestration_approval(docs/orchestration.md → "실행 승인"): 진짜 인가는
  // OrchestrationApprovalService.decideAsOrchestrator() 다 — 호출자가 그 미션의
  // orchestrator 이고 그 slot 이 trusted 이며 요청이 아직 오케스트레이터 차례일 때만
  // 통과한다. full 스코프 키라도 남의 미션 승인에는 답하지 못한다.
  decide_orchestration_approval: 'caller',

  // ticket 6ff827cb: new tool, not in KNOWN_EXISTING_TOOLS. 'caller' mirrors
  // what the handler already enforces on its own: it resolves the caller's
  // own Agent row, requires it be an ACTIVE PARTICIPANT of the target room_id
  // (ChatRoomParticipant lookup — real ownership check, same posture as
  // add_chat_participants/send_chat_room_message below in KNOWN_EXISTING_TOOLS),
  // and routes the grant only to that same agent's own live manager instance —
  // there is no cross-agent/cross-resource surface here for a stricter tier
  // to protect, only a resolvable caller requirement.
  keep_chat_session_alive: 'caller',

  // Session-to-session requests: new tool, not in KNOWN_EXISTING_TOOLS.
  // 'caller' mirrors what the handler already enforces on its own — a
  // resolvable caller, same-workspace room (checked before membership so a
  // foreign room_id reveals nothing), and requireActiveParticipant on the
  // room. Read-only: it exposes only rooms the caller already participates
  // in, so there is no cross-agent surface for a stricter tier to protect.
  list_chat_room_participants: 'caller',

  // ticket 778b6dc7: new tools, not in KNOWN_EXISTING_TOOLS. 'caller' mirrors
  // what the handler already enforces on its own — getCallerAgent requires a
  // resolvable authenticated agent session; the real scoping is "does this
  // ticket exist / is it archived", exactly like the pre-existing (ungated,
  // KNOWN_EXISTING_TOOLS) add_ticket_prerequisites / remove_ticket_prerequisite
  // this pairs with — no cross-agent/cross-resource surface here for a
  // stricter tier to protect.
  await_ci_run: 'caller',
  cancel_ci_wait: 'caller',

  // Board-less tickets (docs/tickets.md): new tools, not in
  // KNOWN_EXISTING_TOOLS. 'caller' is the floor every handler already
  // assumes — list_tickets scopes to the caller's account, and the project
  // tools check callerCanAccessAccount against the project's account
  // themselves (runbook (d)); a full-scope tier would lock out the ticket
  // agents that need to read where a project lives on their host.
  list_tickets: 'caller',
  list_projects: 'caller',
  get_project: 'caller',
  save_project: 'caller',

  // ticket d35b7b7d (Ontology Graph 6/7, DESIGN.md 축 6): new tools, not in
  // KNOWN_EXISTING_TOOLS. 'caller' mirrors what every handler already
  // enforces on its own — resolveGraph()/resolveOrProvision() in
  // ontology-tools.ts / ontology-lifecycle.service.ts scope every graph to
  // its (account_id, resource_id, folder_path) or a graph_id already
  // bound to that account; a graph_id from another account resolves to
  // `not_found` rather than leaking existence. All six are read-only
  // (graph_status's only mutation is auto-provisioning/kicking off its own
  // build, never touching another caller's data) — no cross-agent/
  // cross-resource surface here for a stricter tier to protect, only a
  // resolvable caller requirement.
  graph_status: 'caller',
  // graph_refresh는 기존 그래프 데이터를 교체하는 명령이다. 핸들러도
  // full-scope API key + 티켓 역할 + 리소스 경계를 다시 검증한다.
  graph_refresh: 'full',
  graph_find_symbol: 'caller',
  graph_module_summary: 'caller',
  graph_neighbors: 'caller',
  graph_blast_radius: 'caller',
  graph_call_path: 'caller',

  // 말로 답하기(docs/voice-operator.md) — operator 세션이 사용자의 말로 받은 답을 승인·질문을 기다리는
  // 세션에 전한다. 'full' 은 핸들러가 이미 무조건 강제하는 하한이다: OperatorDecisionService.operatorFor()
  // 가 source 'db' + scope 'full' + 등록된 operator 세션(그 Host 의 키 · 그 세션 id)만 받는다. 그 위에 답을
  // 전하는 둘은 "사용자가 시작한 턴" · "같은 사용자의 세션" · "아직 미결인 요청과 그 선택지" 를 서비스가 본다.
  list_pending_session_requests: 'full',
  answer_session_permission: 'full',
  answer_session_question: 'full',
  // 작업 제안(docs/voice-operator.md "작업 제안") — 같은 하한(OperatorDecisionService.operatorFor). 보내는 도구는
  // 그 위에 "사용자가 시작한 턴" · "그 사용자가 정할 미결 제안" 을 서비스가 본다.
  propose_session_prompt: 'full',
  send_session_prompt_proposal: 'full',
  continue_unfinished_session: 'full',
  resume_interrupted_session: 'full',
  withdraw_session_prompt_proposal: 'full',
  list_session_prompt_proposals: 'full',

  // Marketing(docs/marketing.md) — 캠페인 에이전트의 표면. 전부 'caller': 핸들러(marketing-tools.ts)가
  // DB-backed caller 와 캠페인 **소유 계정** 접근(callerCanAccessAccount)을 직접 검사하고, 상태 ·
  // capability · 일일 상한은 MarketingAgentService 가 본다(런북 (d)). 'full' 로 올리지 않는 이유:
  // 캠페인 사이클은 그 계정의 실행 키로 돈다. 그리고 이 툴들은 제안 · 기록만 하고 돈 · 외부 발신은
  // 사람이 REST 로 승인할 때만 일어난다 — 승인 툴은 존재하지 않는다.
  list_marketing_campaigns: 'caller',
  get_marketing_campaign: 'caller',
  complete_marketing_cycle: 'caller',
  propose_marketing_channel: 'caller',
  draft_marketing_post: 'caller',
  create_marketing_link: 'caller',
  record_marketing_metrics: 'caller',
  get_marketing_report: 'caller',
  record_marketing_feedback: 'caller',
  classify_marketing_feedback: 'caller',
  list_marketing_feedback: 'caller',
  propose_marketing_budget_allocation: 'caller',
  request_marketing_spend: 'caller',
  get_marketing_spend_request: 'caller',

  // Inventory(docs/inventory.md) — 핸들러(shared/inventory-access.ts)가 DB-backed 키 · 키의 계정 · 활성 계정
  // 소유자를 직접 확인한다(런북 (d)). 읽기는 'caller': 어떤 스코프의 키든 자기 계정만 본다. 쓰기는 'full':
  // inventoryAccess(write) 가 full 스코프와 소유자의 inventory.manage 를 무조건 요구하므로 그 하한과 같다.
  lookup_inventory_stock: 'caller',
  list_inventory: 'caller',
  get_inventory_item: 'caller',
  list_inventory_reservations: 'caller',
  list_inventory_history: 'caller',
  save_inventory_item: 'full',
  save_inventory_location: 'full',
  record_inventory_movement: 'full',
  lend_inventory_unit: 'full',
  return_inventory_unit: 'full',
  reserve_inventory: 'full',
  update_inventory_reservation: 'full',
  // Library: bind Host or delegated app to the active owner. Publishing and deleting require full scope.
  list_library_items: 'caller',
  get_library_item: 'caller',
  get_latest_library_app: 'caller',
  download_library_file: 'caller',
  create_library_item: 'full',
  delete_library_item: 'full',
  // Memos (docs/memos.md) — ownerAccess binds every call to the key's account and its active owner; writes need full scope there.
  list_memos: 'caller',
  get_memo: 'caller',
  get_memo_file: 'caller',
  save_memo: 'full',
  delete_memo: 'full',
  add_memo_file: 'full',
  // Contacts (docs/contacts.md) — shared/contact-access.ts decides: the owner's setting for reading, an operator in a user's turn for writing, no OAuth apps.
  list_contacts: 'caller',
  get_contact: 'caller',
  save_contact: 'full',
  // Health(docs/wellness.md) — 읽기 도구뿐이다. 핸들러(shared/wellness-access.ts)가 DB-backed 키 · 키의 계정 ·
  // 활성 소유자를 직접 확인하고, 외부 앱 연결(OAuth)은 account-app-access.ts 의 기본 거부로 닿지 못한다.
  get_wellness_summary: 'caller',
  get_wellness_trends: 'caller',
  list_wellness_workouts: 'caller',
  get_wellness_workout: 'caller',
  list_wellness_sleep: 'caller',
  get_wellness_metric: 'caller',
  list_wellness_sources: 'caller',

  // Play analytics(docs/play-analytics.md "MCP 도구") — 읽기는 핸들러가 키의 계정과 그 Host 의 소유를 확인한다(런북 (d)).
  // 등록 셋은 save_skill 과 같은 경계다: 핸들러가 매번 resolveSessionCaller(= requireFullScopeCaller) 와 네이티브 세션을 확인한다.
  list_play_apps: 'caller',
  get_play_overview: 'caller',
  get_play_sections: 'caller',
  get_play_section: 'caller',
  get_play_retention: 'caller',
  get_play_sessions_summary: 'caller',
  get_play_performance: 'caller',
  compare_play_versions: 'caller',
  get_play_insights: 'caller',
  save_play_app: 'full',
  create_play_ingest_key: 'full',
  revoke_play_ingest_key: 'full',
  register_play_section_catalog: 'full',

  // Reports(docs/reports.md) — 핸들러(ReportService)가 직접 인가한다(런북 (d)). 읽기는 호출자 계정이
  // 소유한 주제와 그 계정 소유자에게 공유된 주제만 보인다(REST 와 같은 accessOf). submit/fail 은 그 실행을 받은
  // 에이전트(같은 계정 + 실행 키)만 닫을 수 있다. 제한 시간 수정은 full 키와 주제 편집 권한을 요구한다.
  list_report_topics: 'caller',
  get_report_topic: 'caller',
  update_report_topic: 'full',
  stop_report: 'full',
  list_reports: 'caller',
  get_report: 'caller',
  submit_report: 'caller',
  fail_report: 'caller',
};

/**
 * Tool names matching this pattern, when NOT already a key in
 * TOOL_AUTHZ_TABLE, fall back to DEFAULT_DESTRUCTIVE_TIER instead of
 * running completely ungated.
 */
const DESTRUCTIVE_NAME_PATTERN = /^(delete_|revoke_)/;

/**
 * Safe universal floor for a delete_* / revoke_* tool nobody has explicitly
 * classified yet. Deliberately 'caller', not 'full': today's ~16 delete_*
 * tools outside d6b56237's set (delete_board, delete_ticket, delete_action,
 * delete_qa_scenario, ...) run with ZERO caller check today — defaulting
 * them straight to full-scope-required would be a production-breaking
 * behavior change this ticket explicitly scopes out (see the ticket's
 * "범위가 아닌 것" section). 'caller' is non-breaking (every legitimately
 * authenticated session already has one) while still closing the
 * fully-anonymous / malformed-session gap for every destructive tool that
 * exists today, and forces a conscious tier choice for anything genuinely
 * new.
 */
const DEFAULT_DESTRUCTIVE_TIER: AuthzTier = 'caller';

/**
 * Every tool name registered anywhere under modules/mcp/tools/*-tools.ts as
 * of ticket 838f43c4 review round 2 (extracted mechanically via
 * `grep -rhA1 "server\.tool($" apps/server/src/modules/mcp/tools/*-tools.ts`,
 * 190 names). Includes the 11 TOOL_AUTHZ_TABLE names and the 21
 * delete_* / revoke_* names too — resolveAuthzTier checks those branches
 * first, so the overlap is harmless; keeping the snapshot as "every tool
 * that exists" (rather than "only the untabled, non-destructive-looking
 * remainder") is simpler to regenerate and impossible to under-count by
 * mis-subtracting the other branches by hand.
 *
 * A name in this set is pre-existing and out of this ticket's audit scope —
 * resolveAuthzTier returns null (untouched), exactly like before review
 * round 2. A name NOT in this set is either a typo or a tool that did not
 * exist when this snapshot was taken; either way it gets UNCLASSIFIED_TIER
 * ('deny', unconditional — not a caller/scope floor, see review round 3)
 * instead of a free pass. See the file-level comment above for why this
 * exists and `test/mcp-tool-authz.test.mjs`'s completeness guard for how
 * drift against the real tool surface is caught.
 */
export const KNOWN_EXISTING_TOOLS: ReadonlySet<string> = new Set([
  'add_chat_message_attachment', 'add_chat_participants', 'add_comment', 'add_ticket_attachment',
  'add_ticket_prerequisites', 'answer_question', 'archive_ticket', 'ask_question',
  'attach_qa_artifact', 'attach_security_artifact', 'claim_ticket', 'clear_current_task',
  'complete_action_run', 'complete_qa_run', 'complete_security_run',
  'correct_confirmed_ticket_duplicate', 'create_api_key', 'create_channel', 'create_chat_room',
  'create_child_ticket', 'create_qa_scenario', 'create_qa_schedule', 'create_security_profile',
  'create_security_schedule', 'create_ticket', 'create_user',
  'create_automation_schedule', 'decide_ticket_duplicate', 'delete_action', 'delete_api_key',
  'delete_channel', 'delete_chat_message_attachment', 'delete_child_ticket', 'delete_function',
  'delete_qa_scenario', 'delete_qa_schedule', 'delete_resource', 'delete_security_profile',
  'delete_security_schedule', 'delete_ticket', 'delete_ticket_attachment', 'delete_user',
  'delete_automation_schedule', 'embed_resources', 'execute_function',
  'fetch_github_info', 'get_action', 'get_api_key', 'get_chat_room_messages', 'get_function',
  'get_latest_artifact', 'get_my_tickets', 'get_qa_batch', 'get_qa_run', 'get_qa_scenario',
  'get_qa_schedule', 'get_recent_activity', 'get_resource', 'get_security_batch',
  'get_security_profile', 'get_security_run', 'get_security_schedule', 'get_ticket',
  'get_ticket_activity', 'get_ticket_attachment', 'get_user',
  'get_automation_schedule', 'list_action_runs', 'list_actions', 'list_api_keys',
  'list_archived_tickets', 'list_channels', 'list_chat_rooms', 'list_claude_backend_profiles',
  'list_function_runs', 'list_functions', 'list_qa_runs', 'list_qa_scenarios', 'list_qa_schedules',
  'list_repo_branches', 'list_resources', 'list_security_profiles', 'list_security_runs',
  'list_security_schedules', 'list_ticket_attachments', 'list_ticket_prerequisites', 'list_users',
  'list_automation_schedules', 'move_ticket', 'pend_ticket',
  'propose_skill_change', 'qa_run_heartbeat', 'record_decision', 'record_outreach_classification',
  'record_qa_step', 'record_security_finding', 'refresh_security_checklist',
  'register_build_artifact', 'release_ticket', 'remove_ticket_prerequisite',
  'report_build_failure', 'report_deployment', 'request_ticket_unpend_approval', 'revoke_api_key',
  'run_action', 'run_qa_schedule_now', 'run_security_schedule_now', 'run_automation_schedule_now',
  'save_action', 'save_function', 'save_resource', 'search_actions', 'search_chat_messages',
  'search_github', 'search_resources', 'send_chat_room_message', 'set_chat_room_name',
  'set_current_task', 'set_qa_phase', 'set_typing', 'start_qa_batch', 'start_qa_run',
  'start_security_batch', 'start_security_run', 'subscribe_events', 'sync_github_resource',
  'unarchive_ticket', 'unpend_ticket', 'update_api_key', 'update_channel', 'update_child_ticket',
  'update_claude_backend_profile', 'update_qa_scenario', 'update_qa_schedule',
  'update_security_profile', 'update_security_schedule', 'update_ticket', 'update_user',
  'update_automation_schedule', 'upsert_claude_backend_profile', 'whoami',
  // Orchestration mode (팀 기반 자율 업무 오케스트레이션). These are listed here
  // rather than in TOOL_AUTHZ_TABLE because none of them is gated on API-key
  // scope: every mutating one checks the CALLING AGENT against the mission's
  // orchestrator / the step's assignee inside the runner service, which is a
  // strictly stronger check than any tier here could express (a full-scope key
  // still cannot report on another agent's step). The read-only ones apply the
  // same membership check before returning anything.
  //
  // Ticket b7127aae added three MORE orchestration tools afterward
  // (list_orchestration_teams, list_orchestration_missions,
  // create_orchestration_mission) — those do NOT belong here. This set is a
  // frozen snapshot of what existed when this gate was written (see the
  // file-level comment above), never a home for new registrations, however
  // similar their authorization story is. They are registered in
  // TOOL_AUTHZ_TABLE with an explicit 'caller' tier instead — the same floor
  // as this block for the same reason (the real check is the handler/service
  // layer's own identity/ownership logic, not anything in this gate file;
  // 'caller' only rejects a sessionless caller before the handler runs).
  'add_orchestration_note', 'complete_orchestration_mission', 'get_orchestration_mission',
  'get_orchestration_step', 'list_my_orchestration_steps', 'report_orchestration_progress',
  'report_orchestration_step', 'submit_orchestration_plan', 'update_orchestration_step',
]);

/**
 * A tool name that is neither tabled, nor destructive-looking, nor present
 * in KNOWN_EXISTING_TOOLS did not exist when this gate was last synced with
 * the real tool surface — i.e. it is a genuinely new registration nobody has
 * consciously classified yet. Review round 2 found this branch defaulting to
 * a 'caller' tier, which is an identity floor, not a deny: any session with
 * a resolvable caller — regardless of scope ('read' is enough) — reached the
 * handler. That is not the fail-closed behavior an allowlist requires. This
 * branch now resolves to 'deny' unconditionally, independent of caller/scope,
 * so a brand-new tool is unreachable until a maintainer consciously adds it
 * to KNOWN_EXISTING_TOOLS (if it's safe to leave ungated) or
 * TOOL_AUTHZ_TABLE (if it needs a specific tier).
 */
export const UNCLASSIFIED_TIER = 'deny';

/**
 * Resolves the tier a tool name must satisfy: an AuthzTier to check against
 * the caller, 'deny' to reject unconditionally before the handler ever runs
 * (regardless of caller identity or scope), or null if this gate does not
 * apply to the name at all (KNOWN_EXISTING_TOOLS / untabled non-destructive
 * names — unchanged, existing behavior).
 */
export function resolveAuthzTier(toolName: string): AuthzTier | typeof UNCLASSIFIED_TIER | null {
  const mapped = TOOL_AUTHZ_TABLE[toolName];
  if (mapped) return mapped;
  if (DESTRUCTIVE_NAME_PATTERN.test(toolName)) return DEFAULT_DESTRUCTIVE_TIER;
  return KNOWN_EXISTING_TOOLS.has(toolName) ? null : UNCLASSIFIED_TIER;
}

async function checkAuthzTier(
  tier: AuthzTier | typeof UNCLASSIFIED_TIER,
  dataSource: DataSource,
  caller: McpAgentContext | undefined,
): Promise<string | null> {
  if (tier === UNCLASSIFIED_TIER) {
    return 'Unauthorized: this tool is not classified in the MCP authorization gate — '
      + 'add it to TOOL_AUTHZ_TABLE or KNOWN_EXISTING_TOOLS in shared/tool-authz-gate.ts before it can be called.';
  }
  if (tier === 'full') {
    return requireFullScopeCaller(dataSource, caller);
  }
  return caller ? null : 'Unauthorized: this operation requires a resolvable MCP caller identity.';
}

type ToolMethod = McpServer['tool'];

/**
 * Wraps `server.tool()` in place so every registration made through this
 * `server` instance from this call forward is checked against the authz
 * table before its handler runs. Overload-agnostic: `.tool()` supports
 * several positional-argument shapes (name, [description], [schema],
 * [annotations], callback) but the callback is always the last argument and
 * every other argument is forwarded untouched, so this never needs to
 * interpret the SDK's overload resolution itself.
 *
 * Mutates `server` (`.tool` becomes an own-property shadowing the prototype
 * method) — safe because `registerAllTools` builds a brand-new McpServer
 * per MCP session (see internal/create-mcp-server.ts), so there is never a
 * shared instance to double-wrap or leak state across sessions.
 */
export function installToolAuthzGate(server: McpServer, dataSource: DataSource, domain = '', profile: ToolProfile = 'full'): void {
  const appCatalog = profile === 'account-app';
  // Apps store these scopes and request exactly them when a tool needs new consent.
  // Leaving out offline_access there produced connections that expired after an hour.
  const renewalScopes = appCatalog ? ['offline_access'] : [];
  const originalTool = server.tool.bind(server) as (...args: unknown[]) => unknown;

  (server as unknown as { tool: ToolMethod }).tool = ((...args: unknown[]) => {
    const name = args[0];
    const lastIndex = args.length - 1;
    const handler = args[lastIndex];
    const tier = typeof name === 'string' ? resolveAuthzTier(name) : null;

    if (typeof name !== 'string' || typeof handler !== 'function') {
      return originalTool(...args);
    }
    const acceptsAccountId = args.some(arg => arg !== null && typeof arg === 'object' && 'account_id' in arg);
    const scopes = [...accountToolScopes(domain, name), ...renewalScopes];
    const projectOrTicketRead = scopes[0] === 'awb.read';

    const gatedHandler = async (...handlerArgs: unknown[]) => {
      const extra = (handlerArgs[handlerArgs.length - 1] || {}) as { sessionId?: string };
      const caller = getCallerAgent(extra);
      const input = handlerArgs.length > 1 ? handlerArgs[0] as Record<string, any> : {};
      if (appCatalog && caller?.source !== 'oauth') return err('An authenticated AWB app connection is required.');
      if (caller?.source === 'oauth' && caller.scope !== 'full' && !projectOrTicketRead) {
        return accountScopeChallenge(scopes);
      }
      const accountApp = caller?.source === 'oauth' && caller.scope === 'full';
      if (accountApp) {
        const denied = await checkAccountAppTool(dataSource, caller, domain, name, input || {}, acceptsAccountId);
        if (denied) return err(denied);
        if (scopes.includes('awb.keys') && !caller.canManageKeys) return accountScopeChallenge(scopes);
      }
      // Session and business handlers also authenticate delegated owners. Other
      // full-tier handlers retain their native Host identity requirements.
      const accountHandler = domain === 'session-message' || domain === 'voice-phone' || domain === 'business' || domain.startsWith('business-') || domain === 'deployment' || domain === 'inventory' || domain === 'library';
      const gateError = tier && !(tier === 'full' && accountApp && accountHandler) ? await checkAuthzTier(tier, dataSource, caller) : null;
      if (gateError) return err(gateError);
      const ownershipError = await checkToolOwnership(dataSource, caller, name, input || {});
      if (ownershipError) return err(ownershipError);
      return (handler as (...a: unknown[]) => unknown)(...handlerArgs);
    };

    const nextArgs = args.slice(0, lastIndex).concat([gatedHandler]);
    const tool = originalTool(...nextArgs) as RegisteredTool;
    if (appCatalog) {
      const securitySchemes = [{ type: 'oauth2', scopes }];
      if (projectOrTicketRead) {
        securitySchemes.push({ type: 'oauth2', scopes: ['awb.manage', ...renewalScopes] });
        tool.annotations = { ...tool.annotations, readOnlyHint: true, destructiveHint: false, openWorldHint: false };
      }
      tool._meta = { ...tool._meta, securitySchemes };
    }
    return tool;
  }) as ToolMethod;
}
