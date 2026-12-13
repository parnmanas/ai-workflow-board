import { Module } from '@nestjs/common';
import { SharedServicesModule } from '../../services/shared-services.module';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { WellnessController, WellnessPublicController } from './wellness.controller';
import { WellnessService } from './wellness.service';
import { WellnessConnectionsService } from './wellness-connections.service';

/** Health(건강, docs/wellness.md) — 외부 건강 · 운동 앱 연결, 수집, 요약. `modules/health` 는 서버 생존 확인(/api/health)이다. */
@Module({
  imports: [SharedServicesModule],
  controllers: [WellnessController, WellnessPublicController],
  providers: [AuthGuard, PermissionGuard, WellnessService, WellnessConnectionsService],
  exports: [WellnessService, WellnessConnectionsService],
})
export class WellnessModule {}
