/**
 * Inventory 입력 계약(docs/inventory.md). REST 와 MCP 가 같은 스키마를 쓴다.
 * 쓰기 요청은 모두 idempotency_key 를 받는다 — 같은 키 · 같은 내용의 재시도는 원래 결과를 돌려준다.
 */
import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';

export const INVENTORY_KINDS = ['quantity', 'unit'] as const;
export const MOVEMENT_KINDS = ['receive', 'issue', 'move', 'stocktake', 'retire'] as const;
export type MovementKind = typeof MOVEMENT_KINDS[number];
export const RESERVATION_STATUSES = ['active', 'fulfilled', 'released'] as const;
/** 한 품목·위치에 둘 수 있는 최대 수량 — integer 컬럼(2^31-1) 안에서 합계가 넘치지 않게 둔다. */
export const MAX_QUANTITY = 1_000_000_000;
export const MAX_SERIALS_PER_REQUEST = 200;

/**
 * 물품 정보에는 비밀 값을 두지 않는다 — 장비 로그인 정보는 비밀번호 관리자의 몫이다.
 * 흔한 비밀 형태를 발견하면 저장 전에 거절해 원장 · 내보내기 · MCP 결과로 새지 않게 한다.
 */
const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:password|passwd|pwd|passcode|pin)\s*[:=]\s*\S+/i,
  /(?:비밀번호|암호|패스워드)\s*[:=]\s*\S+/,
  /\b(?:api[_-]?key|secret|token|access[_-]?key)\s*[:=]\s*\S{6,}/i,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/,
];
export function looksLikeSecret(value: string): boolean {
  return SECRET_PATTERNS.some(pattern => pattern.test(value));
}
const SECRET_MESSAGE = '비밀번호·키 같은 비밀 값은 물품 정보에 저장할 수 없습니다. 설정 → 비밀번호 관리자를 사용하세요.';

const text = (max: number) => z.string().trim().max(max).refine(v => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(v), '제어 문자는 쓸 수 없습니다.')
  .refine(v => !looksLikeSecret(v), SECRET_MESSAGE);
const label = (max: number) => text(max).pipe(z.string().min(1));
const singleLine = (max: number) => label(max).refine(v => !/[\r\n\t]/.test(v), '한 줄로 입력하세요.');
const uuid = z.string().uuid();
const quantity = z.number().int().positive().max(MAX_QUANTITY);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(v => {
  const parsed = new Date(`${v}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === v;
}, '날짜를 YYYY-MM-DD 로 입력하세요.');

/** 재시도해도 같은 값이어야 한다 — 화면은 제출 한 번마다 UUID 하나를 만든다. */
export const idempotencyKeySchema = z.string().trim().min(8).max(200).regex(/^[A-Za-z0-9._:-]+$/, 'idempotency_key 는 영문·숫자·._:- 만 씁니다.');

export const itemCreateSchema = z.object({
  idempotency_key: idempotencyKeySchema,
  sku: singleLine(64),
  name: singleLine(200),
  model: text(120).default(''),
  kind: z.enum(INVENTORY_KINDS),
  unit: singleLine(20).default('ea'),
  category: text(80).default(''),
  description: text(2000).default(''),
  photo_resource_id: uuid.nullable().default(null),
  reorder_point: z.number().int().min(0).max(MAX_QUANTITY).default(0),
});
export const itemUpdateSchema = z.object({
  idempotency_key: idempotencyKeySchema,
  revision: z.number().int().nonnegative(),
  sku: singleLine(64).optional(),
  name: singleLine(200).optional(),
  model: text(120).optional(),
  unit: singleLine(20).optional(),
  category: text(80).optional(),
  description: text(2000).optional(),
  photo_resource_id: uuid.nullable().optional(),
  reorder_point: z.number().int().min(0).max(MAX_QUANTITY).optional(),
  archived: z.boolean().optional(),
});
export const locationCreateSchema = z.object({
  idempotency_key: idempotencyKeySchema,
  code: singleLine(40),
  name: singleLine(120),
  description: text(1000).default(''),
});
export const locationUpdateSchema = z.object({
  idempotency_key: idempotencyKeySchema,
  revision: z.number().int().nonnegative(),
  code: singleLine(40).optional(),
  name: singleLine(120).optional(),
  description: text(1000).optional(),
  archived: z.boolean().optional(),
});

/**
 * receive  입고: 수량형은 quantity, 개체형은 serials(개체 등록)를 location_id 에 넣는다.
 * issue    출고·사용: 수량형만. 예약되지 않은 가용 수량에서 뺀다(예약분은 예약의 consume 으로 쓴다).
 * move     이동: 수량형은 quantity, 개체형은 unit_ids 를 location_id → to_location_id 로 옮긴다.
 * stocktake 실사: 수량형만. 그 위치에서 센 수량(counted_quantity)으로 맞추고 차이를 원장에 남긴다.
 * retire   폐기·분실: 개체형 unit_ids 를 재고에서 뺀다(예약·대여 중이 아닌 개체만).
 */
export const movementSchema = z.object({
  idempotency_key: idempotencyKeySchema,
  kind: z.enum(MOVEMENT_KINDS),
  item_id: uuid,
  location_id: uuid.optional(),
  to_location_id: uuid.optional(),
  quantity: quantity.optional(),
  counted_quantity: z.number().int().min(0).max(MAX_QUANTITY).optional(),
  serials: z.array(singleLine(120)).min(1).max(MAX_SERIALS_PER_REQUEST).optional(),
  unit_ids: z.array(uuid).min(1).max(MAX_SERIALS_PER_REQUEST).optional(),
  note: text(1000).default(''),
});
export const lendSchema = z.object({
  idempotency_key: idempotencyKeySchema,
  borrower: singleLine(120),
  due_at: date.optional(),
  reservation_id: uuid.optional(),
  note: text(1000).default(''),
});
export const returnSchema = z.object({
  idempotency_key: idempotencyKeySchema,
  location_id: uuid,
  note: text(1000).default(''),
});
export const reservationCreateSchema = z.object({
  idempotency_key: idempotencyKeySchema,
  project_id: uuid,
  item_id: uuid,
  quantity: quantity.optional(),
  unit_ids: z.array(uuid).min(1).max(MAX_SERIALS_PER_REQUEST).optional(),
  needed_by: date.optional(),
  /** 예약을 요청한 사람. 비서(Assistant)가 대신 만들 때 원래 요청자를 남긴다. */
  requester: text(120).default(''),
  note: text(1000).default(''),
});
export const reservationReleaseSchema = z.object({
  idempotency_key: idempotencyKeySchema,
  quantity: quantity.optional(),
  unit_ids: z.array(uuid).min(1).max(MAX_SERIALS_PER_REQUEST).optional(),
  note: text(1000).default(''),
});
export const reservationConsumeSchema = z.object({
  idempotency_key: idempotencyKeySchema,
  quantity,
  location_id: uuid,
  note: text(1000).default(''),
});

export const itemListSchema = z.object({
  q: z.string().trim().max(120).optional(),
  kind: z.enum(INVENTORY_KINDS).optional(),
  location_id: uuid.optional(),
  include_archived: z.union([z.boolean(), z.enum(['true', 'false', '1', '0'])]).transform(v => v === true || v === 'true' || v === '1').optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});
export const reservationListSchema = z.object({
  project_id: uuid.optional(),
  item_id: uuid.optional(),
  status: z.enum([...RESERVATION_STATUSES, 'all']).default('active'),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});
/** 읽기 전용 재고 조회 — 품목 이름·SKU·모델·시리얼 또는 위치 코드·이름. 기록을 만들지 않는다. */
export const stockLookupSchema = z.object({
  q: z.string().trim().min(1).max(120),
  limit: z.coerce.number().int().min(1).max(50).default(10),
});
export const historyListSchema = z.object({
  item_id: uuid.optional(),
  project_id: uuid.optional(),
  location_id: uuid.optional(),
  reservation_id: uuid.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});

export function parseInventory<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body ?? {});
  if (!result.success) {
    throw new BadRequestException(result.error.issues.map(issue => `${issue.path.join('.') || 'body'}: ${issue.message}`).join('; '));
  }
  return result.data;
}

export interface InventoryActor { type: 'user' | 'agent'; id: string; name: string }
