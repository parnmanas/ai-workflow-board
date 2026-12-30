import { DataSource, In, MoreThan, Not } from 'typeorm';
import type { AutoSkipReason } from '../../entities/AutoProjectState';
import { Action } from '../../entities/Action';
import { ActionRun } from '../../entities/ActionRun';
import { OrchestrationMission } from '../../entities/OrchestrationMission';
import { OrchestrationStep } from '../../entities/OrchestrationStep';
import { QaRun } from '../../entities/QaRun';
import { QaScenario } from '../../entities/QaScenario';
import { SecurityProfile } from '../../entities/SecurityProfile';
import { SecurityRun } from '../../entities/SecurityRun';
import { Ticket } from '../../entities/Ticket';
import { buildRepoProjectId } from '../../common/build-artifact-options';
import type { TicketStatus } from '../../common/ticket-status';
import { IN_FLIGHT_STEP_STATUSES, TERMINAL_MISSION_STATUSES } from '../orchestration/orchestration.constants';
import { readMissionProjects } from '../orchestration/orchestration-project';
import { remoteKey } from './auto-run-rules';

/** 완료를 알릴 수 없던 옛 액션 실행은 영영 `running` 으로 남는다 — 하루가 지난 것은 도는 것으로 세지 않는다. */
const ACTION_RUN_MAX_MS = 24 * 60 * 60_000;
const WORKING_TICKET: TicketStatus = 'in_progress';

interface ActivityProject {
  id: string;
  repo_url: string;
}

/**
 * AWB 가 스스로 아는 진행 중인 일 — 티켓 · 미션 · QA · 보안 · 액션(docs/auto-runs.md). 답을 기다리며 서 있는 티켓과 미션도
 * 끝난 것이 아니므로 진행 중이다. 프로젝트마다 하나만 적는다(건너뛰는 까닭으로 쓴다).
 */
export async function workInProgress(
  dataSource: DataSource,
  accountId: string,
  projects: readonly ActivityProject[],
  now = Date.now(),
): Promise<Map<string, AutoSkipReason>> {
  const found = new Map<string, AutoSkipReason>();
  if (!projects.length) return found;
  const wanted = new Set(projects.map((project) => project.id));
  const byRemote = new Map(projects.filter((project) => project.repo_url).map((project) => [remoteKey(project.repo_url), project.id]));
  const note = (projectId: string | null | undefined, what: string, title: string, path: string) => {
    if (projectId && wanted.has(projectId) && !found.has(projectId)) found.set(projectId, { code: 'in_use', what, title: title.slice(0, 200), path });
  };
  /** 실행이 가리키는 저장소 — 프로젝트 id 이거나, 예전 설정이면 주소뿐이다. */
  const projectOf = (ref: unknown): string | null => {
    const id = buildRepoProjectId(ref as any);
    if (id) return id;
    const url = (ref as any)?.url;
    return typeof url === 'string' && url ? byRemote.get(remoteKey(url)) ?? null : null;
  };

  const tickets = await dataSource.getRepository(Ticket).find({
    where: { account_id: accountId, status: WORKING_TICKET, project_id: In([...wanted]) }, select: ['id', 'title', 'project_id'],
  });
  for (const ticket of tickets) note(ticket.project_id, 'ticket', ticket.title, `/tickets?ticket=${ticket.id}`);

  const missions = await dataSource.getRepository(OrchestrationMission).find({
    where: { account_id: accountId, status: Not(In([...TERMINAL_MISSION_STATUSES, 'draft'])) },
  });
  for (const mission of missions) {
    for (const ref of readMissionProjects(mission)) note(ref.project_id, 'mission', mission.title, `/missions/${mission.id}`);
  }
  if (missions.length) {
    const steps = await dataSource.getRepository(OrchestrationStep).find({
      where: { mission_id: In(missions.map((mission) => mission.id)), status: In([...IN_FLIGHT_STEP_STATUSES]) }, select: ['id', 'mission_id', 'project_id'],
    });
    const titles = new Map(missions.map((mission) => [mission.id, mission.title]));
    for (const step of steps) note(step.project_id, 'mission', titles.get(step.mission_id) ?? '', `/missions/${step.mission_id}`);
  }

  const qaRuns = await dataSource.getRepository(QaRun).find({ where: { account_id: accountId, status: In(['pending', 'running']) } });
  if (qaRuns.length) {
    const scenarios = new Map((await dataSource.getRepository(QaScenario).find({ where: { id: In([...new Set(qaRuns.map((run) => run.scenario_id))]) } }))
      .map((scenario) => [scenario.id, scenario]));
    for (const run of qaRuns) {
      const scenario = scenarios.get(run.scenario_id);
      const name = run.result_policy_snapshot?.name || scenario?.name || '';
      const ids = [run.result_policy_snapshot?.project_id, scenario?.project_id, projectOf(scenario?.repo_ref), ...(run.plan_snapshot?.roles ?? []).map((role) => role.project_id)];
      for (const id of ids) note(id, 'qa', name, '/qa');
    }
  }

  const securityRuns = await dataSource.getRepository(SecurityRun).find({
    where: { account_id: accountId, status: In(['pending', 'running']) }, select: ['id', 'profile_id'],
  });
  if (securityRuns.length) {
    const profiles = await dataSource.getRepository(SecurityProfile).find({ where: { id: In([...new Set(securityRuns.map((run) => run.profile_id))]) } });
    for (const profile of profiles) note(projectOf(profile.repo_ref), 'security', profile.name, '/security');
  }

  const actionRuns = await dataSource.getRepository(ActionRun).find({
    where: { account_id: accountId, status: 'running', completion_contract_injected: true, created_at: MoreThan(new Date(now - ACTION_RUN_MAX_MS)) },
    select: ['id', 'action_id'],
  });
  if (actionRuns.length) {
    const actions = await dataSource.getRepository(Action).find({ where: { id: In([...new Set(actionRuns.map((run) => run.action_id))]) } });
    for (const action of actions) note(projectOf(action.repo_ref), 'action', action.name, '/actions');
  }
  return found;
}
