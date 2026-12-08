import { Module } from '@nestjs/common';
import { SharedServicesModule } from '../../services/shared-services.module';
import { AuthGuard } from '../../common/guards/auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { InventoryController } from './inventory.controller';
import { InventoryService } from './inventory.service';
import { InventoryExportService } from './inventory-export.service';

/** Inventory(물품 관리, docs/inventory.md) — 품목 · 위치 · 개체 · 프로젝트 예약 · 재고 원장 · 내보내기. */
@Module({
  imports: [SharedServicesModule],
  controllers: [InventoryController],
  providers: [AuthGuard, PermissionGuard, InventoryService, InventoryExportService],
  exports: [InventoryService, InventoryExportService],
})
export class InventoryModule {}
