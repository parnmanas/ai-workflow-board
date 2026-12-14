import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, Not } from 'typeorm';
import { ChatRoom } from '../../entities/ChatRoom';
import { ChatRoomMessage } from '../../entities/ChatRoomMessage';
import { ChatRoomParticipant } from '../../entities/ChatRoomParticipant';
import { Report } from '../../entities/Report';
import { ReportConversation } from '../../entities/ReportConversation';
import { RuntimeHost } from '../../entities/RuntimeHost';
import { User } from '../../entities/User';
import { normalizeRuntimeSpec, parseRuntimeSpec, runtimeIdentityKey, type RuntimeSpec } from '../../common/runtime-spec';
import { formatAgentDisplayName } from '../../utils/agent-name';
import { flushSqljs } from '../../db';
import { AgentConnectivityRegistry } from '../../services/agent-connectivity.registry';
import { LogService } from '../../services/log.service';
import { RoomMessagingService } from '../chat-rooms/room-messaging.service';
import { ReportError, ReportService, type ReportAccess, type ReportPrincipal } from './report.service';
import {
  buildConversationContext, buildFollowUpContext, stripConversationContext, withContext, type ConversationReading,
} from './report-conversation-prompt';

/**
 * The "리포터" conversation (docs/reports.md "리포터 대화"): a person listening to a report asks about it by voice,
 * and an agent answers with the report, the topic, its instructions and the earlier editions as context.
 *
 * Who answers — the asker's own agent:
 *   - the topic's owner talks to the topic's writer agent (their own, on their Runtime Host);
 *   - someone the topic is shared with (view or edit) talks to an agent on *their* Runtime Host. The writer runs
 *     with the owner's host, folder, login and AWB access; a reader's questions are free text, so letting them
 *     reach it would turn "may read this report" into "may prompt the owner's agent". The same boundary as
 *     sessions and hosts (docs/ownership.md).
 *
 * The path is the one report runs already use: a system-managed chat room (`run_kind = 'report_chat'`, hidden
 * from chat lists, an action room so the agent answers instead of filing tickets) with the agent and the asker
 * seated, the question sent through RoomMessagingService, the answer coming back with `send_chat_room_message`.
 * Its messages are the stored conversation. The screen hears the answer from the room's `chat_room_message`
 * event (the asker is a member of a room in their own Account).
 */

const QUESTION_MAX = 4_000;
const READING_TEXT_MAX = 1_000;
const MESSAGES_MAX = 200;
const PREVIOUS_EDITIONS = 5;
/** An unanswered question older than this is not "waiting" any more (the agent died, the host went away). */
const WAITING_MS = 10 * 60_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export interface ConversationMessageView {
  id: string;
  role: 'user' | 'agent';
  text: string;
  created_at: string | null;
}

export interface ConversationSendInput {
  text?: unknown;
  reading?: unknown;
  agent_runtime?: unknown;
}

@Injectable()
export class ReportConversationService {
  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    private readonly reports: ReportService,
    private readonly messaging: RoomMessagingService,
    private readonly connectivity: AgentConnectivityRegistry,
    private readonly logService: LogService,
  ) {}

  private get conversations() { return this.ds.getRepository(ReportConversation); }
  private get messages() { return this.ds.getRepository(ChatRoomMessage); }

  private requireUser(p: ReportPrincipal): string {
    if (p.kind !== 'user' || !isUuid(p.actorId)) throw new ReportError(403, 'report conversations are held in the AWB app');
    return p.actorId;
  }

  private conversationView(c: ReportConversation) {
    const spec = parseRuntimeSpec(c.agent_runtime);
    return {
      id: c.id,
      report_id: c.report_id,
      room_id: c.room_id,
      agent: { label: c.agent_label, cli: spec?.cli ?? null, model: spec?.model ?? null },
      created_at: iso(c.created_at),
      updated_at: iso(c.updated_at),
    };
  }

  private messageView(m: ChatRoomMessage): ConversationMessageView {
    return {
      id: m.id,
      role: m.sender_type === 'user' ? 'user' : 'agent',
      text: m.sender_type === 'user' ? stripConversationContext(m.content) : m.content,
      created_at: iso(m.created_at),
    };
  }

  /** The agent that would answer a first question now, or null when the asker has to choose one. */
  private async defaultAgent(topic: { id: string; account_id: string; agent_runtime: unknown }, access: ReportAccess, userId: string) {
    if (access === 'owner') {
      const spec = parseRuntimeSpec(topic.agent_runtime);
      return spec ? { spec, accountId: topic.account_id, source: 'writer' as const } : null;
    }
    const previous = await this.conversations.find({ where: { topic_id: topic.id, user_id: userId }, order: { updated_at: 'DESC' }, take: 5 });
    for (const c of previous) {
      const spec = parseRuntimeSpec(c.agent_runtime);
      if (spec) return { spec, accountId: c.account_id, source: 'previous' as const };
    }
    return null;
  }

  private async agentLabel(spec: RuntimeSpec): Promise<string> {
    const host = isUuid(spec.manager_agent_id)
      ? await this.ds.getRepository(RuntimeHost).findOne({ where: { id: spec.manager_agent_id }, select: ['id', 'name'] })
      : null;
    return formatAgentDisplayName({ name: spec.label, manager_name: host?.name || '' });
  }

  /**
   * An agent the asker chose: it must run on a Runtime Host of one of the asker's own Accounts — the same checks as
   * a topic's writer (login, backend profile, AWB MCP).
   */
  private async chosenAgent(p: ReportPrincipal, raw: unknown): Promise<{ spec: RuntimeSpec; accountId: string }> {
    let spec: RuntimeSpec;
    try {
      spec = normalizeRuntimeSpec(raw, 'agent_runtime');
    } catch (e: any) {
      throw new ReportError(400, e?.message || 'invalid agent');
    }
    const host = isUuid(spec.manager_agent_id)
      ? await this.ds.getRepository(RuntimeHost).findOne({ where: { id: spec.manager_agent_id }, select: ['id', 'account_id', 'is_active'] })
      : null;
    if (!host?.is_active || !host.account_id || !p.accountIds.includes(host.account_id)) {
      throw new ReportError(400, 'choose an agent on one of your own Runtime Hosts', 'conversation_agent_not_yours');
    }
    return { spec: await this.reports.validateAgent(host.account_id, spec), accountId: host.account_id };
  }

  private reachable(spec: RuntimeSpec): void {
    if (!this.connectivity.isReachable(spec.manager_agent_id)) {
      throw new ReportError(409, "the answering agent's Runtime Host is offline — try again when it is connected", 'host_offline');
    }
    const noMcp = this.reports.mcpProblem(spec);
    if (noMcp) throw new ReportError(409, noMcp, 'agent_without_mcp');
  }

  /** The asker's conversation about a report: its messages, and who answers. */
  async get(p: ReportPrincipal, topicId: string, reportId: string) {
    const userId = this.requireUser(p);
    const { topic, report, access } = await this.reports.requireReadableReport(p, topicId, reportId);
    const conversation = await this.conversations.findOne({ where: { report_id: report.id, user_id: userId } });
    if (!conversation) {
      const agent = await this.defaultAgent(topic, access, userId);
      return {
        conversation: null,
        messages: [] as ConversationMessageView[],
        waiting_since: null,
        agent: agent ? { label: await this.agentLabel(agent.spec), cli: agent.spec.cli, model: agent.spec.model ?? null, source: agent.source } : null,
        needs_agent: !agent,
      };
    }
    const rows = await this.messages.find({
      where: { room_id: conversation.room_id, type: 'message' },
      order: { created_at: 'DESC' },
      take: MESSAGES_MAX,
    });
    const messages = rows.reverse().map((m) => this.messageView(m));
    const last = rows[0];
    const lastAt = last ? new Date(last.created_at).getTime() : 0;
    const waiting = last?.sender_type === 'user' && Date.now() - lastAt < WAITING_MS ? iso(last.created_at) : null;
    const view = this.conversationView(conversation);
    return { conversation: view, messages, waiting_since: waiting, agent: { ...view.agent, source: 'conversation' as const }, needs_agent: false };
  }

  /**
   * Ask a question. The first one opens the conversation: a room with the answering agent and the asker, and the
   * full context in front of the question. Reading a report is enough — editing it is not needed.
   */
  async send(p: ReportPrincipal, topicId: string, reportId: string, input: ConversationSendInput) {
    const userId = this.requireUser(p);
    const { topic, report, access } = await this.reports.requireReadableReport(p, topicId, reportId);
    if (report.status !== 'succeeded') throw new ReportError(409, 'this report is not finished — there is nothing to talk about yet', 'report_not_ready');
    const question = typeof input.text === 'string' ? input.text.trim() : '';
    if (!question) throw new ReportError(400, 'say or type a question');
    if (question.length > QUESTION_MAX) throw new ReportError(400, `the question is too long (at most ${QUESTION_MAX} characters)`);
    const reading = this.readingOf(input.reading);

    let conversation = await this.conversations.findOne({ where: { report_id: report.id, user_id: userId } });
    if (!conversation) {
      const agent = input.agent_runtime !== undefined && input.agent_runtime !== null
        ? await this.chosenAgent(p, input.agent_runtime)
        : await this.defaultAgent(topic, access, userId);
      if (!agent) {
        throw new ReportError(409, 'choose the agent that answers — it runs on your own Runtime Host', 'conversation_agent_required');
      }
      this.reachable(agent.spec);
      conversation = await this.open(topic.id, report, userId, agent.spec, agent.accountId);
    } else {
      const spec = parseRuntimeSpec(conversation.agent_runtime);
      if (!spec) throw new ReportError(409, 'this conversation has no agent any more — start a new one');
      this.reachable(spec);
    }

    const asked = await this.messages.count({ where: { room_id: conversation.room_id, sender_type: 'user', sender_id: userId, type: 'message' } });
    const context = asked === 0
      ? await this.fullContext(topic, report, reading)
      : buildFollowUpContext({ reportId: report.id, reportTitle: report.title, reading });
    const user = await this.ds.getRepository(User).findOne({ where: { id: userId }, select: ['id', 'name'] });
    // A server-built message: the context can pass the interactive length cap (the room is ours, not the caller's).
    const sent = await this.messaging.sendMessage(
      conversation.room_id, conversation.account_id, 'user', userId, user?.name || 'User', withContext(context, question),
      undefined, undefined, 'message', { bypassContentLimit: true },
    );
    await this.conversations.update({ id: conversation.id }, { updated_at: new Date() });
    return { conversation: this.conversationView(conversation), message: this.messageView(sent as ChatRoomMessage) };
  }

  /** Forget the asker's conversation about a report. The next question starts a new one (and may pick another agent). */
  async remove(p: ReportPrincipal, topicId: string, reportId: string) {
    const userId = this.requireUser(p);
    const { report } = await this.reports.requireReadableReport(p, topicId, reportId);
    const result = await this.conversations.delete({ report_id: report.id, user_id: userId });
    await flushSqljs(this.ds).catch(() => undefined);
    return { deleted: !!result.affected };
  }

  private readingOf(raw: unknown): ConversationReading | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const r = raw as Record<string, unknown>;
    const int = (v: unknown) => (Number.isInteger(v) && (v as number) > 0 && (v as number) < 100_000 ? (v as number) : null);
    const text = typeof r.text === 'string' ? r.text.replace(/\s+/g, ' ').trim().slice(0, READING_TEXT_MAX) : '';
    const unit = int(r.unit);
    if (!text && !unit) return null;
    return { unit, total: int(r.total), text };
  }

  private async fullContext(topic: { id: string; name: string; instructions: string; owner_user_id: string }, report: Report, reading: ConversationReading | null) {
    const previous = await this.ds.getRepository(Report).find({
      where: { topic_id: topic.id, status: 'succeeded', id: Not(report.id) },
      order: { finished_at: 'DESC' },
      take: PREVIOUS_EDITIONS,
      select: ['id', 'title', 'summary', 'finished_at'],
    });
    const owner = isUuid(topic.owner_user_id)
      ? await this.ds.getRepository(User).findOne({ where: { id: topic.owner_user_id }, select: ['id', 'name'] })
      : null;
    return buildConversationContext({
      topicId: topic.id,
      topicName: topic.name,
      instructions: topic.instructions,
      ownerName: owner?.name || '',
      report: { id: report.id, title: report.title, summary: report.summary, body: report.body, finished_at: report.finished_at },
      previous: previous.map((r) => ({ id: r.id, title: r.title, summary: r.summary, finished_at: r.finished_at })),
      reading,
    });
  }

  /** A new conversation: its room (the answering agent and the asker) and its row. */
  private async open(topicId: string, report: Report, userId: string, spec: RuntimeSpec, accountId: string): Promise<ReportConversation> {
    const agentId = runtimeIdentityKey(spec);
    const room = await this.ds.getRepository(ChatRoom).save(this.ds.getRepository(ChatRoom).create({
      account_id: accountId,
      type: 'group',
      // System-managed: kept out of the chat list; an action room, so the agent answers instead of filing tickets.
      run_kind: 'report_chat',
      name: `Report Q&A: ${report.title || 'report'}`.slice(0, 200),
      last_message_at: null,
    }));
    const joinedAt = new Date();
    const participants = this.ds.getRepository(ChatRoomParticipant);
    await participants.save([
      participants.create({ room_id: room.id, participant_type: 'agent', participant_id: agentId, runtime_spec: { ...spec }, last_read_at: joinedAt, left_at: null }),
      participants.create({ room_id: room.id, participant_type: 'user', participant_id: userId, last_read_at: joinedAt, left_at: null }),
    ]);
    try {
      const saved = await this.conversations.save(this.conversations.create({
        topic_id: topicId,
        report_id: report.id,
        user_id: userId,
        account_id: accountId,
        room_id: room.id,
        agent_label: await this.agentLabel(spec),
        agent_runtime: { ...spec },
        agent_id: agentId,
      }));
      await flushSqljs(this.ds).catch(() => undefined);
      return saved;
    } catch (e) {
      // Two first questions at once: the other one won — use its conversation and drop this room.
      const existing = await this.conversations.findOne({ where: { report_id: report.id, user_id: userId } });
      if (!existing) throw e;
      await participants.delete({ room_id: room.id }).catch(() => undefined);
      await this.ds.getRepository(ChatRoom).delete({ id: room.id }).catch(() => undefined);
      this.logService.info('Reports', 'concurrent conversation start resolved', { report_id: report.id });
      return existing;
    }
  }

}
