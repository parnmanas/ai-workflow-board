import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { cliDescriptor } from '../../common/cli-catalog';
import { flushSqljs } from '../../db';
import { RuntimeHost } from '../../entities/RuntimeHost';
import { SystemSetting } from '../../entities/SystemSetting';
import { LogService } from '../../services/log.service';
import { AgentSessionError } from '../agent-sessions/agent-sessions.service';
import { ProjectCheckService } from '../agent-sessions/project-check.service';
import { sessionAccountOwner } from '../agent-sessions/session-caller';
import { announcementLanguage } from './announcement-text';
import { readOperators, type OperatorEntry } from './operator-config';
import {
  composeProjectCheckDetail,
  parseProjectCheckStamp,
  projectCheckDue,
  projectCheckFindings,
  projectCheckHeadline,
  type ProjectCheckStamp,
} from './operator-project-check';
import { OperatorReportService } from './operator-report.service';
import { loadVoiceConfig } from './voice-config';

export const PROJECT_CHECK_STAMP_PREFIX = 'operator.project-check.';
const SWEEP_MS = 60_000;

/** 모으는 일과 보고하는 일 — 테스트가 가짜를 끼운다. */
export type ProjectChecker = Pick<ProjectCheckService, 'check'>;
export type ProjectCheckReporter = Pick<OperatorReportService, 'submitOrAnnounce'>;

/**
 * 정기 프로젝트 점검(docs/project-check.md "operator 의 정기 점검"). 계정의 프로젝트 점검 전담 operator 가 정한
 * 주기마다 그 계정의 모든 호스트에서 끝나지 않은 git 상태를 모아, 작업 보고와 같은 길로 그 operator 에게 보낸다
 * (operator 가 요약하고 사용자는 알림음을 듣는다). 지금 세션이 작업 중인 저장소는 빼고, 남은 것이 없으면 보고하지 않는다.
 */
@Injectable()
export class OperatorProjectCheckService implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private sweeping = false;
  checker: ProjectChecker;
  reporter: ProjectCheckReporter;

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    checks: ProjectCheckService,
    reports: OperatorReportService,
    private readonly log: LogService,
  ) {
    this.checker = checks;
    this.reporter = reports;
  }

  onModuleInit(): void {
    this.timer = setInterval(() => {
      void this.sweep().catch((error) => this.log.warn('Voice', `Project check sweep failed: ${error.message}`));
    }, SWEEP_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  /** 점검 전담이 있는 계정마다, 때가 됐으면 한 번 점검한다. */
  async sweep(now = Date.now()): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const seen = new Set<string>();
      for (const operator of await readOperators(this.db)) {
        if (!operator.project_checker || !operator.account_id || seen.has(operator.account_id)) continue;
        seen.add(operator.account_id);
        try {
          await this.checkAccount(operator, now);
        } catch (error) {
          this.log.warn('Voice', `Project check for account ${operator.account_id} failed: ${error.message}`);
        }
      }
    } finally {
      this.sweeping = false;
    }
  }

  private async owner(accountId: string): Promise<string | null> {
    try {
      return (await sessionAccountOwner(this.db, accountId)).id;
    } catch (error) {
      if (error instanceof AgentSessionError && error.status === 403) return null;
      throw error;
    }
  }

  private async checkAccount(operator: OperatorEntry, now: number): Promise<void> {
    const accountId = operator.account_id;
    const key = `${PROJECT_CHECK_STAMP_PREFIX}${accountId}`;
    const row = await this.db.getRepository(SystemSetting).findOneBy({ key });
    const stamp = parseProjectCheckStamp(row?.value);
    if (!projectCheckDue(stamp, operator.project_check_interval_hours, now)) return;
    const owner = await this.owner(accountId);
    if (!owner) return;
    // 모으기 전에 시도를 적어 둔다 — 느린 점검이 도는 동안 다음 sweep 이, 또는 실패한 뒤 곧바로 다시 돌지 않게.
    const attempt: ProjectCheckStamp = { last_run_at: stamp?.last_run_at ?? 0, last_attempt_at: now, reported: stamp?.reported ?? {} };
    const claimed = JSON.stringify(attempt);
    if (!await this.claim(key, row?.value ?? '', claimed)) return;

    const check = await this.checker.check(accountId, owner, {});
    const findings = projectCheckFindings(check, stamp?.reported ?? {});
    if (!findings.checked_hosts) {
      // 호스트가 모두 꺼져 있었다 — 마친 것으로 세지 않고, 잠시 뒤에 다시 해 본다.
      this.log.info('Voice', `Project check for account ${accountId} reached no host (${check.hosts.length} known) — will retry`);
      return;
    }
    const done: ProjectCheckStamp = { last_run_at: now, last_attempt_at: now, reported: findings.fingerprints };
    await this.claim(key, claimed, JSON.stringify(done));
    this.log.info('Voice', `Project check for account ${accountId}: ${findings.repositories.length} repositories with unfinished work on ${findings.checked_hosts} host(s)`, {
      operator_id: operator.id, in_use: findings.in_use, unchecked: findings.unchecked.map((host) => `${host.host}:${host.status}`),
    });
    // 남은 것이 없으면 조용히 끝낸다 — 매일 "이상 없음" 을 알리면 알림이 소음이 된다.
    if (!findings.repositories.length) return;

    const lang = announcementLanguage((await loadVoiceConfig(this.db)).stt.languages);
    const host = await this.db.getRepository(RuntimeHost).findOneBy({ id: operator.manager_id });
    await this.reporter.submitOrAnnounce({
      kind: 'project_check',
      operator_id: operator.id,
      user_id: owner,
      // 알림을 누르면 가는 곳 — 보고를 받은 operator 의 대화.
      session: {
        manager_id: operator.manager_id,
        manager_name: host?.name || operator.manager_id.slice(0, 8),
        cli: operator.cli,
        cli_label: cliDescriptor(operator.cli)?.label || operator.cli,
        session_id: operator.session_id,
        title: operator.title || operator.name,
        cwd: operator.cwd,
      },
      headline: projectCheckHeadline(findings, lang),
      detail: composeProjectCheckDetail(findings, now, lang),
      duration_ms: null,
      at: now,
    });
  }

  /** `previous` 값일 때만 `value` 로 바꾼다 — 두 sweep 이 같은 점검을 두 번 시작하지 않는다. */
  private async claim(key: string, previous: string, value: string): Promise<boolean> {
    const claimed = await this.db.transaction(async (manager) => {
      const settings = manager.getRepository(SystemSetting);
      if (!previous) await settings.createQueryBuilder().insert().values({ key, value: '' }).orIgnore().execute();
      const result = await settings.update({ key, value: previous }, { value });
      return result.affected === 1;
    });
    if (claimed) await flushSqljs(this.db, true);
    return claimed;
  }
}
