import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ActivityLog } from '../entities/ActivityLog';
import { AgentErrorLog } from '../entities/AgentErrorLog';
import { ApiKey } from '../entities/ApiKey';
import { Channel } from '../entities/Channel';
import { Comment } from '../entities/Comment';
import { Ticket } from '../entities/Ticket';
import { User } from '../entities/User';
import { UserChannel } from '../entities/UserChannel';
import { SystemSetting } from '../entities/SystemSetting';
import { UserDevice } from '../entities/UserDevice';
import { Credential } from '../entities/Credential';
import { ActivityService } from './activity.service';
import { AuthService } from './auth.service';
import { ApiKeyService } from './api-key.service';
import { DbRetentionService } from './db-retention.service';
import { DiscordService } from './discord.service';
import { LogService } from './log.service';
import { MemoryMetricsRegistry } from './memory-metrics.registry';
import { MemoryWatchdogService } from './memory-watchdog.service';
import { AgentConnectivityRegistry } from './agent-connectivity.registry';
import { NotificationService } from './notification.service';
import { SystemCommentService } from './system-comment.service';
import { AccountAccessService } from './account-access.service';
import { MentionService } from './mention.service';
import { PresenceService } from './presence.service';
import { SqljsFlushService } from './sqljs-flush.service';
import { OntologySqljsFlushService } from './ontology-sqljs-flush.service';
import { InstanceQuiesceService } from './instance-quiesce.service';
import {
  DiscordUserProvider,
  SlackUserProvider,
  TelegramUserProvider,
  NotificationProviderRegistry,
  UserChannelDispatcherService,
} from './notification-providers';
import { PublicUrlService } from './public-url.service';
import { PushService } from './push/push.service';

/**
 * Global cross-cutting services.
 *
 * Only truly ubiquitous services live here (Log, Auth, ApiKey, Activity,
 * Mention, Discord). Everything else is scoped to its feature module:
 *
 *   - EmbeddingService / GitHubConnectorService → `modules/mcp/mcp-services.module.ts`
 *   - NotificationService / SystemCommentService → provider only (they run as
 *     event-listener singletons via OnModuleInit; nothing injects them)
 *
 * Keeping `@Global()` here is still justified: LogService has 15+ consumers,
 * ApiKeyService 7+, ActivityService 6+ — propagating those through every
 * module's `imports` array would be pure noise.
 */
@Global()
@Module({
  imports: [
    TypeOrmModule.forFeature([
      ActivityLog, AgentErrorLog, ApiKey, Channel, Comment, Ticket, User,
      UserChannel, SystemSetting, UserDevice, Credential,
    ]),
  ],
  providers: [
    PublicUrlService,
    ActivityService,
    AuthService,
    ApiKeyService,
    DbRetentionService,
    DiscordService,
    LogService,
    MemoryMetricsRegistry,
    MemoryWatchdogService,
    AgentConnectivityRegistry,
    SqljsFlushService,
    OntologySqljsFlushService,
    NotificationService,
    SystemCommentService,
    AccountAccessService,
    MentionService,
    PresenceService,
    DiscordUserProvider,
    SlackUserProvider,
    TelegramUserProvider,
    NotificationProviderRegistry,
    UserChannelDispatcherService,
    PushService,
    InstanceQuiesceService,
  ],
  exports: [
    ActivityService,
    AuthService,
    ApiKeyService,
    DiscordService,
    LogService,
    MemoryMetricsRegistry,
    AgentConnectivityRegistry,
    AccountAccessService,
    MentionService,
    PresenceService,
    NotificationProviderRegistry,
    UserChannelDispatcherService,
    PushService,
    InstanceQuiesceService,
  ],
})
export class SharedServicesModule {}
