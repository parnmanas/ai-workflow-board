import { Module } from '@nestjs/common';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { AgentSessionsModule } from '../agent-sessions/agent-sessions.module';
import { VoiceModule } from '../voice/voice.module';
import { AutoRunObserverService } from './auto-run-observer.service';
import { AutoRunReportsService } from './auto-run-reports.service';
import { AutoRunRunnerService } from './auto-run-runner.service';
import { AutoRunSchedulerService } from './auto-run-scheduler.service';
import { AutoRunsController } from './auto-runs.controller';
import { AutoRunsService } from './auto-runs.service';

/** 자동 개선 · 자동 QA(docs/auto-runs.md) — 켜진 프로젝트를 지정된 에이전트가 차례로 돌며 개선하고 점검한다. */
@Module({
  // 세션은 화면과 같은 길(AgentSessionsService)로 열고, 보고는 작업 보고의 길(VoiceModule)로 보낸다.
  imports: [AgentSessionsModule, VoiceModule],
  controllers: [AutoRunsController],
  providers: [AutoRunObserverService, AutoRunRunnerService, AutoRunSchedulerService, AutoRunReportsService, AutoRunsService, AuthGuard, PermissionGuard],
  // AutoRunsService — MCP 의 자동 실행 도구와 save_project 가 쓴다.
  exports: [AutoRunsService],
})
export class AutoRunsModule {}
