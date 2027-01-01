import { BadGatewayException, BadRequestException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { z } from 'zod';
import { Credential } from '../../entities/Credential';
import { decryptStrict } from '../../services/encryption.service';
import { InventoryService } from './inventory.service';
import { parseInventory } from './inventory.types';
import { buildXlsx, type XlsxCell, type XlsxSheet } from '../../common/xlsx';

/**
 * 재고 내보내기(docs/inventory.md). AWB 가 원본이고, 내보내기는 그 시점의 사본이다.
 *
 * - XLSX: 계정 접근만 있으면 내려받는다.
 * - Google Sheets: 계정의 **서버 전용 Google OAuth credential**(provider `google_oauth`, agent_env 꺼짐,
 *   client_id · client_secret · refresh_token) — 비즈니스 커넥터가 쓰는 것과 같은 계정 credential 규칙 —
 *   으로 새 스프레드시트를 만든다. 새 인증 흐름은 만들지 않는다. 연결이 없으면 화면은 XLSX 를 안내한다.
 *
 * 내보내는 값은 재고 테이블과 프로젝트 이름뿐이다. credential · 토큰 · 이메일은 시트에도 오류 메시지에도
 * 들어가지 않는다. 문자열 셀은 문자열로만 쓴다(XLSX inlineStr, Sheets stringValue/RAW) — 수식 주입이 없다.
 */
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SHEETS_URL = 'https://sheets.googleapis.com/v4/spreadsheets';
/** 시트 하나를 만들 때 함께 보내는 행 수. 나머지는 values.append 로 나눠 보낸다. */
export const SHEETS_CHUNK_ROWS = 2000;
const googleExportSchema = z.object({ credential_id: z.string().uuid().optional() });

export interface GoogleExportResult { spreadsheet_id: string; url: string; sheets: Array<{ name: string; rows: number }> }

@Injectable()
export class InventoryExportService {
  constructor(@InjectDataSource() private readonly ds: DataSource, private readonly inventory: InventoryService) {}

  /** 데이터셋 → 시트들. 첫 행은 머리글이다. */
  async sheets(accountId: string): Promise<XlsxSheet[]> {
    const data = await this.inventory.exportDataset(accountId);
    const item = new Map(data.items.map(i => [i.id, i]));
    const location = new Map(data.locations.map(l => [l.id, l]));
    const unit = new Map(data.units.map(u => [u.id, u]));
    const reservation = new Map(data.reservations.map(r => [r.id, r]));
    const project = (id: string | null | undefined) => (id ? data.projects.get(id) ?? '(deleted project)' : '');
    const when = (value: Date | string | null | undefined) => (value ? (value instanceof Date ? value : new Date(value)).toISOString() : '');
    const locationLabel = (id: string | null | undefined) => {
      const l = id ? location.get(id) : null;
      return l ? `${l.code} · ${l.name}` : '';
    };
    const stockByLocation = data.balances.filter(b => b.qty_on_hand > 0).map(b => {
      const l = location.get(b.location_id); const i = item.get(b.item_id);
      return [l?.code ?? '', l?.name ?? '', i?.sku ?? '', i?.name ?? '', b.qty_on_hand, i?.unit ?? ''] as XlsxCell[];
    }).sort((a, b) => String(a[0]).localeCompare(String(b[0])) || String(a[2]).localeCompare(String(b[2])));
    const totals = new Map<string, { items: number; quantity: number }>();
    for (const b of data.balances) {
      if (b.qty_on_hand <= 0) continue;
      const t = totals.get(b.location_id) ?? { items: 0, quantity: 0 };
      t.items += 1; t.quantity += b.qty_on_hand; totals.set(b.location_id, t);
    }
    return [
      { name: 'Items', rows: [
        ['SKU', 'Name', 'Model', 'Kind', 'Unit', 'Category', 'On hand', 'Reserved', 'Available', 'Lent', 'Reorder point', 'Archived', 'Updated at', 'Item ID'],
        ...data.items.map(i => [i.sku, i.name, i.model, i.kind, i.unit, i.category, i.qty_on_hand, i.qty_reserved, i.qty_on_hand - i.qty_reserved, i.qty_lent, i.reorder_point, i.archived, when(i.updated_at), i.id]),
      ] },
      { name: 'Stock by location', rows: [['Location code', 'Location', 'SKU', 'Item', 'On hand', 'Unit'], ...stockByLocation] },
      { name: 'Locations', rows: [
        ['Code', 'Name', 'Description', 'Archived', 'Items in stock', 'Total quantity', 'Location ID'],
        ...data.locations.map(l => [l.code, l.name, l.description, l.archived, totals.get(l.id)?.items ?? 0, totals.get(l.id)?.quantity ?? 0, l.id]),
      ] },
      { name: 'Equipment', rows: [
        ['SKU', 'Item', 'Model', 'Serial', 'Status', 'Location', 'Reserved for project', 'Borrower', 'Lent at', 'Due', 'Unit ID'],
        ...data.units.map(u => {
          const i = item.get(u.item_id); const r = u.reservation_id ? reservation.get(u.reservation_id) : null;
          return [i?.sku ?? '', i?.name ?? '', i?.model ?? '', u.serial, u.status, locationLabel(u.location_id), r ? project(r.project_id) : '', u.borrower, u.lent_at ?? '', u.due_at ?? '', u.id];
        }),
      ] },
      { name: 'Reservations', rows: [
        ['Reservation ID', 'Project', 'Project ID', 'SKU', 'Item', 'Quantity', 'Remaining', 'Consumed', 'Released', 'Status', 'Needed by', 'Requested by', 'Recorded by', 'Note', 'Created at', 'Closed at'],
        ...data.reservations.map(r => {
          const i = item.get(r.item_id);
          return [r.id, project(r.project_id), r.project_id, i?.sku ?? '', i?.name ?? '', r.quantity, r.remaining, r.consumed_qty, r.released_qty, r.status, r.needed_by, r.requested_by, r.created_by, r.note, when(r.created_at), r.closed_at ?? ''];
        }),
      ] },
      { name: 'History', rows: [
        ['Time', 'Operation ID', 'Kind', 'SKU', 'Item', 'Location', 'Serial', 'Project', 'On hand change', 'Reserved change', 'Lent change', 'Location on hand after', 'Item on hand after', 'Counted', 'Counterparty', 'Note', 'Actor', 'Actor type'],
        ...data.entries.map(e => {
          const i = e.item_id ? item.get(e.item_id) : null;
          return [when(e.created_at), e.operation_id, e.kind, i?.sku ?? '', i?.name ?? '', locationLabel(e.location_id), e.unit_id ? unit.get(e.unit_id)?.serial ?? '' : '', project(e.project_id),
            e.on_hand_delta, e.reserved_delta, e.lent_delta, e.location_on_hand_after ?? '', e.item_on_hand_after ?? '', e.counted_qty ?? '', e.counterparty, e.note, e.actor_name, e.actor_type];
        }),
      ] },
    ];
  }

  async xlsx(accountId: string): Promise<{ filename: string; data: Buffer }> {
    const data = buildXlsx(await this.sheets(accountId));
    return { filename: `awb-inventory-${new Date().toISOString().slice(0, 10)}.xlsx`, data };
  }

  /** 서버 전용 Google OAuth credential 중 refresh token 까지 저장된 것 — 이름만 돌려준다. */
  async googleCredentials(accountId: string): Promise<Array<{ id: string; name: string }>> {
    const rows = await this.ds.getRepository(Credential).find({ where: { account_id: accountId, provider: 'google_oauth', agent_env: false }, order: { name: 'ASC' } });
    return rows.filter(row => this.googleFields(row) !== null).map(row => ({ id: row.id, name: row.name }));
  }

  private googleFields(row: Credential): { client_id: string; client_secret: string; refresh_token: string } | null {
    try {
      const fields = JSON.parse(decryptStrict(row.encrypted_data));
      const ok = (value: unknown) => typeof value === 'string' && value.trim().length > 0 && !/[\r\n]/.test(value);
      return fields && ok(fields.client_id) && ok(fields.client_secret) && ok(fields.refresh_token)
        ? { client_id: fields.client_id.trim(), client_secret: fields.client_secret.trim(), refresh_token: fields.refresh_token.trim() } : null;
    } catch { return null; }
  }

  async options(accountId: string) {
    const credentials = await this.googleCredentials(accountId);
    return { formats: ['xlsx', 'google_sheets'], google: { connected: credentials.length > 0, credentials } };
  }

  async googleSheets(accountId: string, body: unknown): Promise<GoogleExportResult> {
    const input = parseInventory(googleExportSchema, body);
    const credentials = await this.ds.getRepository(Credential).find({ where: { account_id: accountId, provider: 'google_oauth', agent_env: false } });
    const usable = credentials.map(row => ({ row, fields: this.googleFields(row) })).filter(c => c.fields);
    const chosen = input.credential_id ? usable.find(c => c.row.id === input.credential_id) : usable.length === 1 ? usable[0] : undefined;
    if (!usable.length) throw new BadRequestException('이 계정에 연결된 Google 계정이 없습니다. XLSX 로 내보내거나 Credentials 에 Google OAuth(refresh token 포함, 에이전트 노출 끔)를 저장하세요.');
    if (!chosen?.fields) throw new BadRequestException(input.credential_id ? '이 계정의 서버 전용 Google OAuth credential 을 선택하세요.' : '사용할 Google 연결을 선택하세요.');
    const sheets = await this.sheets(accountId);
    const token = await this.accessToken(chosen.fields);
    const title = `AWB inventory ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`;
    const first = sheets.map(sheet => sheet.rows.slice(0, SHEETS_CHUNK_ROWS));
    const created = await this.google(`${SHEETS_URL}?fields=spreadsheetId,spreadsheetUrl`, token, {
      properties: { title },
      sheets: sheets.map((sheet, index) => ({
        properties: { title: sheet.name, index, gridProperties: { frozenRowCount: 1 } },
        data: [{ startRow: 0, startColumn: 0, rowData: first[index].map(row => ({ values: row.map(cellValue) })) }],
      })),
    });
    const spreadsheetId = typeof created?.spreadsheetId === 'string' && /^[A-Za-z0-9_-]{10,200}$/.test(created.spreadsheetId) ? created.spreadsheetId : null;
    if (!spreadsheetId) throw new BadGatewayException('Google Sheets 가 스프레드시트 ID 를 돌려주지 않았습니다.');
    for (const sheet of sheets) {
      for (let start = SHEETS_CHUNK_ROWS; start < sheet.rows.length; start += SHEETS_CHUNK_ROWS) {
        const rows = sheet.rows.slice(start, start + SHEETS_CHUNK_ROWS).map(row => row.map(rawValue));
        const range = encodeURIComponent(`'${sheet.name.replace(/'/g, "''")}'!A1`);
        // RAW — 문자열을 수식으로 해석하지 않는다.
        await this.google(`${SHEETS_URL}/${spreadsheetId}/values/${range}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, token, { values: rows });
      }
    }
    const url = typeof created.spreadsheetUrl === 'string' && created.spreadsheetUrl.startsWith('https://docs.google.com/')
      ? created.spreadsheetUrl : `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`;
    return { spreadsheet_id: spreadsheetId, url, sheets: sheets.map(sheet => ({ name: sheet.name, rows: Math.max(0, sheet.rows.length - 1) })) };
  }

  private async accessToken(fields: { client_id: string; client_secret: string; refresh_token: string }): Promise<string> {
    let response: Response;
    try {
      response = await globalThis.fetch(GOOGLE_TOKEN_URL, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(20_000),
        body: new URLSearchParams({ grant_type: 'refresh_token', client_id: fields.client_id, client_secret: fields.client_secret, refresh_token: fields.refresh_token }).toString(),
      });
    } catch { throw new BadGatewayException('Google 에 연결하지 못했습니다. 잠시 후 다시 시도하거나 XLSX 로 내보내세요.'); }
    const body = await response.json().catch(() => null) as { access_token?: unknown; error?: unknown } | null;
    if (!response.ok || typeof body?.access_token !== 'string' || !body.access_token) {
      // 응답 본문은 돌려주지 않는다 — 공급자 오류 코드만 고른 문장으로 바꾼다.
      throw new BadGatewayException(body?.error === 'invalid_grant'
        ? 'Google 연결이 만료되었거나 취소되었습니다. Credentials 에서 refresh token 을 다시 저장하세요.'
        : `Google 인증에 실패했습니다 (HTTP ${response.status}). Credentials 의 Google OAuth 값을 확인하세요.`);
    }
    return body.access_token;
  }

  private async google(url: string, token: string, json: unknown): Promise<any> {
    let response: Response;
    try {
      response = await globalThis.fetch(url, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(json), signal: AbortSignal.timeout(60_000),
      });
    } catch { throw new BadGatewayException('Google Sheets 에 연결하지 못했습니다. 잠시 후 다시 시도하거나 XLSX 로 내보내세요.'); }
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      throw new BadGatewayException(response.status === 403 || response.status === 401
        ? 'Google 연결에 스프레드시트를 만들 권한이 없습니다. drive.file 또는 spreadsheets 범위로 refresh token 을 다시 받으세요.'
        : `Google Sheets 내보내기에 실패했습니다 (HTTP ${response.status}). XLSX 로 내보낼 수 있습니다.`);
    }
    return body;
  }
}

function cellValue(value: XlsxCell) {
  if (value === null || value === undefined || value === '') return {};
  if (typeof value === 'number' && Number.isFinite(value)) return { userEnteredValue: { numberValue: value } };
  if (typeof value === 'boolean') return { userEnteredValue: { boolValue: value } };
  return { userEnteredValue: { stringValue: String(value) } };
}
function rawValue(value: XlsxCell) {
  if (value === null || value === undefined) return '';
  return typeof value === 'number' || typeof value === 'boolean' ? value : String(value);
}
