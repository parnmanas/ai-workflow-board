import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/**
 * ReportConversation — one person's spoken Q&A about one report (docs/reports.md "리포터 대화").
 *
 * The messages themselves are rows of a system-managed chat room (`ChatRoom.run_kind = 'report_chat'`): the
 * question goes to the agent through the chat dispatch, and the agent answers in the room. This row ties that
 * room to the report and to the person asking.
 *
 * A conversation is the asker's own: only they read it, and only while they may still read the topic. The agent
 * is theirs too — the topic's writer for its owner, an agent on their own Runtime Host for someone the topic is
 * shared with (a shared reader must not drive the owner's agent). `account_id` is that agent's Account, which
 * also owns the room.
 */
@Entity('report_conversations')
@Index(['report_id', 'user_id'], { unique: true })
@Index(['topic_id', 'user_id', 'updated_at'])
export class ReportConversation {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar' })
  topic_id: string;

  @Column({ type: 'varchar' })
  report_id: string;

  /** The person asking. */
  @Column({ type: 'varchar' })
  user_id: string;

  /** Account of the answering agent; the room belongs to it. */
  @Column({ type: 'varchar' })
  account_id: string;

  @Column({ type: 'varchar' })
  room_id: string;

  @Column({ type: 'varchar', default: '' })
  agent_label: string;

  @Column({ type: 'simple-json', nullable: true, default: null })
  agent_runtime: Record<string, any> | null;

  /** Runtime identity key of the answering agent (its room participant id). */
  @Column({ type: 'varchar', default: '' })
  agent_id: string;

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;
}
