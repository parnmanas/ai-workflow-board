import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

// One row per Runtime Host that may receive a personal vault login. The owner
// chooses the set; editing the login deletes every row for it.
@Entity('personal_vault_login_hosts')
@Index(['login_id', 'host_id'], { unique: true })
@Index(['account_id', 'host_id'])
export class PersonalVaultLoginHost {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('varchar') login_id: string;
  @Column('varchar') account_id: string;
  @Column('varchar') host_id: string;
}
