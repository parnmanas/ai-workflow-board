import { Module } from '@nestjs/common';
import { SharedServicesModule } from '../../services/shared-services.module';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { ChatRoomsModule } from '../chat-rooms/chat-rooms.module';
import { ReportsController } from './reports.controller';
import { ReportService } from './report.service';

/**
 * Reports (docs/reports.md) — recurring reports an agent writes for a person,
 * shown under the Assistant workspace. A run opens a room and sends the first
 * message through RoomMessagingService, the same dispatch as QA / Automation.
 */
@Module({
  imports: [SharedServicesModule, ChatRoomsModule],
  controllers: [ReportsController],
  providers: [AuthGuard, PermissionGuard, ReportService],
  exports: [ReportService],
})
export class ReportsModule {}
