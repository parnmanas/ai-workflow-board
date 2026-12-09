# Inventory (물품 관리)

Inventory 는 계정(Account)이 가진 부품 · 소모품 · 장비를 위치별로 관리한다. 입고 · 사용(출고) · 이동 · 실사,
장비 대여 · 반납, 개발 프로젝트용 예약, 스프레드시트 내보내기를 한 화면 묶음(`/inventory/...`)에서 한다.

- **소유**: 품목 · 위치 · 예약은 모두 계정 소유다(`account_id`). 프로젝트는 예약이 *참조*할 뿐이고, 같은 계정의
  프로젝트만 참조할 수 있다.
- **기록이 원본**: 재고가 바뀌는 모든 일은 원장(ledger) 행으로 남고, 보유 수량은 원장과 언제나 맞는다.
- **인증 정보는 다루지 않는다**: 장비 로그인 · 키는 비밀번호 관리자에 둔다. 품목 · 위치 · 메모에 비밀번호나 키처럼
  보이는 문자열을 넣으면 거부한다.

| 위치 | 경로 |
| --- | --- |
| 서버 모듈 | `apps/server/src/modules/inventory` (service · controller · export · `xlsx.ts`) |
| 엔티티 | `apps/server/src/entities/Inventory*.ts` |
| MCP 도구 | `apps/server/src/modules/mcp/tools/inventory-tools.ts`, 호출자 확인 `mcp/shared/inventory-access.ts` |
| 화면 | `apps/client/src/inventory/*` (라우트 `/inventory/*`, 프로젝트 상세의 Inventory 탭) |
| 테스트 | 서버 `test/inventory-ledger` · `inventory-http` · `inventory-pg-race`, 클라이언트 `test/inventory-ui.test.mjs` · `test/inventory.e2e.mjs` |

## 데이터 모델

| 테이블 | 내용 |
| --- | --- |
| `inventory_items` | 품목. `kind` 는 `quantity`(수량으로 세는 부품 · 소모품) 또는 `unit`(시리얼로 하나씩 추적하는 장비). SKU 는 계정 안에서 유일. 합계 `qty_on_hand` · `qty_reserved` · `qty_lent`, 쓰기마다 1씩 오르는 `stock_version`, 편집 충돌용 `revision`. |
| `inventory_locations` | 보관 위치(선반 · 캐비닛 · 방 · 차량). 코드는 계정 안에서 유일. |
| `inventory_balances` | 품목 × 위치별 보유 수량. |
| `inventory_units` | 장비 개체(시리얼). 상태 `in_stock` · `lent` · `retired`, 위치, 대여자 · 반납 예정일, 잡혀 있는 예약. |
| `inventory_reservations` | 프로젝트 예약. `quantity = remaining + consumed_qty + released_qty`, 상태 `active` · `fulfilled` · `released`. |
| `inventory_operations` | 요청 하나 = 행 하나. `(account_id, idempotency_key)` 유일, 요청 해시와 결과 참조를 저장한다. |
| `inventory_ledger_entries` | 원장. 연산 하나가 여러 행(이동은 `move_out` + `move_in`)을 남긴다. |

**가용(available) = 보유(on hand) − 예약(reserved)**. 화면 · API · 내보내기 모두 이 세 숫자를 따로 보여 준다.
대여 중인 장비는 보유에서 빠지고 `qty_lent` 로 센다.

### 원장

원장 행은 고치거나 지우지 않는다. 정정도 새 행(실사 `adjust`, 해제 `release` 등)이다.

- 종류: `receive` · `issue` · `move_out` · `move_in` · `adjust` · `retire` · `lend` · `return` · `reserve` · `release` ·
  `consume`, 그리고 품목 · 위치 등록 · 수정 · 보관 · 복원.
- 각 행은 변화량(`on_hand_delta` · `reserved_delta` · `lent_delta`)과 그 직후 값(`location_on_hand_after` ·
  `item_on_hand_after` · `item_reserved_after`), 품목 순번 `item_seq`(= 그 시점의 `stock_version`), 수행자
  (사람 · 에이전트), 프로젝트 · 예약 · 개체 · 상대방(대여자) · 메모를 갖는다.
- `GET /api/inventory/reconcile` 은 저장된 합계 · 위치 잔량 · 개체 상태 · 예약 잔량을 원장 합으로 다시 계산해
  비교한다. 테스트는 모든 경쟁 시나리오 뒤에 이 검사를 돌린다.

## 음수 재고 · 중복 요청 · 동시 예약 막기

쓰기는 모두 `InventoryService.operate()` 하나를 지난다. 한 트랜잭션 안에서:

1. **멱등 키 행을 먼저 넣는다**. 모든 쓰기에는 `idempotency_key`(본문 또는 `Idempotency-Key` 헤더, 8–200자
   `A-Za-z0-9._:-`)가 있어야 한다. 같은 키의 재시도는 처음 결과를 그대로 돌려주고(`replayed: true`),
   같은 키로 다른 요청을 보내면 409 다. 동시에 같은 키가 두 번 오면 유일 제약에서 하나만 이긴다.
   화면은 시트를 열 때 키 하나를 만들고, 응답을 잃은 재시도에도 그 키를 다시 쓴다.
2. **품목 행을 잠근다**. Postgres 는 `SELECT … FOR UPDATE`(위치는 `FOR SHARE`), SQLite(sql.js)는 쓰기 큐가
   트랜잭션을 한 줄로 세운다. 트랜잭션은 품목 하나만 잠그므로 잠금 순서 교착이 없다.
3. 잠근 뒤 다시 읽어 **확인하고**, 조건부 UPDATE(`stock_version` 일치, 가용 ≥ 0)로 바꾼다.
4. **CHECK 제약이 마지막 방어선**이다: 보유 · 예약 · 대여 ≥ 0, 보유 ≥ 예약, 위치 잔량 ≥ 0, 예약 수량 합 일치.
   위반은 409 로 바뀐다.

그래서 가용보다 많이 쓰거나 예약할 수 없고(예약된 재고는 선반에 있어도 다른 일에 못 쓴다), 동시에 들어온
예약 · 사용 · 이동도 가용을 넘지 않는다. `test/inventory-pg-race.test.mjs` 가 실제 Postgres 에서 동시 예약 60건,
섞인 사용 · 이동 · 예약 경쟁, 같은 키 20건, 개체 자동 선택 경쟁, 외부 연결이 잡은 행 잠금 대기, CHECK 위반을 검사한다.

## 권한과 계정 격리

| 작업 | 필요한 것 |
| --- | --- |
| 목록 · 상세 · 위치 · 예약 · 대여 · 기록 조회, 재고 검색, XLSX 내려받기 | 그 계정 접근(멤버) |
| 품목 · 위치 등록 · 수정, 입고 · 사용 · 이동 · 실사 · 폐기, 대여 · 반납, 예약 · 사용 · 해제, Google Sheets 내보내기 | `inventory.manage` (관리자 역할은 기본 포함) |

- 모든 요청은 `X-Account-Id`(또는 `account_id`)로 계정을 밝힌다. 상세 경로는 저장된 소유 계정으로 다시
  확인하므로 다른 계정의 id 는 관리자라도 403, 자기 계정에 없는 id 는 404 다. 다른 계정을 읽는 길은 없다.
- 예약은 같은 계정의 프로젝트만 참조한다. 진행 중인 예약이 있는 프로젝트는 삭제할 때 확인(force)이 필요하다.

## REST (`/api/inventory`)

| 메서드 · 경로 | 내용 |
| --- | --- |
| `GET items?q=&kind=&location_id=&include_archived=&limit=` | 목록 + 위치 · 요약(품목 수 · 재고 부족 · 진행 중 예약 · 대여 개체) |
| `GET lookup?q=&limit=` | 읽기 전용 재고 검색(아래 `lookupStock`) |
| `POST items` · `PATCH items/:id` · `GET items/:id` | 품목 등록 · 수정(보관 · 복원 포함) · 상세(위치별 잔량 · 개체 · 예약 · 최근 기록) |
| `GET locations` · `POST locations` · `PATCH locations/:id` | 위치 |
| `POST movements` | `kind`: `receive` · `issue` · `move` · `stocktake` · `retire` |
| `POST units/:id/lend` · `POST units/:id/return` | 장비 대여 · 반납. 예약에 잡힌 개체는 그 예약으로만 대여한다. |
| `GET reservations?project_id=&item_id=&status=` · `GET reservations/:id` · `POST reservations` | 예약(장비는 `unit_ids` 를 주거나 수량만 주면 시리얼 순으로 고른다) |
| `POST reservations/:id/consume` · `POST reservations/:id/release` | 예약분 사용 · 해제 |
| `GET loans` · `GET history?item_id=&project_id=&location_id=&reservation_id=&offset=` | 대여 중 목록 · 원장 |
| `GET reconcile` | 원장 대조 |
| `GET export/options` · `GET export/xlsx` · `POST export/google-sheets` | 내보내기 |

쓰기 응답은 `{ replayed, operation_id, result_ref, entries, ... }` 이고 품목 · 예약에는 안정적인 화면 링크
`link`(`/inventory/items/<id>`, `/inventory/reservations/<id>`)가 있다.

## MCP 도구

키가 묶인 계정 하나만 다룬다(계정을 인자로 받지 않는다). DB-backed 키만 쓸 수 있다.

| 도구 | 티어 | 비고 |
| --- | --- | --- |
| `lookup_inventory_stock`, `list_inventory`, `get_inventory_item`, `list_inventory_reservations`, `list_inventory_history` | `caller` | 어떤 스코프의 키든 자기 계정만 읽는다. |
| `save_inventory_item`, `save_inventory_location`, `record_inventory_movement`, `lend_inventory_unit`, `return_inventory_unit`, `reserve_inventory`, `update_inventory_reservation` | `full` | full 스코프 키 + 계정 소유자의 `inventory.manage`. |

REST 에만 있는 것: `reconcile`, 내보내기 3종(파일 · 외부 문서를 만드는 일은 사람이 화면에서 한다).

## 내보내기

시트 6개: Items, Stock by location, Locations, Equipment, Reservations, History. 재고 테이블과 프로젝트 이름만
담고 credential · 토큰 · 이메일 · 다른 계정 데이터는 넣지 않는다. 문자열은 문자열 셀로만 쓴다
(XLSX `inlineStr`, Sheets `stringValue`) — `=` 로 시작하는 값도 수식이 되지 않는다.

- **Google Sheets**: 계정에 서버 전용 Google OAuth credential(provider `google_oauth`: client ID · client secret ·
  refresh token, 에이전트 접근 꺼짐)이 있으면 그 연결로 **새** 스프레드시트를 만든다. 비즈니스 커넥터가 쓰는 것과
  같은 계정 credential 이고 새 로그인 흐름은 없다. refresh token 에는 `drive.file` 또는 `spreadsheets` 범위가
  필요하다. 공급자 오류는 고정 문구로 줄여 보여 주고 토큰을 되풀이하지 않는다. 여러 개면 화면에서 고른다.
- **XLSX**: 연결이 없거나 쓰기 권한이 없으면 같은 시트를 파일로 내려받는다(계정 접근만 필요).

## 화면

| 경로 | 화면 |
| --- | --- |
| `/inventory` | 품목 · 장비 목록: 검색(이름 · 모델 · SKU · 시리얼 · 위치), 종류 · 위치 필터, 요약, 행마다 사진(없으면 이름 머리글자) · 모델 · 위치 · 종류와 **가용 · 예약 · 보유**. 입고 · 이동/사용은 한 번에 연다(휴대폰은 아래 고정 바). |
| `/inventory/items/:id` | 큰 숫자, 위치별 잔량, 프로젝트 예약(사용 · 대여 · 해제), 개체, 최근 기록 |
| `/inventory/locations` | 위치와 위치별 품목 수 · 수량 |
| `/inventory/reservations[/:id]` | 예약 상태별 목록 · 상세, 대여 중 장비(반납 예정 지남 표시) |
| `/inventory/history` | 원장(품목 · 위치 · 프로젝트 필터, 더 보기) |
| `/inventory/export` | Google Sheets / XLSX |
| 프로젝트 상세 → Inventory 탭 | 그 프로젝트의 예약 · 대여와 예약하기. `/projects?project=<id>&tab=inventory` 로 바로 연다. |

Dev ↔ Inventory 링크는 양방향이다. 예약 · 원장 행의 프로젝트 이름은 프로젝트 Inventory 탭으로, 프로젝트 탭의
행은 예약 · 품목 화면으로 간다.

디자인 원칙: 밝은 중립 바탕, 앰버 `#9A5400`(작업 공간 강조색)은 선택 · 강조에만 쓰고 경고는 빨강 계열 `danger`
토큰과 기호(▲ · !)로 표시한다. 상태는 색만으로 구분하지 않는다(기호 + 글자). 터치 영역 44px 이상, 4/8 간격,
8–12px 모서리, 1px 테두리, 그라디언트 없음, 라이트/다크 모두 WCAG AA. 읽기 · 비어 있음 · 오류 · 권한 없음 상태가
따로 있다. 시트는 넓은 화면에서 가운데, 휴대폰에서 아래쪽에 열리고 Esc 로 닫으면 연 버튼으로 포커스가 돌아간다.

색은 `apps/client/src/inventory/inventory.css` 맨 위 토큰 블록(`--inv-*`) 한 곳에서만 정하고, 그 값은 공통 디자인
변수(`--awb-*`)다. 나머지 규칙은 `--inv-*` 만 읽는다.

## 화면 연결(작업 공간 레지스트리)

물품 관리는 작업 공간(비서 · 개발 · 회사 운영 · 물품 관리 · 자동화·AI, [app-modes.md](app-modes.md)) 중 하나다.

- 메뉴: 레지스트리(`modes/registry.ts`)의 `inventory.nav` 에 다섯 행(품목·장비, 보관 위치, 예약·대여, 입출고 기록,
  내보내기)이 있다. 사이드바가 그리고, 휴대폰(767px 이하)에서는 `InventoryApp` 이 같은 행을 화면 위 탭으로도 보인다.
  읽기는 계정 접근만 필요하므로 작업 공간 · 메뉴 행에 권한 조건이 없다.
- 라우트: `App.tsx` 의 `<Route path="inventory/*" element={<InventoryApp />} />` 하나(지연 로드). 레지스트리
  `ROUTES` 에는 `inventory/*` 행 하나가 있다. 하위 화면은 `InventoryApp` 이 라우팅한다.
- 계정: 헤더 계정 메뉴가 고른 계정(`currentAccountId`)을 쓴다. 바꾸면 모든 화면이 다시 마운트되어 이전 계정의 내용이
  남지 않는다.
- 색: `inventory.css` 맨 위 블록이 `--inv-*` 를 공통 변수(`--awb-*`)로 잇는다. `<html data-workspace="inventory">` 에서
  강조색은 amber, 프로젝트 Inventory 탭(개발 작업 공간)에서는 개발 강조색이다. 재고 부족 · 경고는 `danger`(`--awb-danger-light`)
  와 기호다. `test/inventory-ui.test.mjs` 가 그 블록을 읽어 두 테마 · 두 작업 공간에서 화면이 쓰는 글자/바탕 쌍(4.5:1)과
  포커스 · 입력 테두리(3:1)를 검사한다.

## 비서(Assistant) 진입점

비서(`/assistant` 의 요청 입력)가 부르는 서비스 메서드 두 개. 비서는 REST(`GET /api/inventory/lookup`,
`POST /api/inventory/reservations`)로 부른다 — `assistant/run.ts` 의 `lookupInventory` · `reserveInventory`,
판단은 `assistant/intake.ts`(규칙은 [app-modes.md](app-modes.md) “비서”). 권한을 넓히지 않으며(REST · MCP 와 같은 검사),
모드 간 공용 색인은 만들지 않는다. 계정 접근 확인(호출자가 그 계정의 멤버인지)은 호출 계층이 하고 확인된
`accountId` 를 넘긴다.

- 조회: 헤더 계정으로 찾고 결과를 글(“Motor: 가용 6 pcs, 예약됨 2, 보유 8”, 재고 부족은 글자로)과 품목 링크로 답한다.
  기록은 남지 않는다.
- 예약: 수량 · 프로젝트(그 계정의 것) · 품목이 하나로 정해질 때만 만든다. 모자라면 묻고, 여럿이면 하나씩 고르게 한다.
- 수량 해석: “3개” · “2 pcs” · “두 대”처럼 **단위가 붙은 수**(영어는 “reserve 3 motors”처럼 동사 바로 뒤의 수)만 수량이다. 모델 번호 · 치수 · 전압(“28BYJ-48”, “220 mm”, “5 V”, “12V”, “2.5 A”)은 품목 이름에 남고 수량이 되지 않는다. 수량이 없거나, 단위 없는 수만 있거나(“MGN9H 220 레일”), 서로 다른 수량이 둘 이상이면(“3개랑 2개”) 읽은 수를 보여 주며 묻기만 하고 예약 API 를 부르지 않는다. 같은 수를 되풀이한 것은 하나로 본다. “개월”과 0개는 수량이 아니다.
- 품목 규격 확인: 검색은 부분 일치이고, 전체 문구로 못 찾으면 낱말(“MGN9H”)로 다시 찾는다. 그래서 묻지 않고 고르는 품목은 요청 문구의 **치수 · 전압 같은 단위 값, 모델 번호, 낱말을 모두** 이름 · SKU · 모델에 갖고 있어야 한다(`stockSpecFit`, “220미리”=“220 mm”, 하이픈 · 띄어쓰기 무시, SKU 안의 “-220”도 인정). 같은 단위에 다른 값이 있는 품목(“220 mm” 요청에 “150 mm”)은 고르지도 선택지로 보이지도 않는다. 그런 품목만 있으면 “규격이 달라 쓰지 않음, 아무것도 예약하지 않음”으로 끝난다. 일부가 이름에 없는 품목(“MGN9H 레일”)은 선택지로만 보이고, 사용자가 고르기 전에는 예약하지 않는다.
  비서 요청 키(`intake:<uuid>`)가 `idempotency_key` 이고 메모에 `[intake:<uuid>] via Assistant` 가 남는다. 결과 카드는
  아래 `link`(`/inventory/reservations/<id>`)로 간다. 403 · 404 · 409(가용 부족 · 키 재사용)는 “예약하지 않음”으로 보인다.

### `InventoryService.lookupStock(accountId, { q, limit? })`

읽기 전용 재고 검색. **아무 기록도 만들지 않는다.** 이름 · SKU · 모델 · 시리얼 · 위치 코드 · 위치 이름으로 찾는다.

```ts
// q: 1–120자, limit: 1–50 (기본 10)
{ query: string; truncated: boolean;
  matches: Array<{ item_id; sku; name; model; kind; unit;
    available; reserved; on_hand; lent; low_stock;
    locations: Array<{ location_id; code; name; on_hand }>;
    link: '/inventory/items/<item_id>' }> }
```

REST `GET /api/inventory/lookup`, MCP `lookup_inventory_stock` 가 같은 메서드를 쓴다.

### `InventoryService.requestReservation(accountId, principal, body)`

멱등 예약 만들기. `principal` 은 `{ type: 'user' | 'agent', id, name, role, permissions }` — 호출한 사람의 역할 ·
권한을 그대로 넘긴다. `inventory.manage` 가 없으면 `403 Permission required: inventory.manage`.

```ts
body = { idempotency_key: string;      // 필수, 재시도에도 같은 값
         project_id: string;            // 같은 계정의 프로젝트
         item_id: string;
         quantity?: number;             // 수량형은 필수, 장비는 unit_ids 대신 쓸 수 있다
         unit_ids?: string[];           // 장비: 특정 개체 지정
         needed_by?: 'YYYY-MM-DD';
         requester?: string;            // 비서가 대신 만들 때 원래 요청자
         note?: string }
// 결과
{ replayed: boolean; operation_id; result_ref; entries;
  reservation: { id, project_id, item_id, quantity, remaining, status, requested_by, ... };
  item: { ..., available, qty_reserved, qty_on_hand };
  link: '/inventory/reservations/<reservation_id>' }
```

가용 부족은 409, 같은 키 재시도는 같은 예약 · 같은 링크(`replayed: true`), 같은 키에 다른 내용은 409 다.
동시 요청에서도 가용을 넘지 않는다(위 "동시 예약 막기"). REST `POST /api/inventory/reservations` 와 MCP
`reserve_inventory` 도 이 메서드를 지난다.

## 테스트

```bash
cd apps/server && node --test --test-force-exit test/inventory-ledger.test.mjs test/inventory-http.test.mjs   # SQLite
# Postgres(일회용 클러스터에서만): DB_TYPE=postgres DB_HOST=… DB_PORT=… DB_NAME=… 를 주고 inventory-pg-race 포함 3개 파일
cd apps/client && node --import tsx --test test/inventory-ui.test.mjs
npm run test:e2e:inventory -w client   # 데스크톱 1280px · 휴대폰 390px, INVENTORY_SCREENSHOT_DIR 로 캡처 저장
```
