import { MigrationInterface, QueryRunner } from 'typeorm';
import { PersonalVaultLoginHost } from '../../entities/PersonalVaultLoginHost';
import { bindParams } from '../action-cron-timezone';

/**
 * A personal vault login used to name a single Runtime Host in
 * `personal_vault_logins.agent_host_id`. Copy each such grant into
 * `personal_vault_login_hosts`, then clear the legacy column so an older
 * build cannot resurrect a grant the owner later revokes.
 *
 * Idempotent: an existing (login, host) row is never duplicated, and a replay
 * finds no non-null legacy values. Raw SQL stays in the subset shared by
 * sql.js, PostgreSQL and MySQL (lowercase identifiers, no casts).
 */
export class PersonalVaultLoginHosts1760000000096 implements MigrationInterface {
  name = 'PersonalVaultLoginHosts1760000000096';

  async up(runner: QueryRunner): Promise<void> {
    if (!await runner.hasTable('personal_vault_logins') || !await runner.hasColumn('personal_vault_logins', 'agent_host_id')) return;
    const legacy: { id: string; account_id: string; agent_host_id: string }[] = await runner.query(
      'SELECT id, account_id, agent_host_id FROM personal_vault_logins WHERE agent_host_id IS NOT NULL');
    const grants = runner.manager.getRepository(PersonalVaultLoginHost);
    for (const row of legacy) {
      const login_id = String(row.id), host_id = String(row.agent_host_id);
      if (host_id && !await grants.existsBy({ login_id, host_id })) {
        await grants.insert({ login_id, account_id: String(row.account_id), host_id });
      }
      // Clear only the value that was copied, never a grant written after the read.
      await bindParams(runner, 'UPDATE personal_vault_logins SET agent_host_id = NULL WHERE id = ? AND agent_host_id = ?', [row.id, row.agent_host_id]);
    }
  }

  async down(): Promise<void> {
    throw new Error('Restore the database backup to return to single-host vault grants.');
  }
}
