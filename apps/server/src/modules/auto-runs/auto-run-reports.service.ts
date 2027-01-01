import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, In, IsNull, Not } from 'typeorm';
import { AutoRun } from '../../entities/AutoRun';
import { AutoRunSetting } from '../../entities/AutoRunSetting';
import { Project } from '../../entities/Project';
import { RuntimeHost } from '../../entities/RuntimeHost';
import { autoRunKind } from '../../common/auto-run-options';
import { cliDescriptor } from '../../common/cli-catalog';
import { flushSqljs } from '../../db';
import { InstanceQuiesceService } from '../../services/instance-quiesce.service';
import { LogService } from '../../services/log.service';
import { AgentSessionError } from '../agent-sessions/agent-sessions.service';
import { sessionAccountOwner } from '../agent-sessions/session-caller';
import { nextReportRun } from '../reports/report-schedule';
import { announcementLanguage, type AnnouncementLanguage } from '../voice/announcement-text';
import { readOperators, type OperatorEntry } from '../voice/operator-config';
import type { ReportedSession, SessionReport } from '../voice/operator-report';
import { OperatorReportService } from '../voice/operator-report.service';
import { loadVoiceConfig } from '../voice/voice-config';
import { AutoRunObserverService } from './auto-run-observer.service';
import { autoSettings, updateAutoSettings } from './auto-run-settings';
import { digestDetail, digestHeadline, noticeHeadline, runBlock, type BlockedProject } from './auto-run-text';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const SWEEP_MS = MINUTE;
/** 서버가 다시 뜬 뒤 호스트들이 붙을 때까지 — 그 전에 보내면 operator 에게 닿지 못한다. */
const BOOT_WAIT_MS = 3 * MINUTE;
/** 하루 보고 하나에 싣는 실행 수 — 넘치면 다음 보고로 넘어간다. */
const DIGEST_RUNS = 30;
/** 이만큼 이어진 것만 "막혀 있다" 고 알린다 — 잠깐 쓰는 중인 폴더까지 알리지 않는다. */
const BLOCKED_FOR_MS = 24 * HOUR;
/** 기다려도 풀리지 않아 사람이 손을 대야 하는 까닭. */
const NEEDS_PERSON: ReadonlySet<string> = new Set(['chosen_gone', 'chosen_off', 'base_branch', 'no_folder', 'agent_unusable', 'repo_state', 'dirty', 'unpushed_elsewhere', 'low_disk', 'remote_unreadable']);

/** 보고하는 일 — 테스트가 가짜를 끼운다. */
export type AutoRunReporter = Pick<OperatorReportService, 'submitOrAnnounce'>;
type Recipient = Pick<SessionReport, 'operator_id' | 'user_id' | 'session'>;

/**
 * 자동 실행의 보고(docs/auto-runs.md "알림"). 밤에도 도는 일이라 실행이 끝날 때마다 알리지 않는다. 사용자가 정해야 하는 것과
 * 되풀이되는 실패만 바로, 나머지는 하루 한 번 묶어 작업 보고와 같은 길로 operator 에게 보낸다.
 *
 * 보고 줄은 메모리에만 있으므로, 보고가 그 줄을 떠날 때(`onHandedOver`)까지 행의 표시를 남겨 둔다 — 그 사이 서버가 다시 뜨면 새
 * 프로세스가 다시 보낸다.
 */
@Injectable()
export class AutoRunReportsService implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  private sweeping = false;
  private readonly startedAt = Date.now();
  /** 이 프로세스가 이미 줄에 세운 알림과 하루 보고. */
  readonly #queued = new Set<string>();
  /** 줄을 떠난 보고를 행에 적는 일 — 점검은 이것이 끝난 뒤에 본다. */
  #marking: Promise<void> = Promise.resolve();
  reporter: AutoRunReporter;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly observer: AutoRunObserverService,
    private readonly reports: OperatorReportService,
    private readonly quiesce: InstanceQuiesceService,
    private readonly logService: LogService,
  ) {
    this.reporter = reports;
  }

  private get runs() {
    return this.dataSource.getRepository(AutoRun);
  }

  onModuleInit(): void {
    this.reports.onHandedOver((reports) => {
      this.#marking = this.#marking.then(() => this.handedOver(reports)).catch((error) => this.warn(error));
    });
    this.timer = setInterval(() => {
      if (Date.now() - this.startedAt >= BOOT_WAIT_MS) void this.sweep().catch((error) => this.warn(error));
    }, SWEEP_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private warn(error: any): void {
    this.logService.warn('AutoRun', `report failed: ${error?.message ?? error}`);
  }

  async sweep(now = Date.now()): Promise<void> {
    if (this.sweeping || await this.quiesce.isQuiesced()) return;
    this.sweeping = true;
    try {
      await this.#marking;
      await this.notices(now);
      for (const accountId of await this.accountsWithDigests()) {
        await this.digest(accountId, now).catch((error) => this.logService.warn('AutoRun', `daily report of account ${accountId.slice(0, 8)} failed: ${error?.message ?? error}`));
      }
    } finally {
      this.sweeping = false;
    }
  }

  // ─── 바로 알릴 것 ─────────────────────────────────────────────────────

  private async notices(now: number): Promise<void> {
    const due = await this.runs.find({ where: { notice_due: true }, order: { updated_at: 'ASC' } });
    for (const run of due) {
      if (this.#queued.has(run.id)) continue;
      const lang = await this.language();
      await this.send(run.id, await this.recipient(run.account_id, run), {
        headline: noticeHeadline(run, lang), detail: runBlock(run, lang), auto_runs: { notice: run.id }, at: now,
      });
    }
  }

  // ─── 하루 보고 ────────────────────────────────────────────────────────

  private async accountsWithDigests(): Promise<string[]> {
    const [enabled, unreported] = await Promise.all([
      this.dataSource.getRepository(Project).createQueryBuilder('p').select('DISTINCT p.account_id', 'account_id')
        .where('p.auto_improve = :on OR p.auto_qa = :on', { on: true }).getRawMany<{ account_id: string }>(),
      this.runs.createQueryBuilder('r').select('DISTINCT r.account_id', 'account_id')
        .where('r.finished_at IS NOT NULL AND r.digest_at IS NULL').getRawMany<{ account_id: string }>(),
    ]);
    return [...new Set([...enabled, ...unreported].map((row) => row.account_id))];
  }

  private async digest(accountId: string, now: number): Promise<void> {
    if (this.#queued.has(accountId)) return;
    const settings = await autoSettings(this.dataSource, accountId);
    // 처음 보는 계정은 지금부터 센다 — 새벽에 처음 켠 사람에게 곧바로 보고가 가지 않게.
    if (!settings.last_digest_at) return updateAutoSettings(this.dataSource, accountId, { last_digest_at: new Date(now) });
    const next = nextReportRun({ cron: `0 ${settings.digest_hour} * * *`, timezone: settings.digest_timezone }, new Date(settings.last_digest_at));
    if (!next || next.getTime() > now) return;

    // 바로 알리는 것은 그 알림이 전한다.
    const runs = await this.runs.find({
      where: { account_id: accountId, finished_at: Not(IsNull()), digest_at: IsNull(), notice_due: false }, order: { finished_at: 'ASC' }, take: DIGEST_RUNS,
    });
    const blocked = await this.blocked(accountId, now);
    const seen = blocked.map((item) => `${item.project_id}:${item.skip.code}`).sort().join('\n');
    if (!runs.length && (!blocked.length || seen === settings.digest_blocked)) {
      return updateAutoSettings(this.dataSource, accountId, { last_digest_at: new Date(now), digest_blocked: seen });
    }
    const lang = await this.language();
    await this.send(accountId, await this.recipient(accountId, [...runs].reverse().find((run) => run.session_id)), {
      headline: digestHeadline(runs, blocked, lang), detail: digestDetail(runs, blocked, lang, settings.digest_timezone),
      auto_runs: { digest: accountId, runs: runs.map((run) => run.id), blocked: seen }, at: now,
    });
  }

  /** 켜져 있는데 사람이 손대기 전에는 시작하지 못하는 프로젝트. */
  private async blocked(accountId: string, now: number): Promise<Array<BlockedProject & { project_id: string }>> {
    const facts = await this.observer.facts(accountId, now);
    if (facts.settings.paused) return [];
    const blocked: Array<BlockedProject & { project_id: string }> = [];
    for (const project of facts.projects) {
      if (!autoRunKind(project)) continue;
      const skip = this.observer.shownSkip(facts, project, now);
      if (!skip || !NEEDS_PERSON.has(skip.code) || (skip.since && now - Date.parse(skip.since) < BLOCKED_FOR_MS)) continue;
      blocked.push({ project_id: project.id, name: project.name, skip });
    }
    return blocked;
  }

  // ─── 보내기 ───────────────────────────────────────────────────────────

  private async send(key: string, to: Recipient | null, content: Pick<SessionReport, 'headline' | 'auto_runs' | 'at'> & { detail: string }): Promise<void> {
    const report: SessionReport = { kind: 'auto_runs', duration_ms: null, ...content, ...to! };
    // 받을 사람도 알림을 눌러 갈 곳도 없다 — 화면에는 그대로 남아 있으니 보낸 것으로 친다.
    if (!to) return this.handedOver([report]);
    this.#queued.add(key);
    try {
      await this.reporter.submitOrAnnounce(report);
    } catch (error) {
      this.#queued.delete(key);
      throw error;
    }
  }

  /** 누구에게 — 프로젝트 점검 전담 operator 가 있으면 그에게, 없으면 작업 보고의 평소 순서로(그 실행의 호스트를 먼저). */
  private async recipient(accountId: string, run: AutoRun | undefined): Promise<Recipient | null> {
    let owner: string;
    try {
      owner = (await sessionAccountOwner(this.dataSource, accountId)).id;
    } catch (error) {
      if (error instanceof AgentSessionError && error.status === 403) return null;
      throw error;
    }
    const operators = (await readOperators(this.dataSource)).filter((item) => item.account_id === accountId);
    const checker = operators.find((item) => item.project_checker);
    const operator = checker ?? (run?.session_id ? undefined : operators[0]);
    const session = operator ? await this.operatorSession(operator) : run?.session_id ? runSession(run) : null;
    return session && { ...(operator ? { operator_id: operator.id } : {}), user_id: owner, session };
  }

  private async operatorSession(operator: OperatorEntry): Promise<ReportedSession> {
    const host = await this.dataSource.getRepository(RuntimeHost).findOneBy({ id: operator.manager_id });
    return {
      manager_id: operator.manager_id, manager_name: host?.name || operator.manager_id.slice(0, 8), cli: operator.cli,
      cli_label: cliDescriptor(operator.cli)?.label || operator.cli, session_id: operator.session_id, title: operator.title || operator.name, cwd: operator.cwd,
    };
  }

  /** 보고가 줄을 떠났다(operator 에게 갔거나 직접 알렸다) — 이제 표시를 지운다. */
  private async handedOver(reports: readonly SessionReport[]): Promise<void> {
    for (const { auto_runs: sent, at } of reports) {
      if (!sent) continue;
      if ('notice' in sent) {
        await this.runs.update({ id: sent.notice, finished_at: Not(IsNull()) }, { digest_at: new Date(at) });
        await this.runs.update({ id: sent.notice }, { notice_due: false });
        await flushSqljs(this.dataSource, true);
        this.#queued.delete(sent.notice);
      } else {
        if (sent.runs.length) await this.runs.update({ id: In(sent.runs) }, { digest_at: new Date(at) });
        await updateAutoSettings(this.dataSource, sent.digest, { last_digest_at: new Date(at), digest_blocked: sent.blocked });
        this.#queued.delete(sent.digest);
      }
    }
  }

  private async language(): Promise<AnnouncementLanguage> {
    return announcementLanguage((await loadVoiceConfig(this.dataSource)).stt.languages);
  }
}

function runSession(run: AutoRun): ReportedSession {
  return {
    manager_id: run.manager_id, manager_name: run.host_name, cli: run.cli, cli_label: cliDescriptor(run.cli)?.label || run.cli,
    session_id: run.session_id!, title: run.project_name, cwd: run.cwd,
  };
}
