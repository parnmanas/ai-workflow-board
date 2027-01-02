import { Module } from '@nestjs/common';
import { ServeStaticModule } from '@nestjs/serve-static';
import { join, sep } from 'path';
import { DatabaseModule } from './database/database.module';
import { SiteAccessModule } from './modules/site-access/site-access.module';
import { AuthModule } from './modules/auth/auth.module';
import { AccountsModule } from './modules/accounts/accounts.module';
import { TicketsModule } from './modules/tickets/tickets.module';
import { ProjectsModule } from './modules/projects/projects.module';
import { UsersModule } from './modules/users/users.module';
import { AgentsModule } from './modules/agents/agents.module';
import { ChannelsModule } from './modules/channels/channels.module';
import { ApiKeysModule } from './modules/api-keys/api-keys.module';
import { ActivityModule } from './modules/activity/activity.module';
import { AgentApiModule } from './modules/agent-api/agent-api.module';
import { QaModule } from './modules/qa/qa.module';
import { QaScenarioModule } from './modules/qa/qa-scenario.module';
import { SecurityProfileModule } from './modules/security/security-profile.module';
import { HealthModule } from './modules/health/health.module';
import { McpModule } from './modules/mcp/mcp.module';
import { AdminModule } from './modules/admin/admin.module';
import { EventsModule } from './modules/events/events.module';
import { SharedServicesModule } from './services/shared-services.module';
import { ChatRoomsModule } from './modules/chat-rooms/chat-rooms.module';
import { ResourcesModule } from './modules/resources/resources.module';
import { LibraryModule } from './modules/library/library.module';
import { ActionsModule } from './modules/actions/actions.module';
import { CredentialsModule } from './modules/credentials/credentials.module';
import { AgentLogsModule } from './modules/agent-logs/agent-logs.module';
import { MentionsModule } from './modules/mentions/mentions.module';
import { AgentManagerModule } from './modules/agent-manager/agent-manager.module';
import { UserChannelsModule } from './modules/user-channels/user-channels.module';
import { AutomationScheduleModule } from './modules/automation-schedule/automation-schedule.module';
import { WorkflowFunctionsModule } from './modules/workflow-functions/workflow-functions.module';
import { SkillsModule } from './modules/skills/skills.module';
import { ArtifactRefsModule } from './modules/artifact-refs/artifact-refs.module';
import { OutreachModule } from './modules/outreach/outreach.module';
import { MarketingModule } from './modules/marketing/marketing.module';
import { BusinessModule } from './modules/business/business.module';
import { InventoryModule } from './modules/inventory/inventory.module';
import { WellnessModule } from './modules/wellness/wellness.module';
import { MemoModule } from './modules/memos/memo.module';
import { ContactsModule } from './modules/contacts/contacts.module';
import { TagsModule } from './modules/tags/tags.module';
import { PlayAnalyticsModule } from './modules/play-analytics/play-analytics.module';
import { ReportsModule } from './modules/reports/reports.module';
import { OrchestrationModule } from './modules/orchestration/orchestration.module';
import { OntologyModule } from './modules/ontology/ontology.module';
import { MigrationModule } from './modules/migration/migration.module';
import { AgentSessionsModule } from './modules/agent-sessions/agent-sessions.module';
import { TerminalsModule } from './modules/terminals/terminals.module';
import { CliMemoryModule } from './modules/cli-memory/cli-memory.module';
import { MemoryModule } from './modules/memory/memory.module';
import { CliCatalogModule } from './modules/cli-catalog/cli-catalog.module';
import { VoiceModule } from './modules/voice/voice.module';
import { AutoRunsModule } from './modules/auto-runs/auto-runs.module';
import { SessionMcpModule } from './modules/session-mcp/session-mcp.module';

@Module({
  imports: [
    DatabaseModule,
    SharedServicesModule,
    ServeStaticModule.forRoot({
      rootPath: join(__dirname, '..', '..', 'client', 'dist'),
      // /assets 는 SPA fallback(index.html) 대상에서 제외한다. express.static 이 먼저
      // 실제 파일을 서빙하므로 존재하는 해시 청크는 그대로 나가고, 여기 걸리는 건
      // "파일이 없는" /assets/*.js 뿐이다 — 재배포로 해시가 바뀐 뒤 stale 탭이 구
      // 청크를 lazy-import 하면 기존엔 200 text/html(index.html)로 응답해 브라우저의
      // strict MIME 체크를 위반했다(ticket 2cae7314). 제외하면 매칭되는 라우트가 없어
      // 정상 404 로 떨어져 dynamic import 가 명확한 실패로 reject 된다.
      exclude: ['/api{*path}', '/mcp{*path}', '/assets{*path}'],
      serveStaticOptions: {
        // Vite emits hashed filenames inside /assets/ (index-<hash>.js etc.) so
        // those are safe to cache forever. index.html and anything at the root
        // must NOT be cached — otherwise a redeploy ships new hashed bundles
        // but browsers keep loading the old index.html which points at the
        // *previous* hash and never picks up the new code. This has been the
        // source of "my fix isn't live" reports for a while.
        setHeaders: (res, path) => {
          if (path.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
          } else if (path.includes(`${sep}assets${sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          } else {
            // Other root-level files (favicon, robots) — modest cache.
            res.setHeader('Cache-Control', 'public, max-age=3600');
          }
        },
      },
    }),
    AuthModule,
    SiteAccessModule,
    AccountsModule,
    ProjectsModule,
    TicketsModule,
    UsersModule,
    AgentsModule,
    ChannelsModule,
    ApiKeysModule,
    ActivityModule,
    AgentApiModule,
    QaModule,
    QaScenarioModule,
    SecurityProfileModule,
    HealthModule,
    McpModule,
    AdminModule,
    EventsModule,
    ChatRoomsModule,
    AgentSessionsModule,
    TerminalsModule,
    CliMemoryModule,
    MemoryModule,
    CliCatalogModule,
    VoiceModule,
    AutoRunsModule,
    SessionMcpModule,
    ResourcesModule,
    LibraryModule,
    ActionsModule,
    CredentialsModule,
    AgentLogsModule,
    MentionsModule,
    AgentManagerModule,
    UserChannelsModule,
    AutomationScheduleModule,
    WorkflowFunctionsModule,
    SkillsModule,
    ArtifactRefsModule,
    OutreachModule,
    MarketingModule,
    BusinessModule,
    InventoryModule,
    WellnessModule,
    MemoModule,
    ContactsModule,
    TagsModule,
    PlayAnalyticsModule,
    ReportsModule,
    OrchestrationModule,
    OntologyModule,
    MigrationModule,
  ],
})
export class AppModule {}
