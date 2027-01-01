import { MigrationInterface, QueryRunner } from 'typeorm';
import { bindParams } from '../action-cron-timezone';

interface Row { id: string; name: string; host_id: string; cli: string; model: string | null; effort: string | null }

/**
 * Auto-run agents used to copy an Agent template; now they can follow one
 * (`auto_agents.template_id`, docs/auto-runs.md). Link an existing agent only
 * when there is no doubt: exactly one template has its host, CLI, model and
 * effort, and no other agent has the same four. Its name becomes that of the
 * template. Every other agent stays as it was set by hand.
 *
 * Idempotent: an agent that follows a template counts as one of the agents with
 * its values, so a replay never gives its template to a second one. Raw SQL
 * stays in the subset shared by sql.js and PostgreSQL.
 */
export class AutoAgentTemplates1760000000097 implements MigrationInterface {
  name = 'AutoAgentTemplates1760000000097';

  async up(runner: QueryRunner): Promise<void> {
    if (!await runner.hasTable('agent_templates') || !await runner.hasTable('auto_agents') || !await runner.hasColumn('auto_agents', 'template_id')) return;
    const templates: Row[] = await runner.query('SELECT id, name, host_id, cli, model, effort FROM agent_templates');
    const agents: Array<Row & { template_id: string | null }> = await runner.query('SELECT id, name, host_id, cli, model, effort, template_id FROM auto_agents');
    const key = (row: Row) => JSON.stringify([String(row.host_id), row.cli, row.model ?? '', row.effort ?? '']);
    for (const agent of agents.filter((row) => !row.template_id)) {
      const same = templates.filter((template) => key(template) === key(agent));
      if (same.length !== 1 || agents.filter((other) => key(other) === key(agent)).length !== 1) continue;
      await bindParams(runner, 'UPDATE auto_agents SET template_id = ?, name = ? WHERE id = ? AND template_id IS NULL', [String(same[0].id), same[0].name, agent.id]);
    }
  }

  async down(): Promise<void> {
    // An agent keeps its own copy of every value, so an older build runs on as before; it only ignores the link.
  }
}
