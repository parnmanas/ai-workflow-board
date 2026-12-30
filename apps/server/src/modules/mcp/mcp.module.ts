import { EventSubscriptionsService } from '../event-subscriptions/event-subscriptions.service';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ApiKey } from '../../entities/ApiKey';
import { SkillsModule } from '../skills/skills.module';
import { MemoryModule } from '../memory/memory.module';
import { McpController } from './mcp.controller';
import { AgentsModule } from '../agents/agents.module';
import { McpServicesModule } from './mcp-services.module';
import { ChatRoomsModule } from '../chat-rooms/chat-rooms.module';
import { ActionsModule } from '../actions/actions.module';
import { QaScenarioModule } from '../qa/qa-scenario.module';
import { BuildsModule } from '../builds/build-artifact.module';
import { DeploymentsModule } from '../deployments/deployment.module';
import { SecurityProfileModule } from '../security/security-profile.module';
import { AutomationScheduleModule } from '../automation-schedule/automation-schedule.module';
import { WorkflowFunctionsModule } from '../workflow-functions/workflow-functions.module';
import { ArtifactRefsModule } from '../artifact-refs/artifact-refs.module';
import { OutreachModule } from '../outreach/outreach.module';
import { OrchestrationModule } from '../orchestration/orchestration.module';
import { AgentManagerModule } from '../agent-manager/agent-manager.module';
import { OntologyModule } from '../ontology/ontology.module';
import { VoiceModule } from '../voice/voice.module';
import { AgentSessionsModule } from '../agent-sessions/agent-sessions.module';
import { BusinessModule } from '../business/business.module';
import { MarketingModule } from '../marketing/marketing.module';
import { ReportsModule } from '../reports/reports.module';
import { AutoRunsModule } from '../auto-runs/auto-runs.module';
import { SessionOpenService } from '../agent-sessions/session-open.service';
import { SessionMessagesService } from '../agent-sessions/session-messages.service';
import { SessionDirectoryService } from '../agent-sessions/session-directory.service';

import { McpOAuthModule } from '../mcp-oauth/mcp-oauth.module';

@Module({
  imports: [
    McpOAuthModule,
    TypeOrmModule.forFeature([ApiKey]),
    AgentsModule,
    McpServicesModule,
    SkillsModule,
    MemoryModule,
    ChatRoomsModule,
    ActionsModule,
    // Provides QaService + QaRunService for the qa-tools MCP tools.
    QaScenarioModule,
    // Provides BuildArtifactService for the build-tools MCP tools (ticket 80d52250).
    BuildsModule,
    // Provides DeploymentService for the report_deployment MCP tool (ticket 8ce72b18).
    DeploymentsModule,
    // Provides SecurityProfileService + SecurityRunService for the security-tools MCP tools.
    SecurityProfileModule,
    // Provides AutomationScheduleService for the automation-schedule MCP tools (ticket 769eb260).
    AutomationScheduleModule,
    WorkflowFunctionsModule,
    ArtifactRefsModule,
    // Provides ClassificationBridgeService for the outreach-tools MCP tool
    // (ticket 20fa0197) — record_outreach_classification must resolve
    // against the SAME singleton instance AgentDispatchClassifier awaits on.
    OutreachModule,
    // Provides the orchestration runner / mission / team services for the
    // orchestration-tools MCP tools (팀 기반 자율 업무 오케스트레이션).
    OrchestrationModule,
    // Provides AgentManagerCommandService for the keep_chat_session_alive
    // MCP tool (ticket 6ff827cb) — routes an extend/release grant to the
    // calling agent's own live manager instance over agent_manager_command.
    AgentManagerModule,
    // Provides OntologyLifecycleService + OntologyQueryService for the
    // ontology-tools MCP tools (ticket d35b7b7d, DESIGN.md 축 6).
    OntologyModule,
    // Provides OperatorDecisionService for the operator-tools MCP tools — an operator
    // session passes the user's spoken answer to a waiting permission request/question.
    VoiceModule,
    // AgentSessionsService — operator 세션의 MCP 연결을 알아본다(새 세션의 참조값 → 세션 id).
    AgentSessionsModule,
    // MarketingAgentService — marketing-tools.ts(docs/marketing.md).
    MarketingModule,
    BusinessModule,
    // ReportService — report-tools.ts(docs/reports.md).
    ReportsModule,
    // AutoRunsService — auto-run-tools.ts 와 save_project 의 자동 실행 옵션(docs/auto-runs.md).
    AutoRunsModule,
  ],
  controllers: [McpController],
  providers: [EventSubscriptionsService, SessionMessagesService, SessionOpenService, SessionDirectoryService],
})
export class McpModule {}
