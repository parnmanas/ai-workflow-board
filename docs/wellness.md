# 건강 (Health · `wellness`)

건강 워크스페이스는 사람이 이미 쓰는 건강 · 운동 앱의 기록을 **모아서 보여 준다**. AWB 가 걸음 · 운동 · 수면을
직접 재지는 않는다. Garmin · 삼성 헬스 · Apple Health · Nike Run Club · Strava 같은 앱의 기록을 API · Health
Connect · 자동 내보내기 · 파일로 받아, 한 화면에서 어느 앱이 낸 값인지 함께 보여 준다. 계획과 단계별 진행은
[건강 계획](wellness-plan.md)에 있다.

- **소유자만 본다**: 건강 기록은 계정(Account) 소유자 본인만 본다(`accounts.owner_user_id`). 관리자 권한이나
  같은 계정의 다른 구성원 자격으로는 열리지 않는다. 서버가 요청마다 확인하고, 화면은 남의 계정을 고르면
  먼저 그렇게 알린다.
- **비밀값은 암호화한다**: 공급자 개인 API 키와 그 키로 받은 토큰은 연결 행의 `encrypted_data` 에 암호화해
  둔다. 수신 토큰(`awbh_…`)은 발급할 때 한 번만 보여 주고, 서버에는 키 해시(`keyedDigest`)만 남긴다.
- **밖으로 자동 공유하지 않는다**: 건강 기록을 다른 서비스 · 티켓 · 채널로 보내는 자동 경로는 없다. 외부 채팅 앱
  연결(ChatGPT · Claude 의 OAuth 연결)은 건강 도구를 볼 수도 부를 수도 없다.
- **로그에 남기지 않는다**: 수신 본문 · 공급자 응답 원문 · 수치 · 키는 로그와 오류 문장에 싣지 않는다. 연결 오류는
  고정 코드(`key_rejected`, `rate_limited` …)로만 저장한다.

| 위치 | 경로 |
| --- | --- |
| 서버 모듈 | `apps/server/src/modules/wellness` (catalog · service · connections service · controller, `connectors/` 직접 연결, `import/` 파일 · Health Auto Export) |
| 엔티티 | `apps/server/src/entities/Wellness*.ts` |
| MCP 도구 | `apps/server/src/modules/mcp/tools/wellness-tools.ts`, 호출자 확인 `mcp/shared/wellness-access.ts` |
| 화면 | `apps/client/src/wellness/*` (라우트 `/wellness/*`) |
| 테스트 | 서버 `test/wellness-http.test.mjs` · `test/wellness-parsers.test.mjs`, 클라이언트 `test/wellness-ui.test.mjs` |

## 기록이 들어오는 길

경로(route) 몇 개가 앱 수십 개를 덮는다. 공개 API 가 없는 앱(삼성 헬스 · Nike Run Club)도 Health Connect 나
Apple Health 에 기록을 쓰면 들어온다. 앱마다 어떤 길로 들어오는지는 카탈로그(`wellness.catalog.ts`)의
`WELLNESS_APPS` 가 정하고, 화면의 "앱마다 들어오는 길" 표가 그 내용을 그대로 보여 준다.

| 경로 | 종류 | 들어오는 것 | 에이전트 읽기 기본값 |
| --- | --- | --- | --- |
| Garmin Connect (`garmin`) | `key` — 소유자의 개인 API 키로 서버가 끌어온다 | 운동 · 일일 활동 · 수면 · 심박 · 체성분 | 꺼짐 |
| Health Connect (`health_connect`) | `device` — AWB Android 앱이 휴대폰에서 읽어 보낸다 | 삼성 헬스 · Fitbit · Oura · Withings · Strava(일부) 등 | 켜짐 |
| Apple Health (`apple_health`) | `push` — iPhone 의 Health Auto Export 앱이 보낸다 | Apple Watch · iPhone · Nike Run Club 등 | 켜짐 |
| 파일 가져오기 (`file`) | `file` — 소유자가 GPX · TCX · FIT(.gz 포함)를 올린다 | 운동 | 켜짐 |

새 앱은 `WELLNESS_APPS` 에 한 줄을 더한다(각 앱의 공식 안내에서 확인한 길만). 새 직접 연결은 `connectors/` 에
`WellnessKeyConnector` 어댑터를 더하고 `connectors/registry.ts` 와 `WELLNESS_ROUTES` 에 등록한다.

### Strava

Strava API 는 연결 경로가 아니다. Strava API 정책 §5.3 은 표준 API 로 받은 데이터(원본 · 파생 · 집계)를 AI
애플리케이션의 운영이나 문맥에 쓰는 것을 막는데, 건강 기록은 MCP 로 에이전트에게 열린다. 그래서 Strava 일반 OAuth
수집을 넣지 않았다. Strava 기록은 Health Connect(시간 · 거리 · 칼로리)와 Strava 에서 내보낸 파일로만 들어온다.
API 로 받은 Strava 데이터를 저장하지 않으므로 보관 기한(§5.5 · §6.2)이나 연결을 끊을 때의 삭제(§2.5) 의무도
생기지 않는다. 공식 Strava MCP(§3.5)는 확인 전이라 지원한다고 쓰지 않는다. 서버 테스트가 `strava` 연결 요청을
거부하는지와 카탈로그의 Strava 경로를 확인한다.

## 데이터 모델

| 테이블 | 내용 |
| --- | --- |
| `wellness_connections` | 연결 하나 = 행 하나. 공급자 · 종류 · 상태(`pending` · `connected` · `error` · `disconnected`), 자동 수집 · 간격, `agent_access`, 마지막 수집 시각 · 결과 · 오류 코드, 암호화한 `encrypted_data`(키 · 토큰 · 수집 커서), 수신 토큰 해시, 수집 임대(lease). |
| `wellness_workouts` | 운동 한 건. 종류(정규화한 `activity_type` 과 받은 `raw_type`), 시작 · 끝 · 현지 날짜 · UTC 오프셋, 시간 · 거리 · 칼로리 · 심박 · 고도 · 속도 · 케이던스 · 파워 · 걸음, 기기, 출처 앱, 경로(인코딩한 polyline). |
| `wellness_sleep` | 수면 한 번. 잠든 · 깬 · 얕은 · 깊은 · REM 시간, 점수, 평균 심박 · HRV, 낮잠 여부. |
| `wellness_metrics` | 지표 하나의 값. 지표 키(`wellness.types.ts` 의 `WELLNESS_METRICS`: 걸음 · 거리 · 활동 칼로리 · 안정 심박 · HRV · 체중 · 체지방 · 혈압 · VO2 max …), 하루 합(`day`) 또는 측정(`sample`), 시각 · 현지 날짜. 단위는 지표마다 하나다. |

- **중복 제거**: 모든 기록은 `(connection_id, external_id)` 가 유일하다. 같은 기간을 다시 받아도 행이 늘지 않고,
  공급자에서 고친 값(제목 등)은 덮어쓴다.
- **여러 앱이 같은 것을 보낼 때**: 저장은 출처별로 따로 하고, 읽을 때 합친다.
  - 운동: 시간이 짧은 쪽의 60% 이상 겹치고 종류가 같으면(한쪽이 `other` 여도) 한 건이다. 경로 · 심박 · 거리가 있는
    기록을 대표로 삼고, 빈 칸은 다른 출처에서 채운다. 화면은 합친 출처를 모두 보여 준다.
  - 수면: 겹치는 구간은 한 밤이다. 잠든 시간이 가장 긴 기록을 대표로 삼는다.
  - 하루 합(걸음 등): 출처 앱별 합 가운데 가장 큰 값을 쓴다(시계와 휴대폰이 같은 걸음을 함께 세므로 더하지 않는다).
  - 측정(체중 등): 가장 최근 측정을 쓴다.
  - 화면과 MCP 는 합친 값과 함께 각 출처가 낸 값을 돌려준다.
- **시각**: 기록은 일어난 곳의 UTC 오프셋과 현지 날짜를 함께 저장한다. "오늘"은 화면이 보낸 날짜이고, 화면은
  보는 사람의 현지 날짜를 보낸다.
- 테이블은 모두 추가형이다. 기존 테이블을 바꾸지 않으며, 이관 대상에 등록되어 있다(`MIGRATION_ENTITY_ORDER`).

## 연결과 수집

### Garmin Connect (개인 API 키)

Garmin Connect Personal API 는 개인이 자기 데이터를 읽는 Garmin 의 공식 경로다. 키는 Garmin Connect 웹에서
소유자가 직접 만든다. AWB 는 키를 대신 만들거나 약관에 동의하지 않는다.

1. Garmin Connect 웹에 로그인해 [Personal API Token](https://connect.garmin.com/app/settings/personalApiToken)
   화면을 연다. 처음이면 Garmin 의 이용 조건을 읽고 소유자가 직접 동의한다.
2. 키를 만들어 복사한다. Garmin 은 키를 한 번만 보여 준다. 키 수명은 최대 1년이다.
3. AWB 건강 → 연결된 앱 → Garmin Connect → 연결에 붙여 넣는다. 서버가 그 키로 Garmin 에 토큰을 받아 본 뒤에야
   저장한다. 거절되면 `key_rejected` 로 알린다.

- 키는 24시간짜리 토큰으로 바꿔 쓴다(남은 시간이 1시간 아래면 새로 받는다). 갱신 토큰과 웹훅은 없고 끌어오기만 있다.
- 수집 한 번에 최근 며칠(운동 7일, 체중 30일, VO2 max 14일)을 다시 읽어 고친 값을 반영하고, 남은 요청으로 지난
  1년을 거꾸로 채운다. 한 번에 최대 40회 요청한다. 채울 것이 남으면 2분 뒤에 이어 간다.
- 자동 수집 간격은 15분 · 30분 · 1 · 3 · 6 · 12시간 · 하루 중 하나다(기본 1시간). "지금 수집"으로 바로 받을 수 있다.
- Garmin 이 속도를 늦추라고 하면(429) 그 시간만큼(최소 15분) 쉬고 `rate_limited` 를 표시한다. 다른 오류는 간격을
  두 배씩 늘려(최대 6시간) 다시 시도한다. 키가 거절되면 자동 수집을 멈추고, 소유자가 키를 바꿀 때까지 기다린다.
- **에이전트 읽기는 꺼진 채로 시작한다**. Garmin Personal API 조건에서 AI 사용 가능 여부를 확인하지 못했다.
  소유자가 조건을 읽은 뒤 연결 설정에서 켠다.

### Apple Health (Health Auto Export)

Apple Health 에는 서버용 API 가 없다. iPhone 앱 Health Auto Export 의 REST API 자동화가 기록을 정해진 주기로
보내 준다. 예약 전송에는 그 앱의 유료(Premium) 기능이 필요하다.

1. AWB 건강 → 연결된 앱 → Apple Health → 토큰 만들기. 받는 주소와 `Authorization: Bearer awbh_…` 헤더가 한 번만
   보인다. 잃어버리면 새 토큰을 발급한다. 그러면 이전 토큰은 바로 멈춘다.
2. Health Auto Export 에서 자동화를 더한다. 종류 REST API, 주소는 화면의 주소
   (`…/api/wellness/ingest/health-auto-export`), 헤더는 위 Authorization, 형식 JSON, 버전 2.
3. Health Metrics · Workouts · Sleep 을 고르고, 시간 단위 집계와 매시간 같은 동기화 간격을 정한다.

- 같은 기간을 다시 보내도 된다(지표는 시각 + 출처, 운동은 id 로 한 행). 단위(lb · mi · kJ …)는 `units` 를 읽어
  바꾸고, 모르는 단위의 값은 버린다. 출처 앱은 Apple Health 가 알려 주는 이름으로 카탈로그 앱을 찾는다.
- 서버에 공개 주소가 없으면 화면이 먼저 알리고 토큰을 만들지 않는다.

### Health Connect (Android)

AWB Android 앱(Android 14 이상)이 휴대폰의 Health Connect 에서 읽기 권한을 받아 기록을 `/api/wellness/ingest` 로
보낸다. 앱 안에서 연결된 앱 화면의 Health Connect 카드로 연결한다.

1. 화면이 소유자 세션으로 `POST /api/wellness/connections {provider:'health_connect', device_id}` 를 만들고, 받은 수신
   토큰을 화면에 띄우지 않고 앱에 바로 넘긴다(`health.connect`, 주소는 앱이 띄운 오리진의 `/api/wellness/ingest`).
2. 앱은 그 서버의 수신 주소인지 확인하고 토큰을 Keystore 키로 암호화해 둔 뒤 Health Connect 권한을 묻고 지난 30일을 보낸다.
   그 뒤에는 앱이 열릴 때, 카드의 "지금 보내기", 백그라운드 읽기를 허용했으면 6시간마다 최근 며칠을 다시 보낸다.
3. 앱이 한 번 만든 설치 id(`device_id`)로 목록에서 "이 폰의 연결"을 찾는다. 같은 설치 id 로 다시 만들면 같은 연결을 쓰고
   토큰만 바뀐다. 연결 설정에서 끊으면 그 폰의 앱도 토큰을 지운다(다른 기기에서 끊어도 다음 전송이 401 이라 앱이 지운다).

브라우저나 옛 앱에서는 카드가 어디서 연결하는지만 알린다. 앱 쪽 세부는 [Android 앱](android-app.md#health-connect-건강-기록).

### 수신 공통

- 수신 경로(`/api/wellness/ingest`, `/api/wellness/ingest/health-auto-export`)는 로그인 세션 없이 수신 토큰만으로
  들어온다. 토큰 모양이 아닌 요청은 본문(최대 50 MB)을 읽기 전에 돌려보낸다.
- 연결마다 1분에 120번까지 받는다. 연결이 끊겼거나 계정에 활성 소유자가 없으면 토큰은 통하지 않는다.
- 한 묶음은 운동 2,000 · 수면 2,000 · 지표 20,000 개까지 받는다. 범위를 벗어난 값(심박 300 같은)은 버린다.

### 파일 가져오기

GPX · TCX · FIT 파일(.gz 포함, 파일당 30 MB)을 올린다. Strava · Garmin · Polar · COROS · Suunto · Wahoo · Zwift 의
내보내기를 읽는다. 파일 자체는 보관하지 않고 읽어 낸 기록만 남긴다. 같은 파일을 다시 올려도 같은 기록이다.
첫 파일을 올릴 때 계정의 `file` 연결 하나가 생긴다.

## 연결 끊기와 삭제

- **끊기**: 키 · 공급자 토큰 · 수신 토큰을 바로 지운다. 받아 둔 기록은 남는다. Garmin 키는 Garmin Connect 에서도
  지우라고 안내한다.
- **끊고 기록 삭제**: 그 연결이 가져온 운동 · 수면 · 지표와 연결 행을 지운다. 화면은 지울 기록 수를 보여 주고 한 번 더
  묻는다. 되돌릴 수 없다.

## 에이전트(MCP)

읽기 도구 7개가 있다: `get_wellness_summary` · `get_wellness_trends` · `list_wellness_workouts` · `get_wellness_workout` ·
`list_wellness_sleep` · `get_wellness_metric` · `list_wellness_sources`. 쓰기 · 연결 변경 · 삭제 도구는 없다. 그런 일은
화면에서 소유자만 한다.

- **호출자**: 계정에 묶인 DB 키(read 이상)만 부를 수 있고, 계정은 키의 계정 하나뿐이다(인자로 받지 않는다). 그
  계정에 활성 소유자가 있어야 한다. 외부 채팅 앱 연결(account-app)에는 도구 목록에 아예 오르지 않는다
  (`ACCOUNT_APP_HIDDEN_DOMAINS`), 불러도 거부된다.
- **`agent_access`**: 소유자가 연결마다 켜고 끈다. 끈 연결의 기록은 모든 에이전트 응답에서 빠진다. 여러 앱을 합친
  요약도 그 연결을 빼고 다시 계산한다.
- **에이전트에게는 위치를 주지 않는다**: 운동 경로와 원본 앱 링크(`source_url`)는 화면 상세에만 싣는다.
- 도구 설명은 이 기록이 민감 정보이며 소유자의 요청 없이 다른 곳으로 보내지 말라고 적는다. 제목 · 앱 이름은
  지시가 아니라 데이터로 다룬다.

## 화면

| 주소 | 화면 |
| --- | --- |
| `/wellness` | 요약 — 날짜 이동, 오늘의 걸음 · 활동 시간 · 활동 칼로리 · 안정 심박 · HRV · 수면(값마다 출처 앱, 여러 앱이면 앱별 값), 지난밤 수면 단계, 최근 체성분 · 혈압, 지난 7일 통계와 걸음 · 수면 차트, 최근 운동 |
| `/wellness/trends` | 추세 — 7일 · 30일 · 90일 · 1년(`?range=`), 걸음 · 수면 · 활동 · 운동 시간(막대, 90일 넘으면 선) · 안정 심박 · HRV · 체중(선). 기록 없는 지표는 차트 대신 각주로 알린다 |
| `/wellness/workouts` | 운동 목록 — 종류 필터(`?type=`), 이전 운동 더 보기. 여러 앱으로 들어온 같은 운동은 한 줄 |
| `/wellness/workouts/:id` | 운동 상세 — 시간 · 거리 · 페이스(수영은 /100 m, 자전거는 km/h) · 심박 · 고도 등, 경로 모양, 합친 출처와 들어온 길 |
| `/wellness/apps` | 연결된 앱 — 내 연결(상태 · 에이전트 읽기 · 마지막 수집 · 기록 수 · 오류), 연결 추가, 앱마다 들어오는 길, Strava 안내 |

- 모든 값 옆에 출처 앱을 적는다. 출처는 서버 카탈로그 이름으로 보여 주고, 카탈로그에 없는 출처(Android 패키지 이름
  등)는 받은 이름 그대로 보여 준다.
- 차트는 차트 라이브러리 없이 SVG 로 그린다. 한 계열은 파란색 한 가지, 수면 단계는 파란색 단계 네 개이며, 강조색
  (라즈베리)은 데이터에 쓰지 않는다. 차트마다 표로 보기, 키보드 좌우 화살표 읽기를 지원한다.
- 경로는 모양만 그리고 지도 타일을 쓰지 않는다. 위치를 지도 서비스로 보내지 않기 위해서다.
- 1280px · 390px(밝은 · 어두운 테마)에서 확인한다. 휴대폰에서는 페이지 탭이 화면 위에 나오고 시트는 아래에서
  올라온다.

## REST

로그인한 소유자용(`X-Account-Id`, 모두 `Cache-Control: no-store`):

| 메서드 · 경로 | 내용 |
| --- | --- |
| `GET /api/wellness/overview?date=` | 요약 |
| `GET /api/wellness/trends?from=&to=` | 날짜별 값(최대 400일) |
| `GET /api/wellness/workouts?type=&before=&limit=&from=&to=` · `GET …/workouts/:id` | 운동 목록 · 상세(상세에만 경로) |
| `GET /api/wellness/sleep` · `GET /api/wellness/metrics/:metric` | 수면 · 지표 하나의 값 |
| `GET /api/wellness/apps` | 경로 · 앱 카탈로그와 내 연결, 수신 주소 |
| `POST /api/wellness/connections` | `{ provider, api_key }`(키 경로) 또는 `{ provider }`(수신 경로, 응답에 수신 토큰 한 번) |
| `PATCH /api/wellness/connections/:id` | `label` · `agent_access` · `auto_sync` · `interval_minutes` |
| `DELETE /api/wellness/connections/:id[?purge=1]` | 끊기 / 끊고 기록 삭제 |
| `POST /api/wellness/connections/:id/sync` · `…/token` | 지금 수집 / 새 수신 토큰 |
| `POST /api/wellness/import?filename=` | 파일 한 개(본문은 파일 바이트) |

세션 없는 수신: `POST /api/wellness/ingest`(AWB 형식 묶음), `POST /api/wellness/ingest/health-auto-export`.
