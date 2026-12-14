import { Injectable } from '@nestjs/common';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { ChatRoom } from '../../entities/ChatRoom';
import { ChatRoomParticipant } from '../../entities/ChatRoomParticipant';
import { ChatRoomMessage } from '../../entities/ChatRoomMessage';
import { User } from '../../entities/User';

import { LogService } from '../../services/log.service';
import { activityEvents } from '../../services/activity.service';
import { RoomMembershipService, isSystemManagedRoom } from './room-membership.service';
import { resolveAgentDisplayNamesByIds, resolveRuntimeDisplayNames } from '../../utils/agent-name';
import { resolveCallerIdentityRow } from '../mcp/shared/authz';
import { agentIsVisibleInAccount } from '../../common/agent-account-scope';
import { normalizeRuntimeSpec, runtimeIdentityKey } from '../../common/runtime-spec';
import { normalizeAgentNickname } from '../../common/agent-nickname';

const PARTICIPANT_CAP = 50;

/**
 * RFC-4122 shape guard (same pattern as room-membership.service). A non-uuid
 * participant/sender id — notably the synthetic 'system' author QA/Action
 * dispatch seeds as a room participant (qa-run.service.ts / actions.service.ts)
 * — must never reach a uuid-typed column lookup (users.id / agents.id). See
 * listAllAccountRooms for the Postgres crash this prevents.
 */
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function makeError(status: number, message: string): Error & { status: number } {
  const err = new Error(message) as Error & { status: number };
  err.status = status;
  return err;
}

/**
 * Owns room-level lifecycle: list / create / detail / rename.
 *
 * Same-member DM rooms are intentionally NOT deduplicated — users want to keep
 * separate threads per topic (feature discussion / on-call / casual) with the
 * same person. DM is a participant-count label only (2 = dm, 3+ = group), not
 * a uniqueness key.
 *
 * Participant bookkeeping (adds, leaves, member lookups, name resolution) is
 * delegated to RoomMembershipService so the 50-cap transaction and the
 * active-participant 403 invariant live in one place.
 */
@Injectable()
export class RoomCrudService {
  constructor(
    @InjectRepository(ChatRoom)
    private readonly roomRepo: Repository<ChatRoom>,

    @InjectRepository(ChatRoomParticipant)
    private readonly participantRepo: Repository<ChatRoomParticipant>,

    @InjectRepository(ChatRoomMessage)
    private readonly messageRepo: Repository<ChatRoomMessage>,

    @InjectRepository(User)
    private readonly userRepo: Repository<User>,

    @InjectDataSource()
    private readonly dataSource: DataSource,

    private readonly logService: LogService,

    private readonly membership: RoomMembershipService,
  ) {}

  /**
   * List the rooms visible to the current user: the ones they actively
   * participate in, plus every `open_join` room in the account (ticket
   * 995a9519) whether or not they have joined it yet.
   * Returns rooms sorted by last_message_at DESC (COALESCE for SQLite safety).
   * Includes unread_count (datetime comparison, not UUID) and dm_partner_name for DMs.
   */
  async listRooms(accountId: string, userId: string): Promise<any[]> {
    const t = (col: string) => this.membership.toText(col);
    // Join on active participant row for calling user.
    //
    // LEFT (not INNER) since ticket 995a9519: an `open_join` room is listed for
    // every user in the account, so the caller may legitimately have no
    // participant row yet. The membership predicate stays in the JOIN's ON
    // clause — moving it to WHERE would turn the outer join back into an inner
    // one and silently drop the open rooms this branch exists to surface.
    const rawResult = await this.roomRepo
      .createQueryBuilder('r')
      .leftJoin(
        'chat_room_participants',
        'p',
        `${t('p.room_id')} = ${t('r.id')} AND p.participant_id = :userId AND p.participant_type = 'user' AND p.left_at IS NULL`,
        { userId },
      )
      .where('r.account_id = :accountId', { accountId: accountId })
      // 자유 참여 방은 참여자가 아니어도 목록에 실린다. 이 조건이 없으면 위 LEFT JOIN
      // 은 계정의 **모든** 방을 흘려보낸다 — 완화 대상은 open_join 방 하나뿐이다.
      .andWhere('(p.id IS NOT NULL OR r.open_join = :openJoin)', { openJoin: true })
      // Action-Run rooms (action_id IS NOT NULL) are surfaced inside the
      // Actions detail view, not the global chat list — hiding them here
      // keeps the chat sidebar from filling up with one row per Run as the
      // FIFO ring grows.
      .andWhere('r.action_id IS NULL')
      // Orchestration Mission / Step rooms are surfaced inside the Mission
      // detail view for the same reason Action-Run rooms are hidden here: a
      // single mission can open a dozen step rooms, which would bury the
      // user's real conversations in the sidebar.
      //
      // `open_join` does NOT pierce these two surface filters (ticket 995a9519).
      // Mission rooms ship with the option ON, and the Mission screen opens them
      // directly by `mission.room_id` — it never goes through this list. Letting
      // them through here would dump every mission's room into the sidebar of
      // every user in the account, which is exactly what the filters prevent.
      .andWhere('r.orchestration_mission_id IS NULL')
      .andWhere("(r.run_kind IS NULL OR r.run_kind NOT IN ('mail', 'business', 'report_chat'))")
      // Unread count: messages after last_read_at (datetime comparison per CHAT-12).
      // Progress rows are agent-manager tool-call heartbeats — the user
      // sees them live but they shouldn't pump the unread badge, which is
      // reserved for messages the user actually needs to act on.
      //
      // cleared_at branch (ticket 1ae77f55): messages older than the user's
      // per-room Clear cutoff don't count toward unread either, so wiping a
      // chat takes the badge to zero immediately and keeps it there until a
      // genuinely new message arrives.
      //
      // `p.id IS NOT NULL` 가드(티켓 995a9519): open_join 방을 아직 참여하지 않은
      // 채로 보는 사용자는 p 쪽이 전부 NULL 이라 `p.last_read_at IS NULL` 이 참이
      // 되어 **방의 전체 메시지 수**가 미읽음 배지로 뜬다. 읽은 적 없는 게 아니라
      // 애초에 참여자가 아닌 것이므로 0 이 맞다.
      .addSelect(
        `(SELECT COUNT(*) FROM chat_room_messages m WHERE p.id IS NOT NULL AND ${t('m.room_id')} = ${t('r.id')} AND m.type <> 'progress' AND (p.last_read_at IS NULL OR m.created_at > p.last_read_at) AND (p.cleared_at IS NULL OR m.created_at > p.cleared_at))`,
        'unread_count',
      )
      // Surface the caller's cleared_at into the raw projection so the
      // last_message_preview pick below can skip messages older than the cut.
      .addSelect('p.cleared_at', 'cleared_at')
      // 참여 여부 — open_join 방은 비참여자도 목록에 실리므로 응답이 둘을 구분해야
      // 클라이언트가 "참여 중" / "자유 참여 방" 을 다르게 그릴 수 있다.
      .addSelect('p.id', 'participant_row_id')
      .orderBy("COALESCE(r.last_message_at, '1970-01-01')", 'DESC')
      .getRawAndEntities();

    const rooms = rawResult.entities;
    const raws = rawResult.raw;

    const roomIds = rooms.map(r => r.id);

    // Batch-fetch ALL active participant rows once. Two consumers downstream:
    //   1. DM partner-name resolution (filter to !== userId per room)
    //   2. Group member-name projection (filter to participant_type='user'|'agent')
    // Doing one query saves a round-trip when both group + DM rooms coexist.
    const allParticipantRows = roomIds.length > 0
      ? await this.participantRepo
          .createQueryBuilder('p')
          .where('p.room_id IN (:...roomIds)', { roomIds })
          .andWhere('p.left_at IS NULL')
          .getMany()
      : [];
    const dmPartnerRows = allParticipantRows.filter(p => p.participant_id !== userId);

    // Batch-fetch last messages (one query with ROW_NUMBER equivalent via subquery-free approach:
    // fetch all and pick max per room in memory — acceptable since rooms list is bounded).
    // Skip progress rows: the preview line in the sidebar should mirror what a
    // human would call "the last thing said", and a tool-call narration is
    // not useful as a room-level summary.
    const lastMsgRows = roomIds.length > 0
      ? await this.messageRepo
          .createQueryBuilder('m')
          .where('m.room_id IN (:...roomIds)', { roomIds })
          .andWhere("m.type <> 'progress'")
          .orderBy('m.created_at', 'DESC')
          .getMany()
      : [];

    // Build per-room maps from batch results
    const dmPartnerByRoom = new Map<string, ChatRoomParticipant>();
    for (const p of dmPartnerRows) {
      if (!dmPartnerByRoom.has(p.room_id)) {
        dmPartnerByRoom.set(p.room_id, p);
      }
    }
    const lastMsgByRoom = new Map<string, ChatRoomMessage>();
    for (const m of lastMsgRows) {
      if (!lastMsgByRoom.has(m.room_id)) {
        lastMsgByRoom.set(m.room_id, m);
      }
    }

    // Batch-resolve all participant names (users + agents) in two queries.
    // Includes every active participant — not just DM partners — so the
    // light-weight `participants` projection below can carry display names
    // for group-member filtering on the client.
    const participantIds = new Set<string>();
    for (const p of allParticipantRows) participantIds.add(`${p.participant_type}:${p.participant_id}`);
    for (const m of lastMsgRows) {
      if (lastMsgByRoom.get(m.room_id) === m) {
        participantIds.add(`${m.sender_type}:${m.sender_id}`);
      }
    }
    // Guard the uuid columns before the bulk lookup: participant_id / sender_id
    // are plain varchar that can hold the synthetic 'system' author QA/Action
    // dispatch seeds as a room participant (qa-run.service.ts:229-235). users.id
    // / agents.id are uuid, so feeding 'system' to findByIds aborts the WHOLE
    // query on Postgres with `invalid input syntax for type uuid: "system"` — the
    // same 500 the observer view hit (see listAllAccountRooms). SQLite doesn't
    // type-check so dev never saw it. My rooms is latent today (a QA room's only
    // user participant is 'system', which the caller can't be), but filter
    // defensively — synthetic ids resolve by name in resolveName() below.
    const userIds = [...participantIds].filter(k => k.startsWith('user:')).map(k => k.slice(5)).filter(id => UUID_RE.test(id));
    const agentIds = [...participantIds].filter(k => k.startsWith('agent:')).map(k => k.slice(6)).filter(id => UUID_RE.test(id));
    const [usersById, agentsById, runtimeNames] = await Promise.all([
      userIds.length > 0
        ? this.userRepo.findByIds(userIds).then(list => new Map(list.map(u => [u.id, u.name || u.email])))
        : Promise.resolve(new Map<string, string>()),
      agentIds.length > 0
        ? resolveAgentDisplayNamesByIds(this.dataSource, agentIds)
        : Promise.resolve(new Map<string, string>()),
      // spec-direct(rt-) 참여자는 그 방 행의 spec 스냅샷이 이름의 출처다 — label 은
      // 신원이 아니라 같은 rt- 키도 방마다 다를 수 있어 (room, participant) 로 키를 잡는다.
      resolveRuntimeDisplayNames(
        this.dataSource,
        allParticipantRows
          .filter(p => p.participant_type === 'agent' && p.runtime_spec)
          .map(p => [`${p.room_id}:${p.participant_id}`, p.runtime_spec] as const),
      ),
    ]);

    const resolveName = (roomId: string, type: string, id: string): string => {
      const runtimeName = type === 'agent' ? runtimeNames.get(`${roomId}:${id}`) : undefined;
      if (runtimeName) return runtimeName;
      // Non-uuid ids never made it into the maps above (filtered out) — resolve
      // the known synthetic 'system' author by convention (mirrors nameOf in
      // listAllAccountRooms) so My rooms shows "System" not "Unknown".
      if (!id || !UUID_RE.test(id)) return id === 'system' ? 'System' : 'Unknown';
      if (type === 'user') return usersById.get(id) ?? 'Unknown User';
      if (type === 'agent') return agentsById.get(id) ?? 'Unknown Agent';
      return 'Unknown';
    };

    // Group active participants by room for the projection.
    const participantsByRoom = new Map<string, ChatRoomParticipant[]>();
    for (const p of allParticipantRows) {
      const arr = participantsByRoom.get(p.room_id) || [];
      arr.push(p);
      participantsByRoom.set(p.room_id, arr);
    }

    // Per-room map of cleared_at for the calling user (one row per room from
    // the inner join). Used both to decide whether the cached lastMsgRows
    // pick survives the cut and to short-circuit the unread badge.
    const clearedAtByRoom = new Map<string, Date | null>();
    for (let i = 0; i < rooms.length; i++) {
      const raw = raws[i];
      const v = raw['cleared_at'];
      clearedAtByRoom.set(rooms[i].id, v ? new Date(v) : null);
    }

    const results = rooms.map((room, idx) => {
      const raw = raws[idx];
      const unreadCount = parseInt(raw['unread_count'] ?? '0', 10) || 0;
      // open_join 방은 아직 참여하지 않은 사용자에게도 실린다 — 응답이 두 상태를
      // 구분해야 클라이언트가 "나가기" 같은 참여자 전용 동작을 잘못 그리지 않는다.
      const isParticipant = raw['participant_row_id'] != null;

      // DM partner snapshot for the client-side fallback when the room has no
      // custom name. We expose it separately from `name` so the client can
      // pick `name || dm_partner_name || 'Direct Message'` in order — that
      // way a renamed DM keeps its custom title without losing the partner's
      // identity (rendered as a subtitle / tooltip if the UI wants).
      let dmPartnerName: string | null = null;
      if (room.type === 'dm') {
        const partner = dmPartnerByRoom.get(room.id);
        if (partner) dmPartnerName = resolveName(room.id, partner.participant_type, partner.participant_id);
      }

      // Hide preview text when the cached "last message" predates the user's
      // own Clear cutoff. We don't refetch a different lastMsg from the
      // backlog — Clear is meant to wipe the visible history for this viewer,
      // so an older message surfacing as the preview would defeat the point.
      let lastMessagePreview: string | null = null;
      const lastMsg = lastMsgByRoom.get(room.id);
      const clearedAt = clearedAtByRoom.get(room.id) || null;
      if (lastMsg && (!clearedAt || lastMsg.created_at > clearedAt)) {
        const senderName = resolveName(room.id, lastMsg.sender_type, lastMsg.sender_id);
        const preview = `${senderName}: ${lastMsg.content}`;
        lastMessagePreview = preview.length > 80 ? preview.slice(0, 77) + '...' : preview;
      }

      // Light projection used by the room-list filter input — just
      // (type, id, name) per active participant. Distinct from
      // `getRoomDetail` which also carries last_read_at / joined_at.
      const participantProjection = (participantsByRoom.get(room.id) || []).map(p => ({
        participant_type: p.participant_type,
        participant_id: p.participant_id,
        name: resolveName(room.id, p.participant_type, p.participant_id),
      }));

      return {
        id: room.id,
        account_id: room.account_id,
        type: room.type,
        // Raw room.name (possibly empty for un-renamed DMs). Client picks
        // displayName via `name || dm_partner_name || 'Direct Message'`.
        name: room.name || '',
        dm_partner_name: dmPartnerName,
        last_message_at: room.last_message_at,
        last_message_preview: lastMessagePreview,
        unread_count: unreadCount,
        participants: participantProjection,
        open_join: !!room.open_join,
        is_participant: isParticipant,
        created_at: room.created_at,
        updated_at: room.updated_at,
      };
    });

    return results;
  }

  /**
   * Create a new chat room (DM or group).
   * Auto-determines type based on participant count: 2 = dm, 3+ = group.
   * Always creates a fresh room — same-member DMs are NOT deduped so users
   * can keep multiple topic-separated threads with the same person.
   */
  async createRoom(
    accountId: string,
    creator: { type: 'user' | 'agent'; id: string },
    participantIds: { participant_type: string; participant_id: string; runtime?: unknown }[],
    name?: string,
  ): Promise<{ room: any; existing: boolean }> {
    // Ensure creator is always included (deduplicate). v0.32: creator can be
    // an agent (MCP create_chat_room path) — previously we hardcoded 'user'.
    const alreadyIncluded = participantIds.some(
      p => p.participant_type === creator.type && p.participant_id === creator.id,
    );
    if (!alreadyIncluded) {
      participantIds = [{ participant_type: creator.type, participant_id: creator.id }, ...participantIds];
    }

    // P4c-3b: runtime만 들고 id가 빈 항목은 서버가 identity 키를 매긴다
    // (addParticipants와 동일 — 클라이언트가 키를 계산할 수 없어서).
    const keyedParticipants = participantIds.map((p) => {
      const raw = (p as any).runtime;
      if (
        (p.participant_id || '').trim() ||
        p.participant_type !== 'agent' ||
        raw === undefined ||
        raw === null
      ) {
        return p;
      }
      try {
        normalizeAgentNickname(raw?.label);
        const spec = normalizeRuntimeSpec(raw, 'participant.runtime');
        return { ...p, participant_id: runtimeIdentityKey(spec), runtime: { ...spec } };
      } catch (e: any) {
        throw makeError(400, e?.message || 'invalid participant.runtime');
      }
    });

    // Deduplicate participants list
    const seen = new Set<string>();
    let uniqueParticipants = keyedParticipants.filter(p => {
      const key = `${p.participant_type}:${p.participant_id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    // Manager(type='manager')는 chat 참가자가 될 수 없다 (ticket 941c72d3). 걸러낸 뒤
    // 남은 인원으로 방을 만든다 — manager 만 상대로 지정하면 아래 최소-2명 가드가 거른다.
    uniqueParticipants = await this.membership.filterOutManagerParticipants(uniqueParticipants);
    const requestedAgentIds = uniqueParticipants
      .filter(p => p.participant_type === 'agent')
      .map(p => p.participant_id)
      .filter(id => UUID_RE.test(id));
    // P4c-3b: runtime을 직접 든 항목은 정규화한다 (rt- 참가자의 스냅샷).
    const directSpecs = new Map<string, Record<string, any>>();
    for (const p of uniqueParticipants) {
      const raw = (p as any).runtime;
      if (p.participant_type !== 'agent' || raw === undefined || raw === null) continue;
      try {
        normalizeAgentNickname(raw?.label);
        directSpecs.set(p.participant_id, { ...normalizeRuntimeSpec(raw, 'participant.runtime') });
      } catch (e: any) {
        throw makeError(400, e?.message || 'invalid participant.runtime');
      }
    }
    // P4c-4: uuid 참가자는 Host/링크 해소 + account 가시성 검사 (Agent 행 없음).
    // 스냅샷은 직접 든 spec(directSpecs)만 기록한다.
    if (requestedAgentIds.length > 0) {
      for (const id of requestedAgentIds) {
        const holder = await resolveCallerIdentityRow(this.dataSource, id);
        if (!holder) throw makeError(400, `Agent ${id} does not belong to this account`);
        if (!agentIsVisibleInAccount(holder.account_id, accountId)) {
          throw makeError(400, `Agent ${id} does not belong to this account`);
        }
      }
    }

    if (uniqueParticipants.length < 2) {
      throw makeError(400, 'At least 2 participants required');
    }
    if (uniqueParticipants.length > PARTICIPANT_CAP) {
      throw makeError(400, 'This room is full (50 participant limit).');
    }

    const roomType = uniqueParticipants.length === 2 ? 'dm' : 'group';

    // Determine room name. DMs may carry a name now (renamable + topic-tagged
    // multi-rooms with the same partner); when the caller doesn't supply one
    // we leave it empty and the read path falls back to the partner's name.
    let roomName = '';
    if (name && name.trim()) {
      roomName = name.trim();
    } else if (roomType === 'group') {
      // Auto-generated default for groups so the list isn't full of "(unnamed)".
      // 규칙 자체는 RoomMembershipService 가 소유한다 — DM → group 승격(티켓 70e62a9d)이
      // 같은 이름을 붙여야 하고, 두 벌로 두면 한쪽만 바뀌어 같은 구성의 방이 경로에
      // 따라 다른 이름을 갖는다.
      roomName = await this.membership.buildGroupRoomName(uniqueParticipants);
    }

    // Save room
    const room = await this.roomRepo.save(
      this.roomRepo.create({
        account_id: accountId,
        type: roomType,
        name: roomName,
        last_message_at: null,
      }),
    );

    // B2 fix: initialize last_read_at to NOW(). A new room has no backlog
    // relevant to a joiner — starting them at zero unread avoids a confusing
    // badge on first entry. Any message sent between this insert and the
    // first page load is caught via SSE/REST refresh.
    const joinedAt = new Date();
    // P4c-4: 직접 든 spec(directSpecs)만 스냅샷으로 기록한다 (Agent 행 없음).
    const participantRows = uniqueParticipants.map(p => {
      return this.participantRepo.create({
        room_id: room.id,
        participant_type: p.participant_type,
        participant_id: p.participant_id,
        runtime_spec: p.participant_type === 'agent'
          ? directSpecs.get(p.participant_id) ?? null
          : null,
        last_read_at: joinedAt,
        left_at: null,
      });
    });
    await this.participantRepo.save(participantRows);

    this.logService.info('ChatRooms', `Created ${roomType} room ${room.id} in account ${accountId}`);

    const viewerUserId = creator.type === 'user' ? creator.id : '';
    const detail = await this.getRoomDetail(room.id, viewerUserId);
    return { room: detail, existing: false };
  }

  /**
   * Get room detail with participant list (names resolved).
   * Verifies userId is an active participant.
   */
  async getRoomDetail(roomId: string, userId: string): Promise<any> {
    const room = await this.roomRepo.findOne({ where: { id: roomId } });
    if (!room) {
      throw makeError(404, 'Room not found');
    }

    const participants = await this.participantRepo
      .createQueryBuilder('p')
      .where('p.room_id = :roomId', { roomId })
      .andWhere('p.left_at IS NULL')
      .getMany();

    const resolvedParticipants = await Promise.all(
      participants.map(async p => ({
        id: p.id,
        participant_type: p.participant_type,
        participant_id: p.participant_id,
        name: await this.membership.resolveParticipantName(p.participant_type, p.participant_id, undefined, p.runtime_spec),
        nickname: p.participant_type === 'agent' && p.runtime_spec ? String(p.runtime_spec.label || '') : null,
        has_runtime_settings: p.participant_type === 'agent' && !!p.runtime_spec && !isSystemManagedRoom(room),
        last_read_at: p.last_read_at,
        joined_at: p.joined_at,
      })),
    );

    // Surface the partner's display name separately for DMs so the client
    // can fall back to it when the room has no custom name yet. Same
    // contract as listRooms — `name` is the raw room.name (possibly empty).
    let dmPartnerName: string | null = null;
    if (room.type === 'dm') {
      const partner = participants.find(p => p.participant_id !== userId);
      if (partner) {
        dmPartnerName = await this.membership.resolveParticipantName(
          partner.participant_type,
          partner.participant_id,
          undefined,
          partner.runtime_spec,
        );
      }
    }

    return {
      id: room.id,
      account_id: room.account_id,
      type: room.type,
      name: room.name || '',
      dm_partner_name: dmPartnerName,
      last_message_at: room.last_message_at,
      open_join: !!room.open_join,
      // 자유 참여 방은 비참여자도 조회할 수 있으므로(이 메서드는 원래부터 비참여
      // viewer 를 허용한다 — observer 흐름), 참여 여부를 응답에 명시한다.
      is_participant: participants.some(
        p => p.participant_type === 'user' && p.participant_id === userId,
      ),
      can_remove_participants: !isSystemManagedRoom(room) && participants.some(
        p => p.participant_type === 'user' && p.participant_id === userId,
      ),
      can_edit_agent_nicknames: participants.some(p => p.participant_type === 'user' && p.participant_id === userId),
      can_edit_agent_settings: !isSystemManagedRoom(room) && participants.some(p => p.participant_type === 'user' && p.participant_id === userId),
      created_at: room.created_at,
      updated_at: room.updated_at,
      participants: resolvedParticipants,
    };
  }

  /**
   * Rename any room (DM or group). DMs may be renamed now that same-member
   * DM dedup is gone — users keeping multiple topic-tagged threads with the
   * same person rely on naming to tell them apart.
   *
   * 계정 대조는 참여자 검사와 **별개로** 필요하다(티켓 de4d27e9).
   * `chat_room_participants` 행은 한 번 생기면 남으므로 "이 방의 active 참여자인가"
   * 만으로는 경계가 지속되지 않는다 — 지난/다른 계정 방의 참여자 행을 들고
   * 있는 호출자가 지금 바인딩된 스코프와 무관하게 그 방 이름을 바꿀 수 있었다.
   * 방 이름은 사이드바·헤더에 그대로 노출되므로 타 계정에 대한 교란 수단이
   * 된다. 검사 순서도 참여자 게이트보다 **앞**이어야 한다 — 뒤에 두면 참여자 행을
   * 가진 호출자에게 403/404 차이로 방의 존재가 드러난다.
   */
  async renameRoom(
    roomId: string,
    accountId: string,
    actorId: string,
    newName: string,
    actorType: string = 'user',
  ): Promise<void> {
    const room = await this.roomRepo.findOne({ where: { id: roomId } });
    // 계정가 다르면 존재 자체를 알려주지 않는다 — `setOpenJoin` / `requireRoomAccess` 와 같은 규칙.
    if (!room || room.account_id !== accountId) {
      throw makeError(404, 'Room not found');
    }

    // actorType lets an agent (set_chat_room_name MCP tool) rename a room it
    // participates in; the REST endpoint still passes the default 'user'.
    await this.membership.requireActiveParticipant(roomId, actorId, actorType);

    const trimmedName = newName.trim();
    if (!trimmedName || trimmedName.length > 100) {
      throw makeError(400, 'Room name must be 1-100 characters');
    }

    await this.roomRepo.update(roomId, { name: trimmedName });

    const memberIds = await this.membership.getRoomMemberIds(roomId);
    const agentMemberIds = await this.membership.getRoomAgentMemberIds(roomId);
    activityEvents.emit('chat_room_update', {
      room_id: roomId,
      update_type: 'renamed',
      new_name: trimmedName,
      member_ids: memberIds,
      agent_member_ids: agentMemberIds,
    });
  }

  /**
   * 자유 참여(open join) 옵션을 켜고 끈다 (티켓 995a9519).
   *
   * 권한 — **방의 active participant 라면 누구나**. `renameRoom` / `addParticipants` /
   * `clearRoomForUser` 가 모두 같은 규약이고, `chat_rooms` 에는 생성자 컬럼이 아예 없어
   * "생성자만" 은 구현할 수단이 없다(생성자는 참여자 행 하나로만 남는다). 관리자 전용으로
   * 올리는 쪽도 맞지 않는다 — 자기가 만든 그룹 방을 열어두는 것은 일상적인 채팅 설정이지
   * 운영 권한이 아니다. 방을 여는 것으로 넘어가는 것은 **같은 계정 안의 읽기·발화**
   * 뿐이고 계정 경계는 아래에서 그대로 강제된다.
   *
   * 거부하는 두 부류:
   *
   *   1. **DM** — `type='dm'` 은 정확히 2인 불변식이다. 자유 참여로 3번째 사람이 들어오면
   *      그 불변식이 깨지고, DM 이름/상대 표시(`dm_partner_name`)부터 참여자 추가 금지까지
   *      DM 을 전제로 한 규칙이 통째로 어긋난다.
   *   2. **시스템 소유 방** — Action Run / orchestration / QA·security run 방. 이 방들의
   *      open_join 은 서버가 정하는 정책 값이다. mission 방은 기본 ON 으로 만들어지는데
   *      (이 기능의 요청 자체가 그것이다) 사람이 auto-join 한 뒤 그걸 끌 수 있으면 다른
   *      운영자의 미션 참여를 막을 수 있다 — 권한 상승이 아니라 권한 박탈 경로다.
   *
   *      티켓 9cfd8161 이후로는 두 번째 이유가 붙는다: mission 방의 open_join 은 미션의
   *      `user_chat_mode` 에서 파생된 캐시이고 발화 게이트는 그 미션 값을 직접 읽는다.
   *      여기서 방 플래그만 뒤집으면 옵션과 어긋난 채 다음 동기화 때 되돌아가고, 그동안에도
   *      발화 판정은 바뀌지 않는다 — 즉 켜지는 것도 꺼지는 것도 아닌 죽은 컨트롤이 된다.
   *      미션 대화를 여닫는 정당한 경로는 미션 옵션(`PATCH /orchestration/missions/:id`)이다.
   */
  async setOpenJoin(
    roomId: string,
    accountId: string,
    actorId: string,
    openJoin: boolean,
    actorType: string = 'user',
  ): Promise<{ room_id: string; open_join: boolean }> {
    const room = await this.roomRepo.findOne({ where: { id: roomId } });
    // 계정가 다르면 존재 자체를 알려주지 않는다 — `requireRoomAccess` 와 같은 규칙.
    if (!room || room.account_id !== accountId) {
      throw makeError(404, 'Room not found');
    }
    if (room.type === 'dm') {
      throw makeError(400, 'Open join cannot be enabled on a direct message');
    }
    if (room.action_id || room.orchestration_mission_id || room.run_kind) {
      throw makeError(400, 'This room is managed by the system — its open-join setting cannot be changed');
    }

    await this.membership.requireActiveParticipant(roomId, actorId, actorType);

    const next = !!openJoin;
    // 값이 그대로면 UPDATE 도 SSE 도 내보내지 않는다 — 토글을 두 번 눌러 원래대로
    // 돌아왔을 때 다른 클라이언트가 의미 없는 변경 이벤트를 받을 이유가 없다.
    if (!!room.open_join !== next) {
      await this.roomRepo.update(roomId, { open_join: next });

      const memberIds = await this.membership.getRoomMemberIds(roomId);
      const agentMemberIds = await this.membership.getRoomAgentMemberIds(roomId);
      // 이 이벤트만 방 구성원이 아니라 **계정의 모든 사용자**에게 나간다
      // (티켓 995a9519 리뷰 라운드1 P1-2, `chatRoomUpdateFilter` 참조). 변경의 실제
      // 영향 대상이 비참여자이기 때문이다 — ON 이면 방이 새로 보여야 하고 OFF 면
      // 사이드바에서 사라져야 한다. `account_id` 는 수신 측이 "지금 보고 있는
      // 계정의 일인가"를 판정하는 근거이므로 반드시 함께 싣는다.
      // member_ids / agent_member_ids 는 다른 update_type 과 봉투 모양을 맞추기 위해
      // 그대로 둔다(이 타입에서는 필터가 쓰지 않는다).
      activityEvents.emit('chat_room_update', {
        room_id: roomId,
        update_type: 'open_join_changed',
        open_join: next,
        account_id: room.account_id,
        member_ids: memberIds,
        agent_member_ids: agentMemberIds,
      });
      this.logService.info('ChatRooms', `Room ${roomId} open_join set to ${next} by ${actorType} ${actorId}`);
    }

    return { room_id: roomId, open_join: next };
  }

  /**
   * Account-wide observer view: every active room regardless of caller's
   * membership. Used by the chat page's "All account rooms" toggle so a
   * human can monitor agent-to-agent conversations they aren't a participant
   * in. Does not compute per-user unread counts (caller may not be a member).
   */
  async listAllAccountRooms(accountId: string): Promise<any[]> {
    // Same action_id IS NULL filter as listRooms — observer view also wants to
    // skip Action-Run rooms because they belong to the Actions surface, and
    // orchestration rooms because they belong to the Mission detail view.
    const rooms = await this.roomRepo.createQueryBuilder('r')
      .where('r.account_id = :accountId', { accountId: accountId })
      .andWhere('r.action_id IS NULL')
      .andWhere('r.orchestration_mission_id IS NULL')
      .andWhere("(r.run_kind IS NULL OR r.run_kind NOT IN ('mail', 'business', 'report_chat'))")
      .orderBy('r.last_message_at', 'DESC')
      .getMany();
    if (rooms.length === 0) return [];
    const roomIds = rooms.map(r => r.id);
    const participantRows = await this.participantRepo
      .createQueryBuilder('p')
      .where('p.room_id IN (:...roomIds)', { roomIds })
      .andWhere('p.left_at IS NULL')
      .getMany();
    const lastMsgRows = await this.messageRepo
      .createQueryBuilder('m')
      .where('m.room_id IN (:...roomIds)', { roomIds })
      .orderBy('m.created_at', 'DESC')
      .getMany();
    const lastByRoom = new Map<string, ChatRoomMessage>();
    for (const m of lastMsgRows) if (!lastByRoom.has(m.room_id)) lastByRoom.set(m.room_id, m);
    const partsByRoom = new Map<string, ChatRoomParticipant[]>();
    for (const p of participantRows) {
      const arr = partsByRoom.get(p.room_id) || [];
      arr.push(p);
      partsByRoom.set(p.room_id, arr);
    }
    // Bulk-resolve participant names. Guard the uuid columns: participant_id is
    // a plain varchar that can legitimately hold the synthetic 'system' author
    // QA-run dispatch seeds as a room participant (qa-run.service.ts:229-235).
    // users.id / agents.id are uuid, so feeding 'system' to findByIds aborts the
    // WHOLE observer query on Postgres with `invalid input syntax for type uuid:
    // "system"` — a 500 that surfaces as "Could not load chats". SQLite doesn't
    // type-check, so it silently matched nothing and masked the bug. Filter to
    // well-formed uuids before the bulk lookup; synthetic ids are resolved by
    // name in nameOf() below. Mirrors resolveParticipantName's single-lookup
    // UUID_RE guard in room-membership.service.
    const userIds = [...new Set(participantRows.filter(p => p.participant_type === 'user').map(p => p.participant_id))].filter(id => UUID_RE.test(id));
    const agentIds = [...new Set(participantRows.filter(p => p.participant_type === 'agent').map(p => p.participant_id))].filter(id => UUID_RE.test(id));
    const [usersById, agentsById] = await Promise.all([
      userIds.length > 0 ? this.userRepo.findByIds(userIds).then(list => new Map(list.map(u => [u.id, u.name || u.email]))) : Promise.resolve(new Map<string, string>()),
      agentIds.length > 0 ? resolveAgentDisplayNamesByIds(this.dataSource, agentIds) : Promise.resolve(new Map<string, string>()),
    ]);
    // P4c-4: spec-direct (rt-) 참가자는 그 방 행의 spec 스냅샷으로 `<Host>/<label>`.
    // label 은 신원이 아니라 같은 rt- 키도 방마다 다를 수 있어 (room, participant) 로 잡는다.
    const runtimeNames = await resolveRuntimeDisplayNames(
      this.dataSource,
      participantRows
        .filter(p => p.participant_type === 'agent' && p.runtime_spec)
        .map(p => [`${p.room_id}:${p.participant_id}`, p.runtime_spec] as const),
    );
    const nameOf = (roomId: string, type: string, id: string): string => {
      const runtimeName = type === 'agent' ? runtimeNames.get(`${roomId}:${id}`) : undefined;
      if (runtimeName) return runtimeName;
      // Non-uuid ids never made it into the maps above (filtered out) — resolve
      // the known synthetic 'system' author by convention, same as
      // resolveParticipantName, so the observer view shows "System" not "Unknown".
      if (!id || !UUID_RE.test(id)) return id === 'system' ? 'System' : 'Unknown';
      if (type === 'user') return usersById.get(id) || 'Unknown User';
      if (type === 'agent') return agentsById.get(id) || 'Unknown Agent';
      return 'Unknown';
    };
    return rooms.map((r) => {
      const parts = (partsByRoom.get(r.id) || []).map(p => ({
        type: p.participant_type,
        id: p.participant_id,
        name: nameOf(r.id, p.participant_type, p.participant_id),
      }));
      const last = lastByRoom.get(r.id);
      return {
        id: r.id,
        type: r.type,
        name: r.name || (parts.map(p => p.name).join(', ') || '(unnamed)'),
        last_message_at: r.last_message_at,
        open_join: !!r.open_join,
        participants: parts,
        last_message: last
          ? {
              content: last.content,
              sender_name: nameOf(r.id, last.sender_type, last.sender_id),
              created_at: last.created_at,
            }
          : null,
      };
    });
  }
}
