import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

@Entity('personal_vault_logins')
@Index(['account_id', 'user_id', 'source_id'], { unique: true })
export class PersonalVaultLogin {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('varchar') account_id: string;
  @Column('varchar') user_id: string;
  // The client-generated ID also identifies a login in a legacy browser backup.
  @Column('varchar') source_id: string;
  @Column('varchar') revision: string;
  // Legacy single-host grant. Host grants now live in PersonalVaultLoginHost;
  // migration 1760000000096 copies this value there and clears it. The column
  // stays declared so synchronize does not drop it before that migration runs.
  @Column({ type: 'varchar', nullable: true }) agent_host_id: string | null;
  @Column('text') encrypted_data: string;
  // Only for a Runtime Host's sudo password: what sudo there last said about it
  // (ok | bad_password | not_permitted | no_sudo) and when. An edit clears both.
  @Column({ type: 'varchar', nullable: true }) sudo_state: string | null;
  @Column({ type: Date, nullable: true, default: null }) sudo_checked_at: Date | null;
}
