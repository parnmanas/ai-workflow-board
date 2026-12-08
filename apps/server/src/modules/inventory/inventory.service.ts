import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { createHash } from 'node:crypto';
import { DataSource, EntityManager, In, IsNull, Not } from 'typeorm';
import { flushSqljs } from '../../db';
import { InventoryBalance } from '../../entities/InventoryBalance';
import { InventoryItem } from '../../entities/InventoryItem';
import { InventoryLedgerEntry } from '../../entities/InventoryLedgerEntry';
import { InventoryLocation } from '../../entities/InventoryLocation';
import { InventoryOperation } from '../../entities/InventoryOperation';
import { InventoryReservation } from '../../entities/InventoryReservation';
import { InventoryUnit } from '../../entities/InventoryUnit';
import { Project } from '../../entities/Project';
import { Resource } from '../../entities/Resource';
import { hasPermission, PERMISSIONS } from '../../common/types/permissions';
import {
  historyListSchema, itemCreateSchema, stockLookupSchema, itemListSchema, itemUpdateSchema, lendSchema, locationCreateSchema, locationUpdateSchema,
  MAX_QUANTITY, movementSchema, parseInventory, reservationConsumeSchema, reservationCreateSchema, reservationListSchema,
  reservationReleaseSchema, returnSchema, type InventoryActor,
} from './inventory.types';

/** 한 요청이 남기는 원장 행 — operation/actor/line 은 operate() 가 채운다. */
type EntryDraft = Omit<Partial<InventoryLedgerEntry>, 'id' | 'account_id' | 'operation_id' | 'line' | 'actor_type' | 'actor_id' | 'actor_name' | 'created_at'> & { kind: string };
interface OperationContext { entries: EntryDraft[]; now: string }
interface ItemDeltas { on?: number; reserved?: number; lent?: number }

export interface InventoryWriteResult {
  replayed: boolean;
  operation_id: string;
  result_ref: string | null;
  entries: ReturnType<typeof entryView>[];
}

const NO_STOCK = '가용 수량이 부족합니다. 예약되지 않은 보유 수량만 출고·예약·대여할 수 있습니다.';

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>).filter(k => (value as any)[k] !== undefined).sort()
      .map(k => `${JSON.stringify(k)}:${stableJson((value as any)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}
function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: string; driverError?: { code?: string }; message?: string };
  return e?.code === '23505' || e?.driverError?.code === '23505' || /UNIQUE constraint failed|duplicate key/i.test(String(e?.message || ''));
}
function isCheckViolation(error: unknown): boolean {
  const e = error as { code?: string; driverError?: { code?: string }; message?: string };
  return e?.code === '23514' || e?.driverError?.code === '23514' || /CHECK constraint failed|violates check constraint/i.test(String(e?.message || ''));
}
/**
 * 원장 시각 — 프로세스 안에서 단조 증가하는 밀리초. 품목을 잠근 뒤(작업이 끝난 뒤) 찍으므로 같은 품목의 원장
 * 순서는 잠금 순서(item_seq)와 같고, SQLite 의 초 단위 기본값 때문에 같은 초의 기록이 뒤섞이지 않는다.
 */
let lastLedgerStamp = 0;
function ledgerStamp(): Date {
  lastLedgerStamp = Math.max(Date.now(), lastLedgerStamp + 1);
  return new Date(lastLedgerStamp);
}
function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : String(value);
}
/** 화면의 고정 주소 — 비서 · MCP 결과가 사람에게 돌려주는 링크. 앱 경로이므로 호스트 이름을 붙이지 않는다. */
export const inventoryItemLink = (id: string) => `/inventory/items/${encodeURIComponent(id)}`;
export const inventoryReservationLink = (id: string) => `/inventory/reservations/${encodeURIComponent(id)}`;

function entryView(e: InventoryLedgerEntry) {
  return {
    id: e.id, operation_id: e.operation_id, line: e.line, kind: e.kind, item_id: e.item_id, item_seq: e.item_seq,
    location_id: e.location_id, unit_id: e.unit_id, reservation_id: e.reservation_id, project_id: e.project_id,
    on_hand_delta: e.on_hand_delta, reserved_delta: e.reserved_delta, lent_delta: e.lent_delta,
    location_on_hand_after: e.location_on_hand_after, item_on_hand_after: e.item_on_hand_after, item_reserved_after: e.item_reserved_after,
    counted_qty: e.counted_qty, counterparty: e.counterparty, note: e.note, detail: e.detail ? safeDetail(e.detail) : null,
    actor_type: e.actor_type, actor_id: e.actor_id, actor_name: e.actor_name, created_at: iso(e.created_at),
  };
}
function safeDetail(raw: string): unknown {
  try { return JSON.parse(raw); } catch { return null; }
}
export function itemView(item: InventoryItem) {
  const available = item.qty_on_hand - item.qty_reserved;
  return {
    id: item.id, account_id: item.account_id, sku: item.sku, name: item.name, model: item.model, kind: item.kind, unit: item.unit,
    category: item.category, description: item.description, photo_resource_id: item.photo_resource_id, reorder_point: item.reorder_point,
    qty_on_hand: item.qty_on_hand, qty_reserved: item.qty_reserved, qty_lent: item.qty_lent, available,
    low_stock: item.reorder_point > 0 && available <= item.reorder_point, archived: item.archived, revision: item.revision,
    stock_version: item.stock_version, created_at: iso(item.created_at), updated_at: iso(item.updated_at), link: inventoryItemLink(item.id),
  };
}
function locationView(l: InventoryLocation) {
  return { id: l.id, account_id: l.account_id, code: l.code, name: l.name, description: l.description, archived: l.archived, revision: l.revision, created_at: iso(l.created_at), updated_at: iso(l.updated_at) };
}
function unitView(u: InventoryUnit) {
  return { id: u.id, item_id: u.item_id, serial: u.serial, status: u.status, location_id: u.location_id, reservation_id: u.reservation_id, borrower: u.borrower, lent_at: u.lent_at, due_at: u.due_at, updated_at: iso(u.updated_at) };
}
function reservationView(r: InventoryReservation) {
  return {
    id: r.id, account_id: r.account_id, project_id: r.project_id, item_id: r.item_id, quantity: r.quantity, remaining: r.remaining,
    consumed_qty: r.consumed_qty, released_qty: r.released_qty, status: r.status, needed_by: r.needed_by, note: r.note,
    requested_by: r.requested_by, created_by: r.created_by, closed_at: r.closed_at, created_at: iso(r.created_at), updated_at: iso(r.updated_at),
    link: inventoryReservationLink(r.id),
  };
}

/**
 * 재고의 모든 쓰기와 읽기(docs/inventory.md). REST 컨트롤러와 MCP 도구가 함께 쓴다.
 *
 * 동시성 — 재고를 바꾸는 쓰기는 트랜잭션에서
 *   1) 멱등성 요청 행(InventoryOperation)을 넣고(같은 키는 유일성으로 하나만 남는다),
 *   2) 품목 행을 잠근 뒤(Postgres `SELECT … FOR UPDATE`, sql.js 는 db.ts 의 쓰기 큐가 직렬화),
 *   3) 잠근 값으로 검사하고, 조건부 UPDATE(`… WHERE 가용 >= 요청`)로 한 번 더 막고,
 *   4) 원장 행을 같은 트랜잭션에 남긴다.
 * 품목 하나의 잔량 · 개체 · 예약은 그 품목 행을 잠근 트랜잭션만 바꾸므로, 한 트랜잭션이 잠그는 품목은
 * 하나뿐이고 순서가 늘 같아 교착이 생기지 않는다. 엔티티의 CHECK 는 마지막 방어선이다.
 */
@Injectable()
export class InventoryService {
  constructor(@InjectDataSource() private readonly ds: DataSource) {}

  private get postgres(): boolean { return this.ds.options.type === 'postgres'; }

  // ─── 공통: 멱등 요청 · 잠금 · 집계 갱신 ────────────────────────────────

  private async operate(
    accountId: string, actor: InventoryActor, key: string, kind: string, payload: unknown,
    work: (m: EntityManager, op: InventoryOperation, ctx: OperationContext) => Promise<string | null>,
  ): Promise<InventoryWriteResult> {
    if (!accountId) throw new BadRequestException('account_required');
    const requestHash = createHash('sha256').update(stableJson({ kind, payload })).digest('hex');
    const replay = async (): Promise<InventoryWriteResult | null> => {
      const existing = await this.ds.getRepository(InventoryOperation).findOneBy({ account_id: accountId, idempotency_key: key });
      if (!existing) return null;
      if (existing.request_hash !== requestHash || existing.kind !== kind) {
        throw new ConflictException('같은 idempotency_key 로 다른 요청을 보냈습니다. 새 작업에는 새 키를 쓰세요.');
      }
      const entries = await this.ds.getRepository(InventoryLedgerEntry).find({ where: { operation_id: existing.id, account_id: accountId }, order: { line: 'ASC' } });
      return { replayed: true, operation_id: existing.id, result_ref: existing.result_ref, entries: entries.map(entryView) };
    };
    const earlier = await replay();
    if (earlier) return earlier;
    let result: InventoryWriteResult;
    try {
      result = await this.ds.transaction(async m => {
        const opRepo = m.getRepository(InventoryOperation);
        // 첫 문장 — 같은 키의 동시 요청은 여기서 앞 트랜잭션의 끝을 기다린다(Postgres 유일 인덱스).
        const op = await opRepo.save(opRepo.create({
          account_id: accountId, idempotency_key: key, kind, request_hash: requestHash,
          actor_type: actor.type, actor_id: actor.id, actor_name: actor.name.slice(0, 200), result_ref: null,
        }));
        const ctx: OperationContext = { entries: [], now: new Date().toISOString() };
        const ref = await work(m, op, ctx);
        if (ref) { await opRepo.update({ id: op.id }, { result_ref: ref }); op.result_ref = ref; }
        const ledger = m.getRepository(InventoryLedgerEntry);
        const saved: InventoryLedgerEntry[] = [];
        const stamp = ledgerStamp();
        for (const [line, draft] of ctx.entries.entries()) {
          saved.push(await ledger.save(ledger.create({
            on_hand_delta: 0, reserved_delta: 0, lent_delta: 0, counterparty: '', note: '', detail: '',
            ...draft, account_id: accountId, operation_id: op.id, line, created_at: stamp,
            actor_type: actor.type, actor_id: actor.id, actor_name: actor.name.slice(0, 200),
          })));
        }
        return { replayed: false, operation_id: op.id, result_ref: op.result_ref, entries: saved.map(entryView) };
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        const again = await replay();
        if (again) return again;
        throw new ConflictException(this.uniqueMessage(error));
      }
      if (isCheckViolation(error)) throw new ConflictException(NO_STOCK);
      throw error;
    }
    // 커밋 뒤 sql.js 파일 저장(db.ts). Postgres 는 커밋이 곧 저장이라 no-op.
    if (this.ds.options.type === 'sqljs') await flushSqljs(this.ds, true);
    return result;
  }

  private uniqueMessage(error: unknown): string {
    const text = `${(error as any)?.message || ''} ${(error as any)?.driverError?.constraint || ''}`;
    if (/sku/i.test(text)) return '같은 SKU 의 품목이 이미 있습니다.';
    if (/code/i.test(text)) return '같은 코드의 위치가 이미 있습니다.';
    if (/serial/i.test(text)) return '이 품목에 같은 시리얼의 개체가 이미 있습니다.';
    return '동시에 같은 값이 저장되었습니다. 목록을 새로 고친 뒤 다시 시도하세요.';
  }

  private async lockItem(m: EntityManager, accountId: string, itemId: string): Promise<InventoryItem> {
    const item = await m.findOne(InventoryItem, {
      where: { id: itemId, account_id: accountId },
      ...(this.postgres ? { lock: { mode: 'pessimistic_write' as const } } : {}),
    });
    if (!item) throw new NotFoundException('품목을 찾을 수 없습니다.');
    return item;
  }

  private async usableLocation(m: EntityManager, accountId: string, locationId: string | undefined, label = '위치'): Promise<InventoryLocation> {
    if (!locationId) throw new BadRequestException(`${label}를 선택하세요.`);
    // FOR SHARE — 같은 위치를 보관 처리하는 트랜잭션과 겹치지 않게 한다.
    const location = await m.findOne(InventoryLocation, {
      where: { id: locationId, account_id: accountId },
      ...(this.postgres ? { lock: { mode: 'pessimistic_read' as const } } : {}),
    });
    if (!location) throw new NotFoundException(`${label}를 찾을 수 없습니다.`);
    if (location.archived) throw new ConflictException(`보관 처리된 ${label}입니다. 다시 사용하려면 위치를 복원하세요.`);
    return location;
  }

  /** 품목 집계를 조건부로 갱신한다 — 잠금으로 이미 확인했지만 가용 수량이 음수가 되는 UPDATE 는 0행이 된다. */
  private async applyItem(m: EntityManager, item: InventoryItem, deltas: ItemDeltas): Promise<void> {
    const on = deltas.on ?? 0; const reserved = deltas.reserved ?? 0; const lent = deltas.lent ?? 0;
    const next = { on: item.qty_on_hand + on, reserved: item.qty_reserved + reserved, lent: item.qty_lent + lent };
    if (next.on < 0 || next.reserved < 0 || next.lent < 0 || next.on - next.reserved < 0) throw new ConflictException(NO_STOCK);
    if (next.on > MAX_QUANTITY * 2 || next.lent > MAX_QUANTITY * 2) throw new BadRequestException('수량이 너무 큽니다.');
    const result = await m.createQueryBuilder().update(InventoryItem)
      .set({
        qty_on_hand: () => 'qty_on_hand + :on', qty_reserved: () => 'qty_reserved + :reserved', qty_lent: () => 'qty_lent + :lent',
        stock_version: () => 'stock_version + 1',
      })
      .where('id = :id AND account_id = :account', { id: item.id, account: item.account_id })
      .andWhere('stock_version = :version', { version: item.stock_version })
      .andWhere('qty_on_hand + :on >= 0 AND qty_reserved + :reserved >= 0 AND qty_lent + :lent >= 0')
      .andWhere('(qty_on_hand + :on) - (qty_reserved + :reserved) >= 0')
      .setParameters({ on, reserved, lent })
      .execute();
    if (result.affected !== 1) throw new ConflictException(NO_STOCK);
    item.qty_on_hand = next.on; item.qty_reserved = next.reserved; item.qty_lent = next.lent; item.stock_version += 1;
  }

  /** 위치 잔량 변경. 줄이는 쪽은 `qty_on_hand >= 요청` 일 때만 적용된다. 새 잔량을 돌려준다. */
  private async applyBalance(m: EntityManager, item: InventoryItem, locationId: string, delta: number): Promise<number> {
    const repo = m.getRepository(InventoryBalance);
    let row = await repo.findOneBy({ item_id: item.id, location_id: locationId, account_id: item.account_id });
    if (!row) {
      if (delta < 0) throw new ConflictException('이 위치에는 해당 품목이 없습니다.');
      await m.createQueryBuilder().insert().into(InventoryBalance)
        .values({ account_id: item.account_id, item_id: item.id, location_id: locationId, qty_on_hand: 0 }).orIgnore().execute();
      row = await repo.findOneByOrFail({ item_id: item.id, location_id: locationId, account_id: item.account_id });
    }
    if (delta === 0) return row.qty_on_hand;
    const result = await m.createQueryBuilder().update(InventoryBalance)
      .set({ qty_on_hand: () => 'qty_on_hand + :delta' })
      .where('id = :id AND qty_on_hand + :delta >= 0', { id: row.id })
      .setParameters({ delta })
      .execute();
    if (result.affected !== 1) throw new ConflictException('이 위치의 수량이 부족합니다.');
    return row.qty_on_hand + delta;
  }

  private async project(m: EntityManager | DataSource, accountId: string, projectId: string): Promise<Project> {
    const project = await m.getRepository(Project).findOneBy({ id: projectId, account_id: accountId });
    if (!project) throw new NotFoundException('이 계정의 프로젝트를 찾을 수 없습니다.');
    return project;
  }

  private async lockReservation(m: EntityManager, accountId: string, reservationId: string): Promise<{ item: InventoryItem; reservation: InventoryReservation }> {
    const peek = await m.getRepository(InventoryReservation).findOneBy({ id: reservationId, account_id: accountId });
    if (!peek) throw new NotFoundException('예약을 찾을 수 없습니다.');
    const item = await this.lockItem(m, accountId, peek.item_id);
    // 품목을 잠근 뒤 다시 읽는다 — 그 사이 끝난 예약을 놓치지 않는다.
    const reservation = await m.getRepository(InventoryReservation).findOneByOrFail({ id: reservationId, account_id: accountId });
    if (reservation.status !== 'active') throw new ConflictException('이미 닫힌 예약입니다.');
    return { item, reservation };
  }

  /** remaining 을 줄이고(조건부), 0 이 되면 닫는다. */
  private async settleReservation(m: EntityManager, reservation: InventoryReservation, quantity: number, how: 'consumed' | 'released', now: string): Promise<void> {
    const consumed = how === 'consumed' ? quantity : 0; const released = how === 'released' ? quantity : 0;
    const remaining = reservation.remaining - quantity;
    if (remaining < 0) throw new ConflictException('예약 수량보다 많이 처리할 수 없습니다.');
    const totalConsumed = reservation.consumed_qty + consumed;
    const status = remaining === 0 ? (totalConsumed > 0 ? 'fulfilled' : 'released') : 'active';
    const result = await m.createQueryBuilder().update(InventoryReservation)
      .set({ remaining: () => 'remaining - :q', consumed_qty: () => 'consumed_qty + :c', released_qty: () => 'released_qty + :r', status, closed_at: remaining === 0 ? now : null })
      .where('id = :id AND account_id = :account AND status = :active AND remaining >= :q', { id: reservation.id, account: reservation.account_id, active: 'active' })
      .setParameters({ q: quantity, c: consumed, r: released })
      .execute();
    if (result.affected !== 1) throw new ConflictException('예약이 이미 바뀌었습니다. 새로 고친 뒤 다시 시도하세요.');
    Object.assign(reservation, { remaining, consumed_qty: totalConsumed, released_qty: reservation.released_qty + released, status, closed_at: remaining === 0 ? now : null });
  }

  private snapshot(item: InventoryItem) {
    return { item_id: item.id, item_seq: item.stock_version, item_on_hand_after: item.qty_on_hand, item_reserved_after: item.qty_reserved };
  }

  // ─── 품목 · 위치 ──────────────────────────────────────────────────────

  private async checkPhoto(m: EntityManager, accountId: string, resourceId: string | null | undefined): Promise<void> {
    if (!resourceId) return;
    const resource = await m.getRepository(Resource).findOne({ where: { id: resourceId }, select: ['id', 'account_id', 'file_mimetype'] });
    if (!resource || resource.account_id !== accountId) throw new BadRequestException('사진은 같은 계정에 올린 이미지여야 합니다.');
    if (!/^image\/(png|jpe?g|webp|gif|avif)$/i.test(resource.file_mimetype || '')) throw new BadRequestException('사진은 PNG · JPEG · WebP · GIF · AVIF 이미지만 쓸 수 있습니다.');
  }

  async createItem(accountId: string, body: unknown, actor: InventoryActor) {
    const input = parseInventory(itemCreateSchema, body);
    const { idempotency_key: key, ...payload } = input;
    const result = await this.operate(accountId, actor, key, 'item.create', payload, async (m, _op, ctx) => {
      await this.checkPhoto(m, accountId, input.photo_resource_id);
      const repo = m.getRepository(InventoryItem);
      if (await repo.existsBy({ account_id: accountId, sku: input.sku })) throw new ConflictException('같은 SKU 의 품목이 이미 있습니다.');
      const item = await repo.save(repo.create({
        account_id: accountId, sku: input.sku, name: input.name, model: input.model, kind: input.kind,
        unit: input.kind === 'unit' ? 'ea' : input.unit, category: input.category, description: input.description,
        photo_resource_id: input.photo_resource_id, reorder_point: input.reorder_point,
      }));
      ctx.entries.push({ kind: 'item_created', item_id: item.id, item_seq: 0, detail: JSON.stringify({ sku: item.sku, name: item.name, kind: item.kind, model: item.model, unit: item.unit }) });
      return item.id;
    });
    return { ...result, item: await this.itemSummary(accountId, result.result_ref!) };
  }

  async updateItem(accountId: string, itemId: string, body: unknown, actor: InventoryActor) {
    const input = parseInventory(itemUpdateSchema, body);
    const { idempotency_key: key, ...payload } = input;
    const result = await this.operate(accountId, actor, key, 'item.update', { item_id: itemId, ...payload }, async (m, _op, ctx) => {
      const item = await this.lockItem(m, accountId, itemId);
      if (item.revision !== input.revision) throw new ConflictException('품목이 다른 곳에서 바뀌었습니다. 새로 고친 뒤 다시 저장하세요.');
      const changes: Record<string, [unknown, unknown]> = {};
      const patch: Partial<InventoryItem> = {};
      for (const field of ['sku', 'name', 'model', 'unit', 'category', 'description', 'photo_resource_id', 'reorder_point', 'archived'] as const) {
        const value = input[field];
        if (value === undefined || value === item[field]) continue;
        if (field === 'unit' && item.kind === 'unit' && value !== 'ea') throw new BadRequestException('개체형 품목의 단위는 ea 입니다.');
        changes[field] = [item[field], value];
        (patch as any)[field] = value;
      }
      if (patch.sku && await m.getRepository(InventoryItem).existsBy({ account_id: accountId, sku: patch.sku, id: Not(item.id) })) {
        throw new ConflictException('같은 SKU 의 품목이 이미 있습니다.');
      }
      if (patch.photo_resource_id) await this.checkPhoto(m, accountId, patch.photo_resource_id);
      if (patch.archived === true) {
        const active = await m.getRepository(InventoryReservation).countBy({ item_id: item.id, account_id: accountId, status: 'active' });
        if (item.qty_on_hand || item.qty_reserved || item.qty_lent || active) {
          throw new ConflictException('재고 · 예약 · 대여가 남은 품목은 보관 처리할 수 없습니다. 출고 · 반납 · 예약 해제를 먼저 하세요.');
        }
      }
      const result = await m.createQueryBuilder().update(InventoryItem).set({ ...patch, revision: () => 'revision + 1' })
        .where('id = :id AND account_id = :account AND revision = :revision', { id: item.id, account: accountId, revision: item.revision }).execute();
      if (result.affected !== 1) throw new ConflictException('품목이 다른 곳에서 바뀌었습니다. 새로 고친 뒤 다시 저장하세요.');
      if (Object.keys(changes).length) {
        const kind = patch.archived === true ? 'item_archived' : patch.archived === false ? 'item_restored' : 'item_updated';
        ctx.entries.push({ kind, item_id: item.id, item_seq: item.stock_version, detail: JSON.stringify(changes) });
      }
      return item.id;
    });
    return { ...result, item: await this.itemSummary(accountId, itemId) };
  }

  async createLocation(accountId: string, body: unknown, actor: InventoryActor) {
    const input = parseInventory(locationCreateSchema, body);
    const { idempotency_key: key, ...payload } = input;
    const result = await this.operate(accountId, actor, key, 'location.create', payload, async (m, _op, ctx) => {
      const repo = m.getRepository(InventoryLocation);
      if (await repo.existsBy({ account_id: accountId, code: input.code })) throw new ConflictException('같은 코드의 위치가 이미 있습니다.');
      const location = await repo.save(repo.create({ account_id: accountId, code: input.code, name: input.name, description: input.description }));
      ctx.entries.push({ kind: 'location_created', location_id: location.id, detail: JSON.stringify({ code: location.code, name: location.name }) });
      return location.id;
    });
    return { ...result, location: locationView(await this.ds.getRepository(InventoryLocation).findOneByOrFail({ id: result.result_ref!, account_id: accountId })) };
  }

  async updateLocation(accountId: string, locationId: string, body: unknown, actor: InventoryActor) {
    const input = parseInventory(locationUpdateSchema, body);
    const { idempotency_key: key, ...payload } = input;
    const result = await this.operate(accountId, actor, key, 'location.update', { location_id: locationId, ...payload }, async (m, _op, ctx) => {
      const location = await m.findOne(InventoryLocation, {
        where: { id: locationId, account_id: accountId }, ...(this.postgres ? { lock: { mode: 'pessimistic_write' as const } } : {}),
      });
      if (!location) throw new NotFoundException('위치를 찾을 수 없습니다.');
      if (location.revision !== input.revision) throw new ConflictException('위치가 다른 곳에서 바뀌었습니다. 새로 고친 뒤 다시 저장하세요.');
      const changes: Record<string, [unknown, unknown]> = {};
      const patch: Partial<InventoryLocation> = {};
      for (const field of ['code', 'name', 'description', 'archived'] as const) {
        const value = input[field];
        if (value === undefined || value === location[field]) continue;
        changes[field] = [location[field], value]; (patch as any)[field] = value;
      }
      if (patch.code && await m.getRepository(InventoryLocation).existsBy({ account_id: accountId, code: patch.code, id: Not(location.id) })) {
        throw new ConflictException('같은 코드의 위치가 이미 있습니다.');
      }
      if (patch.archived === true) {
        const stocked = await m.getRepository(InventoryBalance).createQueryBuilder('b')
          .where('b.account_id = :account AND b.location_id = :location AND b.qty_on_hand > 0', { account: accountId, location: location.id }).getCount();
        if (stocked) throw new ConflictException('재고가 남은 위치는 보관 처리할 수 없습니다. 다른 위치로 옮긴 뒤 다시 시도하세요.');
      }
      const result = await m.createQueryBuilder().update(InventoryLocation).set({ ...patch, revision: () => 'revision + 1' })
        .where('id = :id AND account_id = :account AND revision = :revision', { id: location.id, account: accountId, revision: location.revision }).execute();
      if (result.affected !== 1) throw new ConflictException('위치가 다른 곳에서 바뀌었습니다. 새로 고친 뒤 다시 저장하세요.');
      if (Object.keys(changes).length) {
        const kind = patch.archived === true ? 'location_archived' : patch.archived === false ? 'location_restored' : 'location_updated';
        ctx.entries.push({ kind, location_id: location.id, detail: JSON.stringify(changes) });
      }
      return location.id;
    });
    return { ...result, location: locationView(await this.ds.getRepository(InventoryLocation).findOneByOrFail({ id: locationId, account_id: accountId })) };
  }

  // ─── 입고 · 출고 · 이동 · 실사 · 폐기 ──────────────────────────────────

  async recordMovement(accountId: string, body: unknown, actor: InventoryActor) {
    const input = parseInventory(movementSchema, body);
    const { idempotency_key: key, ...payload } = input;
    const result = await this.operate(accountId, actor, key, `movement.${input.kind}`, payload, async (m, _op, ctx) => {
      const item = await this.lockItem(m, accountId, input.item_id);
      if (item.archived) throw new ConflictException('보관 처리된 품목입니다. 먼저 복원하세요.');
      const note = input.note;
      if (item.kind === 'quantity') {
        if (input.serials || input.unit_ids) throw new BadRequestException('수량형 품목은 시리얼·개체 대신 quantity 를 씁니다.');
        switch (input.kind) {
          case 'receive': {
            const q = this.required(input.quantity, 'quantity');
            const location = await this.usableLocation(m, accountId, input.location_id);
            const after = await this.applyBalance(m, item, location.id, q);
            await this.applyItem(m, item, { on: q });
            ctx.entries.push({ kind: 'receive', ...this.snapshot(item), location_id: location.id, on_hand_delta: q, location_on_hand_after: after, note });
            break;
          }
          case 'issue': {
            const q = this.required(input.quantity, 'quantity');
            const location = await this.usableLocation(m, accountId, input.location_id);
            if (item.qty_on_hand - item.qty_reserved < q) throw new ConflictException(NO_STOCK);
            const after = await this.applyBalance(m, item, location.id, -q);
            await this.applyItem(m, item, { on: -q });
            ctx.entries.push({ kind: 'issue', ...this.snapshot(item), location_id: location.id, on_hand_delta: -q, location_on_hand_after: after, note });
            break;
          }
          case 'move': {
            const q = this.required(input.quantity, 'quantity');
            const from = await this.usableLocation(m, accountId, input.location_id, '출발 위치');
            const to = await this.usableLocation(m, accountId, input.to_location_id, '도착 위치');
            if (from.id === to.id) throw new BadRequestException('출발 위치와 도착 위치가 같습니다.');
            const fromAfter = await this.applyBalance(m, item, from.id, -q);
            const toAfter = await this.applyBalance(m, item, to.id, q);
            await this.applyItem(m, item, {});
            ctx.entries.push({ kind: 'move_out', ...this.snapshot(item), location_id: from.id, on_hand_delta: -q, location_on_hand_after: fromAfter, note });
            ctx.entries.push({ kind: 'move_in', ...this.snapshot(item), location_id: to.id, on_hand_delta: q, location_on_hand_after: toAfter, note });
            break;
          }
          case 'stocktake': {
            if (input.counted_quantity === undefined) throw new BadRequestException('counted_quantity 를 입력하세요.');
            const location = await this.usableLocation(m, accountId, input.location_id);
            const current = (await m.getRepository(InventoryBalance).findOneBy({ item_id: item.id, location_id: location.id, account_id: accountId }))?.qty_on_hand ?? 0;
            const delta = input.counted_quantity - current;
            if (item.qty_on_hand + delta - item.qty_reserved < 0) {
              throw new ConflictException('실사 수량을 반영하면 예약된 수량보다 보유 수량이 적어집니다. 예약을 먼저 줄이거나 해제하세요.');
            }
            const after = await this.applyBalance(m, item, location.id, delta);
            await this.applyItem(m, item, { on: delta });
            ctx.entries.push({ kind: 'adjust', ...this.snapshot(item), location_id: location.id, on_hand_delta: delta, location_on_hand_after: after, counted_qty: input.counted_quantity, note });
            break;
          }
          case 'retire':
            throw new BadRequestException('수량형 품목은 출고(issue)나 실사(stocktake)로 줄입니다.');
        }
        return item.id;
      }
      // 개체형
      if (input.kind === 'issue' || input.kind === 'stocktake') {
        throw new BadRequestException('개체형 품목은 개체별로 폐기(retire) · 대여 · 이동합니다.');
      }
      if (input.kind === 'receive') {
        const serials = input.serials ?? [];
        if (!serials.length) throw new BadRequestException('개체형 입고는 시리얼(serials)을 하나 이상 입력하세요.');
        if (input.quantity !== undefined && input.quantity !== serials.length) throw new BadRequestException('quantity 와 시리얼 개수가 다릅니다.');
        if (new Set(serials).size !== serials.length) throw new BadRequestException('같은 시리얼을 두 번 입력했습니다.');
        const location = await this.usableLocation(m, accountId, input.location_id);
        const units = m.getRepository(InventoryUnit);
        const duplicate = await units.findOne({ where: { item_id: item.id, serial: In(serials) }, select: ['serial'] });
        if (duplicate) throw new ConflictException(`이 품목에 시리얼 ${duplicate.serial} 개체가 이미 있습니다.`);
        const created: InventoryUnit[] = [];
        for (const serial of serials) created.push(await units.save(units.create({ account_id: accountId, item_id: item.id, serial, status: 'in_stock', location_id: location.id })));
        const after = await this.applyBalance(m, item, location.id, created.length);
        await this.applyItem(m, item, { on: created.length });
        let running = after - created.length;
        for (const unit of created) {
          running += 1;
          ctx.entries.push({ kind: 'receive', ...this.snapshot(item), location_id: location.id, unit_id: unit.id, on_hand_delta: 1, location_on_hand_after: running, note });
        }
        return item.id;
      }
      const units = await this.unitsOf(m, accountId, item, input.unit_ids);
      if (input.kind === 'move') {
        const to = await this.usableLocation(m, accountId, input.to_location_id, '도착 위치');
        if (input.location_id) await this.usableLocation(m, accountId, input.location_id, '출발 위치');
        const moves: EntryDraft[] = [];
        for (const unit of units) {
          if (unit.status !== 'in_stock' || !unit.location_id) throw new ConflictException(`개체 ${unit.serial} 은(는) 보관 중이 아닙니다.`);
          if (input.location_id && unit.location_id !== input.location_id) throw new ConflictException(`개체 ${unit.serial} 은(는) 출발 위치에 없습니다.`);
          if (unit.location_id === to.id) throw new BadRequestException(`개체 ${unit.serial} 은(는) 이미 도착 위치에 있습니다.`);
          const from = unit.location_id;
          const fromAfter = await this.applyBalance(m, item, from, -1);
          const toAfter = await this.applyBalance(m, item, to.id, 1);
          await this.updateUnit(m, unit, { location_id: to.id }, { status: 'in_stock', location_id: from });
          moves.push({ kind: 'move_out', location_id: from, unit_id: unit.id, on_hand_delta: -1, location_on_hand_after: fromAfter, note });
          moves.push({ kind: 'move_in', location_id: to.id, unit_id: unit.id, on_hand_delta: 1, location_on_hand_after: toAfter, note });
        }
        await this.applyItem(m, item, {});
        for (const entry of moves) ctx.entries.push({ ...entry, ...this.snapshot(item) });
        return item.id;
      }
      // retire
      const retired: EntryDraft[] = [];
      for (const unit of units) {
        if (unit.status !== 'in_stock' || !unit.location_id) throw new ConflictException(`개체 ${unit.serial} 은(는) 보관 중이 아닙니다. 반납한 뒤 폐기하세요.`);
        if (unit.reservation_id) throw new ConflictException(`개체 ${unit.serial} 은(는) 예약되어 있습니다. 예약을 먼저 해제하세요.`);
        const from = unit.location_id;
        const after = await this.applyBalance(m, item, from, -1);
        await this.updateUnit(m, unit, { status: 'retired', location_id: null }, { status: 'in_stock', location_id: from, reservation_id: null });
        retired.push({ kind: 'retire', location_id: from, unit_id: unit.id, on_hand_delta: -1, location_on_hand_after: after, note });
      }
      await this.applyItem(m, item, { on: -units.length });
      for (const entry of retired) ctx.entries.push({ ...entry, ...this.snapshot(item) });
      return item.id;
    });
    return { ...result, item: await this.itemSummary(accountId, input.item_id) };
  }

  private required(value: number | undefined, name: string): number {
    if (value === undefined) throw new BadRequestException(`${name} 를 입력하세요.`);
    return value;
  }

  private async unitsOf(m: EntityManager, accountId: string, item: InventoryItem, ids: string[] | undefined): Promise<InventoryUnit[]> {
    if (!ids?.length) throw new BadRequestException('개체(unit_ids)를 하나 이상 고르세요.');
    if (new Set(ids).size !== ids.length) throw new BadRequestException('같은 개체를 두 번 골랐습니다.');
    const units = await m.getRepository(InventoryUnit).find({ where: { id: In(ids), account_id: accountId, item_id: item.id }, order: { serial: 'ASC' } });
    if (units.length !== ids.length) throw new NotFoundException('이 품목의 개체를 찾을 수 없습니다.');
    return units;
  }

  /** 개체 상태를 기대값일 때만 바꾼다 — 품목 잠금 위의 이중 확인. */
  private async updateUnit(m: EntityManager, unit: InventoryUnit, patch: Partial<InventoryUnit>, expect: { status: InventoryUnit['status']; location_id?: string | null; reservation_id?: string | null }) {
    const qb = m.createQueryBuilder().update(InventoryUnit).set(patch)
      .where('id = :id AND account_id = :account AND status = :status', { id: unit.id, account: unit.account_id, status: expect.status });
    if (expect.location_id !== undefined) qb.andWhere(expect.location_id === null ? 'location_id IS NULL' : 'location_id = :location', { location: expect.location_id });
    if (expect.reservation_id !== undefined) qb.andWhere(expect.reservation_id === null ? 'reservation_id IS NULL' : 'reservation_id = :reservation', { reservation: expect.reservation_id });
    const result = await qb.execute();
    if (result.affected !== 1) throw new ConflictException(`개체 ${unit.serial} 의 상태가 이미 바뀌었습니다. 새로 고친 뒤 다시 시도하세요.`);
    Object.assign(unit, patch);
  }

  // ─── 대여 · 반납 ──────────────────────────────────────────────────────

  async lendUnit(accountId: string, unitId: string, body: unknown, actor: InventoryActor) {
    const input = parseInventory(lendSchema, body);
    const { idempotency_key: key, ...payload } = input;
    let itemId = '';
    const result = await this.operate(accountId, actor, key, 'unit.lend', { unit_id: unitId, ...payload }, async (m, _op, ctx) => {
      const peek = await m.getRepository(InventoryUnit).findOneBy({ id: unitId, account_id: accountId });
      if (!peek) throw new NotFoundException('개체를 찾을 수 없습니다.');
      const item = await this.lockItem(m, accountId, peek.item_id); itemId = item.id;
      if (item.archived) throw new ConflictException('보관 처리된 품목입니다.');
      const unit = await m.getRepository(InventoryUnit).findOneByOrFail({ id: unitId, account_id: accountId });
      if (unit.status !== 'in_stock' || !unit.location_id) throw new ConflictException(unit.status === 'lent' ? `개체 ${unit.serial} 은(는) 이미 대여 중입니다.` : `개체 ${unit.serial} 은(는) 보관 중이 아닙니다.`);
      let reservation: InventoryReservation | null = null;
      if (unit.reservation_id) {
        if (input.reservation_id !== unit.reservation_id) throw new ConflictException(`개체 ${unit.serial} 은(는) 프로젝트 예약에 잡혀 있습니다. 그 예약으로 대여하세요.`);
        reservation = await m.getRepository(InventoryReservation).findOneBy({ id: unit.reservation_id, account_id: accountId, status: 'active' });
        if (!reservation) throw new ConflictException('예약이 이미 닫혔습니다.');
      } else if (input.reservation_id) {
        throw new BadRequestException('이 개체는 그 예약에 잡혀 있지 않습니다.');
      }
      const from = unit.location_id;
      const after = await this.applyBalance(m, item, from, -1);
      await this.updateUnit(m, unit, { status: 'lent', location_id: null, reservation_id: null, borrower: input.borrower, lent_at: ctx.now, due_at: input.due_at ?? null },
        { status: 'in_stock', location_id: from, reservation_id: unit.reservation_id });
      await this.applyItem(m, item, { on: -1, lent: 1, reserved: reservation ? -1 : 0 });
      if (reservation) await this.settleReservation(m, reservation, 1, 'consumed', ctx.now);
      ctx.entries.push({
        kind: 'lend', ...this.snapshot(item), location_id: from, unit_id: unit.id, reservation_id: reservation?.id ?? null, project_id: reservation?.project_id ?? null,
        on_hand_delta: -1, lent_delta: 1, reserved_delta: reservation ? -1 : 0, location_on_hand_after: after, counterparty: input.borrower,
        note: input.note, detail: input.due_at ? JSON.stringify({ due_at: input.due_at }) : '',
      });
      return unit.id;
    });
    itemId ||= (await this.ds.getRepository(InventoryUnit).findOneByOrFail({ id: unitId, account_id: accountId })).item_id;
    return { ...result, item: await this.itemSummary(accountId, itemId), unit: unitView(await this.ds.getRepository(InventoryUnit).findOneByOrFail({ id: unitId, account_id: accountId })) };
  }

  async returnUnit(accountId: string, unitId: string, body: unknown, actor: InventoryActor) {
    const input = parseInventory(returnSchema, body);
    const { idempotency_key: key, ...payload } = input;
    const result = await this.operate(accountId, actor, key, 'unit.return', { unit_id: unitId, ...payload }, async (m, _op, ctx) => {
      const peek = await m.getRepository(InventoryUnit).findOneBy({ id: unitId, account_id: accountId });
      if (!peek) throw new NotFoundException('개체를 찾을 수 없습니다.');
      const item = await this.lockItem(m, accountId, peek.item_id);
      const unit = await m.getRepository(InventoryUnit).findOneByOrFail({ id: unitId, account_id: accountId });
      if (unit.status !== 'lent') throw new ConflictException(`개체 ${unit.serial} 은(는) 대여 중이 아닙니다.`);
      const location = await this.usableLocation(m, accountId, input.location_id, '반납 위치');
      const borrower = unit.borrower;
      const after = await this.applyBalance(m, item, location.id, 1);
      await this.updateUnit(m, unit, { status: 'in_stock', location_id: location.id, borrower: '', lent_at: null, due_at: null }, { status: 'lent' });
      await this.applyItem(m, item, { on: 1, lent: -1 });
      ctx.entries.push({ kind: 'return', ...this.snapshot(item), location_id: location.id, unit_id: unit.id, on_hand_delta: 1, lent_delta: -1, location_on_hand_after: after, counterparty: borrower, note: input.note });
      return unit.id;
    });
    const unit = await this.ds.getRepository(InventoryUnit).findOneByOrFail({ id: unitId, account_id: accountId });
    return { ...result, item: await this.itemSummary(accountId, unit.item_id), unit: unitView(unit) };
  }

  // ─── 프로젝트 예약 ────────────────────────────────────────────────────

  async reserve(accountId: string, body: unknown, actor: InventoryActor) {
    const input = parseInventory(reservationCreateSchema, body);
    const { idempotency_key: key, ...payload } = input;
    const result = await this.operate(accountId, actor, key, 'reservation.create', payload, async (m, _op, ctx) => {
      const project = await this.project(m, accountId, input.project_id);
      const item = await this.lockItem(m, accountId, input.item_id);
      if (item.archived) throw new ConflictException('보관 처리된 품목은 예약할 수 없습니다.');
      const repo = m.getRepository(InventoryReservation);
      const base = { account_id: accountId, project_id: project.id, item_id: item.id, needed_by: input.needed_by ?? '', note: input.note, requested_by: input.requester, created_by: actor.name.slice(0, 200) || actor.id, status: 'active' as const };
      if (item.kind === 'quantity') {
        if (input.unit_ids) throw new BadRequestException('수량형 품목은 quantity 로 예약합니다.');
        const q = this.required(input.quantity, 'quantity');
        if (item.qty_on_hand - item.qty_reserved < q) throw new ConflictException(NO_STOCK);
        await this.applyItem(m, item, { reserved: q });
        const reservation = await repo.save(repo.create({ ...base, quantity: q, remaining: q }));
        ctx.entries.push({ kind: 'reserve', ...this.snapshot(item), reservation_id: reservation.id, project_id: project.id, reserved_delta: q, note: input.note });
        return reservation.id;
      }
      let units: InventoryUnit[];
      if (input.unit_ids) {
        units = await this.unitsOf(m, accountId, item, input.unit_ids);
        if (input.quantity !== undefined && input.quantity !== units.length) throw new BadRequestException('quantity 와 고른 개체 수가 다릅니다.');
        for (const unit of units) {
          if (unit.status !== 'in_stock') throw new ConflictException(`개체 ${unit.serial} 은(는) 보관 중이 아닙니다.`);
          if (unit.reservation_id) throw new ConflictException(`개체 ${unit.serial} 은(는) 이미 다른 예약에 잡혀 있습니다.`);
        }
      } else {
        const q = this.required(input.quantity, 'quantity');
        units = await m.getRepository(InventoryUnit).find({ where: { account_id: accountId, item_id: item.id, status: 'in_stock', reservation_id: IsNull() }, order: { serial: 'ASC' }, take: q });
        if (units.length < q) throw new ConflictException(NO_STOCK);
      }
      await this.applyItem(m, item, { reserved: units.length });
      const reservation = await repo.save(repo.create({ ...base, quantity: units.length, remaining: units.length }));
      for (const unit of units) {
        await this.updateUnit(m, unit, { reservation_id: reservation.id }, { status: 'in_stock', reservation_id: null });
        ctx.entries.push({ kind: 'reserve', ...this.snapshot(item), reservation_id: reservation.id, project_id: project.id, unit_id: unit.id, location_id: unit.location_id, reserved_delta: 1, note: input.note });
      }
      return reservation.id;
    });
    return { ...result, ...(await this.reservationDetail(accountId, result.result_ref!)) };
  }

  /**
   * 프로젝트 예약 만들기의 공용 진입점 — 화면(REST) · MCP · 비서(Assistant)가 모두 이것을 부른다.
   * 호출자의 권한을 그대로 확인한다(inventory.manage). 계정 접근(account_id 가 호출자의 접근 가능
   * 계정인지)은 호출 계층이 이미 확인한 값을 넘긴다 — REST 는 AccountAccessService, MCP 는 키의 계정.
   * 같은 idempotency_key 의 재시도는 처음 만든 예약과 링크를 돌려준다.
   */
  async requestReservation(accountId: string, principal: InventoryPrincipal, body: unknown) {
    assertInventoryWriter(principal);
    const result = await this.reserve(accountId, body, { type: principal.type, id: principal.id, name: principal.name });
    return { ...result, link: inventoryReservationLink(result.reservation.id) };
  }

  async releaseReservation(accountId: string, reservationId: string, body: unknown, actor: InventoryActor) {
    const input = parseInventory(reservationReleaseSchema, body);
    const { idempotency_key: key, ...payload } = input;
    const result = await this.operate(accountId, actor, key, 'reservation.release', { reservation_id: reservationId, ...payload }, async (m, _op, ctx) => {
      const { item, reservation } = await this.lockReservation(m, accountId, reservationId);
      if (item.kind === 'quantity') {
        if (input.unit_ids) throw new BadRequestException('수량형 예약은 quantity 로 해제합니다.');
        const q = input.quantity ?? reservation.remaining;
        if (q > reservation.remaining) throw new ConflictException('남은 예약 수량보다 많이 해제할 수 없습니다.');
        await this.applyItem(m, item, { reserved: -q });
        await this.settleReservation(m, reservation, q, 'released', ctx.now);
        ctx.entries.push({ kind: 'release', ...this.snapshot(item), reservation_id: reservation.id, project_id: reservation.project_id, reserved_delta: -q, note: input.note });
        return reservation.id;
      }
      const held = await m.getRepository(InventoryUnit).find({ where: { account_id: accountId, reservation_id: reservation.id }, order: { serial: 'ASC' } });
      let units = held;
      if (input.unit_ids) {
        units = held.filter(u => input.unit_ids!.includes(u.id));
        if (units.length !== input.unit_ids.length) throw new NotFoundException('이 예약에 잡힌 개체가 아닙니다.');
      } else if (input.quantity !== undefined) {
        if (input.quantity > held.length) throw new ConflictException('남은 예약 수량보다 많이 해제할 수 없습니다.');
        units = held.slice(0, input.quantity);
      }
      if (!units.length) throw new ConflictException('해제할 개체가 없습니다.');
      for (const unit of units) await this.updateUnit(m, unit, { reservation_id: null }, { status: 'in_stock', reservation_id: reservation.id });
      await this.applyItem(m, item, { reserved: -units.length });
      await this.settleReservation(m, reservation, units.length, 'released', ctx.now);
      for (const unit of units) ctx.entries.push({ kind: 'release', ...this.snapshot(item), reservation_id: reservation.id, project_id: reservation.project_id, unit_id: unit.id, location_id: unit.location_id, reserved_delta: -1, note: input.note });
      return reservation.id;
    });
    return { ...result, ...(await this.reservationDetail(accountId, reservationId)) };
  }

  /** 수량형 예약분을 실제로 사용(출고)한다. 개체형은 대여(lend)로 예약을 소진한다. */
  async consumeReservation(accountId: string, reservationId: string, body: unknown, actor: InventoryActor) {
    const input = parseInventory(reservationConsumeSchema, body);
    const { idempotency_key: key, ...payload } = input;
    const result = await this.operate(accountId, actor, key, 'reservation.consume', { reservation_id: reservationId, ...payload }, async (m, _op, ctx) => {
      const { item, reservation } = await this.lockReservation(m, accountId, reservationId);
      if (item.kind !== 'quantity') throw new BadRequestException('개체형 예약은 개체를 그 예약으로 대여해 사용합니다.');
      if (input.quantity > reservation.remaining) throw new ConflictException('남은 예약 수량보다 많이 사용할 수 없습니다.');
      const location = await this.usableLocation(m, accountId, input.location_id);
      const after = await this.applyBalance(m, item, location.id, -input.quantity);
      await this.applyItem(m, item, { on: -input.quantity, reserved: -input.quantity });
      await this.settleReservation(m, reservation, input.quantity, 'consumed', ctx.now);
      ctx.entries.push({
        kind: 'consume', ...this.snapshot(item), reservation_id: reservation.id, project_id: reservation.project_id, location_id: location.id,
        on_hand_delta: -input.quantity, reserved_delta: -input.quantity, location_on_hand_after: after, note: input.note,
      });
      return reservation.id;
    });
    return { ...result, ...(await this.reservationDetail(accountId, reservationId)) };
  }

  // ─── 읽기 ────────────────────────────────────────────────────────────

  private async projectNames(accountId: string, ids: (string | null | undefined)[]): Promise<Map<string, string>> {
    const wanted = [...new Set(ids.filter((id): id is string => !!id))];
    if (!wanted.length) return new Map();
    const rows = await this.ds.getRepository(Project).find({ where: { id: In(wanted), account_id: accountId }, select: ['id', 'name'] });
    return new Map(rows.map(p => [p.id, p.name]));
  }

  async itemSummary(accountId: string, itemId: string) {
    const item = await this.ds.getRepository(InventoryItem).findOneBy({ id: itemId, account_id: accountId });
    if (!item) throw new NotFoundException('품목을 찾을 수 없습니다.');
    return itemView(item);
  }

  async listItems(accountId: string, query: unknown) {
    const input = parseInventory(itemListSchema, query);
    const locations = await this.ds.getRepository(InventoryLocation).find({ where: { account_id: accountId }, order: { archived: 'ASC', name: 'ASC' } });
    const qb = this.ds.getRepository(InventoryItem).createQueryBuilder('i').where('i.account_id = :account', { account: accountId });
    if (!input.include_archived) qb.andWhere('i.archived = :archived', { archived: false });
    if (input.kind) qb.andWhere('i.kind = :kind', { kind: input.kind });
    // 품목 id 는 uuid, 참조 컬럼은 varchar 다(Postgres 는 암묵 비교를 하지 않는다).
    if (input.location_id) {
      qb.andWhere('CAST(i.id AS VARCHAR) IN (SELECT b.item_id FROM inventory_balances b WHERE b.account_id = :account AND b.location_id = :location AND b.qty_on_hand > 0)', { location: input.location_id });
    }
    if (input.q) {
      const needle = `%${input.q.toLowerCase().replace(/[\\%_]/g, c => `\\${c}`)}%`;
      const matchingLocations = locations.filter(l => `${l.code} ${l.name}`.toLowerCase().includes(input.q!.toLowerCase())).map(l => l.id);
      const conditions = ["LOWER(i.name) LIKE :needle ESCAPE '\\'", "LOWER(i.sku) LIKE :needle ESCAPE '\\'", "LOWER(i.model) LIKE :needle ESCAPE '\\'", "LOWER(i.category) LIKE :needle ESCAPE '\\'",
        "CAST(i.id AS VARCHAR) IN (SELECT u.item_id FROM inventory_units u WHERE u.account_id = :account AND LOWER(u.serial) LIKE :needle ESCAPE '\\')"];
      if (matchingLocations.length) conditions.push('CAST(i.id AS VARCHAR) IN (SELECT b2.item_id FROM inventory_balances b2 WHERE b2.account_id = :account AND b2.qty_on_hand > 0 AND b2.location_id IN (:...matchingLocations))');
      qb.andWhere(`(${conditions.join(' OR ')})`, { needle, matchingLocations });
    }
    const items = await qb.orderBy('i.name', 'ASC').addOrderBy('i.sku', 'ASC').take(input.limit).getMany();
    const balances = items.length
      ? await this.ds.getRepository(InventoryBalance).find({ where: { account_id: accountId, item_id: In(items.map(i => i.id)) }, order: { qty_on_hand: 'DESC' } })
      : [];
    const locationById = new Map(locations.map(l => [l.id, l]));
    const byItem = new Map<string, Array<{ location_id: string; code: string; name: string; qty_on_hand: number }>>();
    for (const b of balances) {
      if (b.qty_on_hand <= 0) continue;
      const l = locationById.get(b.location_id);
      const list = byItem.get(b.item_id) ?? [];
      list.push({ location_id: b.location_id, code: l?.code ?? '', name: l?.name ?? '', qty_on_hand: b.qty_on_hand });
      byItem.set(b.item_id, list);
    }
    const [activeReservations, lentUnits, totalItems, lowStock] = await Promise.all([
      this.ds.getRepository(InventoryReservation).countBy({ account_id: accountId, status: 'active' }),
      this.ds.getRepository(InventoryUnit).countBy({ account_id: accountId, status: 'lent' }),
      this.ds.getRepository(InventoryItem).countBy({ account_id: accountId, archived: false }),
      this.ds.getRepository(InventoryItem).createQueryBuilder('i')
        .where('i.account_id = :account AND i.archived = :archived AND i.reorder_point > 0 AND i.qty_on_hand - i.qty_reserved <= i.reorder_point', { account: accountId, archived: false })
        .getCount(),
    ]);
    return {
      account_id: accountId,
      items: items.map(item => ({ ...itemView(item), locations: byItem.get(item.id) ?? [] })),
      locations: locations.map(locationView),
      summary: { items: totalItems, low_stock: lowStock, active_reservations: activeReservations, lent_units: lentUnits },
      truncated: items.length >= input.limit,
    };
  }

  /**
   * 읽기 전용 재고 조회 — 비서 · MCP · 화면 검색이 함께 쓴다. 품목 이름 · SKU · 모델 · 시리얼, 위치 코드 · 이름으로
   * 찾고 가용 · 예약 · 보유 수량과 품목 링크를 돌려준다. 아무 기록도 만들지 않는다.
   */
  async lookupStock(accountId: string, query: unknown) {
    const input = parseInventory(stockLookupSchema, query);
    const found = await this.listItems(accountId, { q: input.q, limit: input.limit });
    return {
      query: input.q,
      matches: found.items.map(item => ({
        item_id: item.id, sku: item.sku, name: item.name, model: item.model, kind: item.kind, unit: item.unit,
        available: item.available, reserved: item.qty_reserved, on_hand: item.qty_on_hand, lent: item.qty_lent, low_stock: item.low_stock,
        locations: item.locations.map(l => ({ location_id: l.location_id, code: l.code, name: l.name, on_hand: l.qty_on_hand })),
        link: item.link,
      })),
      truncated: found.truncated,
    };
  }

  async getItem(accountId: string, itemId: string) {
    const item = await this.ds.getRepository(InventoryItem).findOneBy({ id: itemId, account_id: accountId });
    if (!item) throw new NotFoundException('품목을 찾을 수 없습니다.');
    const [balances, units, reservations, history] = await Promise.all([
      this.ds.getRepository(InventoryBalance).find({ where: { account_id: accountId, item_id: itemId } }),
      this.ds.getRepository(InventoryUnit).find({ where: { account_id: accountId, item_id: itemId }, order: { status: 'ASC', serial: 'ASC' } }),
      this.ds.getRepository(InventoryReservation).find({ where: { account_id: accountId, item_id: itemId, status: 'active' }, order: { created_at: 'ASC' } }),
      this.history(accountId, { item_id: itemId, limit: 30 }),
    ]);
    const locationIds = [...new Set([...balances.map(b => b.location_id), ...units.map(u => u.location_id).filter((id): id is string => !!id)])];
    const locations = locationIds.length ? await this.ds.getRepository(InventoryLocation).find({ where: { id: In(locationIds), account_id: accountId } }) : [];
    const locationById = new Map(locations.map(l => [l.id, l]));
    const projects = await this.projectNames(accountId, reservations.map(r => r.project_id));
    return {
      item: itemView(item),
      balances: balances.filter(b => b.qty_on_hand > 0).sort((a, b) => b.qty_on_hand - a.qty_on_hand)
        .map(b => ({ location_id: b.location_id, code: locationById.get(b.location_id)?.code ?? '', name: locationById.get(b.location_id)?.name ?? '', archived: !!locationById.get(b.location_id)?.archived, qty_on_hand: b.qty_on_hand })),
      units: units.map(u => ({ ...unitView(u), location_code: u.location_id ? locationById.get(u.location_id)?.code ?? '' : '', location_name: u.location_id ? locationById.get(u.location_id)?.name ?? '' : '' })),
      reservations: reservations.map(r => ({ ...reservationView(r), project_name: projects.get(r.project_id) ?? null, units: units.filter(u => u.reservation_id === r.id).map(u => ({ id: u.id, serial: u.serial })) })),
      history: history.entries,
    };
  }

  async listLocations(accountId: string) {
    const locations = await this.ds.getRepository(InventoryLocation).find({ where: { account_id: accountId }, order: { archived: 'ASC', name: 'ASC' } });
    const totals = await this.ds.getRepository(InventoryBalance).createQueryBuilder('b')
      .select('b.location_id', 'location_id').addSelect('COUNT(*)', 'items').addSelect('SUM(b.qty_on_hand)', 'quantity')
      .where('b.account_id = :account AND b.qty_on_hand > 0', { account: accountId }).groupBy('b.location_id').getRawMany();
    const byLocation = new Map(totals.map(t => [t.location_id, { items: Number(t.items), quantity: Number(t.quantity) }]));
    return { locations: locations.map(l => ({ ...locationView(l), item_count: byLocation.get(l.id)?.items ?? 0, total_quantity: byLocation.get(l.id)?.quantity ?? 0 })) };
  }

  async reservationDetail(accountId: string, reservationId: string) {
    const reservation = await this.ds.getRepository(InventoryReservation).findOneBy({ id: reservationId, account_id: accountId });
    if (!reservation) throw new NotFoundException('예약을 찾을 수 없습니다.');
    const [rows] = await Promise.all([this.decorateReservations(accountId, [reservation])]);
    return { reservation: rows[0], item: await this.itemSummary(accountId, reservation.item_id) };
  }

  private async decorateReservations(accountId: string, reservations: InventoryReservation[]) {
    const itemIds = [...new Set(reservations.map(r => r.item_id))];
    const [items, units, projects] = await Promise.all([
      itemIds.length ? this.ds.getRepository(InventoryItem).find({ where: { id: In(itemIds), account_id: accountId } }) : Promise.resolve([] as InventoryItem[]),
      reservations.length ? this.ds.getRepository(InventoryUnit).find({ where: { account_id: accountId, reservation_id: In(reservations.map(r => r.id)) }, order: { serial: 'ASC' } }) : Promise.resolve([] as InventoryUnit[]),
      this.projectNames(accountId, reservations.map(r => r.project_id)),
    ]);
    const itemById = new Map(items.map(i => [i.id, i]));
    return reservations.map(r => {
      const item = itemById.get(r.item_id);
      return {
        ...reservationView(r), project_name: projects.get(r.project_id) ?? null,
        item: item ? { id: item.id, sku: item.sku, name: item.name, model: item.model, kind: item.kind, unit: item.unit, photo_resource_id: item.photo_resource_id } : null,
        units: units.filter(u => u.reservation_id === r.id).map(u => ({ id: u.id, serial: u.serial, location_id: u.location_id })),
      };
    });
  }

  async listReservations(accountId: string, query: unknown) {
    const input = parseInventory(reservationListSchema, query);
    const where: Record<string, unknown> = { account_id: accountId };
    if (input.status !== 'all') where.status = input.status;
    if (input.project_id) where.project_id = input.project_id;
    if (input.item_id) where.item_id = input.item_id;
    const rows = await this.ds.getRepository(InventoryReservation).find({ where, order: { created_at: 'DESC', id: 'ASC' }, take: input.limit });
    return { reservations: await this.decorateReservations(accountId, rows) };
  }

  async listLoans(accountId: string) {
    const units = await this.ds.getRepository(InventoryUnit).find({ where: { account_id: accountId, status: 'lent' }, order: { lent_at: 'ASC', serial: 'ASC' } });
    const items = units.length ? await this.ds.getRepository(InventoryItem).find({ where: { id: In([...new Set(units.map(u => u.item_id))]), account_id: accountId } }) : [];
    const itemById = new Map(items.map(i => [i.id, i]));
    // 대여를 시작한 원장 행에서 프로젝트를 찾는다(예약으로 대여했을 때).
    const lendEntries = units.length ? await this.ds.getRepository(InventoryLedgerEntry).find({ where: { account_id: accountId, kind: 'lend', unit_id: In(units.map(u => u.id)) }, order: { created_at: 'DESC' } }) : [];
    const projectByUnit = new Map<string, string | null>();
    for (const e of lendEntries) if (e.unit_id && !projectByUnit.has(e.unit_id)) projectByUnit.set(e.unit_id, e.project_id);
    const projects = await this.projectNames(accountId, [...projectByUnit.values()]);
    return {
      loans: units.map(u => {
        const item = itemById.get(u.item_id);
        const projectId = projectByUnit.get(u.id) ?? null;
        return { ...unitView(u), item: item ? { id: item.id, sku: item.sku, name: item.name, model: item.model, photo_resource_id: item.photo_resource_id } : null, project_id: projectId, project_name: projectId ? projects.get(projectId) ?? null : null };
      }),
    };
  }

  async history(accountId: string, query: unknown) {
    const input = parseInventory(historyListSchema, query);
    const where: Record<string, unknown> = { account_id: accountId };
    for (const key of ['item_id', 'project_id', 'location_id', 'reservation_id'] as const) if (input[key]) where[key] = input[key];
    const rows = await this.ds.getRepository(InventoryLedgerEntry).find({ where, order: { created_at: 'DESC', operation_id: 'ASC', line: 'DESC' }, take: input.limit + 1, skip: input.offset });
    const page = rows.slice(0, input.limit);
    const ids = (key: 'item_id' | 'location_id' | 'unit_id') => [...new Set(page.map(e => e[key]).filter((id): id is string => !!id))];
    const [items, locations, units, projects] = await Promise.all([
      ids('item_id').length ? this.ds.getRepository(InventoryItem).find({ where: { id: In(ids('item_id')), account_id: accountId }, select: ['id', 'sku', 'name', 'unit', 'kind'] }) : Promise.resolve([] as InventoryItem[]),
      ids('location_id').length ? this.ds.getRepository(InventoryLocation).find({ where: { id: In(ids('location_id')), account_id: accountId }, select: ['id', 'code', 'name'] }) : Promise.resolve([] as InventoryLocation[]),
      ids('unit_id').length ? this.ds.getRepository(InventoryUnit).find({ where: { id: In(ids('unit_id')), account_id: accountId }, select: ['id', 'serial'] }) : Promise.resolve([] as InventoryUnit[]),
      this.projectNames(accountId, page.map(e => e.project_id)),
    ]);
    const item = new Map(items.map(i => [i.id, i])); const location = new Map(locations.map(l => [l.id, l])); const unit = new Map(units.map(u => [u.id, u]));
    return {
      entries: page.map(e => ({
        ...entryView(e),
        item_sku: e.item_id ? item.get(e.item_id)?.sku ?? null : null, item_name: e.item_id ? item.get(e.item_id)?.name ?? null : null, item_unit: e.item_id ? item.get(e.item_id)?.unit ?? null : null,
        location_code: e.location_id ? location.get(e.location_id)?.code ?? null : null, location_name: e.location_id ? location.get(e.location_id)?.name ?? null : null,
        unit_serial: e.unit_id ? unit.get(e.unit_id)?.serial ?? null : null, project_name: e.project_id ? projects.get(e.project_id) ?? null : null,
      })),
      next_offset: rows.length > input.limit ? input.offset + input.limit : null,
    };
  }

  /**
   * 집계와 원장을 대조한다 — 품목 · 위치 잔량 · 예약 remaining 이 원장 델타 합과 같은지, 개체형은 개체 상태
   * 수와도 같은지. 불일치는 고치지 않고 보고만 한다(원장이 기준이다).
   */
  async reconcile(accountId: string) {
    const ledger = this.ds.getRepository(InventoryLedgerEntry);
    const sums = await ledger.createQueryBuilder('e').select('e.item_id', 'item_id')
      .addSelect('SUM(e.on_hand_delta)', 'on_hand').addSelect('SUM(e.reserved_delta)', 'reserved').addSelect('SUM(e.lent_delta)', 'lent')
      .where('e.account_id = :account AND e.item_id IS NOT NULL', { account: accountId }).groupBy('e.item_id').getRawMany();
    const byLocation = await ledger.createQueryBuilder('e').select('e.item_id', 'item_id').addSelect('e.location_id', 'location_id').addSelect('SUM(e.on_hand_delta)', 'on_hand')
      .where('e.account_id = :account AND e.item_id IS NOT NULL AND e.location_id IS NOT NULL', { account: accountId }).groupBy('e.item_id').addGroupBy('e.location_id').getRawMany();
    const byReservation = await ledger.createQueryBuilder('e').select('e.reservation_id', 'reservation_id').addSelect('SUM(e.reserved_delta)', 'reserved')
      .where('e.account_id = :account AND e.reservation_id IS NOT NULL', { account: accountId }).groupBy('e.reservation_id').getRawMany();
    const [items, balances, reservations, units] = await Promise.all([
      this.ds.getRepository(InventoryItem).find({ where: { account_id: accountId } }),
      this.ds.getRepository(InventoryBalance).find({ where: { account_id: accountId } }),
      this.ds.getRepository(InventoryReservation).find({ where: { account_id: accountId } }),
      this.ds.getRepository(InventoryUnit).find({ where: { account_id: accountId } }),
    ]);
    const mismatches: Array<{ scope: string; id: string; field: string; stored: number; expected: number }> = [];
    const check = (scope: string, id: string, field: string, stored: number, expected: number) => { if (stored !== expected) mismatches.push({ scope, id, field, stored, expected }); };
    const itemSums = new Map(sums.map(s => [s.item_id, s]));
    for (const item of items) {
      const s = itemSums.get(item.id);
      check('item', item.id, 'qty_on_hand', item.qty_on_hand, Number(s?.on_hand ?? 0));
      check('item', item.id, 'qty_reserved', item.qty_reserved, Number(s?.reserved ?? 0));
      check('item', item.id, 'qty_lent', item.qty_lent, Number(s?.lent ?? 0));
      if (item.kind === 'unit') {
        const mine = units.filter(u => u.item_id === item.id);
        check('item', item.id, 'units_in_stock', mine.filter(u => u.status === 'in_stock').length, item.qty_on_hand);
        check('item', item.id, 'units_lent', mine.filter(u => u.status === 'lent').length, item.qty_lent);
        check('item', item.id, 'units_reserved', mine.filter(u => u.status === 'in_stock' && u.reservation_id).length, item.qty_reserved);
      }
    }
    const balanceKey = (itemId: string, locationId: string) => `${itemId}:${locationId}`;
    const ledgerBalance = new Map(byLocation.map(b => [balanceKey(b.item_id, b.location_id), Number(b.on_hand)]));
    const seen = new Set<string>();
    for (const b of balances) {
      const key = balanceKey(b.item_id, b.location_id); seen.add(key);
      check('balance', key, 'qty_on_hand', b.qty_on_hand, ledgerBalance.get(key) ?? 0);
    }
    for (const [key, expected] of ledgerBalance) if (!seen.has(key) && expected !== 0) check('balance', key, 'qty_on_hand', 0, expected);
    const unitItems = new Set(items.filter(i => i.kind === 'unit').map(i => i.id));
    for (const b of balances.filter(b => unitItems.has(b.item_id))) {
      check('balance', balanceKey(b.item_id, b.location_id), 'units_at_location', units.filter(u => u.item_id === b.item_id && u.status === 'in_stock' && u.location_id === b.location_id).length, b.qty_on_hand);
    }
    const reservationSums = new Map(byReservation.map(r => [r.reservation_id, Number(r.reserved)]));
    for (const r of reservations) check('reservation', r.id, 'remaining', r.remaining, reservationSums.get(r.id) ?? 0);
    return { ok: mismatches.length === 0, checked: { items: items.length, balances: balances.length, reservations: reservations.length, units: units.length }, mismatches };
  }

  /** 내보내기용 전체 데이터. 비밀 값이 없는 재고 테이블과 프로젝트 이름만 읽는다. */
  async exportDataset(accountId: string) {
    const [items, locations, balances, units, reservations, entries] = await Promise.all([
      this.ds.getRepository(InventoryItem).find({ where: { account_id: accountId }, order: { name: 'ASC', sku: 'ASC' } }),
      this.ds.getRepository(InventoryLocation).find({ where: { account_id: accountId }, order: { name: 'ASC' } }),
      this.ds.getRepository(InventoryBalance).find({ where: { account_id: accountId } }),
      this.ds.getRepository(InventoryUnit).find({ where: { account_id: accountId }, order: { serial: 'ASC' } }),
      this.ds.getRepository(InventoryReservation).find({ where: { account_id: accountId }, order: { created_at: 'DESC' } }),
      this.ds.getRepository(InventoryLedgerEntry).find({ where: { account_id: accountId }, order: { created_at: 'ASC', operation_id: 'ASC', line: 'ASC' } }),
    ]);
    const projects = await this.projectNames(accountId, [...reservations.map(r => r.project_id), ...entries.map(e => e.project_id)]);
    return { items, locations, balances, units, reservations, entries, projects };
  }

  /** 프로젝트 삭제 확인용 — 진행 중인 예약 수. */
  async activeReservationsForProject(projectId: string): Promise<number> {
    return this.ds.getRepository(InventoryReservation).countBy({ project_id: projectId, status: 'active' });
  }
}

/** 쓰기 권한을 판단할 호출자 — REST 의 로그인 사용자, MCP 의 계정 소유자(위임), 비서의 호출자. */
export interface InventoryPrincipal { type: 'user' | 'agent'; id: string; name: string; role: string; permissions: string[] }
export function canWriteInventory(principal: Pick<InventoryPrincipal, 'role' | 'permissions'> | null | undefined): boolean {
  return !!principal && hasPermission(principal.role, principal.permissions || [], PERMISSIONS.MANAGE_INVENTORY);
}
export function assertInventoryWriter(principal: InventoryPrincipal | null | undefined): asserts principal is InventoryPrincipal {
  if (!canWriteInventory(principal)) throw new ForbiddenException(`Permission required: ${PERMISSIONS.MANAGE_INVENTORY}`);
}

export { entryView as inventoryEntryView, locationView as inventoryLocationView, unitView as inventoryUnitView, reservationView as inventoryReservationView };
export const INVENTORY_LEDGER_KINDS = ['item_created', 'item_updated', 'item_archived', 'item_restored', 'location_created', 'location_updated', 'location_archived', 'location_restored',
  'receive', 'issue', 'move_out', 'move_in', 'adjust', 'retire', 'lend', 'return', 'reserve', 'release', 'consume'] as const;
export type { InventoryActor };
