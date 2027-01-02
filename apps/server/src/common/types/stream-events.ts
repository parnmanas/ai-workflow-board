// Unified SSE event envelope — see .planning/phases/01-foundation/01-CONTEXT.md D-06/D-07/D-08
// ALL five event types listed here; only the first three have producers in Phase 1.
// chat_message (Phase 2) and agent_status (Phase 3) are skeleton-only — type declared,
// filter branch exists, NO emit producer. This is the explicit D-08 scope.

import type { HarnessConfig } from '../harness-config';
import type { ResolvedEnvironmentConfig } from '../environment-config';
import type { ResolvedClonePolicy } from '../clone-policy';
import type { RunProvision } from '../workspace-folder-options';
import type { WorktreeMode } from '../worktree-config';
import type { TicketStatus } from '../ticket-status';
import type { CliRuntimeProfile } from '../cli-runtime-profiles';
import type { TerminalOutputChunk, TerminalSummary } from './terminals';
import type { MemoryBatchOp } from './cli-memory';
import type { SessionProposalView } from './agent-sessions';
import type { RuntimeSpec } from '../runtime-spec';
import type {
  AgentSessionAuth,
  AgentSessionConfigOption,
  AgentSessionCommand,
  AgentSessionRequestOp,
} from './agent-sessions';

export type StreamEventType =
  | 'board_update'
  | 'agent_typing'
  | 'agent_trigger'
  | 'chat_message'
  | 'agent_status'
  | 'chat_request'         // Phase 4 D-71/D-72 — Runtime Host consumes this for chat work
  | 'chat_room_message'    // Phase 7: new message in a chat room
  | 'chat_room_update'     // Phase 7: room renamed / participant added / user left
  | 'chat_room_typing'     // Phase 7+: agent typing indicator in a chat room
  | 'chat_room_session_status' // ticket e18be8ff: keep-alive / live background-task-count badge for a chat session
  | 'comment_mention'      // Mention feature: agent @-mentioned in a ticket comment
  | 'user_mention'         // Mention feature: user @-mentioned (web UI unread badge)
  | 'comment_typing'       // Phase-9 typed comments: someone is composing a comment on a ticket
  | 'ticket_presence'      // Tier-1 E: viewer set for a ticket (who has the panel open)
  | 'fs_request'           // File browser: server → agent-manager reverse RPC to read agent-machine files
  | 'subagent_registered'  // Subagent monitor: agent-manager spawned a subagent
  | 'subagent_log'         // Subagent monitor: stream-json line in/out
  | 'subagent_ended'       // Subagent monitor: subagent process exited
  | 'agent_instance_update' // Runtime Host instance heartbeat / removal
  | 'agent_manager_command' // ST-4: AWB → awb-agent-manager control message (spawn/stop/reload-config)
  | 'consensus_update'      // 다중담당자·합의 T4: 합의 상태 변화 (UI T6 소비, agent 비소비)
  | 'orchestration_update'  // 오케스트레이션: Mission/Step 상태 변화 (UI 전용, agent 비소비)
  | 'ticket_reads_cleared'  // 티켓 628f4b39: 티켓 코멘트 일괄 읽음 처리 — 다른 탭/기기의 뱃지 동기화용
  | 'cli_login_progress'  // 티켓 b2e79108: CLI 자동 로그인(device-auth) 진행 상태 — UI 전용, agent-manager 비소비
  | 'ontology_graph_progress' // 티켓 964014f5: Ontology Graph 증분 갱신 진행 + graph_status 상태 — UI 전용, agent-manager 비소비
  | 'agent_session_request'  // Agent Session(CLI 직접 세션): 서버 → agent-manager 제어(open/prompt/permission/cancel/set_mode/close) — 대상 agent 스코프
  | 'agent_session_update'   // Agent Session: 세션 레코드 변경(status/title/mode/…) — UI 전용, 소유자만
  | 'agent_session_event'    // Agent Session: 트랜스크립트 이벤트 1건(text/tool/permission/…) — UI 전용, 소유자만
  | 'terminal_request'       // Terminal(Runtime Host 셸): 서버 → agent-manager 제어(open/attach/input/resize/close) — 대상 agent 스코프
  | 'terminal_update'        // Terminal: 라이브 터미널 상태 변경(status/cwd/title/크기) — UI 전용, driver 만
  | 'terminal_output'        // Terminal: PTY 출력 청크 — UI 전용, driver 만
  | 'cli_memory_request'     // CLI Memory: 서버 → agent-manager 메모리 파일 RPC(scan/read/write/…) — 대상 agent 스코프
  | 'voice_announcement'     // Voice: 일이 끝났다는 음성 알림 한 줄 — UI 전용, 받는 사용자만
  | 'agent_session_proposal' // Voice: operator 의 작업 제안이 생기거나 바뀌었다 — UI 전용, 승인할 사용자만
  | 'business_mail_update'  // Private mail receipt / reply changes, owner only.
  | 'vault_handoff'          // A login program asks its owner to finish a sign-in, or that request closed — owner only.
  | 'vault_otp_proposal'     // An agent proposed a one-time code key for the owner to approve, or that proposal closed — owner only.
  | 'vault_payment'          // An agent asked its owner to approve a payment, or that request moved on — owner only.
  | 'marketing_update'      // Marketing: 캠페인이나 그 하위 객체(채널·게시물·지출 …)가 바뀌었다 — UI 전용, 계정 스코프
  | 'report_update'         // Reports: 주제 · 공유 · 실행이 바뀌었거나 레포트가 끝났다 — UI 전용, 읽을 수 있는 사용자마다(account_id 없음)
  | 'memo_update'           // Memos: a memo was written on another screen or by an agent — owner only, ids only.
  | 'contact_update';       // Contacts: people or connections changed — owner only, never a name or number.

export interface StreamEventScope {
  /** Legacy scope key — only `__trigger__`-style sentinels on flattened events still carry it. */
  board_id?: string;
  agent_id?: string;
  user_id?: string;
  account_id?: string;    // v0.32: account-scoped events (subagent monitor)
  ticket_id?: string; // Phase 2 D-26 — chat thread scoping (global vs ticket-scoped)
  room_id?: string;         // Phase 7: chat room targeting
  member_ids?: Set<string>; // Phase 7: pre-resolved participant user IDs for sync filter
  agent_member_ids?: Set<string>; // Phase 7: pre-resolved Agent participant IDs for Host delivery
}

export interface StreamEvent<P = unknown> {
  event_type: StreamEventType;
  scope: StreamEventScope;
  payload: P;
  timestamp: string;
}

// ── Payload shapes ─────────────────────────────────────────

// `board_update` keeps its name for wire compatibility — it is the ticket-change
// event. `current_column_*` / `*_column_name` are derived from `status`
// (statusColumnProjection) for agent-managers that predate board removal.
export interface BoardUpdatePayload {
  ticket_id: string;
  /** Project id of the ticket (was the repository Resource id — same ids). */
  repository_resource_id?: string;
  status?: TicketStatus | '';
  entity_type: string;
  action: string;
  field_changed?: string;
  actor_name?: string;
  // Raw actor id behind `actor_name`. The web UI needs it to tell "someone
  // else commented" from "I commented" — without it the unread-badge listener
  // counted the viewer's own comments as unread (names are not unique and
  // agent actors get re-projected to `<Manager>/<Agent>`, so name comparison
  // is not a substitute). Empty string for system actors.
  actor_id?: string;
  current_column_id?: string;
  current_column_name?: string;
  current_column_kind?: string;
  previous_column_name?: string;
  new_column_name?: string;
}

export interface AgentTypingPayload {
  ticket_id: string;
  agent_id: string;
  /** Canonical `<Manager>/<Agent>` display, resolved at emit time. */
  agent_name: string;
  is_typing: boolean;
}

export interface AgentTriggerPayload {
  trigger_id: string;
  ticket_id: string;
  agent_id: string;
  // P2 additive: assignee의 RuntimeSpec 스냅샷. agent_id와 함께 동봉되며,
  // 매니저는 당분간 agent_id를 읽고 P3에서 이쪽으로 전환한다. 미해결(행 삭제
  // 등) 시 null — 그때는 기존 필드로만 동작한다.
  runtime?: RuntimeSpec | null;
  /** Always 'assignee' — the ticket's one agent (docs/tickets.md). */
  role: string;
  /** The assignee RuntimeSpec's role_prompt. */
  role_prompt: string;
  ticket_prompt: string;
  trigger_source: string;
  /** Ticket status at dispatch (in_progress for every start / re-send). */
  status?: TicketStatus;
  account_id?: string;
  /** Project summary when the ticket is about a repository. */
  project?: { id: string; name: string; repo_url: string; default_branch: string } | null;
  // Legacy column projection of `status` (statusColumnProjection) — managers
  // that predate board removal require these to dispatch.
  current_column_id?: string;
  current_column_name?: string;
  current_column_kind?: string;
  // The built-in single-agent work order (common/ticket-work-order.ts,
  // template_id `builtin:ticket-work-order`). Rides this slot because every
  // manager version already renders it.
  column_prompt: { template_id: string; name: string; content: string } | null;
  // The ticket's project as a repository + base branch. `main_clone_dir` is the
  // project's main clone folder on the assignee's host (ProjectHostFolder) —
  // the manager cuts the ticket worktree from it; null = the manager keeps its
  // own clone under the working_dir. Null when the ticket has no project.
  base_repo: { id: string; name: string; url: string; default_branch: string; main_clone_dir?: string | null } | null;
  base_branch: string;
  // Resolved clone policy for `base_repo` (ticket bddb63ee): the project's
  // own `clone_policy` merged key-by-key over the account default
  // (resolveClonePolicy). agent-manager applies it to the container base clone —
  // wall-clock budget, idle-stall budget, and the shallow/partial/single-branch
  // flags. Null when neither layer configures anything; the manager then uses its
  // OWN defaults, which are the same system defaults (clone timeout 60분), so an
  // unconfigured repo and a pre-bddb63ee manager behave identically.
  clone_policy?: ResolvedClonePolicy | null;
  // TicketSupervisor signal: agent-manager should kill any live subagent for this
  // ticket before handling the trigger. Set when a wedged session has failed
  // to advance my_last_update_at after the initial supervisor re-push.
  force_respawn?: boolean;
  // Account cap on distinct active tickets per agent. TicketDispatchService
  // is the primary enforcer; forwarded so the manager can keep a defensive
  // drop. Defaults to 1 in the manager when absent.
  max_concurrent_tickets_per_agent?: number;
  // Immutable skill bundle selected for this logical run. Runtime Hosts must
  // verify both the snapshot digest and every per-skill digest before exposing
  // these files to a runtime.
  skill_snapshot?: {
    run_id: string;
    digest: string;
    manifest: Array<{
      skill_id: string;
      skill_version_id: string;
      slug: string;
      version: number;
      digest: string;
      body: string;
      support_files: Array<{ path: string; content: string }>;
    }>;
  } | null;
  // Account harness config (ticket e9c7a896) plus the account language
  // instruction. agent-manager maps the
  // keys onto subagent CLI flags at spawn time (--append-system-prompt /
  // --allowedTools / --disallowedTools / --model / --permission-mode).
  // Null when neither layer configures a harness — the manager must treat
  // null as "spawn exactly as before".
  harness_config?: HarnessConfig | null;
  // Resolved assignee > global Claude backend profile. It remains a
  // public, declarative snapshot: credential_ref is an id and no secret value
  // is serialized onto REST/SSE.
  cli_runtime_profile?: CliRuntimeProfile | null;
  // Always null since board removal — effort rides
  // `runtime.runtime_config.extra.effort`. Kept on the wire for old managers.
  effort_preset?: Record<string, unknown> | null;
  // Account environment setup (ticket 354d336b) — env vars / setup only;
  // repositories come from the ticket's project (base_repo). Null = none.
  environment_config?: ResolvedEnvironmentConfig | null;
  // Always 'per_ticket' since board removal; kept for old managers.
  worktree_mode?: WorktreeMode;
  // Working_dir-relative worktree folder AWB assigns this ticket (worktree 규약 ④):
  // `.awb/wt/<ticket8>` (per_ticket) or `.awb/wt/shared` (shared) — computed from
  // worktree_mode via resolveWorktreeRelPath(), mirroring the manager's slug so
  // the two agree on placement. The server never knows the absolute working_dir,
  // so it ships only this relative path; agent-manager substitutes the
  // `{{AWB_WORK_FOLDER}}` placeholder in the column-prompt with the ACTUAL resolved
  // worktree cwd (which equals this joined onto working_dir) so the trigger prompt
  // names the exact folder the subagent is spawned in — and falls back to this
  // relative path only when it can't resolve a concrete cwd. Absent/undefined →
  // the manager leaves any placeholder untouched (byte-identical to a pre-④ prompt).
  worktree_rel_path?: string;
}

// Phase 2 D-26 — finalized payload shape emitted by chat producers.
// Plan 02-01 pins the full field set Plans 02/03 will emit and Plan 04 will render.
export interface ChatMessagePayload {
  message_id: string;
  sender_type: 'user' | 'agent';
  sender_id: string;
  recipient_agent_id: string;
  content: string;
  ticket_id?: string;
  created_at: string; // ISO-8601; carried alongside envelope.timestamp for client-side rendering
}

// One entry in an agent's live task list. Board-ticket tasks (kind:'ticket')
// carry the ticket id + title; QA-run tasks (kind:'qa') carry the run id as
// `ticket_id` and the scenario name as `ticket_title` (a QA run is not a board
// ticket). `kind` is absent on the legacy singular current_task shape — treat
// absent as 'ticket'.
export interface AgentActiveTask {
  ticket_id: string;
  ticket_title: string;
  claimed_at: string;  // ISO-8601
  role?: string;       // role slug the subagent was spawned for; undefined for older managers
  kind?: 'ticket' | 'qa';
}

// Phase 3 — producer wired in Plan 03-01 (AgentStatusService + agentStatusListener)
export interface AgentStatusPayload {
  agent_id: string;
  is_online: boolean;
  last_seen_at: string | null;  // ISO-8601
  // Derived lifecycle state (ticket bfdd80b7): never_started | starting | online
  // | offline | error. Additive — older clients that only read is_online keep
  // working. The client badge reads this so "created but never started" is
  // finally distinguishable from "online" (the whole silent-drop bug was that
  // they looked identical). Optional so a legacy emit without it degrades to
  // the is_online view.
  lifecycle_state?: 'never_started' | 'starting' | 'online' | 'offline' | 'error';
  // Concrete reason for the `error` lifecycle state (ticket 1f750878) — e.g.
  // "Agent Manager 가 오프라인이라 …" for a known feasibility slug, or the
  // manager-side spawn-failure detail (working_dir empty / apiKey provisioning /
  // pool exhausted …) surfaced by the /command/ack closed loop. The client badge
  // renders it as a tooltip so "구체 실패 사유" is visible instead of a bare 오류.
  // Additive + conditional-omit: present only when lifecycle_state==='error'.
  lifecycle_detail?: string;
  // Legacy singular — most-recently-claimed task. Kept so older clients that
  // read only current_task keep rendering. New clients read active_tasks.
  current_task?: {
    ticket_id: string;
    ticket_title: string;
    claimed_at: string;  // ISO-8601
    role?: string;       // role slug the subagent was spawned for; undefined for older managers
  };
  // Full live task list for concurrency N (max_concurrent_tickets_per_agent > 1).
  // Carries board-ticket tasks (kind:'ticket') FOLLOWED BY in-progress QA-run
  // tasks (kind:'qa'). The QA half is pushed live on QA run start/finalize
  // (ticket 09ed8def) so the AI Agents view surfaces a QA run the instant it
  // begins/ends, not just on the next REST refetch — every agent_status emit
  // carries the full authoritative list, so clients replace active_tasks
  // wholesale (no client-side QA preservation needed). The REST /dashboard and
  // /:id responses merge the same two sources. Absent/[] = idle.
  active_tasks?: AgentActiveTask[];
}

// Phase 4 D-71/D-72/D-73 — emitted by ChatService.sendUserMessage on activityEvents 'chat_request'.
// Runtime Hosts consume this envelope-native (NOT flattened) for a dedicated
// chat worker per conversation. Delivery is scoped to the target Agent.
export interface ChatRequestHistoryEntry {
  message_id: string;
  sender_type: 'user' | 'agent';
  content: string;
  attachments?: Array<{
    id: string;
    filename: string;
    mime_type: string;
    size_bytes: number;
    thumbnail_url?: string;
    download_url: string;
  }>;
  created_at: string; // ISO-8601
}

export interface ChatRequestPayload {
  agent_id: string;
  // Owning account of the room, used to prepare the target runtime's credentials.
  account_id: string;
  // P2b additive: 대상 agent의 RuntimeSpec 스냅샷. agent_id와 함께 동봉되며,
  // 매니저는 당분간 agent_id를 읽고 P3에서 이쪽으로 전환한다.
  runtime?: RuntimeSpec | null;
  user_id: string;
  // Stable idempotency anchor shared with the chat_room_message emitted for
  // the same persisted row. Older emitters may omit it; consumers retain their
  // timestamp fallback for backward compatibility.
  message_id?: string;
  ticket_id: string | null;
  role_prompt: string;
  new_message: string;
  history: ChatRequestHistoryEntry[];
  // Source room id for the chat_request. Always set when the request was
  // emitted from a chat room (DM auto-route or @mention) — without it the
  // agent has no way to know which room to reply into via
  // mcp__awb__send_chat_room_message, so the persistent-chat-session path
  // in agent-manager will fall through to the legacy one-shot subagent
  // (which can only guess the room).
  room_id?: string;
  // ticket 9fd27487: DM / @-멘션 디스패치를 위한 run-workspace 프로비저닝
  // 힌트 — chat_room_message의 run_provision에 대응하는 `chat_request` 쪽
  // 짝이다. 대상 account가 chat_workspace_folder_enabled를 opt-in한
  // 경우에만 RoomMessagingService가 채워 넣으며(room-messaging.service.ts
  // 참고), opt-in하지 않은 account에서는 (kind로만 걸러지는 게 아니라)
  // 필드 자체가 생략되어 DM의 wire shape가 기본적으로 byte 단위까지 그대로
  // 유지된다.
  run_provision?: RunProvision;
  // ticket 7d8ea7c9: resolved agent > account Claude backend profile for
  // this chat dispatch — same resolution RoomMessagingService applies as
  // trigger-loop.service.ts does for ticket dispatch, but agent-only (a chat
  // turn has no ticket/board to layer). agent-manager's handleChatRequest
  // reads payload.cli_runtime_profile to pick the CLI backend. Omitted when
  // the responder isn't a Claude agent or nothing resolves, so a chat turn
  // with no configured profile keeps today's wire shape unchanged.
  cli_runtime_profile?: CliRuntimeProfile | null;
}

// F-1 (ticket 24694916) — structured ticket-action reference. The agent-manager
// captures these mechanically from mcp__awb__* tool results (create/move/update/
// comment/…) and emits them on its own coalesced chat message, so an agent ticket
// action renders as a reliable card even when the model never types an
// @[ticket:...] token in prose. Kept a NAMED interface (not an inline literal) so
// the event-registry parity guard treats `metadata` as pass-through — only the
// top-level key must appear in map(), not each sub-field.
export interface ChatMessageTicketRef {
  // Action verb derived from the MCP tool name: 'create' | 'move' | 'update' |
  // 'comment' | 'claim' | 'pend' | 'unpend' | 'archive' | 'delete'.
  action: string;
  ticket_id: string;
  // Best-effort human label pulled from the tool result (or an agent-manager
  // per-session title cache). The client card falls back to the id when absent,
  // and the Artifact panel fetches full detail on click.
  title?: string;
  // F2-4 ⓑ 승인 카드: 제안/합의 계열(propose_move·record_agreement) ref 의 부가 맥락.
  // propose_move 결과의 대상 컬럼 이름을 담아 클라가 "→ <컬럼> 이동 제안" 배지를
  // 렌더한다. additive/nullable — 여타 action 은 이 필드를 안 실으며 legacy 카드는 무시.
  detail?: string;
}
// F2-4 ⓒ 결과물 카드: 빌드/배포 등 결과물성 tool 결과를 티켓 ref 와 별도로 방출한다.
// register_build_artifact·report_build_failure·report_deployment 는 티켓 row 를
// 바꾸지 않으므로(비-ticket) ticket_refs 로 못 싣는다 — 자체 shape 로 캡처해 카드화.
// 전부 additive/nullable, 마이그레이션 불요.
export interface ChatMessageArtifactRef {
  // 'build' — register_build_artifact / report_build_failure
  // 'deploy' — report_deployment
  kind: string;
  // 표시 라벨: 빌드는 target(+status), 배포는 environment.
  title: string;
  // 빌드/배포 상태: 'ok' | 'building' | 'failed' | 'deployed' 등(원본 tool status 반영).
  status?: string;
  // 결과물이 가리키는 커밋 SHA(있으면).
  commit?: string;
  // 배포 base_url 등 열람 대상 URL(있으면).
  url?: string;
}
// F-3 (ticket 3ca88253) — agent 상태 카드: get_agent 결과를 캡처해 채팅 응답에
// AI Agents 화면과 동일한 핵심 정보(이름/온라인/heartbeat/현재 작업/manager/타입/
// working dir)를 카드로 붙인다. 캡처는 id(+표시용 name)만 싣고, 클라이언트가 클릭
// 시 GET /api/agents/:id 로 최신 상세를 다시 받아온다(TicketRefCard 가 ticket_id 만
// 싣고 열람 시 getTicket 을 다시 부르는 것과 동일 패턴) — 그래서 카드가 항상 최신이고
// 페이로드도 작다. list_agents(다건 조회)는 캡처하지 않는다 — "특정 agent" 상태
// 질문에 대한 카드이지 목록 나열용이 아니다.
export interface ChatMessageAgentRef {
  agent_id: string;
  // 표시용 라벨(있으면). 없으면 카드가 agent_id 를 보여주다가 상세 fetch 후 갱신.
  name?: string;
}
export interface ChatMessageTicketAction {
  kind: 'unpend';
  ticket_id: string;
  title: string;
}
export interface ChatRoomMessageMetadata {
  ticket_refs?: ChatMessageTicketRef[];
  // F2-4 ⓒ: 빌드/배포 결과물 카드. ticket_refs 와 독립적으로 존재 가능 —
  // 한쪽만 있어도 metadata 는 유지된다(sanitizer 독립 처리).
  artifact_refs?: ChatMessageArtifactRef[];
  // F-3: agent 상태 카드. 다른 refs 와 독립적으로 존재 가능.
  agent_refs?: ChatMessageAgentRef[];
  // Human-session action card. This is display data, not an authorization
  // credential: the click still goes through the guarded ticket PATCH.
  ticket_action?: ChatMessageTicketAction;
}

// Phase 7 — room-based chat
export interface ChatRoomMessagePayload {
  room_id: string;
  // Account the room belongs to. SSE delivery is scoped by room membership,
  // NOT by account — a user who belongs to two accounts receives room
  // events from both on the same stream. The web UI's unread badge is
  // per-account, so without this field it counted foreign-account
  // messages into the account currently on screen.
  account_id?: string;
  message_id: string;
  sender_type: 'user' | 'agent' | 'system';
  sender_id: string;
  sender_name: string;
  // Discriminator added in v0.41:
  //   'message'  — real chat turn (user input or agent's send_chat_room_message reply)
  //   'progress' — tool-call heartbeat the agent-manager posts while the
  //                spawned CLI is working. Rendered compactly and stripped
  //                from agent history replay.
  // Optional on the wire so legacy clients/agents that omit it default to
  // 'message' (matches the column default on chat_room_messages).
  type?: 'message' | 'progress' | 'ticket_action';
  content: string;
  attachments?: Array<{
    id: string;
    filename: string;
    mime_type: string;
    size_bytes: number;
    thumbnail_url?: string;
    download_url: string;
  }>;
  created_at: string; // ISO-8601
  // v0.33: trailing consecutive agent-sender count in the room, including this
  // message. user-sent → 0; agent reply to a user → 1; agent reply to that → 2…
  // Agent Manager uses it to break agent-to-agent ping-pong loops by skipping
  // delegation once a configurable cap is hit.
  agent_chain_depth?: number;
  // Agent participants of the room. Carried on the wire so an agent-manager
  // receiving the SSE event (via the managed-agent fan-out in
  // events.controller) can resolve which of its managed agents are members
  // and spawn the chat session under that agent's identity. Without this,
  // the manager has no way to pick the correct apiKey/cwd and the spawn
  // would default to the manager's identity — leading to a 403 when the
  // spawned CLI tries to send_chat_room_message into a room it does not
  // belong to.
  agent_member_ids?: string[];
  // Agent ids whose execution for this persisted message is already owned by
  // targeted chat_request events. Runtime Hosts must keep this room event for
  // history/UI fan-out but skip a second delegation when this list is non-empty.
  dispatch_agent_ids?: string[];
  // P4c-2b: `{ participant_id: RuntimeSpec }` — 스냅샷이 있는 agent 참가자만.
  // 매니저의 rt- 멤버 해석 + SSE fan-out의 host-affinity 판정에 쓰인다.
  // 비어 있으면 생략이라 일반 채팅 턴의 wire는 그대로 유지된다.
  agent_member_runtimes?: Record<string, RuntimeSpec>;
  // ticket 4: run-workspace provisioning hint. Present ONLY on a QA/security run
  // dispatch message (the system 'user' send that opens the run room) — absent on
  // every ordinary chat turn. The agent-manager reads it to prepare the run's
  // working folder (clone/pull, reuse vs fresh) and pin the subagent cwd BEFORE
  // spawning, so the run never improvises a folder. Forwarded verbatim on the
  // wire; consumers that don't understand it ignore the field.
  run_provision?: RunProvision;
  // ticket e6d32e9d: true when this room was minted by an Action dispatch
  // (ActionsService stamps ChatRoom.action_id). Action Runs reuse the chat-room
  // pipeline, but their intent is the OPPOSITE of a chat: the agent must perform
  // the requested work DIRECTLY, not file an AWB ticket for it. The agent-manager
  // reads this to swap the composeChatRoomPrompt "this is a CHAT channel, create a
  // ticket" instruction for a "do the work directly" variant. Conditional-omit on
  // the wire (absent for ordinary chat turns) so the legacy shape is byte-for-byte
  // unchanged for non-Action rooms.
  is_action_room?: boolean;
  /** Only the system dispatch that starts a report writer. */
  report_id?: string;
  // 실행 승인(docs/orchestration.md "실행 승인"): `'orchestration'` 이면 이 방의 CLI 가
  // `approve` 등급에서 띄우는 권한 요청을 매니저가 `POST /api/agent/orchestration/approvals`
  // 로 올려 답을 기다릴 수 있다(멤버 → 신뢰된 오케스트레이터 또는 사용자). 미션 방·step 방에만
  // 실린다. 없으면 예전처럼 승인 경로가 없는 방이다 — approve 등급 CLI 는 띄우지 않는다.
  // server·agent-manager 공동 contract.
  approval_route?: 'orchestration';
  // F-1 (ticket 24694916): structured message metadata. Carries `ticket_refs`
  // captured by the agent-manager from mcp__awb__* tool results, driving the
  // reliable ticket-action card render on the client. Conditional-omit on the
  // wire (absent for ordinary chat turns) so the legacy shape is unchanged.
  metadata?: ChatRoomMessageMetadata;
  // ticket 7d8ea7c9 (review round 1): 이 broadcast에 대해 agent_id → 해석된
  // Claude backend profile 맵. chat_request(단일 대상 agent)와 달리
  // chat_room_message는 방의 모든 멤버에게 팬아웃되므로 — Claude-type
  // 멤버마다 cli_runtime_profile 설정이 다르거나(또는 없거나) 할 때 평면
  // single-profile 필드로는 "지금 응답할 그 멤버에게 맞는 backend"를
  // 표현할 수 없다. RoomMessagingService가 Claude-type 멤버마다 하나씩
  // 항목을 해석하고(chat_request의 agent별 해석을 그대로 미러링), 각
  // 매니저 인스턴스가 자신이 관리하는 responder의 항목을 agent_id로
  // 맵에서 골라 쓴다. wire에서는 조건부 생략(어떤 멤버도 profile이
  // 해석되지 않으면 필드 자체가 없음)이라 일반 채팅 턴/비-Claude 방은
  // 기존 shape 그대로 유지된다.
  cli_runtime_profiles?: Record<string, CliRuntimeProfile>;
}

export interface ChatRoomUpdatePayload {
  room_id: string;
  update_type: 'renamed' | 'participant_added' | 'participant_left' | 'participant_updated' | 'read' | 'open_join_changed';
  new_name?: string;
  participant_id?: string;
  participant_ids?: string[];

  // 자유 참여 옵션의 새 값 (ticket 995a9519). `open_join_changed` 에만 실린다.
  // 이 update type 만 방 구성원이 아니라 계정의 모든 사용자에게 나간다 —
  // 변경의 영향 대상이 정확히 비참여자이기 때문이다(event-registry 의
  // `chatRoomUpdateFilter` 주석 참조).
  open_join?: boolean;
  // 위 브로드캐스트의 스코프 판정 근거. 수신 측이 지금 보고 있는 계정와
  // 대조해 남의 계정 이벤트를 버린다. `open_join_changed` 에만 채워진다.
  account_id?: string;

  // B3 fix: `read` events carry the reader's identity + the new marker so that
  // other tabs / devices of the same user can sync their local unread_count
  // without a round-trip to the room list. `participant_type` disambiguates
  // user vs agent when the same UUID collides across domains.
  participant_type?: 'user' | 'agent';
  last_read_at?: string; // ISO-8601
  // See ChatRoomMessagePayload — same managed-agent fan-out reason.
  agent_member_ids?: string[];
}

export interface ChatRoomTypingPayload {
  room_id: string;
  agent_id: string;
  agent_name: string;
  is_typing: boolean;
  status?: string | null;
  // See ChatRoomMessagePayload — same managed-agent fan-out reason.
  agent_member_ids?: string[];
}

// ticket e18be8ff — pushed by ChatSessionManager after every keep-alive
// grant/release and every progress recheck (idle timer / maxTurns /
// unhealthy gate), so the room UI can render "백그라운드 작업 N개 실행 중 ·
// keep-alive 잔여 XX분" without polling. `keep_alive_until_ms` is an
// absolute epoch-ms deadline (not a pre-computed "remaining minutes") so the
// client can tick a live countdown between pushes instead of showing stale
// text. null means no active grant. Cleared (both fields reset) on session
// exit — see ChatSessionManager#_onChildExit.
export interface ChatRoomSessionStatusPayload {
  room_id: string;
  agent_id: string;
  agent_name: string;
  keep_alive_until_ms: number | null;
  background_task_count: number;
  // See ChatRoomMessagePayload — same managed-agent fan-out reason.
  agent_member_ids?: string[];
}

// Mention feature — comment-sourced @-mention delivered to a specific agent.
// Proxy.mjs consumes this natively (flattened to top level) and synthesizes a
// "this comment is addressed to YOU" subagent prompt so the agent doesn't
// confuse ambient comment-activity noise with a direct request.
export interface CommentMentionPayload {
  ticket_id: string;
  comment_id: string;
  account_id: string;
  agent_id: string;
  actor_id: string;
  actor_type: 'user' | 'agent';
  actor_name: string;
  content: string;
  role_prompt: string;
  mention_source: 'direct' | 'role'; // direct @-mention vs. @assignee-style role shortcut
  role_shortcut?: string; // 'assignee' | 'reporter' | 'reviewer' when mention_source === 'role'
  // comment_id와 구별되는 hard-budget/ACK 상관 ID. 역할 멘션에만 존재한다.
  dispatch_trigger_id?: string;
  dispatch_role?: string;
  // Ticket-comment analog of ChatRoomMessagePayload.agent_chain_depth: trailing
  // strictly-alternating agent-authorship chain length on this ticket's
  // comments, including this one. agent-manager skips delegation once the
  // depth reaches its cap so an agent-mention ping-pong auto-terminates —
  // the chain resets once a human comments.
  agent_chain_depth?: number;
  // 티켓 71532b4f: agent_trigger와 같은 account 레이어로 해석된 dispatch
  // 부가값. 이전에는 comment_mention이 이 셋을 전혀 나르지
  // 않아, 코멘트 멘션으로 깨운 세션이 agent에 명시 핀된 cli_runtime_profile을
  // 무시하고 순정 Claude로 조용히 돌았다 — agent-manager의 handleCommentMention이
  // resolveTriggerRuntimeProfile / parseHarnessConfig / parseEffortPreset로
  // 읽어 subagentManager.spawn()에 그대로 실어 보낸다(handleTrigger와 동일).
  // null = 적용할 override 없음(매니저는 기존처럼 CLI 기본값으로 spawn).
  harness_config: HarnessConfig | null;
  cli_runtime_profile: CliRuntimeProfile | null;
  /** Always null since board removal — effort rides the runtime spec. */
  effort_preset: Record<string, unknown> | null;
  // Same ticket 71532b4f expansion as the three fields above — env_vars-only
  // (repositories always empty; see mention-dispatch-profile.ts's resolveMentionDispatchExtras
  // doc comment for why) and the worktree mode, so agent-manager's
  // buildDispatchEnvVars() produces the same envVars a column trigger would.
  environment_config: ResolvedEnvironmentConfig | null;
  worktree_mode: WorktreeMode;
  // P4c-4: spec-direct 멘션 대상의 스냅샷. 매니저 해소 + fan-out host-affinity용.
  // 없으면 생략이라 기존 wire는 그대로 유지된다.
  runtime?: RuntimeSpec | null;
}

// Phase-9 typed comments — fires when a user/agent starts composing a comment
// on a ticket. Scoped per ticket so other viewers of the same ticket can render
// "X is typing..." without polluting the account-wide stream. The actor is
// excluded from delivery (filter in event-registry) so they don't see their own
// typing echoed back.
export interface CommentTypingPayload {
  ticket_id: string;
  account_id: string;
  actor_type: 'user' | 'agent';
  actor_id: string;
  actor_name: string;
  is_typing: boolean;
  // Optional discriminator hint — reserves room for "Alice is asking a question"
  // vs. "Alice is writing a chat" UX in a later phase.
  comment_type?: string;
}

// Tier-1 E — ticket-presence transition. Emitted when the viewer set for a
// ticket changes (someone opened the panel / their heartbeat expired / they
// left explicitly). Steady-state heartbeats DON'T fire this event; only
// transitions do, so traffic is bounded by the join/leave rate not the ping
// rate. Account-scoped so the client can ignore presence for tickets they
// can't see.
export interface TicketPresencePayload {
  ticket_id: string;
  account_id?: string;
  viewers: Array<{ type: 'user' | 'agent'; id: string; name: string }>;
}

// Mention feature — user @-mentioned. Fires only for the mentioned user's
// connected sessions so the sidebar badge reconciles without a round-trip.
export interface UserMentionPayload {
  mention_id: string;           // UserMention.id
  user_id: string;              // mentioned user
  account_id: string;
  source_type: 'comment' | 'chat_message';
  source_id: string;
  // Comment mentions deep-link to /account/<accountId>/tickets?ticket=<id>&comment=<id>;
  // chat mentions use room_id instead.
  ticket_id: string | null;
  room_id: string | null;
  actor_id: string;
  actor_type: 'user' | 'agent';
  actor_name: string;
  preview: string;
  created_at: string; // ISO-8601
}

// 티켓 628f4b39 — 티켓 코멘트 일괄 읽음("모두 읽음") 처리 결과. 처리한 본인의
// 다른 탭/기기 세션에만 전달되어, BroadcastChannel(같은 브라우저 탭 전용)이
// 닿지 않는 다른 기기의 사이드바/티켓 뱃지도 재조회 없이 즉시 수렴시킨다.
export interface TicketReadsClearedPayload {
  user_id: string;           // 처리를 실행한 사용자
  account_id: string;
  updated: number;           // TicketReadState 로 upsert 된 티켓 수
  read_at: string;           // ISO-8601
}

// File browser — server emits this toward a specific agent's SSE stream to ask
// Agent Manager to perform a filesystem op on the agent's machine. The manager answers
// via HTTP POST to /api/fs/responses/:request_id (out-of-band — not SSE) so
// response bodies aren't constrained by event-stream framing. Scope root
// enforcement lives in Agent Manager, not here — server is a pure forwarder.
export interface FsRequestPayload {
  request_id: string;                        // server-generated uuid; manager echoes it on the response POST
  agent_id: string;                          // target agent (matches identity for filter)
  op: 'list' | 'stat' | 'read' | 'mkdir' | 'roots' | 'drives';
  path: string;                              // absolute path on the agent machine
  offset?: number;                           // read: byte offset (default 0)
  limit?: number;                            // read: max bytes (server caps at 5MB)
  name?: string;                             // mkdir: single-segment name of the new folder under `path`
}

// Subagent monitor — Agent Manager reports subagent lifecycle + stream-json traffic
// to the AWB server so the web UI can render a live transcript across every
// agent machine. Storage is in-memory only (live debug, not audit log) and a
// subagent's record is dropped when its process exits or when the manager
// disconnects, so the dataset stays bounded without explicit pruning.
export interface SubagentRegisteredPayload {
  subagent_id: string;        // manager-generated uuid; identifies one transcript
  agent_id: string;           // parent registered agent
  account_id: string;
  kind: 'chat' | 'ticket' | 'oneshot';
  session_key: string;        // 'ticket:<id>:<role>' | 'room:<id>' | 'oneshot:<trigger_id>'
  pid: number;
  started_at: string;
  // Optional human-readable label the UI shows in the list (e.g., ticket title
  // or room name). Agent Manager best-effort fills this; server doesn't validate.
  label?: string;
  // v0.34: ticket + role context for ticket-kind subagents. Lets the UI show
  // "Ticket title · reviewer" instead of just an opaque session key. Both
  // optional — older managers and chat/oneshot subagents leave them undefined.
  ticket_id?: string;
  ticket_title?: string;
  role?: string;
}

export interface SubagentLogPayload {
  subagent_id: string;
  agent_id: string;
  account_id: string;
  // direction is from the subagent's POV: 'in' = parent → subagent stdin
  // (i.e. our composed turn prompts), 'out' = subagent stdout (the model's
  // responses, tool_use frames, thinking blocks, etc.).
  direction: 'in' | 'out';
  // Raw stream-json line. UI parses; server is a pure forwarder.
  line: string;
  ts: string;
}

export interface SubagentEndedPayload {
  subagent_id: string;
  agent_id: string;
  account_id: string;
  exit_code: number | null;
  signal: string | null;
  duration_ms: number;
  ended_at: string;
  // ISO-8601 instant at which the server will purge this record from the
  // in-memory registry. Drives the "expires in 47h 32m" hint in the UI.
  expires_at?: string;
}

// Phase 3 — Agent Manager dashboard. Emitted by InstanceRegistryService on
// every heartbeat upsert and on TTL eviction, so the admin UI can render
// live instance state without polling. The full record is shipped on each
// event because the dashboard list is small (one row per Runtime Host) and the
// diff would be more code than the payload.
export interface AgentInstanceUpdatePayload {
  action: 'registered' | 'updated' | 'removed';
  instance: {
    instance_id: string;
    agent_id: string;
    account_id: string | null;
    mode: 'manager';
    hostname: string;
    plugin_version: string;
    cli: string;
    cli_adapters: string[];
    acp_session_clis?: string[];
    runtime_capabilities?: Record<string, {
      installed: boolean;
      healthy: boolean;
      version: string | null;
      reason: string | null;
      capabilities: {
        protocol: 'stream-json' | 'jsonl' | 'acp';
        session: 'oneshot' | 'persistent' | 'resumable';
        native_mcp: boolean;
        native_approvals: boolean;
        steering: boolean;
        cancellation: boolean;
        usage: 'none' | 'tokens' | 'tokens-and-cost';
        collaboration: Array<'delegated' | 'swarm'>;
        skill_delivery: Array<'prompt' | 'filesystem' | 'native'>;
        /** 등급별 표현력 (ticket 5851e435). 보고하지 않는 구버전 매니저에서는
         *  undefined — 서버는 기본값을 지어내지 않는다. */
        permission_tiers?: Record<'strict' | 'approve' | 'trusted', 'native' | 'approximated' | 'unsupported'>;
      };
      profiles?: string[];
    }>;
    pid: number;
    started_at: string;
    last_seen_at: string;
    agent_ids?: string[];
    working_dirs?: string[];
    paired_at?: string;
    // NOTE: `active_worktrees` (ticket 72fc244f) is intentionally NOT on this SSE
    // payload — it is REST-only telemetry, exactly like `agent_credentials` /
    // `available_models`. The admin dashboard reads `agent_instance_update` only
    // as a "re-fetch" hint and renders worktrees from the REST instance list
    // (GET /admin/agent-manager/instances), which is where the raw registry rows
    // get their `ticket_id → ticket_title` join. Declaring it here (without also
    // forwarding it in event-registry.ts `map()`) would trip the payload-parity
    // guard and ship an untitled, unread raw row on the wire for no gain.
    // Self-update fields — populated by manager-mode heartbeats. Pre-update
    // managers leave them undefined; the admin UI handles the missing case.
    latest_version?: string | null;
    update_available?: boolean;
    update_channel?: string | null;
    update_last_checked_at?: string | null;
    update_last_error?: string | null;
    // ticket 9408b308 — target version the manager's `scheduled` policy is
    // waiting for an operator to approve. null = reported but nothing
    // pending; undefined = manager predates the field.
    update_approval_pending_version?: string | null;
  };
}

// ST-4 — AWB → awb-agent-manager control messages. The manager subscribes
// to its own SSE stream (auth via the agent API key it minted at pair time),
// matches `instance_id` to the one it advertises in its heartbeat, and
// dispatches the named command. ack arrives via REST POST so the failure
// path of an in-flight SSE doesn't strand the request.
export type AgentManagerCommand =
  | 'spawn_agent'        // start a CLI for a specific agent identity
  | 'stop_agent'         // SIGTERM the running CLI for an agent identity
  | 'restart_agent'      // stop + spawn
  | 'restart_all_agents' // reap+respawn every managed agent in place; manager process stays up (zero downtime, fresh credential + immediate in-flight re-push per agent)
  | 'reload_config'      // re-read config.json (e.g., after admin edits delegation tunables)
  | 'update_plugins'     // git pull every plugin marketplace under the managed agent's cli-home
  | 'refresh_mcp_config' // rewrite mcp-config.json so spawned subagents see the current AWB url
  | 'update_manager'     // pull + install + build the manager itself, then re-exec
  | 'restart_manager'    // re-exec the manager in place (no git pull / build) so a fresh process takes over the lockfile
  // ticket 6ff827cb — the ONLY two verbs issued by an MCP tool call (from the
  // calling agent's own live session) rather than an admin action. args:
  // { agent_id, room_id, minutes?, reason? }. Routed to the chat session for
  // that room_id on the target manager instance; see ChatSessionManager's
  // applyKeepAlive (inherited from BaseSessionManager).
  | 'extend_chat_keepalive'  // defer idle/maxTurns reap for a live chat session, up to the hard ceiling
  | 'release_chat_keepalive' // clear an active grant early
  // 미션 step 재실행(docs/orchestration.md "step 재실행") — 밀려난 attempt 의 방에서 그
  // identity 가 돌리던 chat 세션 · one-shot · Hermes run 만 끝낸다. args:
  // { agent_id, room_id, run_ids? }. 같은 identity 의 다른 일(오케스트레이터 · 다른 step ·
  // 티켓)은 건드리지 않고, context · secret 도 지우지 않는다(stop_agent 와 다른 점).
  | 'stop_chat_session'
  /** Room-scoped settings restart. args: room_id, agent_id, previous_agent_id, account_id, runtime, cli_runtime_profile, room_name. */
  | 'restart_chat_session'
  // ticket b2e79108 — Codex/Claude CLI device-auth 자동 로그인. args:
  // { session_id, cli }. 매니저는 프로세스를 spawn한 직후 빠르게 "시작됨"만
  // ack한다 — 사람의 브라우저 승인을 기다리는 완료까지 기다리면 command-ledger
  // 의 10분 TTL을 넘길 수 있다. 이후 진행/완료는
  // POST /api/agent-manager/cli-login/:sessionId/progress 로 별도 보고한다.
  | 'cli_login_start'
  | 'cli_login_cancel' // 세션 취소 — 이미 끝난 세션이면 매니저가 no-op으로 처리
  // ticket 40110b64 — 호스트에 설치된 CLI 들의 모델 목록을 다시 열거한다. args
  // 없음. 매니저 프로세스는 재시작되지 않고 실행 중 세션도 끊기지 않는다.
  // 재열거 직후 매니저가 즉시 하트비트 1회를 보내므로, 갱신된 available_models
  // 가 다음 정기 하트비트(30초)를 기다리지 않고 인스턴스 레지스트리에 반영된다.
  | 'refresh_available_models'
  // 호스트에 설치된 CLI 자체를 최신으로 올린다(어댑터의 자체 업데이터 —
  // `claude update` / `codex update`). args: { cli? } — 생략하면 대상 에이전트가
  // 쓰는 CLI. **범위는 에이전트가 아니라 Runtime Host** 다: CLI 는 전역 설치라
  // 같은 장비의 모든 에이전트·세션이 즉시 새 바이너리를 쓴다. 끝나면 매니저가
  // 버전을 다시 읽어 즉시 하트비트 1회를 보낸다(heartbeat `cli_versions`).
  | 'update_cli'
  // 같은 호스트의 **올릴 수 있는 설치본 전부**를 한 번에 올린다. args: { sudo_ticket? }.
  // 무엇을 올릴지는 매니저가 자기 설치 열거로 정한다 — 화면이 보낸 목록을 믿으면
  // 그 목록이 낡은 순간 엉뚱한 설치본을 올리게 된다. 설치본 단위로 실패가 격리되고
  // ack 는 요약 한 줄이며, 하나라도 실패하면 error ack 다("다 됐다" 로 뭉개지 않는다).
  | 'update_all_clis'
  // ACP 어댑터를 올린다. args: { cli? } — 생략하면 패키지 어댑터 전부. 어댑터가 모델 id 를
  // 자기 번들에 하드코딩하므로 어댑터 버전이 세션의 모델 목록을 정한다. 매니저 번들본은 의존성
  // 범위에 묶여 새 어댑터를 따라오지 못해, 매니저 홈에 최신을 설치하고 더 새 쪽을 쓴다.
  | 'update_acp_adapter'
  // 세션/채팅의 agent 가 요청하고 **운영자가 화면에서 승인한** 권한 상승 명령
  // 하나를 실행한다. args: { request_id, sudo_ticket }.
  //
  // args 에는 실행할 명령이 **없다**. 매니저는 승인된 정본 argv 를
  // `GET /api/agent/privileged-command/:id` 로 다시 받아 가서 실행한다 — 운영자가
  // 화면에서 읽고 승인한 것과 실제로 도는 것이 갈라지면 승인이라는 개념 자체가
  // 무너지기 때문이다. sudo_ticket 도 비밀번호가 아니라 1회용 티켓 id 다.
  | 'run_privileged_command'
  // 개인 금고 로그인의 브라우저 프로필을 그 호스트 화면에 연다(소유자가 직접 로그인).
  // args: { account_id, login_id, profile, url }. 매니저는 창을 띄운 뒤 바로 ack 하고,
  // 창이 닫힐 때까지 그 프로필을 잠가 둔다. 비밀번호·코드는 싣지 않는다.
  | 'open_browser_profile';

export interface AgentManagerCommandPayload {
  // The dispatch correlation id — manager echoes it on /command/ack so the
  // admin UI can tell whether the command landed and which one this was.
  command_id: string;
  // Targets the manager process: must match InstanceRecord.instance_id the
  // manager advertised in its last heartbeat. Other instances on the same
  // host (or other agents on the same manager-agent identity) ignore the
  // event.
  instance_id: string;
  // The supervising agent-manager Agent row (used for SSE filtering — only
  // this agent's stream sees the command).
  agent_id: string;
  command: AgentManagerCommand;
  args: Record<string, any>;
  issued_by: string;     // user_id of the admin who triggered the command
  issued_at: string;     // ISO-8601
}

/**
 * 다중담당자·합의 T4 — 합의 상태 변화 push. `record_agreement` 시그널 직후
 * 서버가 재판정한 상태를 UI(T6)로 흘린다. agent(agent-manager 포함)는 소비하지
 * 않으므로 registry filter 는 user-only — SSE contract 상 agent-manager 무관.
 * T5 이동 게이트는 이 이벤트를 기다리지 않고 이동 시점에 서버에서 재계산한다.
 *
 * 모든 필드는 flat primitive — event-registry map() 이 필드별로 그대로 전달
 * (패리티 가드가 누락을 머지 시점에 잡는다). 세부 홀더 목록은 UI 가 필요 시
 * REST 로 재조회한다.
 */
export interface ConsensusUpdatePayload {
  ticket_id: string;
  account_id: string;
  proposal_id: string | null; // 판정이 고정된 이동 제안(앵커). null = 제안 무관.
  satisfied: boolean;         // 지금 합의 성립 여부.
  required: number;           // 필수 홀더 수.
  agreed: number;
  objected: number;
  pending: number;            // 미투표 + stale.
  status: 'agree' | 'object'; // 방금 캐스트된 시그널.
  override: boolean;          // reporter 강제 통과 여부.
  actor_id: string;           // 시그널을 남긴 홀더.
  actor_name: string;
}

/**
 * Orchestration mode live nudge (UI-only, like `consensus_update`).
 *
 * Deliberately a HEADLINE, not a full state dump: the mission board re-fetches
 * `GET /api/orchestration/missions/:id` for anything it renders in depth, so
 * this frame only has to carry enough to update a list row, animate a progress
 * bar, and decide whether the currently-open mission needs a refetch. Keeping
 * it small also keeps it honest — a fat payload would race the DB and let the
 * UI render a state that was already stale when it was serialized.
 *
 * Agents never consume this: an orchestrator learns about step results from its
 * room wake-up + `get_orchestration_mission`, and a member only ever knows about
 * its own step. That makes this event type UI fuel outside the agent-manager
 * SSE contract, exactly like consensus_update / subagent_* / agent_instance_update.
 */
export interface OrchestrationUpdatePayload {
  mission_id: string;
  account_id: string;
  team_id: string;
  title: string;
  status: string;
  plan_version: number;
  counts: {
    total: number;
    done: number;
    failed: number;
    inFlight: number;
    pending: number;
    /** confirm 게이트에서 사람의 판정을 기다리는 step 수. */
    awaitingUser: number;
    /** 사용자에게 온 실행 승인 요청 수(docs/orchestration.md "실행 승인"). */
    awaitingApproval: number;
  };
  last_event: { type: string; message: string; step_key: string } | null;
  /**
   * 이 미션이 방금 삭제됐다는 표시(티켓 03ca8b5b). 삭제는 REST
   * `DELETE /api/orchestration/missions/:id` 로만 일어나므로, 미션 목록을 그리는
   * 화면(사이드바 WORK > Orchestrations, 미션 목록 페이지)은 이 신호가 없으면
   * 사라진 미션을 계속 보여주고 클릭 시 없는 상세로 보낸다. 상태 변화 프레임과
   * 구분해야 하므로 별도 불리언으로 싣는다(status 는 삭제 직전 값 그대로).
   */
  deleted: boolean;
}

/**
 * ticket b2e79108 — CLI 자동 로그인(device-auth) 진행 상태 push. UI 전용:
 * agent-manager 는 이 이벤트를 구독하지 않는다(진행 상태를 만드는 쪽이 매니저
 * 자신이니까). consensus_update/orchestration_update 보다 더 좁게, 이 로그인을
 * 시작한 사용자 한 명에게만 전달된다(event-registry의 filter가 user_id로 좁힘).
 *
 * 토큰 원문은 절대 싣지 않는다 — succeeded 여도 created_credential_id 뿐.
 */
export interface CliLoginProgressPayload {
  session_id: string;
  account_id: string;
  status: 'starting' | 'awaiting_user' | 'completing' | 'succeeded' | 'failed' | 'timed_out' | 'cancelled';
  verification_url: string | null;
  user_code: string | null;
  // ticket b2e79108 review round 1 — parsing-failure fallback: raw (redacted,
  // size-capped) CLI stdout when the manager couldn't find a url/code in the
  // expected wording. Cleared once a real url/code is parsed.
  raw_output_fallback: string | null;
  error_detail: string;
  created_credential_id: string | null;
}

/**
 * 티켓 964014f5(Ontology Graph 4/7) — 증분 갱신(Phase A/B/C) 진행 헤더 +
 * graph_status(축 6/ticket #6, 아직 미배정) 생명주기 상태를 같은 프레임에
 * 싣는다(DESIGN.md 축 4 Integration points: "The same progress-frame shape
 * now also carries graph_status's building/ready/stale/error state").
 * UI 전용 — consensus_update/orchestration_update와 같은 패턴: agent는
 * MCP 툴 응답의 {indexed_at, confidence}로 신선도를 알지 이 스트림을
 * 구독하지 않는다. `scout-client.md` §3.4 Pattern B(직접 증분 payload,
 * 재조회 없음) — AgentSubagentsPanel.tsx의 subagent_log 카운터 증가
 * 패턴과 동일하게, 클라이언트가 progress 숫자를 그대로 누적/치환한다.
 */
export interface OntologyGraphProgressPayload {
  account_id: string;
  graph_id: string;
  resource_id: string;
  /** 이 진행 프레임을 낸 job(디바운스 단일 파일 갱신, 또는 git-diff 스코프
   *  배치)의 상관관계 id — 같은 job의 연속 프레임을 클라이언트가 묶어볼 때 씀. */
  job_id: string;
  phase: 'phase_a' | 'phase_b' | 'phase_c' | 'sweep';
  /** graph_status(ticket #6이 실제 소비/생성할 값) — building=Phase A/B
   *  진행 중, ready=이번 job 완료(에러 없음), stale=완료했지만 알려진
   *  backlog가 남음(스윕 대상 존재), error=job 자체가 실패. */
  graph_status: 'building' | 'ready' | 'stale' | 'error';
  files_processed: number;
  edges_extracted: number;
  edges_total: number | null;
  nodes_extracted: number;
  /** phase_a에서 조기 종료됐으면 true(완료조건 1) — UI가 "즉시 완료"로
   *  표시할 수 있게. */
  short_circuited: boolean;
  error: string | null;
}

// ── Agent Session (CLI 직접 세션, docs/agent-sessions.md) ─────────────────
// 세션 단위는 (Runtime Host, CLI, 네이티브 세션 id). AWB 는 내용을 저장하지 않고
// 매니저에 reverse RPC 로 묻거나(list/history/open) 라이브 스트림만 중계한다.
// 상수/열거는 common/types/agent-sessions.ts 가 단일 원천이다.

/** 서버 → agent-manager. envelope 그대로(비-flatten) 소비하며 scope.agent_id 는
 *  **매니저 자신의 identity(manager_id)** 다. `request_id` 가 있으면 매니저는
 *  `POST /api/agent/sessions/rpc/:request_id` 로 응답한다(fs_request 와 같은 패턴). */
export interface AgentSessionRequestPayload {
  manager_id: string;
  /** 요청을 낸 계정 — credential 조회 스코프. */
  account_id: string;
  cli: string;
  // 유니온을 여기 다시 적지 않는다 — `AGENT_SESSION_REQUEST_OPS`(agent-sessions.ts)가
  // 단일 원천이다. 예전에는 같은 목록이 두 벌이라, 상수에 op 를 추가해도 이 타입이
  // 따라오지 않아 컴파일러가 서버 코드를 막았다(실제로 'restart' 추가 때 걸렸다).
  op: AgentSessionRequestOp;
  request_id?: string;
  /** history — bounded pages before a stable native event id. */
  history_before?: string;
  history_page_bytes?: number;
  /** open(신규)일 때만 null. */
  session_id?: string | null;
  cwd?: string;
  title?: string;
  turn_id?: string;
  text?: string;
  /**
   * prompt — 사용자가 함께 보내는 이미지. base64 바이트를 그대로 싣는다.
   * 매니저가 ACP `session/prompt` 의 Image 블록으로 변환한다(opencode `promptCapabilities.image`
   * 실측). 텍스트와 달리 저장하지 않고 이 요청 한 번에 흘려보낸다.
   */
  images?: { base64?: string; mime_type?: string }[];
  permission_request_id?: string;
  option_id?: string | null;
  mode_id?: string;
  /** image — 가져올 이미지의 참조(이벤트 payload 의 `image_ref`). 바이트는 이벤트에 싣지
   *  않고 이 op 으로 따로 받는다 — base64 는 1.33배로 불어나 payload 상한을 넘기고,
   *  그러면 이미지가 `{truncated:true}` 로 바뀌어 조용히 사라진다. */
  image_ref?: string;
  /** local_image · local_video · local_model — 에이전트가 답에 적은 미리보기 파일 경로. 매니저가 그 장비에서 읽는다(이미지·html·md·영상·3D 모델). */
  image_path?: string;
  report_path?: string;
  /** Workspace operations use a session-relative directory. Only uploads carry file bytes. */
  directory?: string;
  file_name?: string;
  file_base64?: string;
  web_preview?: { protocol: 'http:' | 'https:'; host: 'localhost' | '127.0.0.1' | '[::1]'; port: number; path: string; method: 'GET' | 'HEAD' };
  /**
   * project_check — the project folders registered for this host, and whether the manager may ask each
   * repository's remote for its branch tips (`git ls-remote`; nothing is fetched). docs/project-check.md.
   */
  project_check?: { folders: Array<{ path: string; project_id?: string; project?: string }>; remote?: boolean; session_days?: number };
  /** mcp_check — which of the account's MCP servers to connect to. The manager fetches their definitions itself. docs/session-mcp-servers.md. */
  mcp_check?: { server_ids: string[] };
  session_cleanup?: import('../../modules/agent-sessions/session-cleanup.service').CleanupCommand;
  /** image · local_video · local_model 조각의 시작 바이트. 요청 길이는 local_video · local_model 만 받는다. */
  offset?: number;
  length?: number;
  /** set_config_option — ACP session config option id 와 값(select 는 value id, boolean 은 true/false). */
  config_id?: string;
  config_value?: string | boolean;
  /** open/prompt — 세션이 열린 직후 다시 걸 설정(`{ [configId]: value }`, `__mode` 는 레거시 set_mode, `__permission_mode` / `__git_workflow` / `__claude_artifacts` 는 실행 옵션). */
  config_defaults?: Record<string, string | boolean>;
  /** CLI 설정에서 고른 Claude backend profile. 매니저가 그 엔드포인트·모델 env 로 세션을 띄운다. */
  runtime_profile?: CliRuntimeProfile | null;
  /** elicitation — 에이전트 질문/폼에 대한 답. content 는 요청 schema 에 맞는 객체(accept 일 때). */
  elicitation_id?: string;
  elicitation_action?: 'accept' | 'decline' | 'cancel';
  elicitation_content?: Record<string, unknown> | null;
  /** CLI 설정에 묶인 계정 Credential — open/prompt 에만 실린다. 매니저는
   *  `GET /api/agent/sessions/credential/:id` 로 원문을 받아 세션 cli-home 에 적용한다. */
  credential_id?: string | null;
  /**
   * 세션을 (다시) 띄울 수 있는 op(open · prompt · set_mode · set_config_option · restart)에 싣는 operator 지침
   * (docs/voice-operator.md "지침"). 등록된 operator 세션이면 `{ version, text }`, 아니면 `null`. 매니저는 세션을
   * 띄울 때 시스템 지침으로 넣고, 떠 있는 프로세스가 받은 판과 다르면 다음 턴 앞에 새 전문을 한 번 붙인다.
   * 필드가 아예 없으면(다른 op · 구버전 서버) 매니저는 아무것도 바꾸지 않는다.
   */
  operator_instructions?: { version: string; text: string } | null;
  /** open/prompt — 계정의 로그인을 받지 못하면 프로세스를 띄우지 않고 실패로 답한다(docs/agent-sessions.md "로그인을 받지 못한 세션"). */
  require_logins?: boolean;
  /** open — 세션 잠금을 쥔 **외부** 프로세스까지 종료하고 연다.
   *
   *  기본(false)에서도 매니저는 AWB 가 띄운 유령 ACP 어댑터를 알아서 정리한다. 이 플래그가
   *  여는 것은 그 너머다: 운영자의 Codex 앱처럼 AWB 것이 아닌 프로세스를 죽이는 경우.
   *  그쪽은 이 세션 하나가 아니라 같은 프로세스가 물고 있던 다른 작업까지 끊기므로,
   *  화면이 주인의 이름·PID(매니저가 `resume_locked_external` 오류에 실어 보낸다)를
   *  보여 주고 확인을 받은 뒤에만 켜서 보낸다. */
  force?: boolean;
  /** 스트림을 받을 사용자 — 마지막으로 open/prompt 한 사람. */
  driver_user_id: string;
  issued_at: string;
}

export interface AgentSessionModeOption {
  id: string;
  name: string;
  description?: string;
}

/** 서버 메모리의 라이브 상태 투영. 프로세스가 없으면 status 'idle'. */
export interface AgentSessionLiveSnapshot {
  manager_id: string;
  manager_name: string;
  cli: string;
  session_id: string;
  cwd: string;
  title: string;
  status: string;
  current_mode: string | null;
  available_modes: AgentSessionModeOption[];
  /** ACP session config options(모델·reasoning 등) — 어댑터가 준 전체 목록과 현재값. */
  config_options: AgentSessionConfigOption[];
  /** 어댑터가 알려 준 slash command 목록. */
  available_commands: AgentSessionCommand[];
  resume_supported: boolean;
  /** 이 세션이 어떤 계정으로 도는지 — 어댑터가 알려 주지 않으면 null. */
  auth: AgentSessionAuth | null;
  /** 도는 프로세스가 계정의 로그인(`Credential.agent_env`) 없이 떴으면 그 까닭. 다시 시작해야 채워진다. */
  logins_missing: string | null;
  last_error: string | null;
  /** last_error 의 기계용 코드(`resume_locked_external` 이면 화면이 "강제로 열기" 를 낸다). */
  last_error_code: string | null;
  driver_user_id: string | null;
  updated_at: string;
}

/** UI 전용(driver 만). flatten 되어 `{ event_type, session, reason, timestamp }` 로 나간다. */
export interface AgentSessionUpdatePayload {
  session: AgentSessionLiveSnapshot;
  reason: string;
}

export interface AgentSessionEventRecord {
  id: string;
  seq: number;
  turn_id: string;
  type: string;
  payload: Record<string, unknown>;
  created_at: string;
}

/** UI 전용(driver 만). flatten 되어 `{ event_type, manager_id, cli, session_id, event, … }` 로 나간다. */
export interface AgentSessionEventPayload {
  manager_id: string;
  cli: string;
  session_id: string;
  driver_user_id: string;
  event: AgentSessionEventRecord;
}


// ─── Terminal (Runtime Host 셸) ────────────────────────────────────────────
// 서버는 상태 없는 중계자다 — 터미널은 매니저의 PTY 프로세스이고, 살아 있는 동안만
// 존재한다. 상세: docs/terminals.md, 상수는 common/types/terminals.ts.

/** 서버 → agent-manager. scope.agent_id 는 매니저 identity 라 그 매니저 SSE 연결에만 간다. */
export interface TerminalRequestPayload {
  manager_id: string;
  account_id?: string;
  /** common/types/terminals.ts 의 `TERMINAL_REQUEST_OPS`. */
  op: string;
  /** list / open / attach 는 RPC — 매니저가 `POST /api/agent/terminals/rpc/:id` 로 답한다. */
  request_id?: string;
  /** open 일 때만 null. */
  terminal_id?: string | null;
  /** open — 고른 셸 id(하트비트 `terminal_shells`). 비우면 장비 기본 셸. */
  shell?: string | null;
  cwd?: string;
  title?: string;
  cols?: number;
  rows?: number;
  /** input — 키 입력 원문(UTF-8 문자열 그대로. 제어문자 포함). */
  data?: string;
  /** 출력을 받을 사용자 — 마지막으로 열거나 attach 한 사람. */
  driver_user_id: string;
  issued_at: string;
}

/** 서버 → agent-manager. CLI Memory(docs/cli-memory.md) — 전부 RPC 이고 매니저는
 *  `POST /api/agent/cli-memory/rpc/:id` 로 답한다. scope.agent_id 가 매니저 identity 라 그 매니저
 *  SSE 연결에만 간다. op 집합은 common/types/cli-memory.ts 의 `MEMORY_REQUEST_OPS`. */
export interface CliMemoryRequestPayload {
  manager_id: string;
  op: string;
  request_id: string;
  cli?: string;
  path?: string;
  content?: string;
  /** 문자열 = 지금 내용이 이 해시여야 / null = 없어야 / 생략 = 확인 안 함. */
  base_hash?: string | null;
  version_id?: string;
  /** link — 운영자 홈의 원본. */
  target?: string;
  reason?: string;
  ops?: MemoryBatchOp[];
  /** 서버가 정한 이 장비의 프로젝트 폴더 — project 범위 파일은 여기서만 찾고 쓴다. */
  project_dirs?: string[];
  check_paths?: boolean;
  /** inventory — 서버가 이미 아는 `경로 → 해시`. 같은 해시의 파일은 내용을 다시 싣지 않는다. */
  known?: Record<string, string>;
  /** inventory — 지난번 답의 `fingerprint`. 주면 바뀌었는지만 답한다(파일 목록 없이). */
  fingerprint?: string;
  driver_user_id: string;
  issued_at: string;
}

/** UI 전용(driver 만). flatten 되어 `{ event_type, terminal, reason, timestamp }` 로 나간다. */
export interface TerminalUpdatePayload {
  terminal: TerminalSummary;
  reason: string;
}

/** UI 전용(driver 만). flatten 되어 `{ event_type, manager_id, terminal_id, chunk, … }` 로 나간다. */
export interface TerminalOutputPayload {
  manager_id: string;
  terminal_id: string;
  driver_user_id: string;
  chunk: TerminalOutputChunk;
}

// ─── Voice announcement (docs/voice-operator.md "음성 알림") ───────────────

/** 알림이 가리키는 곳 — 화면이 경로를 만들고, 보고 있는 세션이면 알림을 걸러 낸다. */
export type VoiceAnnouncementTarget =
  | { type: 'session'; manager_id: string; cli: string; session_id: string }
  | { type: 'mission'; account_id: string; mission_id: string }
  /** 연락처(docs/contacts.md "알림") — 한 사람의 이야기면 그 사람, 아니면 챙길 사람 목록. */
  | { type: 'contacts'; contact_id?: string };

/**
 * UI 전용(받는 사용자만). 소리는 싣지 않는다 — 화면이 `GET /api/voice/announcements/:id/audio` 로
 * 받아 간다(듣는 화면이 없으면 합성도 하지 않는다). agent-manager 는 구독하지 않는다.
 */
export interface VoiceAnnouncementPayload {
  id: string;
  user_id: string;
  kind: string;
  text: string;
  target: VoiceAnnouncementTarget;
  /** operator 가 쓴 글이면(`operator_report` · `operator_reply`) 그 operator. */
  operator?: { id: string; name: string };
  /**
   * 사용자의 결정(승인·답)을 기다리는 보고 — 화면은 다 읽은 뒤 잠깐 이름 없이 답을 듣는다(이름 부르기가
   * 켜져 있으면). docs/voice-operator.md "말로 답하기".
   */
  needs_decision?: boolean;
  created_at: string;
}

// ─── Operator 작업 제안 (docs/voice-operator.md "작업 제안") ──────────────────

/**
 * UI 전용(승인할 사용자만). operator 가 다른 세션에 시키자고 남긴 제안이 생기거나(proposed) 정해졌다
 * (approved · sent · failed · dismissed · withdrawn · superseded), 또는 기다리는 이유가 바뀌었다(waiting_host: 대상
 * 호스트가 끊겼다 · host_back: 다시 연결됐다). `proposal` 은 `SessionProposalView`
 * (`modules/voice/operator-proposal.ts`). agent-manager 는 구독하지 않는다.
 */
export interface AgentSessionProposalPayload {
  proposal: SessionProposalView;
  reason: string;
}

// ─── Marketing (docs/marketing.md) ─────────────────────────────────────────

/**
 * UI 전용(그 계정에 접근할 수 있는 사용자). 무엇이 바뀌었는지만 싣는다 — 화면이 REST 로 다시 읽는다.
 * 승인 대기 지출 · 게시물이 생기면 이것으로 사이드바 승인 수가 갱신된다. agent-manager 는 구독하지 않는다.
 */
export interface MarketingUpdatePayload {
  account_id: string;
  campaign_id: string;
  /** MARKETING_AUDIT_ENTITY_TYPES */
  kind: string;
  entity_id: string;
  action: string;
}

/** A sign-in help request opened or closed. Only the login owner's user SSE connection receives it. */
export interface VaultHandoffPayload {
  account_id: string;
  handoff_id: string;
  login_id: string;
  /** pending | done | cancelled | expired */
  status: string;
  /** Set when a request opens: host and login label, and the program's message. */
  title?: string;
  body?: string;
}

/** A one-time code key proposal opened or closed. Only the login owner's user SSE connection receives it; it never carries the key. */
export interface VaultOtpProposalPayload {
  account_id: string;
  proposal_id: string;
  login_id: string;
  /** pending | approved | declined | cancelled | expired */
  status: string;
  /** Set when a proposal opens: host and login label. */
  title?: string;
}

/** A payment request opened or moved on. Only the owner's user SSE connection receives it; it never carries a card or account value. */
export interface VaultPaymentPayload {
  account_id: string;
  payment_id: string;
  login_id: string;
  /** pending | approved | declined | cancelled | expired | issued | paid | failed | unknown */
  status: string;
  /** Set when a request opens: host and card or login label, then the stated amount and merchant. */
  title?: string;
  body?: string;
}

/** Private mail metadata; only the current account owner's user SSE connection may receive this. */
export interface BusinessMailUpdatePayload {
  company_id?: string | null;
  account_id: string;
  message_id: string;
  task_id: string;
  action: string;
  title?: string;
  body?: string;
  notification_id?: string;
}

/**
 * Reports (docs/reports.md): a topic, its sharing or one of its runs changed. One event per
 * user who can read the topic — the owner and the users it is shared with. No account_id:
 * a shared reader cannot access the owner's Account, and the stream would drop the event.
 * `report_succeeded` / `report_failed` carry the notification text; the rest only refresh.
 */
export interface ReportUpdatePayload {
  topic_id: string;
  topic_name: string;
  report_id: string | null;
  /** topic_created | topic_updated | topic_deleted | share_added | share_updated | share_removed | run_started | report_succeeded | report_failed | report_finished */
  action: string;
  report_title?: string;
  title?: string;
  body?: string;
  notification_id?: string;
}

export interface ContactUpdatePayload {
  /** people | connections */
  change: string;
  /** Set when it was one person. */
  contact_id: string;
}

export interface MemoUpdatePayload {
  memo_id: string;
  /** created | updated | deleted */
  action: string;
  /** Of its title and text, so that a screen which has them already does not read them again. */
  revision: number;
}
