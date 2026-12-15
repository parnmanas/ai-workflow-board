import { SessionCleanupService } from './session-cleanup.service';
import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { RuntimeHost } from '../../entities/RuntimeHost';
import { AgentSessionCliSetting } from '../../entities/AgentSessionCliSetting';
import { ClaudeBackendProfile } from '../../entities/ClaudeBackendProfile';
import { Credential } from '../../entities/Credential';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { AgentAuthGuard } from '../../common/guards/agent-auth.guard';
import { AgentSessionsController } from './agent-sessions.controller';
import { AgentSessionsAgentController } from './agent-sessions-agent.controller';
import { AgentSessionsService } from './agent-sessions.service';
import { ProjectCheckService } from './project-check.service';
import { AgentManagerModule } from '../agent-manager/agent-manager.module';
import { SessionWebAppsService } from './session-web-apps.service';
import { ReportMediaController } from './report-media.controller';
import { WebAppFrameController } from './web-app-frame.controller';
import { WebPreviewService } from './web-preview.service';

/**
 * Agent Session(CLI 직접 세션) — 세션 목록과
 * 기록은 Runtime Host 장비의 CLI 홈에 있고(reverse RPC 로 읽음), 라이브 상태는 메모리, 정책과 고정은 SessionRetention에 둔다.
 * InstanceRegistryService 는 @Global 모듈이 제공한다. docs/agent-sessions.md 참조.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([RuntimeHost, AgentSessionCliSetting, Credential, ClaudeBackendProfile]),
    // 모델 목록의 단일 출처(HostModelsService)를 **공유**하기 위해서다 — providers 에
    // 넣으면 이 모듈만의 인스턴스가 생겨 세션이 관측한 모델이 다른 화면에 전달되지 않는다.
    forwardRef(() => AgentManagerModule),
  ],
  controllers: [AgentSessionsController, AgentSessionsAgentController, WebAppFrameController, ReportMediaController],
  providers: [SessionCleanupService, AgentSessionsService, ProjectCheckService, WebPreviewService, SessionWebAppsService, AuthGuard, PermissionGuard, AgentAuthGuard],
  // ProjectCheckService — MCP 의 check_host_projects 와 operator 의 정기 project check 가 쓴다(docs/project-check.md).
  exports: [SessionCleanupService, AgentSessionsService, ProjectCheckService],
})
export class AgentSessionsModule {}
