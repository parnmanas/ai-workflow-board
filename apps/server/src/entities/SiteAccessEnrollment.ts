import { Column, Entity, PrimaryColumn } from 'typeorm';

/** Owner signing authority. Only the public key is ever sent to the server. */
@Entity('site_access_enrollments')
export class SiteAccessEnrollment {
  @PrimaryColumn('varchar') account_id: string;
  @Column('varchar') user_id: string;
  @Column('varchar') generation: string;
  @Column('text') public_key: string;
}
