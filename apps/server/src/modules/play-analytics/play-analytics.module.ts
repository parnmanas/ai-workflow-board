import { Module } from '@nestjs/common';
import { AuthGuard } from '../../common/guards/auth.guard';
import { SharedServicesModule } from '../../services/shared-services.module';
import { PlayAdminService } from './play-admin.service';
import { PlayAppsController } from './play-apps.controller';
import { PlayIngestService } from './play-ingest.service';
import { PlayInstallsController } from './play-installs.controller';
import { PlayQueryService } from './play-query.service';
import { PlayRetentionService } from './play-retention.service';
import { PlayRollupService } from './play-rollup.service';

/**
 * Play analytics(플레이 분석, docs/play-analytics.md) — 게임이 보낸 세션 · 구간 이벤트를 받아 세션 · 방문 · 일별 집계로
 * 정리하고 화면과 MCP 로 보여 준다. 공개 수집 경로는 컨트롤러가 아니라 play-ingest.http.ts 의 미들웨어다.
 */
@Module({
  imports: [SharedServicesModule],
  controllers: [PlayAppsController, PlayInstallsController],
  providers: [AuthGuard, PlayRetentionService, PlayIngestService, PlayRollupService, PlayQueryService, PlayAdminService],
  exports: [PlayIngestService, PlayRollupService, PlayQueryService, PlayAdminService],
})
export class PlayAnalyticsModule {}
