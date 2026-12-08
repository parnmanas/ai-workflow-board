import { Body, Controller, Get, Header, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { PERMISSIONS } from '../../common/types/permissions';
import { InventoryService, type InventoryPrincipal } from './inventory.service';
import { InventoryExportService } from './inventory-export.service';
import type { InventoryActor } from './inventory.types';

/**
 * Inventory REST(docs/inventory.md). 읽기는 계정 접근만, 쓰기는 inventory.manage 가 필요하다.
 * 대상 계정은 AccountAccessService 가 정한 req.currentAccountId — 품목 · 위치 · 개체 · 예약 상세 경로는
 * 저장된 소유 계정으로 해석되고, 다른 계정의 것은 관리자라도 403 이다.
 * 쓰기 요청의 idempotency_key 는 본문 또는 `Idempotency-Key` 헤더로 받는다.
 */
@Controller('api/inventory')
@UseGuards(PermissionGuard)
export class InventoryController {
  constructor(private readonly inventory: InventoryService, private readonly exporter: InventoryExportService) {}

  private actor(req: any): InventoryActor {
    return { type: 'user', id: req.currentUser.id, name: req.currentUser.name || '' };
  }
  private principal(req: any): InventoryPrincipal {
    return { ...this.actor(req), role: req.currentUser.role, permissions: req.currentUser.permissions || [] };
  }
  private body(req: any, body: any) {
    const header = req.headers?.['idempotency-key'];
    const value = body && typeof body === 'object' && !Array.isArray(body) ? { ...body } : {};
    if (value.idempotency_key === undefined && typeof header === 'string') value.idempotency_key = header;
    delete value.account_id;
    return value;
  }

  @Get('items') @Header('Cache-Control', 'no-store')
  listItems(@Query() query: any, @Req() req: any) { return this.inventory.listItems(req.currentAccountId, query); }

  @Get('lookup') @Header('Cache-Control', 'no-store')
  lookup(@Query() query: any, @Req() req: any) { return this.inventory.lookupStock(req.currentAccountId, query); }

  @Post('items') @RequirePermission(PERMISSIONS.MANAGE_INVENTORY)
  createItem(@Body() body: any, @Req() req: any) { return this.inventory.createItem(req.currentAccountId, this.body(req, body), this.actor(req)); }

  @Get('items/:id') @Header('Cache-Control', 'no-store')
  item(@Param('id') id: string, @Req() req: any) { return this.inventory.getItem(req.currentAccountId, id); }

  @Patch('items/:id') @RequirePermission(PERMISSIONS.MANAGE_INVENTORY)
  updateItem(@Param('id') id: string, @Body() body: any, @Req() req: any) { return this.inventory.updateItem(req.currentAccountId, id, this.body(req, body), this.actor(req)); }

  @Get('locations') @Header('Cache-Control', 'no-store')
  locations(@Req() req: any) { return this.inventory.listLocations(req.currentAccountId); }

  @Post('locations') @RequirePermission(PERMISSIONS.MANAGE_INVENTORY)
  createLocation(@Body() body: any, @Req() req: any) { return this.inventory.createLocation(req.currentAccountId, this.body(req, body), this.actor(req)); }

  @Patch('locations/:id') @RequirePermission(PERMISSIONS.MANAGE_INVENTORY)
  updateLocation(@Param('id') id: string, @Body() body: any, @Req() req: any) { return this.inventory.updateLocation(req.currentAccountId, id, this.body(req, body), this.actor(req)); }

  @Post('movements') @RequirePermission(PERMISSIONS.MANAGE_INVENTORY)
  movement(@Body() body: any, @Req() req: any) { return this.inventory.recordMovement(req.currentAccountId, this.body(req, body), this.actor(req)); }

  @Post('units/:id/lend') @RequirePermission(PERMISSIONS.MANAGE_INVENTORY)
  lend(@Param('id') id: string, @Body() body: any, @Req() req: any) { return this.inventory.lendUnit(req.currentAccountId, id, this.body(req, body), this.actor(req)); }

  @Post('units/:id/return') @RequirePermission(PERMISSIONS.MANAGE_INVENTORY)
  giveBack(@Param('id') id: string, @Body() body: any, @Req() req: any) { return this.inventory.returnUnit(req.currentAccountId, id, this.body(req, body), this.actor(req)); }

  @Get('reservations') @Header('Cache-Control', 'no-store')
  reservations(@Query() query: any, @Req() req: any) { return this.inventory.listReservations(req.currentAccountId, query); }

  @Get('reservations/:id') @Header('Cache-Control', 'no-store')
  reservation(@Param('id') id: string, @Req() req: any) { return this.inventory.reservationDetail(req.currentAccountId, id); }

  @Post('reservations') @RequirePermission(PERMISSIONS.MANAGE_INVENTORY)
  reserve(@Body() body: any, @Req() req: any) { return this.inventory.requestReservation(req.currentAccountId, this.principal(req), this.body(req, body)); }

  @Post('reservations/:id/release') @RequirePermission(PERMISSIONS.MANAGE_INVENTORY)
  release(@Param('id') id: string, @Body() body: any, @Req() req: any) { return this.inventory.releaseReservation(req.currentAccountId, id, this.body(req, body), this.actor(req)); }

  @Post('reservations/:id/consume') @RequirePermission(PERMISSIONS.MANAGE_INVENTORY)
  consume(@Param('id') id: string, @Body() body: any, @Req() req: any) { return this.inventory.consumeReservation(req.currentAccountId, id, this.body(req, body), this.actor(req)); }

  @Get('loans') @Header('Cache-Control', 'no-store')
  loans(@Req() req: any) { return this.inventory.listLoans(req.currentAccountId); }

  @Get('history') @Header('Cache-Control', 'no-store')
  history(@Query() query: any, @Req() req: any) { return this.inventory.history(req.currentAccountId, query); }

  @Get('reconcile') @Header('Cache-Control', 'no-store')
  reconcile(@Req() req: any) { return this.inventory.reconcile(req.currentAccountId); }

  @Get('export/options') @Header('Cache-Control', 'no-store')
  exportOptions(@Req() req: any) { return this.exporter.options(req.currentAccountId); }

  @Get('export/xlsx')
  async exportXlsx(@Req() req: any, @Res() res: Response) {
    const file = await this.exporter.xlsx(req.currentAccountId);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).send(file.data);
  }

  @Post('export/google-sheets') @RequirePermission(PERMISSIONS.MANAGE_INVENTORY)
  exportGoogle(@Body() body: any, @Req() req: any) { return this.exporter.googleSheets(req.currentAccountId, body); }
}
