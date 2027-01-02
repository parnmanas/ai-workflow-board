// Table-driven SSE event registry — single source of truth for every StreamEvent type.
//
// Each EventDefinition below captures the full lifecycle of one event type:
//   1. which EventEmitter event name to subscribe to (`emitterEvent`)
//   2. how to turn the raw emitter payload into a StreamEvent envelope (`map`)
//   3. whether a given subscriber (user or agent) should receive it (`filter`)
//   4. how to serialize the envelope on the wire for legacy consumers (`flatten`)
//
// Adding a new event type = append one entry here. No switch-statement editing.
//
// Historical context: before Phase 5 structural cleanup, events.controller.ts carried
// 9 hand-written listeners + a 9-arm filter switch + an 8-arm flatten switch. This file
// replaces all three with one table.
import {
  StreamEvent,
  BoardUpdatePayload,
  AgentTypingPayload,
  AgentTriggerPayload,
  ChatMessagePayload,
  AgentStatusPayload,
  ChatRequestPayload,
  ChatRoomMessagePayload,
  ChatRoomUpdatePayload,
  ChatRoomTypingPayload,
  ChatRoomSessionStatusPayload,
  CommentMentionPayload,
  CommentTypingPayload,
  TicketPresencePayload,
  UserMentionPayload,
  FsRequestPayload,
  SubagentRegisteredPayload,
  SubagentLogPayload,
  SubagentEndedPayload,
  AgentInstanceUpdatePayload,
  AgentManagerCommandPayload,
  ConsensusUpdatePayload,
  OrchestrationUpdatePayload,
  MarketingUpdatePayload,
  ReportUpdatePayload,
  ContactUpdatePayload,
  MemoUpdatePayload,
  BusinessMailUpdatePayload,
  VaultHandoffPayload,
  VaultOtpProposalPayload,
  VaultPaymentPayload,
  TicketReadsClearedPayload,
  CliLoginProgressPayload,
  OntologyGraphProgressPayload,
  AgentSessionRequestPayload,
  AgentSessionUpdatePayload,
  AgentSessionEventPayload,
  TerminalRequestPayload,
  CliMemoryRequestPayload,
  TerminalUpdatePayload,
  TerminalOutputPayload,
  VoiceAnnouncementPayload,
  AgentSessionProposalPayload,
} from '../../common/types/stream-events';
import { DEFAULT_WORKTREE_MODE } from '../../common/worktree-config';
import { DEFAULT_CLI_ID } from '../../common/cli-catalog';
import { EventDefinition, SubscriberIdentity } from './types';
import { isTicketStatus, statusColumnProjection, TICKET_STATUS_LABELS } from '../../common/ticket-status';

// ── Helpers used by multiple filter functions ─────────────────────────────

/** Participant-based filter: only members of the room receive the event.
 *
 * Manager fan-out: events.controller rewrites a manager's identity to the
 * matching managed-agent before invoking this filter (see the override block
 * around `effectiveIdentity` there), so this filter only needs to compare
 * against identity.agentId — managed-agent membership is already resolved at
 * the call site. */
function roomMemberFilter(envelope: StreamEvent<any>, identity: SubscriberIdentity): boolean {
  if (identity.type === 'user') {
    const memberSet = envelope.scope.member_ids as Set<string> | undefined;
    return memberSet ? memberSet.has(identity.userId!) : false;
  }
  if (identity.type === 'agent') {
    const agentSet = envelope.scope.agent_member_ids as Set<string> | undefined;
    return agentSet ? agentSet.has(identity.agentId!) : false;
  }
  return false;
}

/**
 * `chat_room_update` 의 수신 범위 (티켓 995a9519, 리뷰 라운드1 P1-2).
 *
 * `open_join_changed` 만 방 구성원이 아니라 **계정의 모든 사용자**에게 간다.
 * 이 변경이 실제로 영향을 주는 대상이 정확히 비참여자이기 때문이다 — ON 이면 그들에게
 * 방이 새로 보여야 하고, OFF 면 그들의 사이드바에서 사라져야 한다. 방 구성원만 받으면
 * 정작 상태가 바뀐 쪽은 아무것도 못 받고, OFF 뒤에도 새로고침 전까지 닫힌 방을 계속
 * 보다가 읽기·발화 403 을 맞는다.
 *
 * 계정 대조를 **수신 측**이 하는 이유: 이 스택에서 `users` 는 계정에
 * 소속되지 않고(User 엔티티에 멤버십 컬럼이 없다 — `requested_account_id` 는 가입 시
 * 선택값일 뿐이다), SSE identity 에도 계정가 없다(events.controller 는 boardId 만
 * 받는다). 그래서 서버 필터가 동기적으로 판정할 근거가 없다. 대신 payload 에
 * `account_id` 를 실어 보내고 수신 측이 지금 보고 있는 계정와 대조한다 —
 * `subagent_registered` / `subagent_log` / `subagent_ended` 가 이미 쓰는 방식과 같다
 * ("Account scoping happens at the page (REST) level; SSE filter only checks the
 * identity kind"). 에이전트에게는 보내지 않는다: 이 옵션은 사람의 방 목록 가시성에만
 * 관계하고, 에이전트의 발신 규약은 이 값과 무관하게 참여자 행을 그대로 요구한다.
 *
 * 나머지 update_type(renamed / participant_* / read)은 전과 똑같이 방 구성원 전용이다.
 */
function chatRoomUpdateFilter(envelope: StreamEvent<any>, identity: SubscriberIdentity): boolean {
  const updateType = (envelope.payload as ChatRoomUpdatePayload | undefined)?.update_type;
  if (updateType === 'open_join_changed') return identity.type === 'user';
  return roomMemberFilter(envelope, identity);
}

// ── The registry ──────────────────────────────────────────────────────────

export const EVENT_TYPES: EventDefinition[] = [
  // ───────── board_update ─────────
  // activityEvents emits 'activity' for every ticket/comment change. The name
  // predates board removal and is kept for wire compatibility — this IS the
  // ticket-change event. We resolve the root ticket (subtasks walk up) and skip
  // emission when it is gone. `current_column_*` are the status projection
  // (statusColumnProjection) for agent-managers that predate board removal.
  {
    eventType: 'board_update',
    emitterEvent: 'activity',
    async map(activity: any, ctx) {
      const snapshot = await ctx.resolveTicketSnapshot(activity.ticket_id, activity.entity_id);
      if (!snapshot) return null;
      // Project the actor to the canonical `<Manager>/<Agent>` display keyed by
      // actor_id — the SAME rule ActivityService applies on the durable read
      // path — so a realtime consumer and a later refetch never disagree on the
      // name. Falls back to the stored name for non-agent actors.
      const canonicalActor = activity.actor_id
        ? await ctx.resolveActorDisplayName(activity.actor_id)
        : null;
      const status = isTicketStatus(snapshot.status) ? snapshot.status : null;
      const projection = status ? statusColumnProjection(status) : null;
      const isStatusMove = activity.action === 'moved' && activity.field_changed === 'status';
      const label = (value: string) => (isTicketStatus(value) ? TICKET_STATUS_LABELS[value] : value || '');
      const payload: BoardUpdatePayload = {
        ticket_id: activity.ticket_id,
        repository_resource_id: snapshot.project_id || '',
        status: status || '',
        entity_type: activity.entity_type,
        action: activity.action,
        field_changed: activity.field_changed || '',
        actor_name: canonicalActor || activity.actor_name || '',
        actor_id: activity.actor_id || '',
        current_column_id: projection?.current_column_id || '',
        current_column_name: projection?.current_column_name || '',
        current_column_kind: projection?.current_column_kind || '',
        previous_column_name: isStatusMove ? label(activity.old_value || '') : '',
        new_column_name: isStatusMove ? label(activity.new_value || '') : '',
      };
      return { payload, scope: { account_id: snapshot.account_id } };
    },
    // EventsController checks the resolved owner for every subscriber; the
    // flattened frame also carries account_id for clients and Runtime Hosts.
    filter: () => true,
    // Runtime Hosts read ticket_id/action/field_changed/actor_name at the top level.
    flatten: (env) => {
      const p = env.payload as BoardUpdatePayload;
      return {
        board_id: '',
        account_id: env.scope.account_id || '',
        event_type: 'board_update',
        ticket_id: p.ticket_id,
        repository_resource_id: p.repository_resource_id || '',
        status: p.status || '',
        entity_type: p.entity_type,
        action: p.action,
        field_changed: p.field_changed || '',
        actor_name: p.actor_name || '',
        // Web UI unread badge: "was this me?" check. Runtime Hosts ignore it.
        actor_id: p.actor_id || '',
        current_column_id: p.current_column_id || '',
        current_column_name: p.current_column_name || '',
        current_column_kind: p.current_column_kind || '',
        previous_column_name: p.previous_column_name || '',
        new_column_name: p.new_column_name || '',
        timestamp: env.timestamp,
      };
    },
  },

  // ───────── agent_typing ─────────
  {
    eventType: 'agent_typing',
    emitterEvent: 'agent_typing',
    map(event: any) {
      const payload: AgentTypingPayload = {
        ticket_id: event.ticket_id,
        agent_id: event.agent_id,
        agent_name: event.agent_name || '',
        is_typing: !!event.is_typing,
      };
      return {
        payload,
        scope: {}, // typing events have no default scope filter (see filter below)
        timestamp: event.timestamp,
      };
    },
    // D-28: chat-mode typing carries user_id in scope → narrow to that user/agent.
    // Board-level typing (no user_id) still broadcasts for backward compat.
    filter: (env, identity) => {
      if (env.scope.user_id) {
        if (identity.type === 'user') return env.scope.user_id === identity.userId;
        if (identity.type === 'agent') return env.scope.agent_id === identity.agentId;
        return false;
      }
      return true;
    },
    flatten: (env) => {
      const p = env.payload as AgentTypingPayload;
      return {
        board_id: '__typing__',
        event_type: 'agent_typing',
        ticket_id: p.ticket_id,
        entity_type: 'agent',
        action: p.is_typing ? 'started' : 'stopped',
        // `<Manager>/<Agent>`, resolved by the emitter. Falling back to the raw
        // id would put a UUID in the ticket panel's "… is typing" line, which
        // is exactly the regression this field exists to prevent.
        actor_name: p.agent_name || p.agent_id,
        timestamp: env.timestamp,
      };
    },
  },

  // ───────── agent_trigger ─────────
  {
    eventType: 'agent_trigger',
    emitterEvent: 'agent_trigger',
    map(event: any) {
      const payload: AgentTriggerPayload = {
        trigger_id: event.trigger_id || '',
        ticket_id: event.ticket_id,
        agent_id: event.agent_id,
        role: event.role || '',
        role_prompt: event.role_prompt || '',
        ticket_prompt: event.ticket_prompt || '',
        trigger_source: event.trigger_source || '',
        status: event.status || undefined,
        account_id: event.account_id || undefined,
        project: event.project ?? null,
        current_column_id: event.current_column_id || '',
        current_column_name: event.current_column_name || '',
        current_column_kind: event.current_column_kind || '',
        column_prompt: event.column_prompt ?? null,
        base_repo: event.base_repo ?? null,
        base_branch: event.base_branch || '',
        // ticket bddb63ee: resolved repo clone policy (Repo Resource ⊕ account
        // default). Null = no override → agent-manager uses its own system
        // defaults (clone timeout 60분).
        clone_policy: event.clone_policy ?? null,
        harness_config: event.harness_config ?? null,
        cli_runtime_profile: event.cli_runtime_profile ?? null,
        // Always null since board removal (effort rides the runtime spec);
        // kept on the wire for older agent-managers.
        effort_preset: event.effort_preset ?? null,
        // Resolved environment setup (ticket 354d336b); agent-manager provisions
        // the working env (clone/update repos, setup commands, env_vars) before
        // spawn. Null = no provisioning. Same drop story as effort_preset.
        environment_config: event.environment_config ?? null,
        // Resolved board worktree placement mode (worktree 규약 ②). agent-manager
        // maps it onto the worktree slug at spawn (per_ticket → `.awb/wt/<ticket8>`,
        // shared → `.awb/wt/shared`). Undefined = manager defaults to per_ticket.
        // Same field-by-field drop story as effort_preset/environment_config.
        worktree_mode: event.worktree_mode ?? undefined,
        // Working_dir-relative worktree folder AWB assigned this ticket (규약 ④).
        // agent-manager fills the `{{AWB_WORK_FOLDER}}` column-prompt placeholder
        // from it (joined onto the working_dir / the actual resolved cwd). Same
        // field-by-field drop story — omit it and the manager never sees the
        // assigned folder, so the placeholder can't render the real spawn path.
        worktree_rel_path: event.worktree_rel_path ?? undefined,
        // TicketSupervisor kill-and-respawn signal — agent-manager reads
        // force_respawn off the flattened event to drop a wedged subagent before
        // handling the trigger. Defaults false.
        force_respawn: event.force_respawn === true,
        max_concurrent_tickets_per_agent:
          typeof event.max_concurrent_tickets_per_agent === 'number'
            ? event.max_concurrent_tickets_per_agent
            : undefined,
        skill_snapshot: event.skill_snapshot ?? null,
        // P2 additive: assignee RuntimeSpec 스냅샷. 없으면 null (omit이 아니라
        // null — agent_trigger 쪽은 trigger emit이 항상 채우므로).
        runtime: event.runtime ?? null,
      };
      return {
        payload,
        scope: { agent_id: event.agent_id },
        timestamp: event.timestamp,
      };
    },
    // Recipient-scoped delivery: only the target agent's SSE stream receives
    // the trigger. Without this, every connected Runtime Host could process
    // the event. Cross-Agent leaks caused unrelated
    // agents to pick up triggers meant for others; see incident notes.
    filter: (env, identity) => {
      if (identity.type !== 'agent') return false;
      return env.scope.agent_id === identity.agentId;
    },
    flatten: (env) => {
      const p = env.payload as AgentTriggerPayload;
      return {
        board_id: '__trigger__',
        event_type: 'agent_trigger',
        ticket_id: p.ticket_id,
        entity_type: 'trigger',
        action: p.role,
        field_changed: p.trigger_id,
        actor_name: p.agent_id,
        // D-20: new fields added at top level. Runtime Hosts ignore unknown fields.
        role_prompt: p.role_prompt,
        ticket_prompt: p.ticket_prompt,
        trigger_source: p.trigger_source,
        // Board-less model (docs/tickets.md): the status the column fields
        // below are projected from, the account, and the project summary.
        status: p.status || '',
        account_id: p.account_id || '',
        project: p.project ?? null,
        current_column_id: p.current_column_id || '',
        current_column_name: p.current_column_name || '',
        current_column_kind: p.current_column_kind || '',
        // phase12: forward column_prompt (PromptTemplate wired to the ticket's
        // column) so the Runtime Host can include it in the trigger prompt. Without
        // this, column_prompt stays undefined on the Host side and the
        // column workflow guide never reaches the agent.
        column_prompt: p.column_prompt,
        // ticket 8c3befa8: the resolved base repo (ticket's own, or backfilled
        // from the board environment). agent-manager's event-dispatcher reads
        // ev.base_repo / ev.base_branch off the FLATTENED event
        // (resolveBootstrapRepository) to pick the ticket's repo for the
        // worktree checkout. Same flatten rule as column_prompt/harness_config:
        // without these lines the fields never leave the envelope, so the
        // manager silently falls back to environment.repositories[0] and the
        // ticket's own base repo is ignored on the wire.
        base_repo: p.base_repo ?? null,
        base_branch: p.base_branch || '',
        // ticket bddb63ee: same flatten rule as base_repo — agent-manager's
        // event-dispatcher reads ev.clone_policy off the FLATTENED event and
        // passes it into the worktree bootstrap clone. Omit this line and the
        // per-repo timeout/strategy never leaves the envelope, so a large repo
        // silently falls back to the manager defaults.
        clone_policy: p.clone_policy ?? null,
        // e9c7a896: resolved account+board harness — agent-manager's
        // handleTrigger reads ev.harness_config off the flattened event and
        // maps the keys onto subagent CLI flags at spawn. Same flatten rule
        // as column_prompt: without this line the field never leaves the
        // envelope and the manager sees undefined.
        harness_config: p.harness_config ?? null,
        // Claude backend profile follows the same explicit map + flatten path
        // as harness_config. Omitting either copy silently falls back to the
        // Anthropic default in agent-manager.
        cli_runtime_profile: p.cli_runtime_profile ?? null,
        // Same flatten rule as harness_config: agent-manager's event-dispatcher
        // reads these off the FLATTENED event (parseEffortPreset(ev.effort_preset),
        // parseEnvironmentConfig(ev.environment_config), ev.force_respawn). Without
        // these lines the fields never leave the envelope and the manager silently
        // falls back to "no override / no provisioning / no respawn" — the latent
        // wire break this ticket's parity guard now locks down.
        effort_preset: p.effort_preset ?? null,
        environment_config: p.environment_config ?? null,
        // Worktree mode rides the same flatten rule — agent-manager's
        // #applyWorktreeCwd reads ev.worktree_mode off the FLATTENED event.
        // Without this line it never leaves the envelope and the manager
        // falls back to per_ticket regardless of the board setting.
        worktree_mode: p.worktree_mode ?? undefined,
        // 규약 ④: the assigned worktree folder. agent-manager reads
        // ev.worktree_rel_path off the FLATTENED event to fill the work-folder
        // placeholder — same flatten rule as worktree_mode.
        worktree_rel_path: p.worktree_rel_path ?? undefined,
        force_respawn: p.force_respawn === true,
        // Per-board cap forwarded so the manager can keep a defensive drop
        // alongside the server-side gate.
        max_concurrent_tickets_per_agent: p.max_concurrent_tickets_per_agent,
        skill_snapshot: p.skill_snapshot ?? null,
        // P2 additive: assignee RuntimeSpec 스냅샷. 매니저는 당분간 agent_id를
        // 읽고 P3에서 이쪽으로 전환한다. 없으면 null.
        runtime: p.runtime ?? null,
        timestamp: env.timestamp,
      };
    },
  },

  // ───────── chat_message ─────────
  // Phase 2 D-26. ChatService emits on 'chat_message'. Scoped by user_id/agent_id so
  // recipient filtering is strict — one side must match for delivery.
  {
    eventType: 'chat_message',
    emitterEvent: 'chat_message',
    map(event: any) {
      const payload: ChatMessagePayload = {
        message_id: event.message_id,
        sender_type: event.sender_type,
        sender_id: event.sender_id,
        recipient_agent_id: event.agent_id,
        content: event.content,
        ticket_id: event.ticket_id || undefined,
        created_at: event.created_at || new Date().toISOString(),
      };
      return {
        payload,
        scope: {
          agent_id: event.agent_id,
          user_id: event.user_id,
          ticket_id: event.ticket_id || undefined,
        },
        timestamp: event.created_at,
      };
    },
    // D-07 / D-27: recipient-only. Agents match on scope.agent_id, users on scope.user_id.
    // Cross-user leak is impossible because both sides must match strictly.
    filter: (env, identity) => {
      if (identity.type === 'agent') return env.scope.agent_id === identity.agentId;
      return env.scope.user_id === identity.userId;
    },
    // No flatten — new event types ship the envelope natively.
  },

  // ───────── agent_status ─────────
  // Phase 3 D-40. AgentStatusService emits Dates → convert to ISO strings.
  {
    eventType: 'agent_status',
    emitterEvent: 'agent_status',
    map(event: any) {
      const payload: AgentStatusPayload = {
        agent_id: event.agent_id,
        is_online: !!event.is_online,
        last_seen_at: event.last_seen_at
          ? event.last_seen_at instanceof Date
            ? event.last_seen_at.toISOString()
            : String(event.last_seen_at)
          : null,
        // Derived lifecycle state (ticket bfdd80b7) — shipped verbatim from
        // AgentStatusService._emit. Omitted when absent so the payload stays
        // clean for any legacy emit path.
        lifecycle_state: event.lifecycle_state || undefined,
        // Concrete error reason (ticket 1f750878) — present only when
        // lifecycle_state==='error'; conditional-omit keeps the wire clean
        // otherwise (the parity guard checks key existence, not value).
        lifecycle_detail: event.lifecycle_detail || undefined,
        current_task: event.current_task
          ? {
              ticket_id: event.current_task.ticket_id,
              ticket_title: event.current_task.ticket_title,
              claimed_at:
                event.current_task.claimed_at instanceof Date
                  ? event.current_task.claimed_at.toISOString()
                  : String(event.current_task.claimed_at),
              role: event.current_task.role || undefined,
            }
          : undefined,
        // Full concurrency-N list. AgentStatusService._emit attaches a Date-
        // carrying array here (board-ticket tasks only); convert claimed_at to
        // ISO like current_task. Absent → omit (idle agents emit []).
        active_tasks: Array.isArray(event.active_tasks)
          ? event.active_tasks.map((t: any) => ({
              ticket_id: t.ticket_id,
              ticket_title: t.ticket_title,
              claimed_at:
                t.claimed_at instanceof Date
                  ? t.claimed_at.toISOString()
                  : String(t.claimed_at),
              role: t.role || undefined,
              kind: t.kind === 'qa' ? 'qa' : 'ticket',
            }))
          : undefined,
      };
      return { payload, scope: { agent_id: event.agent_id } };
    },
    // D-07: broadcast to all authenticated subscribers
    filter: () => true,
  },

  // ───────── chat_request ─────────
  // Phase 4 D-71/D-72. Per-Agent delivery — only the target Agent's Runtime Host starts the
  // chat subagent. Users never see this; they see the persisted 'chat_message' reply.
  {
    eventType: 'chat_request',
    emitterEvent: 'chat_request',
    map(event: any) {
      const payload: ChatRequestPayload = {
        agent_id: event.agent_id,
        account_id: event.account_id,
        // P2b additive: 대상 agent의 RuntimeSpec 스냅샷. 없으면 생략해서 wire
        // shape를 byte-for-byte 유지한다 (cli_runtime_profile 관례와 동일).
        runtime: event.runtime ?? undefined,
        user_id: event.user_id,
        message_id: typeof event.message_id === 'string' ? event.message_id : undefined,
        ticket_id: event.ticket_id || null,
        role_prompt: event.role_prompt || '',
        new_message: event.new_message,
        history: Array.isArray(event.history) ? event.history : [],
        // room_id passes through when the emitter set it. agent-manager
        // gates the persistent-chat-session path on its presence — without
        // it the request falls through to the legacy one-shot subagent
        // path that has no room context to reply into.
        room_id: typeof event.room_id === 'string' ? event.room_id : undefined,
        // 티켓 9fd27487: chat_room_message 의 run_provision 과 짝을 이루는
        // DM/@-멘션 버전 — 전체 이유는 아래 그 필드의 코멘트를 참고. 값이 없으면
        // 생략해서, 아직 opt-in 하지 않은 계정의 DM wire shape 이
        // byte-for-byte 그대로 유지되게 한다.
        run_provision: event.run_provision ? event.run_provision : undefined,
        // RoomMessagingService가 서버단에서 이 값을 해석하고, 아무것도
        // 해석되지 않으면 키 자체를 생략한다(room-messaging.service.ts 참고) —
        // 그래야 profile 미설정인 chat 턴에서 DM/@mention wire shape이
        // byte-for-byte 그대로 유지된다. `?? null`이 아니라 `?? undefined`를
        // 쓰는 이유가 바로 이거다: JSON.stringify는 undefined 값 키는
        // 드롭하지만 명시적 null은 유지한다 — 여기서 `?? null`을 쓰면
        // 해석되지 않은 모든 턴에 null 값으로 키가 조용히 되살아난다
        // (review round 1, ticket 7d8ea7c9). 다만 이 필드 자체는
        // event-registry-payload-parity-guard의 field-by-field 체크를 위해
        // 이 리터럴에 여전히 나타나야 한다.
        cli_runtime_profile: event.cli_runtime_profile ?? undefined,
      };
      return {
        payload,
        scope: { agent_id: event.agent_id, account_id: payload.account_id },
        timestamp: event.timestamp,
      };
    },
    filter: (env, identity) => {
      if (identity.type === 'agent') return env.scope.agent_id === identity.agentId;
      return false;
    },
  },

  // ───────── chat_room_message ─────────
  // Phase 7. Room participants only. Runtime Hosts and the UI expect a flat payload.
  {
    eventType: 'chat_room_message',
    emitterEvent: 'chat_room_message',
    map(event: any) {
      const payload: ChatRoomMessagePayload = {
        room_id: event.room_id,
        // Room membership — not account — decides SSE delivery, so a
        // multi-account user sees both accounts' room traffic on one
        // stream. Carry the account so the web UI can scope its per-
        // account unread badge. RoomMessagingService already stamps it on
        // every emit; this map() used to drop it on the floor.
        account_id: event.account_id || undefined,
        message_id: event.message_id,
        sender_type: event.sender_type,
        sender_id: event.sender_id,
        sender_name: event.sender_name,
        // Forward the discriminator so live consumers (web UI + agent-manager
        // history ring) can distinguish real turns from progress heartbeats.
        // Omit when absent so the wire shape stays unchanged for legacy emits.
        type: event.type === 'progress' || event.type === 'message' || event.type === 'ticket_action'
          ? event.type
          : undefined,
        content: event.content,
        // RoomMessagingService projects attachment rows via projectChatAttachment
        // before emit — the array is already in wire shape, so pass it through
        // when non-empty (and drop the field entirely otherwise so legacy
        // consumers that don't read it stay byte-for-byte unchanged).
        attachments: Array.isArray(event.attachments) && event.attachments.length > 0
          ? event.attachments
          : undefined,
        created_at: event.created_at,
        // v0.33: trailing agent-chain depth — plugin uses to break loops.
        agent_chain_depth: typeof event.agent_chain_depth === 'number'
          ? event.agent_chain_depth
          : undefined,
        // Carry agent membership on the wire so an agent-manager can pick
        // which managed agent should respond. The Set-typed scope copy
        // below stays for server-side filtering; the array form is the
        // wire shape consumers see.
        agent_member_ids: event.agent_member_ids
          ? Array.from(event.agent_member_ids as Set<string>)
          : undefined,
        // A DM/@mention emits a targeted chat_request before this room
        // broadcast. Preserve the target ids so Runtime Hosts can retain the
        // broadcast as history without executing the same DB message twice.
        dispatch_agent_ids:
          Array.isArray(event.dispatch_agent_ids) && event.dispatch_agent_ids.length > 0
            ? event.dispatch_agent_ids
            : undefined,
        // P4c-2b: 스냅샷 보유 멤버의 runtime 맵 (위와 같은 조건부 생략 관례).
        // 매니저의 rt- 멤버 해석 + fan-out host-affinity가 읽는다.
        agent_member_runtimes: event.agent_member_runtimes && Object.keys(event.agent_member_runtimes).length > 0
          ? event.agent_member_runtimes
          : undefined,
        // ticket 25db3cc6 / fe297886: forward the run-workspace provisioning
        // hint untouched. RoomMessagingService.sendMessage stamps it ONLY on a
        // QA/security run-dispatch send; the agent-manager reads p.run_provision
        // (event-dispatcher.ts) to prepare the run folder + pin the subagent cwd
        // BEFORE spawning. This field-by-field map() previously dropped it, so
        // every run dispatched into an unprovisioned cwd → the driver had no
        // checkout to build/drive → 0 record_qa_step → reaper. Omit when absent
        // so ordinary chat turns keep the wire shape byte-for-byte unchanged.
        run_provision: event.run_provision ? event.run_provision : undefined,
        // ticket e6d32e9d: Action Run signal. RoomMessagingService stamps this
        // true when the room carries an action_id (minted by ActionsService).
        // agent-manager reads p.is_action_room to drop the chat "create a ticket"
        // instruction and tell the subagent to do the work directly. Omit when
        // absent so ordinary chat turns keep the wire byte-for-byte unchanged.
        is_action_room: event.is_action_room ? true : undefined,
        report_id: event.report_id || undefined,
        // 실행 승인 경로(docs/orchestration.md "실행 승인") — 미션 방·step 방에만. 조건부 생략.
        approval_route: event.approval_route === 'orchestration' ? 'orchestration' : undefined,
        // F-1 (ticket 24694916): structured ticket-action refs. RoomMessagingService
        // forwards the parsed object it persisted (agent-manager captured it from
        // mcp__awb__* tool results). Omit when absent so ordinary chat turns keep
        // the wire byte-for-byte unchanged. flatten() spreads it through to clients.
        metadata: event.metadata ? event.metadata : undefined,
        // ticket 7d8ea7c9 (review round 1): 이 broadcast용 agent별 Claude
        // backend profile 맵(ChatRoomMessagePayload.cli_runtime_profiles 참고).
        // RoomMessagingService가 어떤 멤버에 대해서도 profile을 해석하지
        // 못하면 생략된다 — 일반 채팅 턴/비-Claude 방은 위 run_provision /
        // is_action_room / metadata와 같은 조건부 생략 관례로 wire가
        // byte-for-byte 그대로 유지된다.
        cli_runtime_profiles: event.cli_runtime_profiles && Object.keys(event.cli_runtime_profiles).length > 0
          ? event.cli_runtime_profiles
          : undefined,
      };
      return {
        payload,
        scope: {
          room_id: event.room_id,
          member_ids: event.member_ids,
          agent_member_ids: event.agent_member_ids,
        },
      };
    },
    filter: roomMemberFilter,
    flatten: (env) => {
      const p = env.payload as ChatRoomMessagePayload;
      return { ...p, id: p.message_id };
    },
  },

  // ───────── chat_room_update ─────────
  {
    eventType: 'chat_room_update',
    emitterEvent: 'chat_room_update',
    map(event: any) {
      const payload: ChatRoomUpdatePayload = {
        room_id: event.room_id,
        update_type: event.update_type,
        new_name: event.new_name,
        participant_id: event.participant_id,
        participant_ids: event.participant_ids,
        // 자유 참여 옵션 변경(ticket 995a9519) — `open_join_changed` 에만 채워진다.
        open_join: event.open_join,
        // 같은 이벤트에만 실린다. 이 update type 은 계정 전체로 나가므로
        // 수신 측이 "지금 보고 있는 계정의 일인가"를 이 값으로 판정한다
        // (chatRoomUpdateFilter 주석 참조).
        account_id: event.account_id,
        // B3: read-event reader identity + marker, populated only when present.
        participant_type: event.participant_type,
        last_read_at: event.last_read_at,
        agent_member_ids: event.agent_member_ids
          ? Array.from(event.agent_member_ids as Set<string>)
          : undefined,
      };
      return {
        payload,
        scope: {
          room_id: event.room_id,
          member_ids: event.member_ids,
          agent_member_ids: event.agent_member_ids,
          account_id: event.account_id,
        },
      };
    },
    filter: chatRoomUpdateFilter,
    flatten: (env) => env.payload,
  },

  // ───────── chat_room_typing ─────────
  {
    eventType: 'chat_room_typing',
    emitterEvent: 'chat_room_typing',
    map(event: any) {
      const payload: ChatRoomTypingPayload = {
        room_id: event.room_id,
        agent_id: event.agent_id,
        agent_name: event.agent_name || 'Agent',
        is_typing: !!event.is_typing,
        status: event.status ?? null,
        agent_member_ids: event.agent_member_ids
          ? Array.from(event.agent_member_ids as Set<string>)
          : undefined,
      };
      return {
        payload,
        scope: {
          room_id: event.room_id,
          member_ids: event.member_ids,
          agent_member_ids: event.agent_member_ids,
        },
      };
    },
    filter: roomMemberFilter,
    flatten: (env) => env.payload,
  },

  // ───────── chat_room_session_status ─────────
  // ticket e18be8ff — keep-alive / live-background-task-count badge for a
  // chat session. Same room-scoped fan-out as chat_room_typing (agent
  // members + human members of the room), just a different payload shape.
  {
    eventType: 'chat_room_session_status',
    emitterEvent: 'chat_room_session_status',
    map(event: any) {
      const payload: ChatRoomSessionStatusPayload = {
        room_id: event.room_id,
        agent_id: event.agent_id,
        agent_name: event.agent_name || 'Agent',
        keep_alive_until_ms: event.keep_alive_until_ms ?? null,
        background_task_count: event.background_task_count ?? 0,
        agent_member_ids: event.agent_member_ids
          ? Array.from(event.agent_member_ids as Set<string>)
          : undefined,
      };
      return {
        payload,
        scope: {
          room_id: event.room_id,
          member_ids: event.member_ids,
          agent_member_ids: event.agent_member_ids,
        },
      };
    },
    filter: roomMemberFilter,
    flatten: (env) => env.payload,
  },

  // ───────── comment_mention ─────────
  // Fired when an @-mention in a ticket comment targets an agent. Only the
  // mentioned Agent's Runtime Host receives this — other Agents stay idle so the
  // subagent spawn budget isn't spent on bystanders.
  //
  // Runtime Hosts read fields at the top level (like agent_trigger), so flatten
  // is provided explicitly.
  {
    eventType: 'comment_mention',
    emitterEvent: 'comment_mention',
    map(event: any) {
      const payload: CommentMentionPayload = {
        ticket_id: event.ticket_id,
        comment_id: event.comment_id,
        account_id: event.account_id,
        agent_id: event.agent_id,
        // P4c-4: spec-direct 멘션 스냅샷 (없으면 생략).
        runtime: event.runtime ?? undefined,
        actor_id: event.actor_id || '',
        actor_type: event.actor_type || 'user',
        actor_name: event.actor_name || '',
        content: event.content || '',
        role_prompt: event.role_prompt || '',
        mention_source: event.mention_source === 'role' ? 'role' : 'direct',
        role_shortcut: event.role_shortcut,
        dispatch_trigger_id: event.dispatch_trigger_id,
        dispatch_role: event.dispatch_role,
        // Ticket-comment analog of chat_room_message's agent_chain_depth —
        // see CommentMentionPayload doc comment.
        agent_chain_depth: typeof event.agent_chain_depth === 'number'
          ? event.agent_chain_depth
          : undefined,
        // 티켓 71532b4f: agent_trigger와 동일한 ticket > agent > board 우선순위로
        // 호출부(comment-tools.ts/tickets.controller.ts)가 resolveMentionDispatchExtras로
        // 미리 계산해 넘긴 값. 같은 필드·같은 flatten 규칙을 agent_trigger와
        // 공유한다 — 하나만 빠뜨리면 이 필드가 wire에서 조용히 사라진다(이 티켓이
        // 고치는 정확히 그 결함 클래스).
        harness_config: event.harness_config ?? null,
        cli_runtime_profile: event.cli_runtime_profile ?? null,
        effort_preset: event.effort_preset ?? null,
        environment_config: event.environment_config ?? null,
        worktree_mode: event.worktree_mode ?? DEFAULT_WORKTREE_MODE,
      };
      return {
        payload,
        scope: { agent_id: event.agent_id, account_id: event.account_id },
        timestamp: event.timestamp,
      };
    },
    filter: (env, identity) => {
      if (identity.type !== 'agent') return false;
      return env.scope.agent_id === identity.agentId;
    },
      flatten: (env) => {
      const p = env.payload as CommentMentionPayload;
      return {
        board_id: '__mention__',
        event_type: 'comment_mention',
        ticket_id: p.ticket_id,
        entity_type: 'comment',
        action: 'mention',
        field_changed: p.comment_id,
        actor_name: p.actor_name,
        // Flat fields consumed by Runtime Hosts:
        comment_id: p.comment_id,
        agent_id: p.agent_id,
        // P4c-4: spec-direct 멘션 스냅샷 (매니저 해소용).
        runtime: (p as any).runtime ?? null,
        actor_id: p.actor_id,
        actor_type: p.actor_type,
        content: p.content,
        role_prompt: p.role_prompt,
        mention_source: p.mention_source,
        role_shortcut: p.role_shortcut || '',
        dispatch_trigger_id: p.dispatch_trigger_id || '',
        dispatch_role: p.dispatch_role || '',
        // agent-manager's handleCommentMention reads this to cap agent
        // mention-chain ping-pong, mirroring handleChatRoomMessage's
        // agent_chain_depth check.
        agent_chain_depth: p.agent_chain_depth,
        // 티켓 71532b4f: agent-manager's handleCommentMention reads these off the
        // FLATTENED event (parseHarnessConfig(ev.harness_config),
        // resolveTriggerRuntimeProfile(ev.cli_runtime_profile, ...),
        // parseEffortPreset(ev.effort_preset)) — same flatten rule as
        // agent_trigger's harness_config/cli_runtime_profile/effort_preset. Without
        // these three lines the fields never leave the envelope and a comment
        // mention silently spawns without the agent's pinned backend/harness/effort.
        harness_config: p.harness_config ?? null,
        cli_runtime_profile: p.cli_runtime_profile ?? null,
        effort_preset: p.effort_preset ?? null,
        // 티켓 71532b4f: agent-manager's handleCommentMention reads these off the
        // FLATTENED event too (parseEnvironmentConfig(ev.environment_config),
        // parseWorktreeMode(ev.worktree_mode)) to build the same envVars
        // buildDispatchEnvVars() would produce for a column trigger.
        environment_config: p.environment_config ?? null,
        worktree_mode: p.worktree_mode,
        timestamp: env.timestamp,
      };
    },
  },

  // ───────── user_mention ─────────
  // Fired when a user is @-mentioned. Only delivered to the mentioned user's
  // own web sessions so the sidebar unread badge increments without polling.
  {
    eventType: 'user_mention',
    emitterEvent: 'user_mention',
    map(event: any) {
      const payload: UserMentionPayload = {
        mention_id: event.mention_id,
        user_id: event.user_id,
        account_id: event.account_id,
        source_type: event.source_type,
        source_id: event.source_id,
        ticket_id: event.ticket_id ?? null,
        room_id: event.room_id ?? null,
        actor_id: event.actor_id || '',
        actor_type: event.actor_type || 'user',
        actor_name: event.actor_name || '',
        preview: event.preview || '',
        created_at: event.created_at,
      };
      return {
        payload,
        scope: { user_id: event.user_id, account_id: event.account_id },
        timestamp: event.created_at,
      };
    },
    filter: (env, identity) => {
      if (identity.type !== 'user') return false;
      return env.scope.user_id === identity.userId;
    },
    // MUST stay flat. Every consumer of this event is the web UI
    // (useMentions + NotificationContext), and both read `mention_id`,
    // `source_type`, `ticket_id`, `room_id`, `preview` … at the
    // top level — the same shape the sibling UI-only events (consensus_update,
    // orchestration_update) ship.
    //
    // Without this the controller fell through to `event` (the raw envelope),
    // so a live mention reached the inbox with EVERY field undefined: the row
    // rendered "someone · chat · Invalid Date · (no preview)", clicking it
    // matched neither the comment nor the chat branch so it navigated nowhere,
    // its `id` was undefined so a second mention was deduped away while the
    // badge kept counting, and mark-read POSTed to /mentions/undefined/read.
    // Only a page reload (which re-fetches the list over REST) made mentions
    // look right — which is exactly why it read as "sometimes wrong".
    flatten: (env) => ({
      event_type: 'user_mention',
      ...(env.payload as object),
      timestamp: env.timestamp,
    }),
  },

  // ───────── ticket_reads_cleared ─────────
  // 티켓 628f4b39 — 티켓 코멘트 "모두 읽음"(POST tickets/read-all) 처리 직후
  // 발행. 처리를 실행한 본인의 세션에만 전달되어(user_mention과 동일한 스코프
  // 패턴) 다른 브라우저/기기가 폴링 없이 즉시 뱃지를 수렴시키게 한다.
  {
    eventType: 'ticket_reads_cleared',
    emitterEvent: 'ticket_reads_cleared',
    map(event: any) {
      const payload: TicketReadsClearedPayload = {
        user_id: event.user_id,
        account_id: event.account_id,
        updated: event.updated,
        read_at: event.read_at,
      };
      return {
        payload,
        scope: { user_id: event.user_id, account_id: event.account_id },
        timestamp: event.read_at,
      };
    },
    filter: (env, identity) => {
      if (identity.type !== 'user') return false;
      return env.scope.user_id === identity.userId;
    },
    // user_mention과 동일하게 flat 유지 — NotificationContext가 payload
    // 필드(user_id/account_id/…)를 최상위에서 그대로 읽는다.
    flatten: (env) => ({
      event_type: 'ticket_reads_cleared',
      ...(env.payload as object),
      timestamp: env.timestamp,
    }),
  },

  // ───────── ticket_presence ─────────
  // Tier-1 E. Fires only on viewer-set transitions. Ticket-scoped — the
  // client filters by ticket_id locally because we don't track "who has
  // panel X open" on the server (presence IS the answer to that question).
  {
    eventType: 'ticket_presence',
    emitterEvent: 'ticket_presence',
    map(event: any) {
      const payload: TicketPresencePayload = {
        ticket_id: event.ticket_id,
        account_id: event.account_id,
        viewers: Array.isArray(event.viewers) ? event.viewers : [],
      };
      return {
        payload,
        scope: { ticket_id: event.ticket_id, account_id: event.account_id },
        timestamp: event.timestamp,
      };
    },
    // Pass everything through; the client decides which presence updates
    // are relevant to the panel currently open in the foreground.
    filter: () => true,
    flatten: (env) => env.payload,
  },

  // ───────── comment_typing ─────────
  // Phase-9: someone is composing a comment on a ticket. Broadcast to everyone
  // EXCEPT the actor — the actor doesn't need their own keystrokes echoed back.
  // No board scope: the client filters by ticket_id since multiple ticket panels
  // can be open across tabs.
  {
    eventType: 'comment_typing',
    emitterEvent: 'comment_typing',
    map(event: any) {
      const payload: CommentTypingPayload = {
        ticket_id: event.ticket_id,
        account_id: event.account_id,
        actor_type: event.actor_type === 'agent' ? 'agent' : 'user',
        actor_id: event.actor_id,
        actor_name: event.actor_name || '',
        is_typing: !!event.is_typing,
        comment_type: event.comment_type,
      };
      return {
        payload,
        scope: { ticket_id: event.ticket_id, account_id: event.account_id },
        timestamp: event.timestamp,
      };
    },
    // Skip the actor (suppresses self-echo). Everything else passes through —
    // ticket-level audience scoping is the client's job because we don't track
    // "who has the ticket panel open" on the server.
    filter: (env, identity) => {
      const p = env.payload as CommentTypingPayload;
      if (identity.type === 'agent' && p.actor_type === 'agent') return p.actor_id !== identity.agentId;
      if (identity.type === 'user'  && p.actor_type === 'user')  return p.actor_id !== identity.userId;
      return true;
    },
    flatten: (env) => env.payload,
  },

  // ───────── fs_request ─────────
  // Reverse RPC: server (acting on behalf of a web-UI user) asks a specific
  // Agent's Runtime Host to perform a filesystem operation on its machine.
  // Only the target agent's SSE stream receives the event — same filter shape
  // as agent_trigger. Plugin answers via HTTP POST to
  // `/api/fs/responses/:request_id` (out-of-band) so response bodies aren't
  // constrained by event-stream framing.
  {
    eventType: 'fs_request',
    emitterEvent: 'fs_request',
    map(event: any) {
      const payload: FsRequestPayload = {
        request_id: event.request_id,
        agent_id: event.agent_id,
        op: event.op,
        path: event.path,
        offset: event.offset,
        limit: event.limit,
        name: event.name,
      };
      return {
        payload,
        scope: { agent_id: event.agent_id },
        timestamp: event.timestamp,
      };
    },
    filter: (env, identity) => {
      if (identity.type !== 'agent') return false;
      return env.scope.agent_id === identity.agentId;
    },
    flatten: (env) => {
      const p = env.payload as FsRequestPayload;
      return {
        board_id: '__fs__',
        event_type: 'fs_request',
        ticket_id: '',
        entity_type: 'fs',
        action: p.op,
        field_changed: p.request_id,
        actor_name: p.agent_id,
        // Plugin reads these top-level fields when dispatching.
        request_id: p.request_id,
        agent_id: p.agent_id,
        op: p.op,
        path: p.path,
        offset: p.offset,
        limit: p.limit,
        name: p.name,
        timestamp: env.timestamp,
      };
    },
  },

  // ───────── subagent_registered / subagent_log / subagent_ended ─────────
  // Account-scoped fan-out: every user with an SSE stream subscribed to the
  // account sees every subagent on every agent machine in that account.
  // No agent-side filter — the events are observability traffic the agents
  // don't need to consume themselves. UI does the rendering.
  {
    eventType: 'subagent_registered',
    emitterEvent: 'subagent_registered',
    map(event: any) {
      const payload: SubagentRegisteredPayload = {
        subagent_id: event.subagent_id,
        agent_id: event.agent_id,
        account_id: event.account_id,
        kind: event.kind,
        session_key: event.session_key || '',
        pid: event.pid || 0,
        started_at: event.started_at || new Date().toISOString(),
        label: event.label,
        ticket_id: event.ticket_id || undefined,
        ticket_title: event.ticket_title || undefined,
        role: event.role || undefined,
      };
      return { payload, scope: { account_id: event.account_id }, timestamp: payload.started_at };
    },
    // Account scoping happens at the page (REST) level; SSE filter only
    // restricts to user subscribers (agents don't need this traffic).
    filter: (env, identity) => identity.type === 'user',
    flatten: (env) => ({ event_type: 'subagent_registered', ...(env.payload as object), timestamp: env.timestamp }),
  },
  {
    eventType: 'subagent_log',
    emitterEvent: 'subagent_log',
    map(event: any) {
      const payload: SubagentLogPayload = {
        subagent_id: event.subagent_id,
        agent_id: event.agent_id,
        account_id: event.account_id,
        direction: event.direction,
        line: event.line,
        ts: event.ts || new Date().toISOString(),
      };
      return { payload, scope: { account_id: event.account_id }, timestamp: payload.ts };
    },
    // Account scoping happens at the page (REST) level; SSE filter only
    // restricts to user subscribers (agents don't need this traffic).
    filter: (env, identity) => identity.type === 'user',
    flatten: (env) => ({ event_type: 'subagent_log', ...(env.payload as object), timestamp: env.timestamp }),
  },
  {
    eventType: 'subagent_ended',
    emitterEvent: 'subagent_ended',
    map(event: any) {
      const payload: SubagentEndedPayload = {
        subagent_id: event.subagent_id,
        agent_id: event.agent_id,
        account_id: event.account_id,
        exit_code: event.exit_code ?? null,
        signal: event.signal ?? null,
        duration_ms: event.duration_ms || 0,
        ended_at: event.ended_at || new Date().toISOString(),
        expires_at: event.expires_at,
      };
      return { payload, scope: { account_id: event.account_id }, timestamp: payload.ended_at };
    },
    // Account scoping happens at the page (REST) level; SSE filter only
    // restricts to user subscribers (agents don't need this traffic).
    filter: (env, identity) => identity.type === 'user',
    flatten: (env) => ({ event_type: 'subagent_ended', ...(env.payload as object), timestamp: env.timestamp }),
  },

  // ───────── agent_instance_update ─────────
  // Runtime Host presence registry change. Account-
  // scoped so the admin UI for one account doesn't see every other tenant's
  // instance traffic; agent subscribers don't need this (it's pure UI fuel for
  // the human-side dashboard).
  {
    eventType: 'agent_instance_update',
    emitterEvent: 'agent_instance_update',
    map(event: any) {
      const inst = event?.instance || {};
      const payload: AgentInstanceUpdatePayload = {
        action: event?.action === 'registered' || event?.action === 'removed' ? event.action : 'updated',
        instance: {
          instance_id: String(inst.instance_id || ''),
          agent_id: String(inst.agent_id || ''),
          account_id: typeof inst.account_id === 'string' ? inst.account_id : null,
          mode: 'manager',
          hostname: String(inst.hostname || 'unknown'),
          plugin_version: String(inst.plugin_version || 'unknown'),
          cli: String(inst.cli || DEFAULT_CLI_ID),
          cli_adapters: Array.isArray(inst.cli_adapters) ? inst.cli_adapters.map(String) : [],
          acp_session_clis: Array.isArray(inst.acp_session_clis) ? inst.acp_session_clis.map(String) : undefined,
          runtime_capabilities:
            inst.runtime_capabilities
            && typeof inst.runtime_capabilities === 'object'
            && !Array.isArray(inst.runtime_capabilities)
              ? inst.runtime_capabilities
              : undefined,
          pid: Number.isFinite(inst.pid) ? Number(inst.pid) : 0,
          started_at: String(inst.started_at || ''),
          last_seen_at: String(inst.last_seen_at || ''),
          agent_ids: Array.isArray(inst.agent_ids) ? inst.agent_ids.map(String) : undefined,
          working_dirs: Array.isArray(inst.working_dirs) ? inst.working_dirs.map(String) : undefined,
          paired_at: typeof inst.paired_at === 'string' ? inst.paired_at : undefined,
          // Manager self-update fields — the admin UI (AgentManagerPage) reads
          // these off the LIVE SSE instance to render the "update available"
          // badge. This field-by-field reconstruction previously dropped them,
          // so the badge only appeared on a full REST page reload, never via the
          // live heartbeat. Same silent-drop class as the agent_trigger fields.
          latest_version:
            typeof inst.latest_version === 'string' || inst.latest_version === null
              ? inst.latest_version
              : undefined,
          update_available:
            typeof inst.update_available === 'boolean' ? inst.update_available : undefined,
          update_channel:
            typeof inst.update_channel === 'string' || inst.update_channel === null
              ? inst.update_channel
              : undefined,
          update_last_checked_at:
            typeof inst.update_last_checked_at === 'string' || inst.update_last_checked_at === null
              ? inst.update_last_checked_at
              : undefined,
          update_last_error:
            typeof inst.update_last_error === 'string' || inst.update_last_error === null
              ? inst.update_last_error
              : undefined,
          update_approval_pending_version:
            typeof inst.update_approval_pending_version === 'string' ||
            inst.update_approval_pending_version === null
              ? inst.update_approval_pending_version
              : undefined,
        },
      };
      return {
        payload,
        scope: { account_id: payload.instance.account_id || undefined },
        timestamp: event?.timestamp || payload.instance.last_seen_at,
      };
    },
    // UI fuel only — admins watching the dashboard. Agents have no use for
    // their sibling instances' presence (they already know about their own).
    filter: (env, identity) => identity.type === 'user',
    flatten: (env) => ({ event_type: 'agent_instance_update', ...(env.payload as object), timestamp: env.timestamp }),
  },

  // ───────── agent_manager_command ─────────
  // ST-4 — AWB → awb-agent-manager control message. Per-agent delivery: only
  // the manager whose Agent identity matches scope.agent_id receives this.
  // Multiple manager processes can share one Agent identity (e.g., laptop + VM
  // running with the same pairing code) — instance_id discrimination happens
  // on the manager side after delivery.
  {
    eventType: 'agent_manager_command',
    emitterEvent: 'agent_manager_command',
    map(event: any) {
      const payload: AgentManagerCommandPayload = {
        command_id: String(event.command_id || ''),
        instance_id: String(event.instance_id || ''),
        agent_id: String(event.agent_id || ''),
        command: event.command,
        args: typeof event.args === 'object' && event.args ? event.args : {},
        issued_by: String(event.issued_by || ''),
        issued_at: String(event.issued_at || new Date().toISOString()),
      };
      return {
        payload,
        scope: { agent_id: payload.agent_id },
        timestamp: payload.issued_at,
      };
    },
    // Only the target manager-agent identity receives the command. agent-only
    // delivery — admins watching the dashboard see the SSE round-trip via the
    // ack-driven activity log entry, not the command event itself.
    filter: (env, identity) => {
      if (identity.type !== 'agent') return false;
      return env.scope.agent_id === identity.agentId;
    },
    flatten: (env) => ({
      event_type: 'agent_manager_command',
      ...(env.payload as object),
      timestamp: env.timestamp,
    }),
  },

  // ───────── consensus_update ─────────
  // 다중담당자·합의 T4. record_agreement 시그널 직후 서버가 재판정한 합의 상태를
  // 밀어 넣는다. UI(T6)만 소비 — agent(agent-manager 포함)는 서버가 이동 시점에
  // getConsensusState 로 재계산하므로 이 이벤트가 필요 없다. 따라서 user-only
  // filter: agent-manager 스위치는 이 타입을 받지 않고 SSE contract 무관.
  // subagent_*/agent_instance_update 와 같은 "UI fuel" 패턴 — 계정
  // 스코프는 페이지(REST) 레벨에서 좁혀지고, 여기선 user 구독자에게만 흘린다.
  {
    eventType: 'consensus_update',
    emitterEvent: 'consensus_update',
    map(event: any) {
      const payload: ConsensusUpdatePayload = {
        ticket_id: event.ticket_id,
        account_id: event.account_id || '',
        proposal_id: event.proposal_id ?? null,
        satisfied: !!event.satisfied,
        required: Number.isFinite(event.required) ? Number(event.required) : 0,
        agreed: Number.isFinite(event.agreed) ? Number(event.agreed) : 0,
        objected: Number.isFinite(event.objected) ? Number(event.objected) : 0,
        pending: Number.isFinite(event.pending) ? Number(event.pending) : 0,
        status: event.status === 'object' ? 'object' : 'agree',
        override: !!event.override,
        actor_id: event.actor_id || '',
        actor_name: event.actor_name || '',
      };
      return {
        payload,
        scope: { account_id: event.account_id || undefined, ticket_id: event.ticket_id },
        timestamp: event.timestamp,
      };
    },
    // UI fuel only — human dashboards / ticket panels. Agents don't consume
    // consensus state (the gate recomputes server-side at move time).
    filter: (_env, identity) => identity.type === 'user',
    flatten: (env) => ({ event_type: 'consensus_update', ...(env.payload as object), timestamp: env.timestamp }),
  },

  // ───────── orchestration_update ─────────
  // 오케스트레이션 모드. Mission/Step 상태가 바뀔 때마다 서버가 헤드라인을 밀어
  // 넣는다. UI 전용 — 오케스트레이터는 방 wake-up + get_orchestration_mission 으로,
  // 멤버는 자기 step 프롬프트로만 상태를 알기 때문에 agent(agent-manager 포함)는 이
  // 타입을 구독할 필요가 없다. 따라서 consensus_update 와 동일한 user-only filter:
  // agent-manager 스위치는 이 타입을 받지 않고 SSE contract 무관.
  {
    eventType: 'orchestration_update',
    emitterEvent: 'orchestration_update',
    map(event: any) {
      const payload: OrchestrationUpdatePayload = {
        mission_id: event.mission_id,
        account_id: event.account_id || '',
        team_id: event.team_id || '',
        title: event.title || '',
        status: event.status || '',
        plan_version: Number.isFinite(event.plan_version) ? Number(event.plan_version) : 0,
        counts: {
          total: Number(event.counts?.total ?? 0),
          done: Number(event.counts?.done ?? 0),
          failed: Number(event.counts?.failed ?? 0),
          inFlight: Number(event.counts?.inFlight ?? 0),
          pending: Number(event.counts?.pending ?? 0),
          // 사람이 답해야 하는 수 — 사이드바 미션 점(attention)이 이 프레임으로 갱신된다.
          awaitingUser: Number(event.counts?.awaitingUser ?? 0),
          awaitingApproval: Number(event.counts?.awaitingApproval ?? 0),
        },
        last_event: event.last_event
          ? {
              type: String(event.last_event.type ?? ''),
              message: String(event.last_event.message ?? ''),
              step_key: String(event.last_event.step_key ?? ''),
            }
          : null,
        deleted: !!event.deleted,
      };
      return {
        payload,
        scope: { account_id: event.account_id || undefined },
        timestamp: event.timestamp,
      };
    },
    filter: (_env, identity) => identity.type === 'user',
    flatten: (env) => ({
      event_type: 'orchestration_update',
      ...(env.payload as object),
      timestamp: env.timestamp,
    }),
  },

  // ───────── cli_login_progress ─────────
  // ticket b2e79108: CLI 자동 로그인(device-auth) 진행 상태. consensus_update /
  // orchestration_update 와 같은 user-only UI fuel 패턴이지만 더 좁다 — 이
  // 로그인을 시작한 사용자 본인에게만 간다(다른 admin이 동시에 자기 세션을
  // 보고 있어도 서로 섞이면 안 된다). agent-manager는 진행 상태를 만드는
  // 쪽이므로 구독하지 않는다 — SSE contract 상 agent-manager 무관.
  {
    eventType: 'cli_login_progress',
    emitterEvent: 'cli_login_progress',
    map(event: any) {
      const payload: CliLoginProgressPayload = {
        session_id: event.session_id || '',
        account_id: event.account_id || '',
        status: event.status,
        verification_url: event.verification_url ?? null,
        user_code: event.user_code ?? null,
        raw_output_fallback: event.raw_output_fallback ?? null,
        error_detail: event.error_detail || '',
        created_credential_id: event.created_credential_id ?? null,
      };
      return {
        payload,
        scope: { account_id: event.account_id || undefined, user_id: event.triggered_by_id || undefined },
        timestamp: event.timestamp,
      };
    },
    filter: (env, identity) =>
      identity.type === 'user' && !!env.scope.user_id && env.scope.user_id === identity.userId,
    flatten: (env) => ({
      event_type: 'cli_login_progress',
      ...(env.payload as object),
      timestamp: env.timestamp,
    }),
  },

  // ───────── ontology_graph_progress ─────────
  // 티켓 964014f5: Ontology Graph 증분 갱신(Phase A/B/C) 진행 + graph_status.
  // consensus_update/orchestration_update와 같은 user-only UI fuel 패턴 —
  // agent는 MCP 툴 응답의 {indexed_at, confidence}(축 6, 미배정)로 신선도를
  // 알지 이 스트림을 구독하지 않는다. account 스코프(ticket_id 없음 — 이
  // 이벤트는 티켓이 아니라 그래프에 묶인다).
  {
    eventType: 'ontology_graph_progress',
    emitterEvent: 'ontology_graph_progress',
    map(event: any) {
      const payload: OntologyGraphProgressPayload = {
        account_id: event.account_id || '',
        graph_id: event.graph_id || '',
        resource_id: event.resource_id || '',
        job_id: event.job_id || '',
        phase: event.phase,
        graph_status: event.graph_status,
        files_processed: Number.isFinite(event.files_processed) ? Number(event.files_processed) : 0,
        edges_extracted: Number.isFinite(event.edges_extracted) ? Number(event.edges_extracted) : 0,
        edges_total: Number.isFinite(event.edges_total) ? Number(event.edges_total) : null,
        nodes_extracted: Number.isFinite(event.nodes_extracted) ? Number(event.nodes_extracted) : 0,
        short_circuited: !!event.short_circuited,
        error: event.error ?? null,
      };
      return {
        payload,
        scope: { account_id: event.account_id || undefined },
        timestamp: event.timestamp,
      };
    },
    filter: (_env, identity) => identity.type === 'user',
    flatten: (env) => ({
      event_type: 'ontology_graph_progress',
      ...(env.payload as object),
      timestamp: env.timestamp,
    }),
  },
  // ───────── agent_session_request ─────────
  // Agent Session(CLI 직접 세션): 서버 → agent-manager. scope.agent_id 는 매니저
  // 자신의 identity 라 매니저 SSE 연결(identity.agentId === manager_id)에만 간다.
  // 사용자에게는 절대 가지 않는다. `request_id` 가 있으면 RPC(응답은 REST).
  {
    eventType: 'agent_session_request',
    emitterEvent: 'agent_session_request',
    map(event: any) {
      const payload: AgentSessionRequestPayload = {
        manager_id: event.manager_id,
        account_id: event.account_id,
        cli: event.cli,
        op: event.op,
        request_id: event.request_id,
        history_before: event.history_before,
        history_page_bytes: event.history_page_bytes,
        session_id: event.session_id ?? null,
        cwd: event.cwd,
        title: event.title,
        turn_id: event.turn_id,
        text: event.text,
        images: event.images,
        permission_request_id: event.permission_request_id,
        option_id: event.option_id,
        mode_id: event.mode_id,
        image_ref: event.image_ref,
        image_path: event.image_path,
        report_path: event.report_path,
        directory: event.directory,
        file_name: event.file_name,
        file_base64: event.file_base64,
        web_preview: event.web_preview,
        offset: event.offset,
        length: event.length,
        config_id: event.config_id,
        config_value: event.config_value,
        config_defaults: event.config_defaults,
        runtime_profile: event.runtime_profile ?? null,
        elicitation_id: event.elicitation_id,
        elicitation_action: event.elicitation_action,
        elicitation_content: event.elicitation_content,
        credential_id: event.credential_id ?? null,
        operator_instructions: event.operator_instructions,
        require_logins: event.require_logins,
        force: event.force,
        project_check: event.project_check,
        mcp_check: event.mcp_check,
        session_cleanup: event.session_cleanup,
        driver_user_id: event.driver_user_id,
        issued_at: event.issued_at,
      };
      return {
        payload,
        scope: { agent_id: event.manager_id },
        timestamp: event.issued_at,
      };
    },
    filter: (env, identity) => {
      if (identity.type !== 'agent') return false;
      const { op } = env.payload as AgentSessionRequestPayload;
      if (op === 'session_cleanup' || op === 'workspace_list' || op === 'workspace_upload' || op === 'report_media') {
        return identity.isFullHostKey === true && identity.hostId === env.scope.agent_id
          && !!env.scope.account_id && identity.accountIds?.has(env.scope.account_id) === true;
      }
      return env.scope.agent_id === identity.agentId;
    },
  },

  // ───────── agent_session_update ─────────
  // 라이브 상태 변경(status/mode/title/…). UI 전용 — 세션을 모는 사용자(driver)에게만.
  {
    eventType: 'agent_session_update',
    emitterEvent: 'agent_session_update',
    map(event: any) {
      const payload: AgentSessionUpdatePayload = {
        session: event.session,
        reason: event.reason || 'updated',
      };
      return {
        payload,
        scope: { user_id: event.session?.driver_user_id || event.driver_user_id },
        timestamp: event.timestamp,
      };
    },
    filter: (env, identity) => identity.type === 'user' && !!env.scope.user_id && env.scope.user_id === identity.userId,
    flatten: (env) => ({ event_type: 'agent_session_update', ...(env.payload as object), timestamp: env.timestamp }),
  },

  // ───────── agent_session_event ─────────
  // 라이브 트랜스크립트 이벤트 1건(text 청크 / tool call / permission …). UI 전용 —
  // driver 에게만. 저장하지 않는다 — 기록은 CLI 홈에 있고 history RPC 로 다시 읽는다.
  {
    eventType: 'agent_session_event',
    emitterEvent: 'agent_session_event',
    map(event: any) {
      const payload: AgentSessionEventPayload = {
        manager_id: event.manager_id,
        cli: event.cli,
        session_id: event.session_id,
        driver_user_id: event.driver_user_id,
        event: event.event,
      };
      return {
        payload,
        scope: { user_id: event.driver_user_id },
        timestamp: event.timestamp,
      };
    },
    filter: (env, identity) => identity.type === 'user' && !!env.scope.user_id && env.scope.user_id === identity.userId,
    flatten: (env) => ({ event_type: 'agent_session_event', ...(env.payload as object), timestamp: env.timestamp }),
  },

  // ───────── terminal_request ─────────
  // Terminal(Runtime Host 셸): 서버 → agent-manager. agent_session_request 와 같은
  // 규약 — scope.agent_id 가 매니저 identity 라 그 매니저 SSE 연결에만 가고 사용자에게는
  // 절대 가지 않는다. `request_id` 가 있으면 RPC(응답은 REST).
  {
    eventType: 'terminal_request',
    emitterEvent: 'terminal_request',
    map(event: any) {
      const payload: TerminalRequestPayload = {
        manager_id: event.manager_id,
        account_id: event.account_id,
        op: event.op,
        request_id: event.request_id,
        terminal_id: event.terminal_id ?? null,
        shell: event.shell ?? null,
        cwd: event.cwd,
        title: event.title,
        cols: event.cols,
        rows: event.rows,
        data: event.data,
        driver_user_id: event.driver_user_id,
        issued_at: event.issued_at,
      };
      return {
        payload,
        scope: { agent_id: event.manager_id },
        timestamp: event.issued_at,
      };
    },
    filter: (env, identity) => {
      if (identity.type !== 'agent') return false;
      return env.scope.agent_id === identity.agentId;
    },
  },

  // ───────── cli_memory_request ─────────
  // CLI Memory: 서버 → agent-manager(docs/cli-memory.md). terminal_request 와 같은 규약 —
  // scope.agent_id 가 매니저 identity 라 그 매니저 SSE 연결에만 가고 사용자에게는 절대 가지 않는다.
  // 내용(content)이 실리므로 사용자 연결로 새면 안 된다.
  {
    eventType: 'cli_memory_request',
    emitterEvent: 'cli_memory_request',
    map(event: any) {
      const payload: CliMemoryRequestPayload = {
        manager_id: event.manager_id,
        op: event.op,
        request_id: event.request_id,
        cli: event.cli,
        path: event.path,
        content: event.content,
        base_hash: event.base_hash,
        version_id: event.version_id,
        target: event.target,
        reason: event.reason,
        ops: event.ops,
        project_dirs: event.project_dirs,
        check_paths: event.check_paths,
        known: event.known,
        fingerprint: event.fingerprint,
        driver_user_id: event.driver_user_id,
        issued_at: event.issued_at,
      };
      return {
        payload,
        scope: { agent_id: event.manager_id },
        timestamp: event.issued_at,
      };
    },
    filter: (env, identity) => {
      if (identity.type !== 'agent') return false;
      return env.scope.agent_id === identity.agentId;
    },
  },

  // ───────── terminal_update ─────────
  // 라이브 터미널의 상태 변경(status/cwd/title/크기/종료). UI 전용 — driver 에게만.
  {
    eventType: 'terminal_update',
    emitterEvent: 'terminal_update',
    map(event: any) {
      const payload: TerminalUpdatePayload = {
        terminal: event.terminal,
        reason: event.reason || 'updated',
      };
      return {
        payload,
        scope: { user_id: event.terminal?.driver_user_id || event.driver_user_id },
        timestamp: event.timestamp,
      };
    },
    filter: (env, identity) => identity.type === 'user' && !!env.scope.user_id && env.scope.user_id === identity.userId,
    flatten: (env) => ({ event_type: 'terminal_update', ...(env.payload as object), timestamp: env.timestamp }),
  },

  // ───────── terminal_output ─────────
  // PTY 출력 청크(base64). UI 전용 — driver 에게만. 저장하지 않는다 — 스크롤백은
  // 매니저가 들고 있고 attach 가 한 번 넘겨준다.
  {
    eventType: 'terminal_output',
    emitterEvent: 'terminal_output',
    map(event: any) {
      const payload: TerminalOutputPayload = {
        manager_id: event.manager_id,
        terminal_id: event.terminal_id,
        driver_user_id: event.driver_user_id,
        chunk: event.chunk,
      };
      return {
        payload,
        scope: { user_id: event.driver_user_id },
        timestamp: event.timestamp,
      };
    },
    filter: (env, identity) => identity.type === 'user' && !!env.scope.user_id && env.scope.user_id === identity.userId,
    flatten: (env) => ({ event_type: 'terminal_output', ...(env.payload as object), timestamp: env.timestamp }),
  },

  // ───────── voice_announcement ─────────
  // 음성 알림(docs/voice-operator.md) — 일이 끝났다는 말 한 줄. UI 전용, 받는 사용자에게만.
  // 소리는 싣지 않고 화면이 /api/voice/announcements/:id/audio 로 받아 간다. agent-manager 는
  // 구독하지 않는다 — SSE contract 무관.
  {
    eventType: 'voice_announcement',
    emitterEvent: 'voice_announcement',
    map(event: any) {
      const payload: VoiceAnnouncementPayload = {
        id: event.id,
        user_id: event.user_id,
        kind: event.kind,
        text: event.text,
        target: event.target,
        // operator 가 쓴 글(작업 보고 요약 · operator 의 답)이면 그 operator, 결정이 필요한 보고면 그 표시.
        ...(event.operator ? { operator: event.operator } : {}),
        ...(event.needs_decision ? { needs_decision: true } : {}),
        created_at: event.created_at,
      };
      return {
        payload,
        scope: { user_id: event.user_id },
        timestamp: event.created_at,
      };
    },
    filter: (env, identity) => identity.type === 'user' && !!env.scope.user_id && env.scope.user_id === identity.userId,
    flatten: (env) => ({ event_type: 'voice_announcement', ...(env.payload as object), timestamp: env.timestamp }),
  },

  // ───────── agent_session_proposal ─────────
  // operator 의 작업 제안(docs/voice-operator.md "작업 제안") — 생김/정해짐. UI 전용, 승인할 사용자에게만.
  // agent-manager 는 구독하지 않는다 — SSE contract 무관.
  {
    eventType: 'agent_session_proposal',
    emitterEvent: 'agent_session_proposal',
    map(event: any) {
      const payload: AgentSessionProposalPayload = {
        proposal: event.proposal,
        reason: event.reason || 'updated',
      };
      return {
        payload,
        scope: { user_id: event.user_id },
        timestamp: event.timestamp,
      };
    },
    filter: (env, identity) => identity.type === 'user' && !!env.scope.user_id && env.scope.user_id === identity.userId,
    flatten: (env) => ({ event_type: 'agent_session_proposal', ...(env.payload as object), timestamp: env.timestamp }),
  },

  // Mail notifications contain private metadata: only the current owner, never a Runtime Host.
  {
    eventType: 'business_mail_update', emitterEvent: 'business_mail_update',
    map(event: any) {
      const payload: BusinessMailUpdatePayload = { company_id: event.company_id, account_id: event.account_id, message_id: event.message_id, task_id: event.task_id,
        action: event.action, title: event.title, body: event.body, notification_id: event.notification_id };
      return { payload, scope: { user_id: event.user_id, account_id: event.account_id }, timestamp: event.timestamp };
    },
    filter: (env, identity) => identity.type === 'user' && !!env.scope.user_id && env.scope.user_id === identity.userId,
    flatten: (env) => ({ event_type: 'business_mail_update', ...(env.payload as object), timestamp: env.timestamp }),
  },

  // Sign-in help requests name the owner's login and host: only that owner, never a Runtime Host.
  {
    eventType: 'vault_handoff', emitterEvent: 'vault_handoff',
    map(event: any) {
      const payload: VaultHandoffPayload = { account_id: event.account_id, handoff_id: event.handoff_id, login_id: event.login_id,
        status: event.status, title: event.title, body: event.body };
      return { payload, scope: { user_id: event.user_id, account_id: event.account_id }, timestamp: event.timestamp };
    },
    filter: (env, identity) => identity.type === 'user' && !!env.scope.user_id && env.scope.user_id === identity.userId,
    flatten: (env) => ({ event_type: 'vault_handoff', ...(env.payload as object), timestamp: env.timestamp }),
  },

  // One-time code key proposals name the owner's login and host: only that owner, never a Runtime Host.
  {
    eventType: 'vault_otp_proposal', emitterEvent: 'vault_otp_proposal',
    map(event: any) {
      const payload: VaultOtpProposalPayload = { account_id: event.account_id, proposal_id: event.proposal_id, login_id: event.login_id,
        status: event.status, title: event.title };
      return { payload, scope: { user_id: event.user_id, account_id: event.account_id }, timestamp: event.timestamp };
    },
    filter: (env, identity) => identity.type === 'user' && !!env.scope.user_id && env.scope.user_id === identity.userId,
    flatten: (env) => ({ event_type: 'vault_otp_proposal', ...(env.payload as object), timestamp: env.timestamp }),
  },

  // Payment requests name the owner's card or login, the host and what is paid: only that owner, never a Runtime Host.
  {
    eventType: 'vault_payment', emitterEvent: 'vault_payment',
    map(event: any) {
      const payload: VaultPaymentPayload = { account_id: event.account_id, payment_id: event.payment_id, login_id: event.login_id,
        status: event.status, title: event.title, body: event.body };
      return { payload, scope: { user_id: event.user_id, account_id: event.account_id }, timestamp: event.timestamp };
    },
    filter: (env, identity) => identity.type === 'user' && !!env.scope.user_id && env.scope.user_id === identity.userId,
    flatten: (env) => ({ event_type: 'vault_payment', ...(env.payload as object), timestamp: env.timestamp }),
  },

  // ───────── marketing_update ─────────
  // Marketing(docs/marketing.md) — 캠페인이나 그 하위 객체가 바뀌었다는 신호. orchestration_update 와 같은
  // user-only filter + account 스코프(events.controller 가 접근 가능한 계정만 통과시킨다). 내용은 싣지 않고
  // 화면이 REST 로 다시 읽는다. agent-manager 는 구독하지 않는다 — SSE contract 무관.
  {
    eventType: 'marketing_update',
    emitterEvent: 'marketing_update',
    map(event: any) {
      const payload: MarketingUpdatePayload = {
        account_id: event.account_id || '',
        campaign_id: event.campaign_id || '',
        kind: event.kind || '',
        entity_id: event.entity_id || '',
        action: event.action || '',
      };
      return {
        payload,
        scope: { account_id: event.account_id || undefined },
        timestamp: event.timestamp,
      };
    },
    filter: (_env, identity) => identity.type === 'user',
    flatten: (env) => ({ event_type: 'marketing_update', ...(env.payload as object), timestamp: env.timestamp }),
  },

  // ───────── report_update ─────────
  // Reports(docs/reports.md) — 주제를 읽을 수 있는 사용자(소유자 + 공유받은 사용자)마다 한 건씩 보낸다. 공유받은
  // 사용자는 소유자의 계정에 접근하지 못하므로 account 스코프를 싣지 않고 user_id 로만 거른다. 성공 · 실패 알림만
  // title/body 를 싣고, 나머지는 화면이 REST 로 다시 읽는다. agent-manager 는 구독하지 않는다 — SSE contract 무관.
  {
    eventType: 'report_update',
    emitterEvent: 'report_update',
    map(event: any) {
      const payload: ReportUpdatePayload = {
        topic_id: event.topic_id || '',
        topic_name: event.topic_name || '',
        report_id: event.report_id || null,
        action: event.action || '',
        ...(event.report_title !== undefined ? { report_title: event.report_title } : {}),
        ...(event.title !== undefined ? { title: event.title } : {}),
        ...(event.body !== undefined ? { body: event.body } : {}),
        ...(event.notification_id !== undefined ? { notification_id: event.notification_id } : {}),
      };
      return { payload, scope: { user_id: event.user_id }, timestamp: event.timestamp };
    },
    filter: (env, identity) => identity.type === 'user' && !!env.scope.user_id && env.scope.user_id === identity.userId,
    flatten: (env) => ({ event_type: 'report_update', ...(env.payload as object), timestamp: env.timestamp }),
  },

  // ───────── memo_update ─────────
  // Memos (docs/memos.md) — tells the owner's screens to read again. It names the memo only, never its title or text.
  {
    eventType: 'memo_update',
    emitterEvent: 'memo_update',
    map(event: any) {
      const payload: MemoUpdatePayload = { memo_id: event.memo_id || '', action: event.action || '', revision: event.revision || 0 };
      return { payload, scope: { user_id: event.user_id }, timestamp: event.timestamp };
    },
    filter: (env, identity) => identity.type === 'user' && !!env.scope.user_id && env.scope.user_id === identity.userId,
    flatten: (env) => ({ event_type: 'memo_update', ...(env.payload as object), timestamp: env.timestamp }),
  },

  // ───────── contact_update ─────────
  // Contacts (docs/contacts.md) — tells the owner's screens to read again. It names nobody.
  {
    eventType: 'contact_update',
    emitterEvent: 'contact_update',
    map(event: any) {
      const payload: ContactUpdatePayload = { change: event.change || '', contact_id: event.contact_id || '' };
      return { payload, scope: { user_id: event.user_id }, timestamp: event.timestamp };
    },
    filter: (env, identity) => identity.type === 'user' && !!env.scope.user_id && env.scope.user_id === identity.userId,
    flatten: (env) => ({ event_type: 'contact_update', ...(env.payload as object), timestamp: env.timestamp }),
  },

];
