// The Tickets page shows one project at a time (docs/app-modes.md "프로젝트별 보기").
// `project_id: 'none'` is the "프로젝트 없음" scope: tickets that name no project.
import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataSource } from 'typeorm';
import { RuntimeHost } from '../dist/entities/RuntimeHost.js';
import { Account } from '../dist/entities/Account.js';
import { Project } from '../dist/entities/Project.js';
import { Ticket } from '../dist/entities/Ticket.js';
import { Comment } from '../dist/entities/Comment.js';
import { TicketPrerequisite } from '../dist/entities/TicketPrerequisite.js';
import { TicketDuplicateDecision } from '../dist/entities/TicketDuplicateDecision.js';
import { TicketService } from '../dist/modules/tickets/ticket.service.js';
import { ProjectsService } from '../dist/modules/projects/projects.service.js';
import { TicketDuplicateService } from '../dist/modules/tickets/ticket-duplicate.service.js';

test('ticket list narrows to one project, to tickets without a project, or shows all', async () => {
  const ds = new DataSource({
    type: 'sqljs', synchronize: true, logging: false,
    entities: [RuntimeHost, Account, Project, Ticket, Comment, TicketPrerequisite, TicketDuplicateDecision],
  });
  await ds.initialize();
  try {
    await ds.getRepository(Account).save({ id: 'acct', name: 'acct' });
    const awb = await ds.getRepository(Project).save({ account_id: 'acct', name: 'AWB' });
    const game = await ds.getRepository(Project).save({ account_id: 'acct', name: 'Game' });
    const tickets = ds.getRepository(Ticket);
    await tickets.save([
      tickets.create({ account_id: 'acct', title: 'AWB bug', project_id: awb.id, position: 1 }),
      tickets.create({ account_id: 'acct', title: 'Game bug', project_id: game.id, position: 2 }),
      tickets.create({ account_id: 'acct', title: 'Loose note', project_id: null, position: 3 }),
    ]);
    const service = new TicketService(ds, {}, new ProjectsService(ds), {}, new TicketDuplicateService(ds));
    const titles = async (filter) => (await service.list('acct', filter)).tickets.map((t) => t.title);

    assert.deepEqual(await titles({}), ['AWB bug', 'Game bug', 'Loose note']);
    assert.deepEqual(await titles({ project_id: awb.id }), ['AWB bug']);
    assert.deepEqual(await titles({ project_id: 'none' }), ['Loose note']);
  } finally {
    await ds.destroy();
  }
});
