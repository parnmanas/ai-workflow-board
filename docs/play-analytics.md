# 플레이 분석 (Play analytics · `play`)

플레이 분석은 계정이 만든 게임이 **어떻게 플레이되는지** 보여 준다. 게임에 넣은 SDK가 세션 · 구간 이벤트를 보내면
AWB 서버가 받아 세션 · 구간 방문 · 일별 집계로 정리하고, `/play` 화면과 MCP 도구가 같은 숫자를 읽는다.

- **설치 단위로 센다**: 플레이어 한 명은 게임 설치 하나다. 게임이 처음 실행될 때 만든 무작위 번호로만 구분하므로
  기기 두 대는 플레이어 두 명이고, 누구인지는 알 수 없다. 계정 · 이메일 · 기기 식별자는 받지 않는다.
- **IP 주소를 저장하지 않는다**: 호출 주소는 속도 제한에만 쓰고, 프로세스마다 새로 만든 값을 섞은 해시로 메모리에만
  둔다. DB와 로그에 남지 않는다. 엣지가 알려 준 국가 코드(두 글자)는 앱 설정(`store_country`)이 켜져 있을 때 저장한다.
- **동의한 설치만 보낸다**: 앱의 `consent_mode` 기본값은 `ask`다. SDK가 첫 실행 때 묻고 동의한 설치만 수집한다.
  `dev` 채널 빌드는 묻지 않는다. 삭제 요청을 받을 연락처는 앱의 `privacy_contact` 에 두며, 정해지기 전에는 빈 값이다.
- **공개 수집 경로는 그것만 연다**: 수집 주소는 게임에 들어가는 공개 주소다. 그 호스트 이름으로 들어온 요청은
  수집 경로만 응답하고 나머지는 모두 404다.

| 위치 | 경로 |
| --- | --- |
| 서버 모듈 | `apps/server/src/modules/play-analytics` (형식 검사 `play-schema.ts`, 수집 `play-ingest.http.ts` · `play-ingest.service.ts`, 투영 `play-projection.ts`, 집계 `play-rollup.*`, 조회 `play-query.service.ts`, 등록 `play-admin.service.ts`) |
| 이벤트 형식 | `apps/server/src/modules/play-analytics/schema/v1.json`, 공유 벡터 `schema/v1.vectors.json` |
| 엔티티 | `apps/server/src/entities/Play*.ts` (테이블 `play_*` 9개) |
| MCP 도구 | `apps/server/src/modules/mcp/tools/play-analytics-tools.ts` |
| 화면 | `apps/client/src/play/*` (라우트 `/play/*`, 개발 작업 공간) |
| 테스트 | 서버 `test/play-schema.test.mjs` · `test/play-projection.test.mjs` · `test/play-ingest-http.test.mjs` · `test/play-analytics-tools.test.mjs`, 클라이언트 `test/play-ui.test.mjs` |
| 시험 도구 | `apps/server/test/play-analytics/` (가짜 세션 생성기, 참조 계산기, 손으로 계산한 시나리오, 로컬 서버) |

## 이벤트 형식

형식은 세 곳에 같은 내용으로 적혀 있다. 서버가 실행하는 검사기(`play-schema.ts`), SDK가 읽는 JSON Schema
(`schema/v1.json`), 그리고 맞는 묶음과 틀린 묶음의 벡터(`schema/v1.vectors.json`)다. `test/play-schema.test.mjs` 가
세 곳이 어긋나면 실패한다. 형식을 바꾸면 세 파일을 같은 커밋으로 고치고(`test/play-analytics/build-vectors.mjs` 가
벡터를 다시 만든다) SDK 쪽에 알린다.

묶음(batch) 하나의 봉투는 `v`(=1), `key`, `app`, `batch`(UUID), `sent_at`, `install`(UUID), `source`(`client` |
`server`), `sdk`, `events`(1~200개)다. 이벤트는 공통 필드 `id`(UUID) · `sid`(세션 UUID) · `seq` · `type` · `t`(보낸
쪽 시각) · `ms`(세션 시작부터 흐른 시간, 0~14일) · `act`(실제 플레이 시간)를 갖는다.

| `type` | 뜻 |
| --- | --- |
| `session_start` | 세션 시작. 빌드(`version`, `channel`, 커밋), 환경(OS · 언어 · 화면), 실행 주체(`human` \| `agent` \| `bot`), 동의 상태 |
| `session_end` | 세션 종료. 이유(`menu_quit`, `window_close`, `engine_exit`, `page_hide`, `timeout`, `crash`, `abnormal`)와 시간 합계 |
| `heartbeat` | 진행 중인 세션의 현재 길이. 저장하지 않고 세션 줄에만 반영한다 |
| `section_enter` · `section_exit` | 구간에 들어감 · 나감. `visit` 으로 짝을 맞춘다. 결과는 `completed`, `failed`, `abandoned`, `left`, `interrupted` |
| `progress` · `fail` · `mark` | 구간 안의 단계 진행 · 실패(원인) · 표시 |
| `perf` | 프레임률 표본 |

서버는 받은 시각을 기준으로 이벤트 시각을 다시 계산한다(`받은 시각 − (sent_at − t)`). 기기 시계가 틀려도 순서와
날짜가 맞는다. 계산한 시각이 45일보다 오래됐거나 10분 넘게 미래이면 그 이벤트만 거절한다. 모르는 필드는 버리고
경고로 알려 준다(최대 20개).

## 수집 경로

`POST /api/play/v1/ingest` 한 곳으로 받는다. 로그인 없이 호출하며, 본문의 `key` 가 자격이다.

- 본문은 `application/json` 또는 `text/plain`(브라우저의 `sendBeacon`), `Content-Encoding: gzip` 허용.
  전송 크기 256 KB, 압축을 푼 크기 1 MB, 이벤트 200개, 세션 8개가 묶음 하나의 상한이다. 크기는 본문을 읽기
  전(`Content-Length`), 읽는 중, 압축을 푼 뒤에 각각 확인한다. JSON 중첩이 8단계를 넘는 본문은 해석하지 않고
  거절한다(괄호만 채운 작은 본문이 해석 시간을 오래 쓰게 만들 수 없다).
- `GET|HEAD /api/play/v1/health` 는 200, `OPTIONS` 는 204다. 모든 응답에 `Access-Control-Allow-Origin: *` 를 붙인다.
  쿠키와 인증 헤더를 쓰지 않으므로 어느 출처에서 불러도 얻을 것이 없다.
- 200 응답: `{ ok, accepted, duplicate, rejected: [{ i, code, field? }], warnings?, server_time, config: { enabled,
  min_interval_s, perf_sample_s } }`. 묶음이 받아들여져도 이벤트 일부는 `rejected` 에 남을 수 있다.

| 상태 | `code` | SDK가 할 일 |
| --- | --- | --- |
| 400 | `bad_batch`, `bad_json`, `bad_encoding`, `bad_body` | 버린다(다시 보내도 같다) |
| 401 | `bad_key` | 버린다. 키 모양이 아니거나 없는 키 · 폐기된 키 |
| 403 | `app_mismatch`, `source_not_allowed` | 버린다. 키와 `app` 이 다르거나, 키 종류와 `source` 가 다르다 |
| 403 | `https_required` | 주소를 `https://` 로 고친다. 앞단 프록시가 평문 `http` 로 들어온 요청이라고 알린 경우다 |
| 408 | `timeout` | 나중에 다시 보낸다 |
| 410 | `disabled` | 수집을 멈추고 쌓아 둔 것을 비운다. 앱의 `enabled` 가 꺼져 있다 |
| 413 | `too_large`, `too_many_events`, `too_many_sessions` | 묶음을 반으로 나눠 다시 보낸다 |
| 415 | `bad_content_type`, `bad_encoding` | 버린다 |
| 429 | `rate_limited`(`scope`: `address` \| `key` \| `install`), `daily_cap` | `Retry-After` 뒤에 다시 보낸다 |
| 503 | `busy` | `Retry-After` 뒤에 다시 보낸다. 서버가 한 번에 처리하는 양을 넘었다 |
| 500 | `server_error` | 나중에 다시 보낸다 |

키가 평문으로 지나가면 안 되므로, 같은 장비의 프록시(터널)가 `X-Forwarded-Proto: http` 로 넘긴 요청은 health 를
포함해 수집 경로 전체에서 403 `https_required` 다. 프록시 없이 직접 온 요청(로컬 시험 서버)은 그대로 받는다.

경로나 메서드가 틀린 요청도 JSON 으로 답한다(404 `not_found`, 405 `method_not_allowed`). 본문을 다 받기 전에 거절한
요청은 답을 보낸 뒤 연결을 닫아, 거절된 업로드가 계속 올라오지 않게 한다.

이벤트별 거절 코드는 `not_object` · `unknown_type` · `missing_field` · `bad_field`(형식), `inconsistent_time` ·
`time_out_of_range`(시각), `type_not_allowed`(그 `source` 가 보낼 수 없는 종류), `channel_not_allowed`(키가 그
채널을 보낼 수 없음), `session_event_cap`(세션당 저장 2000개. 그 뒤로는 종료 이벤트만 2개까지 받는다 — 게임이
쓴 것과 다음 실행 때 저널에서 복원한 것)이다. 다른 설치의 세션 번호(`sid`)를 쓴 이벤트는 `bad_field` 로 거절한다.

**속도 제한**은 1분 창으로 주소당 120묶음, 키당 1200묶음, 설치당 30묶음이다. 키마다 하루(UTC) 이벤트 상한이
있고 값은 앱의 `daily_event_cap`(기본 50만)이다. 키별로 세므로 한 키가 상한을 채워도 같은 앱의 다른 키는 계속
받는다. 제한 상태는 메모리에만 둔다.

- 주소는 엣지가 붙인 `CF-Connecting-IP` 로 구분한다. 이 헤더는 요청이 같은 장비의 터널(루프백)에서 왔을 때만
  믿고, 그 밖에는 연결의 실제 주소를 쓴다. `X-Forwarded-For` 는 보낸 쪽이 마음대로 쓸 수 있으므로 읽지 않는다.
- IPv6 는 앞 64비트로 묶어 센다. 가입자 한 명이 /64 전체를 쓰기 때문이다.
- 제한 표는 5만 칸까지 두고, 넘으면 끝난 창부터, 그다음 가장 오래된 창부터 지운다.

**부하 보호**: 수집 트랜잭션은 동시에 3개까지 돌고 나머지는 차례를 기다린다. 같은 설치의 묶음은 DB 연결을 잡기
전에 줄을 선다. 처리 중이거나 기다리는 묶음이 64개가 되면 새 묶음은 503 `busy` 다. PostgreSQL 에서는 수집
트랜잭션에 문장 8초 · 잠금 4초 제한을 건다. 값은 `play-ingest.service.ts` 의 `PLAY_INGEST_LOAD` 에 있다.
수집이 몰려도 서버의 나머지 기능이 DB 연결을 얻지 못하는 일이 없게 하는 것이 목적이다.

**전용 호스트**: 환경 변수 `PLAY_INGEST_HOSTS`(쉼표로 구분한 호스트 이름)에 적은 이름으로 들어온 요청은
`/api/play/v1/*` 만 응답하고 나머지 경로 — 화면, 다른 `/api/*`, `/mcp`, 정적 파일, API 문서 — 는 모두 404다.
이 이름은 배포한 게임에 들어가므로 서버의 나머지로 들어가는 길이 되면 안 된다. 값은 서버가 뜰 때 한 번 읽고,
지키는 이름을 시작 로그에 남긴다. 호스트 이름이 아닌 값(URL, 포트가 붙은 이름)은 아무것도 지키지 못하므로
쓰지 않고 로그에 알린다. 값을 바꾼 뒤에는 로그에서 이름이 적용됐는지 확인한다.

수집 미들웨어는 `main.ts` 에서 미리보기 호스트 미들웨어 바로 다음에, 그 밖의 모든 것보다 먼저 걸린다. 자기
경로에서는 `next()` 를 부르지 않으므로 본문 파서 · 요청 로그 · 정적 파일 · Nest 라우트가 수집 요청을 보지 않는다.

예: `PLAY_INGEST_HOSTS=play.example.com` 이면 `https://play.example.com/api/play/v1/health` 는 200,
`https://play.example.com/` 과 `https://play.example.com/api/auth/me` 는 404다.

## 키

수집 키는 앱마다 발급하며 값은 저장하지 않는다. sha256 과 앞 13자만 남긴다.

| 종류 | 모양 | 쓰는 곳 | 비밀인가 |
| --- | --- | --- | --- |
| `client` | `pa_c_…` | 게임 빌드 안. 쓰기만 되고 읽을 수 없다 | 아니다. 빌드에서 꺼낼 수 있다고 본다 |
| `server` | `pa_s_…` | 게임 서버(`source: server`) | 비밀이다 |

키마다 보낼 수 있는 채널(`dev`, `playtest`, `release`)을 정한다. 개발 빌드에는 `dev` 만 되는 키를 준다. 그러면
개발 빌드의 키가 새어도 기본 화면의 숫자(플레이테스트 · 출시 빌드)를 오염시킬 수 없다.

서버 키처럼 값이 대화에 남으면 안 되는 키는 직접 만들어 sha256 만 등록한다(`create_play_ingest_key` 의
`key_sha256` 과 `prefix`).

키가 새거나 남용되면 `revoke_play_ingest_key` 로 그 키만 끝낸다. 앞 13자(`prefix`)로 지목하고, `prefix` 없이
부르면 앱의 키 목록만 돌려준다. 끝낸 키의 묶음은 몇 초 안에 401 이 되고 되살릴 수 없다. 새 키를 발급한다.
게임 하나의 수집 전체를 멈출 때는 앱의 `enabled` 를 끈다.

## 앱 등록

앱(`play_apps`) 하나는 게임의 배포 형태 하나다(예: `mygame-ue`, `mygame-web`). 계정(Account)에 속하고 `app_key` 는
계정 안에서 유일하다. 프로젝트에 연결할 수 있다. 수집 요청은 키로 앱을 찾으므로 묶음의 `app` 은 그 키의 앱과
같아야 한다.

등록은 **계정 소유자가 AWB 에서 연 네이티브 세션**의 MCP 도구 `save_play_app` 으로만 한다. 화면이나 REST 에는
등록 경로가 없다. 소유 계정은 호출한 세션에서 정하고 인자로 받지 않는다. 수집 키(`create_play_ingest_key`)와
구간 목록(`register_play_section_catalog`)도 같은 경계다. Skill 을 저장하는 도구(`save_skill`)와 같은 조건이다.

처음 등록하는 순서:

1. 소유자의 런타임 호스트에서 AWB 세션을 열고 에이전트에게 게임 등록을 요청한다(`save_play_app`:
   `app_key`, `name`, `project_id`, `client_kind`).
2. 같은 세션에서 개발 빌드용 키를 받는다(`create_play_ingest_key`: `kind: client`, `channels: ["dev"]`).
3. 그 키와 수집 주소를 넣어 게임을 실행한다. 세션이 `/play` 에 나타난다. 개발 빌드는 "집계 대상"을
   "받은 세션 전체"로 바꾸면 보인다.

## 구간 목록

게임은 자기 데이터에서 만든 `sections.json` 을 올린다(`register_play_section_catalog`). 구간(`id`, 줄기 `main` |
`side` | `place`, 종류, 부모, 순서, 언어별 제목, 예상 시간), 단계, 실패 원인, 표시, 이름이 바뀐 구간의 별칭,
폐기한 구간을 담는다. 부를 때마다 목록 전체를 바꾼다. 응답은 저장한 수와 이전 목록에 있다가 빠진 구간을
알려 준다. 별칭 덕분에 이름을 바꾼 구간도 기록이 이어진다.

구간 이벤트는 줄기(`lane`)를 직접 싣는다. 그래서 목록에 없는 구간의 이벤트도 받아서 방문으로 남긴다. 목록은 구간의
제목 · 순서 · 예상 시간을 두는 곳이고, 뒤 단계의 구간 화면이 읽는다.

## 투영

세션 줄(`play_sessions`)과 구간 방문(`play_section_visits`)은 **저장된 이벤트에서 매번 통째로 다시 계산한다**
(`play-projection.ts`). 그래서 같은 묶음을 여러 번 보내거나 순서를 바꿔 보내도 결과가 같다.

- 이벤트는 `(app, id)` 로 한 번만 저장한다. 다시 온 이벤트는 `duplicate` 로 세고 아무것도 바꾸지 않는다.
- `heartbeat` 는 저장하지 않는다. 세션에서 가장 높은 `seq` 의 값만 세션 줄에 둔다.
- `heartbeat` 만으로는 세션 줄이 생기지 않는다. 저장되는 이벤트가 없는 줄은 하루 상한에 걸리지 않고 얼마든지
  만들 수 있기 때문이다. 세션의 이벤트보다 먼저 온 `heartbeat` 는 받았다고 답하고 메모리에 15분까지 두었다가
  (서버 전체 2000개) 그 세션의 이벤트가 오면 반영한다. 서버가 그사이 다시 뜨면 다음 `heartbeat` 가 채운다.
- 새로 온 것이 없는 묶음(전부 중복이거나 더 오래된 heartbeat)은 세션을 건드리지 않는다. `last_seen_at` 도 그대로다.
- 종료 이벤트 없이 24시간 동안 소식이 없는 세션은 서버가 `unknown` 으로 닫는다(마지막으로 안 길이 사용).
  서버가 닫은 세션은 예전 묶음이 다시 와도 열리지 않는다.
- 세션 종료 때 열려 있던 방문은 `interrupted` 로 닫는다.
- 나간 기록이 없는 방문은 세션마다 최근 32개만 따라간다. 그보다 오래된 것은 들어간 자리에서 길이 0 의
  `interrupted` 로 닫고 다시 바꾸지 않는다. 방문 줄은 값이 바뀐 것만 다시 쓴다.
- 설치 줄(`play_installs`)은 세션에서 유도한다. 가장 이른 세션이 첫 날짜 · 첫 버전을 정한다. 더 이른 세션이
  나중에 도착하면 첫 날짜가 바뀌고 두 날짜의 집계를 다시 만든다.

묶음 하나는 트랜잭션 하나로 처리한다. PostgreSQL 에서는 설치 단위 advisory lock 으로 같은 설치의 묶음이
동시에 와도(클라이언트와 게임 서버가 함께 보낼 때) 한 번에 하나씩 처리한다. sql.js 는 트랜잭션을 원래 하나씩 돌린다.

## 집계

수집은 건드린 `(앱, 현지 날짜)` 를 `play_dirty_days` 에 표시한다. 집계(`play-rollup.service.ts`)는 표시된 날짜의
`play_daily_stats` 를 **통째로 다시 만든다**. 더하고 빼지 않으므로 늦게 온 이벤트나 다시 온 묶음이 숫자를 틀리게
만들 수 없다. 5분마다 돌고, 화면과 MCP 도구가 읽기 직전에도 그 앱의 표시된 날짜를 먼저 처리한다. 그래서 새
세션은 다음 조회에 바로 보인다.

일별 집계 한 칸은 현지 날짜 × 버전 × 채널 × 실행 주체 × OS × 팀 장비 여부다. 버전과 OS 는 보낸 쪽이 정하는
글자이므로, 하루의 채널 × 실행 주체 × 팀 장비 묶음 하나에 (버전, OS) 조합이 60개를 넘으면 세션이 적은 조합을
`(other)` 한 칸으로 합친다. 합계는 달라지지 않는다. 하루의 세션은 5000개씩 나눠 읽어 한꺼번에 메모리에 올리지
않는다.

집계 표시는 날짜를 다시 만들기 전에 지우고, 실패하면 다시 넣는다. 그사이 들어온 묶음은 표시를 새로 남기므로
다음 집계가 반영한다.

## 지표의 정의

- **날짜**는 플레이어의 현지 날짜다(세션 시작 시각 + 그 기기의 UTC 차이). 서버 날짜가 아니다.
- **플레이 시간 · 세션 길이**는 실제 플레이 시간(`active`)이다. 입력 없이 둔 시간, 일시정지, 백그라운드는 뺀다.
- **플레이어 수**는 그 기간에 세션이 있는 서로 다른 설치 수다. 일별 값을 더한 것이 아니라 세션에서 직접 센다.
  중앙값 · 90번째 백분위도 세션에서 직접 계산한다. 합으로 낼 수 있는 값(세션 수, 시간 합)만 일별 집계에서 읽는다.
- **비정상 종료**는 `crash`, `abnormal`(종료 기록 없이 끝나 다음 실행 때 복원), `unknown`(서버가 닫음)이다.
- **기본 보기**는 사람(`human`)이 플레이테스트 · 출시 빌드로 플레이한 세션이고 팀 장비(`internal`)는 뺀다.
  `channel` · `actor` · `internal` 인자로 넓힌다(`all` 은 전부).
- 시작 이벤트가 아직 오지 않은 세션은 채널 · 실행 주체를 모르므로 "받은 세션 전체" 보기에만 들어간다.
- 필터에 쓰는 버전 · OS 목록은 세션이 많은 순으로 50개까지 보여 준다. 중앙값 · 백분위 · 플레이어당 세션 수는
  기간 안의 세션 20만 개까지 읽어 계산한다.

## 화면

`/play` 는 개발 작업 공간의 화면이다. 등록과 키 발급은 화면에 없다([앱 등록](#앱-등록)).

- `/play` — 열 수 있는 모든 계정의 게임 목록. 수집 상태(수신 중 · 첫 세션 대기 · 키 없음 · 수집 꺼짐)와 최근 7일.
  게임이 없으면 등록하는 세 단계를 안내한다.
- `/play/:appId` — 필터 줄(기간 7 · 30 · 90일, 집계 대상, 버전, 시스템) 아래에 탭 두 개.
  - **개요**: 세션 · 플레이어 · 플레이 시간 · 보통 세션 길이 · 플레이어당 플레이 시간 · 비정상 종료, 일별 차트 네 개
    (각각 같은 숫자의 표로 바꿔 볼 수 있다).
  - **세션**: 세션 길이 분포, 종료 방식(비정상은 글자로 표시), 플레이어당 세션 수, 최근 세션 목록과 세션 상세
    (시간 내역, 빌드, 거쳐 간 구간).
- "집계 대상"은 플레이어(배포 빌드) · 팀 장비 · 에이전트와 봇 · 받은 세션 전체 가운데 하나다. 보기에 세션이 없고
  다른 보기에는 있으면 그렇게 알리고 한 번 눌러 전체를 볼 수 있다.

REST(`/api/play/apps`, 로그인 필요): 목록, `:appId/overview`, `:appId/sessions`(`before` 로 이어 읽기),
`:appId/sessions/:sessionId`. 앱을 지목한 요청은 그 앱의 소유 계정을 서버가 찾아 호출자가 열 수 있는지 확인하고,
열 수 없으면 없는 앱과 똑같이 404다. 브라우저가 보낸 계정 헤더는 쓰지 않는다.

화면 틀 · 입력 · 차트는 건강 작업 공간의 것(`wl-*`)을 그대로 쓰고, 이 화면에만 필요한 것은 `pa-*` 로 더한다.

## MCP 도구

| 도구 | 하는 일 | 호출 조건 |
| --- | --- | --- |
| `list_play_apps` | 계정의 게임 목록과 최근 7일 | 계정에 묶인 키 |
| `save_play_app` | 게임 등록 · 설정 변경(`enabled`, `consent_mode`, `privacy_contact`, `daily_event_cap`, `store_country`) | 소유자의 네이티브 세션 + `admin.resources` |
| `create_play_ingest_key` | 수집 키 발급. `key_sha256` 을 주면 값 없이 해시만 등록 | 위와 같음 |
| `revoke_play_ingest_key` | 키 하나를 끝낸다. `prefix` 없이 부르면 키 목록 | 위와 같음 |
| `register_play_section_catalog` | 구간 목록 교체 | 위와 같음 |

새 도구를 더할 때는 [MCP 도구 등록](runbooks/mcp-tool-wiring.md)을 따른다.

## 검증

`apps/server/test/play-analytics/` 에 서버 코드를 쓰지 않는 시험 도구가 있다.

- `fixtures/scenario-week.json` — 설치 9개, 세션 16개짜리 한 주. 기대값(`expected`)은 손으로 계산했고 계산 과정을
  함께 적었다.
- `fake-sessions.mjs` — 씨앗 값으로 가짜 세션을 만든다. 같은 씨앗은 항상 같은 시나리오다.
- `reference-calc.mjs` — 보낸 묶음에서 개요 숫자를 서버 코드 없이 다시 계산한다.
- `scenario.mjs` — 시나리오를 실제 전송 묶음으로 펼친다.

`test/play-ingest-http.test.mjs` 가 실제 HTTP 경로로 다음을 확인한다. 손으로 계산한 한 주의 숫자가 서버 응답 ·
참조 계산기와 같다. 같은 묶음을 세 번, 순서를 섞어 보내도 숫자와 줄이 같다. 이벤트를 하나씩 따로, 섞어서,
중복해서 보내도 같다. 모두 동시에 보내도 같다. 생성한 세션 수백 개가 여섯 가지 보기에서 참조 계산기와 같다.
전용 호스트는 수집 경로만 응답한다. 키 · 본문 상한 · 속도 제한이 동작한다. 주소와 키 값이 DB 에 남지 않는다.
공개 경로의 방어도 같은 파일이 확인한다: 세션 9개짜리 묶음과 깊은 JSON 거절, `heartbeat` 만으로는 줄이 생기지
않음, 상한 뒤 종료 이벤트 2개, 키별 하루 상한, IPv6 /64 묶음, 꾸민 전달 헤더 무시, 503 `busy`, 키 폐기.
이 테스트와 `play-analytics-tools` 는 PostgreSQL 묶음(`test:qa:pg`)에도 들어 있다.

## 로컬에서 받아 보기

SDK 작업이나 화면 확인에는 버려도 되는 DB 로 뜨는 로컬 서버를 쓴다. 실제 서버와 아무것도 공유하지 않는다.

```bash
npm run build -w server            # 화면도 보려면 npm run build -w client
node apps/server/test/play-analytics/dev-server.mjs --port 7461 --app mygame-ue,mygame-web
```

수집 주소, 앱마다 `dev` 채널용 클라이언트 키, 화면 로그인을 JSON 으로 출력하고 Ctrl-C 까지 떠 있다.
`--server-key` 는 서버 키도 만들고, `--week` 는 손으로 계산한 한 주를, `--fake N --seed S` 는 생성한 세션을 첫
앱에 넣는다. `--out FILE` 은 같은 요약을 0600 파일로 남긴다. 여기서 만든 키는 이 프로세스에서만 통한다.

## 아직 없는 것

다음은 뒤 단계에서 만든다: 구간 · 리텐션 · 성능 · 버전 탭과 "고칠 곳", 구간별 일별 집계와 리텐션 코호트, 나머지
MCP 도구(조회), 삭제 요청 경로와 삭제 기록, 보관 기간(원본 90일, 설치 · 세션 · 방문 13개월)을 지키는
정리 작업, 부하 시험. 정리 작업이 생기기 전까지 저장량은 키별 하루 상한과 세션당 2000개 상한으로만 묶인다.
