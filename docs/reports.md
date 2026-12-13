# Reports (레포트)

사용자가 **주제 · 주기 · 작성 에이전트**를 정하면, 그 주기마다 에이전트가 주제와 지시를 바탕으로 레포트를 써서
AWB에 저장하고 읽는 사람에게 알린다. 화면은 비서(Assistant) 작업 공간의 **Reports** 메뉴다.

- **DB가 원본**: 주제 · 공유 · 레포트 본문(Markdown) · 실행 기록은 모두 DB에 있다. 파일로 저장하지 않는다.
- **메뉴는 사용자마다 다르다**: Reports 아래에 내 주제와 나에게 공유된 주제가 나온다. 공유된 주제에는 “공유” 표시가 붙는다.
- **권한은 서버가 정한다**: 소유자 · 편집 · 보기. REST와 MCP가 같은 규칙(`ReportService`)을 쓴다.

## 화면

| 경로 | 화면 |
| --- | --- |
| `/assistant/reports` | 내 주제, 그 아래 “나에게 공유됨”. 행마다 상태 · 주기 · 최근 레포트 시각, 공유된 주제는 소유자와 권한 |
| `/assistant/reports/new` | 주제 추가: 이름, 레포트 내용(지시), 주기, 작성 에이전트 |
| `/assistant/reports/:topicId` | 주제 화면. 탭: **레포트**(목록 + 본문) · **설정** · **공유**(소유자만) |
| `…/:topicId?report=<id>` | 그 레포트를 연다. 알림 링크가 이 형태다 |
| `…/:topicId?tab=settings` · `?tab=sharing` | 설정 · 공유 탭 |

- **사이드바**(`Sidebar.tsx` `renderReportsGroup`): 비서 메뉴의 `Reports` 묶음. 첫 줄 “전체 레포트”(`/assistant/reports`), 그 아래
  내 주제(이름순) → 공유된 주제(이름순, “공유” 표시, 툴팁에 소유자). 묶음 줄의 `+` 가 새 주제 화면을 연다. 작성 중 · 일시 중지 ·
  최근 실행 실패는 줄의 상태 점으로 보인다. 목록은 `report_update` 이벤트로 다시 읽는다(몰려 오면 한 번). 비서 작업 공간이
  아닐 때는 목록을 요청하지 않는다.
- **레포트 탭**: 넓은 화면은 왼쪽 목록 · 오른쪽 본문. 900px 이하에서는 목록만 보이고, 레포트를 누르면 본문만 보이며 “← 레포트
  목록”으로 돌아간다(기록에 남으므로 뒤로 가기도 같다). 주소에 레포트가 없으면 가장 최근에 **완성된** 레포트를 연다 — 작성 중인
  실행이 읽던 글을 가리지 않는다. 오래된 레포트는 “이전 레포트 더 보기”(30개씩).
- **설정 탭**: 편집 권한이 있으면 같은 폼으로 고친다. 보기 권한이면 읽기 전용 목록이다. 일시 중지 · 다시 시작(편집),
  주제 삭제(소유자, 확인 대화 상자).
- **공유 탭**(소유자만): 공유 대상 목록(권한 바꾸기 · 해제)과 추가(사람 + 보기/편집).
- 구현: `apps/client/src/reports/`(`logic.ts` 순수 함수, `api.ts`, `useReportTopics.ts`, 화면 3개, `ReportTopicForm.tsx`, `ReportSharing.tsx`,
  `reports.css`). 라우트 분류는 `modes/registry.ts`(비서 소유).

## 권한

| 할 수 있는 일 | 소유자 | 편집 | 보기 | 공유 안 됨 |
| --- | :---: | :---: | :---: | :---: |
| 메뉴에 보임 · 설정과 레포트 읽기 | ✓ | ✓ | ✓ | ✗ (404) |
| 이름 · 지시 · 주기 바꾸기, 일시 중지 · 다시 시작 | ✓ | ✓ | ✗ (403) | ✗ |
| 지금 실행 | ✓ | ✓ | ✗ | ✗ |
| 작성 에이전트의 CLI · 모델 · Effort 바꾸기 | ✓ | ✓ | ✗ | ✗ |
| 작성 에이전트 전체 바꾸기(Runtime Host · 폴더 · 로그인 · 권한) | ✓ | ✗ | ✗ | ✗ |
| 공유 관리 · 주제 삭제 | ✓ | ✗ | ✗ | ✗ |

- **소유자** = 주제의 `account_id` 가 내 접근 가능 계정(`AccountAccessService.accessibleIds`)에 있는 사람. 관리자도 다른 계정의
  주제를 보지 못한다([소유권](ownership.md)). 주제는 만든 사람의 현재 계정(`X-Account-Id`)에 속한다.
- **공유**는 주제마다 사용자 한 명씩(`report_topic_shares`, `view` | `edit`). 한 주체에 공유가 여럿이면(에이전트의 계정에 사용자가
  여럿일 때) 편집이 이긴다. 비활성 사용자에게는 새로 공유할 수 없고 알림도 가지 않는다. 이미 소유자인 사람(주제 계정의 소유자)에게는 공유하지 않는다.
  공유 대상 후보는 활성 사용자 전체(이름 · 아바타만, 이메일 없음)다 — 계정이 모두 개인 계정이라 계정 단위 후보가 없다.
- **에이전트의 어디까지 편집자가 바꾸나**: 작성 에이전트는 소유자의 Runtime Host · 작업 폴더 · 자격 증명 · 권한으로 돈다. 그것은
  소유자만 바꾼다(`agent_runtime`). 편집자는 그 호스트에서 **CLI · 모델 · Effort** 만 바꾼다(`agent_settings`). 선택지는
  `GET /topics/:id/agent-choices` 가 호스트의 목록(모델 화면과 같은 `HostModelsView`, 폴더 · 어댑터 경로 없음)으로 준다 — 다른
  계정의 편집자는 그 호스트를 직접 읽을 수 없다. 호스트가 연결돼 있으면 그 호스트가 내놓은 CLI · 모델 · 단계만 받고(이미 저장된 값은
  예외), 모델 id 는 플래그처럼 읽히는 값을 받지 않는다. CLI 를 바꾸면 이전 CLI 의 로그인 · backend · 모델 · Effort 는 넘어가지
  않고, 권한은 소유자가 정한 그대로다. 공유 탭은 “편집은 내 에이전트와 Runtime Host에서 실행된다”고 안내한다.
- 설정 탭의 작성 에이전트: 소유자는 “변경”을 누르면 그 자리에서 전체 편집기가 열리고 “설정 저장”이 저장한다(따로 적용 단계 없음,
  서버가 `POST /runtime-specs/validate` 와 같은 검사를 한다). 편집자에게는 CLI · 모델 · Effort 칸이 보인다.
- 읽는 사람에게 보내는 주제 · 레포트에는 소유자 전용 값(`account_id`, `agent_runtime` — 폴더 · 자격 증명 참조, `share_count`, 실행 방
  `room_id`)이 빠진다. 에이전트는 서버가 만든 `<Host>/<이름>` · CLI · 모델 · Effort 만 보인다.

## 주기

| 종류 | 입력 | 예 |
| --- | --- | --- |
| `daily` | `time` (`HH:MM`) | 매일 09:00 |
| `weekly` | `time`, `weekdays` (0=일 … 6=토) | 매주 월, 목 09:05 |
| `monthly` | `time`, `month_day` (1 … 28) | 매월 1일 08:30 |
| `cron` | `cron` (5필드) | `0 9 * * 1-5` |

- 모든 종류에 `timezone`(IANA, 기본 `Asia/Seoul`)이 있고, 시각은 그 시간대의 벽시계로 해석한다. 저장은 cron + 시간대로 하고
  다음 실행 계산은 QA 스케줄러의 cron 파서(`parseCron`)를 쓴다(`report-schedule.ts`).
- 한 시간에 한 번보다 자주 도는 주기와 한 번도 돌지 않는 주기는 거부한다(400).
- 서머타임: 없는 시각(앞으로 건너뛴 시간)은 건너뛴 뒤로 밀리고, 두 번 있는 시각은 앞의 것을 쓴다.
- **커서를 먼저 옮긴다**: 스케줄러(30초마다)는 `next_run_at` 이 지난 주제의 커서를 이전 값 조건(CAS)으로 다음 시각에 옮긴 뒤 실행한다.
  틱이 겹치거나 서버가 여럿이어도 한 번만 돈다. 정지 중(quiesce)에는 돌지 않는다.
- 일시 중지하면 `next_run_at` 이 비고, 다시 켜거나 주기를 바꾸면 **지금부터의** 다음 시각으로 정한다 — 밀린 실행을 몰아서 하지 않는다.
- “지금 실행”은 일시 중지 중에도 되고(명시적 요청), 다음 예정 시각을 바꾸지 않는다.

## 실행 경로 (결정)

**자동화 일정(`AutomationSchedule`) 행을 쓰지 않는다.** 자동화 일정은 UTC cron · 보내고 끝(fire-and-forget) · 고정 프롬프트이고,
관리 화면에 섞인다. 레포트는 시간대 주기, 실행마다의 결과 행, 이전 레포트를 넣은 프롬프트, 사용자별 메뉴 · 공유가 필요하다.
대신 같은 부품을 다시 쓴다: cron 파서, 커서 선이동, quiesce 게이트, 실행 방(room) 디스패치, 조건부 완료, 시간 초과 정리,
실행 예산(`enforceRunBudget`, 종류 `report`).

한 번의 실행:

1. 예산을 먼저 본다(초과면 429 / 스케줄은 “Skipped: …” 실패 행). 같은 주제에 작성 중인 실행이 있으면 409 — 리스(2시간)가
   지난 것이면 시간 초과로 닫고 새로 시작한다.
2. `reports` 에 `running` 행을 만들고 주제의 `last_status` · `last_report_id` 를 그 행으로 둔다. 읽는 사람 모두에게 `run_started`.
3. 실행 방을 만든다: `ChatRoom.run_kind = 'report'`(채팅 목록에 안 보임), 작성 에이전트(`runtime_spec`, 참가자 id =
   `runtimeIdentityKey(spec)`)와 `system` 사용자. 프롬프트를 `RoomMessagingService.sendMessage` 로 보낸다. 실행 방은
   “직접 하라”는 지시를 받는 방(`is_action_room`: mail · business · report)이다.
4. 에이전트는 AWB MCP `submit_report`(본문 · 제목 · 요약 · 모델)로 제출하거나 `fail_report`(사유)로 실패를 알린다. 방에 쓴 글은
   레포트가 아니다.
5. 제출 · 실패 · 시간 초과는 모두 `status = 'running'` 조건부 갱신이라 한 번만 닫힌다. 닫힌 뒤 알림을 보낸다.

- **프롬프트**(`report-prompt.ts`): 주제 · 실행 종류 · 그 시간대의 현재 시각 · 주기 · 소유자, 소유자의 지시, 직전 완성 레포트의
  제목 · 날짜 · 요약(없으면 본문 앞 1,500자)과 “달라진 점을 써라”, 그 전 레포트 목록(`get_report` · `list_reports` 로 읽을 수
  있음), 제출 방법. 지시의 언어로 쓰고 출처를 링크로 단다.
- **작성 에이전트는 AWB MCP가 있어야 한다**: Claude · Codex · OpenCode · Pi 처럼 네이티브 MCP가 있는 CLI. Host가 그 CLI를
  `native_mcp: false` 로 보고하면 주제 저장(400)과 지금 실행(409)을 거부하고, 예약 실행은 즉시 실패 행으로 남긴다(시간 초과를
  기다리지 않는다). 보고가 없으면(오프라인 · 구버전 매니저) 막지 않는다.
- **Host 오프라인**: 지금 실행은 409(`host_offline`, 행을 만들지 않음). 예약 실행은 10분까지 기다렸다가 실패 행
  (“Runtime Host was offline”)을 남긴다.
- **실패와 재시도**: 실패는 사유와 함께 행으로 남고, 다음 주기에 다시 돈다(즉시 재시도하지 않는다).

환경 변수: `REPORT_SCHEDULER_ENABLED`(기본 `true`), `REPORT_SCHEDULER_TICK_MS`(30초), `REPORT_RUN_TIMEOUT_MS`(2시간),
`REPORT_OFFLINE_GRACE_MS`(10분).

## 저장

| 테이블 | 내용 |
| --- | --- |
| `report_topics` | `account_id`, `owner_user_id`, `name`(120자), `instructions`(20,000자), `schedule_kind`, `cron`, `timezone`, `agent_runtime`(RuntimeSpec), `enabled`, `next_run_at`, `last_run_at`, `last_status`, `last_report_id`, 만든 · 고친 사람 |
| `report_topic_shares` | `topic_id`, `user_id`(주제마다 유일), `permission`(`view` \| `edit`), `created_by` |
| `reports` | `topic_id`, `account_id`, `status`(`running` \| `succeeded` \| `failed`), `trigger_type`(`schedule` \| `manual`), `triggered_by`, `title`, `summary`, `body`(Markdown, 500,000자), `error`, `agent_label`, `agent_runtime`, `agent_id`, `model`, `room_id`, `started_at`, `finished_at` |

- 추가형 스키마다(새 테이블만). 인덱스는 엔티티에 선언했고 세 엔티티 모두 `MIGRATION_ENTITY_ORDER` 에 있다.
- 주제를 지우면 한 트랜잭션에서 레포트 · 공유 · 주제를 지운다. 실행 방(채팅 기록)은 남는다.

## 알림

| 결과 | 소유자 | 공유받은 사용자 |
| --- | --- | --- |
| 완성 | 앱 알림 + 외부 채널 | 앱 알림 + 외부 채널 |
| 실패 | 앱 알림 + 외부 채널(사유 포함) | 목록만 갱신(조용한 `report_finished`) |

- 앱 안: SSE `report_update`(사용자 범위 — `user_id` 만 있고 `account_id` 가 없다. 공유받은 사람은 소유자 계정에 접근할 수 없기
  때문). `report_succeeded` · `report_failed` 만 알림이 되고(`title` · `body` · `notification_id`), 나머지(`topic_*`, `share_*`,
  `run_started`, `report_finished`)는 화면 갱신용이다. 브라우저 알림은 알림 설정의 **Reports** 토글을 따른다. 누르면
  `/assistant/reports/<topic>?report=<id>` 로 간다.
- 외부 채널: 사용자의 알림 채널(`UserChannelDispatcherService`, `notify_mention`)로 제목 · 요약 · 링크(`AWB_PUBLIC_URL` 기준)를
  보낸다. 외부 채널 제목은 한국어(`새 레포트 · <주제>`, `레포트 실패 · <주제>`)다.
- Android 네이티브 알림은 이번 범위가 아니다(앱이 열려 있으면 웹 알림으로 보인다).

## REST (`/api/reports`, 로그인 세션)

| 메서드 · 경로 | 권한 | 설명 |
| --- | --- | --- |
| `GET /topics` | 로그인 | 내 주제 + 공유된 주제 `{ topics }` |
| `POST /topics` | 로그인(사람만) | 주제 만들기. `X-Account-Id` 계정 소유 |
| `GET /topics/:id` | 보기 | 주제 하나 |
| `PATCH /topics/:id` | 편집(`agent_runtime` 은 소유자) | 이름 · 지시 · 주기 · `enabled` · `agent_settings { cli?, model?, effort? }` |
| `GET /topics/:id/agent-choices` | 편집 | 작성 에이전트 호스트의 CLI · 모델 · Effort 목록 `{ host, clis, models, current }` |
| `DELETE /topics/:id` | 소유자 | 레포트 · 공유와 함께 삭제 |
| `POST /topics/:id/run` | 편집 | 지금 실행 → `running` 레포트 |
| `GET /topics/:id/reports?limit=&before=` | 보기 | 최신순, 본문 없음 `{ reports, has_more }`. `before` 는 `created_at` |
| `GET /topics/:id/reports/:reportId` | 보기 | 본문 포함 |
| `GET /topics/:id/shares` | 소유자 | 공유 목록 |
| `PUT /topics/:id/shares/:userId` `{ permission }` | 소유자 | 공유 추가 · 권한 변경 |
| `DELETE /topics/:id/shares/:userId` | 소유자 | 공유 해제 |
| `GET /share-candidates` | 로그인 | 공유할 수 있는 활성 사용자(이름 · 아바타) |

거절은 `{ error, code? }` 로 답한다(`ReportErrorFilter`). 화면은 `code` 로 번역된 문장을 고르고, `code` 가 없으면 `error` 를
그대로 보인다.

| `code` | 상태 | 뜻 |
| --- | --- | --- |
| `host_offline` | 409 | 지금 실행 — 작성 에이전트의 Host가 꺼져 있다 |
| `already_running` | 409 | 지금 실행 — 이 주제의 레포트를 작성 중이다 |
| `agent_without_mcp` | 400 · 409 | 그 Host의 CLI에 AWB MCP가 없다(저장 400, 지금 실행 409) |
| `run_budget_exceeded` | 429 | 계정의 실행 예산을 넘었다 |

## MCP

| 도구 | 하는 일 | 권한 |
| --- | --- | --- |
| `list_report_topics` | 호출한 에이전트의 계정 사용자가 읽을 수 있는 주제 | REST와 같은 규칙(계정 소유자의 소유 · 공유) |
| `get_report_topic` | 주제 하나 | 보기 |
| `list_reports` | 주제의 레포트(본문 없음) | 보기 |
| `get_report` | 레포트 하나(본문 포함) | 보기 |
| `submit_report` | 작성 중인 레포트 제출(제목 · 요약 · 본문 · 모델) | **그 실행에 지정된 에이전트만**, 실행 중일 때 한 번 |
| `fail_report` | 작성 중인 레포트를 사유와 함께 실패로 | 같음 |

- 에이전트의 주체는 키의 계정과 그 계정의 사용자다. OAuth(ChatGPT · Claude 앱) 연결은 계정 소유자일 때만 읽을 수 있고,
  제출 · 실패는 할 수 없다.
- 도구 권한 등급은 모두 `caller`(`tool-authz-gate.ts`)이고, 계정 앱 접근 규칙은 읽기만 허용한다(`account-app-access.ts`).
  `submit_report` · `fail_report` 는 compact 프로필에 있다. 매니저의 티켓 참조 분류: 읽기 4개는 `read`, 제출 · 실패는 `non-ticket`.

## 검사

| 테스트 | 확인하는 것 |
| --- | --- |
| `apps/server/test/reports-http.test.mjs` (SQLite + `test-qa-pg` 의 PostgreSQL) | 사용자별 메뉴, 소유자 · 편집 · 보기 · 공유 안 됨 권한, 공유 규칙, 지금 실행(오프라인 409 · 실행 방 · 프롬프트 · 중복 409), MCP 제출 권한(다른 에이전트 · 다른 계정 거부), 저장 · 조회, 알림 대상과 링크, MCP 읽기 권한, 실패 알림, MCP 없는 CLI 거부, 스케줄(CAS · 시간 초과 · 오프라인 대기 후 실패 · 일시 중지 · 재개), 목록 페이지, 공유 해제 · 삭제 |
| `apps/server/test/report-schedule.test.mjs` | 시간대별 다음 실행, 주기 문구, 거부 규칙, UTC에서 QA cron과 같은 결과, 서머타임 |
| `apps/server/test/run-budget-dispatch-gate.test.mjs` | 예산 검사가 실행 행 · 방보다 먼저 |
| `apps/client/test/reports-sidebar.test.mjs` | 실제 사이드바: 사용자마다 다른 Reports 메뉴, 공유 표시와 소유자 툴팁, 상태 점, 이벤트 묶음 다시 읽기, 다른 작업 공간에서는 요청 없음 |
| `apps/client/test/reports-logic.test.mjs` | 메뉴 순서 · 표시, 편집 권한, 주기 폼이 보내는 값과 검증, 주기 문구, 열 레포트 고르기, 목록 새로 고침 병합 |

## 남은 일

- Android 네이티브 알림(앱이 닫혀 있을 때)은 없다.
- 공유 후보가 활성 사용자 전체의 이름이다. 조직 · 팀 단위 디렉터리가 생기면 그 범위로 줄인다.
- 제출하지 않고 끝난 실행은 리스(2시간) 시간 초과로만 실패가 된다. 네이티브 MCP가 없는 CLI는 Host가 보고할 때만 미리 막는다.
