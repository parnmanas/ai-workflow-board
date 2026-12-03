import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

@Entity('personal_vault_logins')
@Index(['account_id', 'user_id', 'source_id'], { unique: true })
@Index(['account_id', 'agent_host_id'])
export class PersonalVaultLogin {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('varchar') account_id: string;
  @Column('varchar') user_id: string;
  // The client-generated ID also identifies a login in a legacy browser backup.
  @Column('varchar') source_id: string;
  @Column('varchar') revision: string;
  @Column({ type: 'varchar', nullable: true }) agent_host_id: string | null;
  @Column('text') encrypted_data: string;
}
