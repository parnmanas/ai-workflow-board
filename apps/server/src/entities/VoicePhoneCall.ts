import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export type PhoneProvider = 'openai' | 'gemini' | 'elevenlabs';
export type PhoneStatus =
  | 'dispatching'
  | 'dialing'
  | 'connected'
  | 'canceling'
  | 'analyzing'
  | 'ended'
  | 'no_answer'
  | 'failed'
  | 'canceled'
  | 'unknown';
export type PhoneOutcome = 'confirmed' | 'alternative' | 'declined' | 'unconfirmed';

@Entity('voice_phone_calls')
@Index('uq_voice_phone_request', ['account_id', 'user_id', 'request_id'], { unique: true })
@Index('idx_voice_phone_provider_ref', ['provider', 'provider_ref'], { unique: true })
@Index('idx_voice_phone_account_date', ['account_id', 'created_at'])
export class VoicePhoneCall {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'varchar' }) account_id: string;
  @Column({ type: 'varchar' }) user_id: string;
  @Column({ type: 'varchar' }) request_id: string;
  @Column({ type: 'varchar' }) provider: PhoneProvider;
  @Column({ type: 'varchar', nullable: true }) provider_ref: string | null;
  @Column({ type: 'text', default: '[]' }) result_receipts: string;
  @Column({ type: 'varchar' }) destination: string;
  @Column({ type: 'text' }) objective: string;
  @Column({ type: 'text', default: '' }) conditions: string;
  @Column({ type: 'varchar', default: 'dispatching' }) status: PhoneStatus;
  @Column({ type: 'varchar', default: 'unconfirmed' }) outcome: PhoneOutcome;
  @Column({ type: 'text', default: '' }) summary: string;
  @Column({ type: 'varchar', default: '' }) error: string;
  @CreateDateColumn() created_at: Date;
  @UpdateDateColumn() updated_at: Date;
}
