import { Module, forwardRef } from '@nestjs/common';
import { SharedServicesModule } from '../../services/shared-services.module';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { ChatRoomsModule } from '../chat-rooms/chat-rooms.module';
import { AgentManagerModule } from '../agent-manager/agent-manager.module';
import { ReportsController } from './reports.controller';
import { ReportService } from './report.service';
import { ReportConversationService } from './report-conversation.service';

/**
 * Reports (docs/reports.md) — recurring reports an agent writes for a person,
 * shown under the Assistant workspace. A run opens a room and sends the first
 * message through RoomMessagingService, the same dispatch as QA / Automation.
 */
@Module({
  // AgentManagerModule: the writer's model and effort lists (HostModelsService, the one source of every agent form).
  imports: [SharedServicesModule, ChatRoomsModule, forwardRef(() => AgentManagerModule)],
  controllers: [ReportsController],
  providers: [AuthGuard, PermissionGuard, ReportService, ReportConversationService],
  exports: [ReportService],
})
export class ReportsModule {}
