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
| `/assistant/reports/new` | 주제 추가: 이름, 레포트 내용(지시), 주기, 작성 제한 시간, 작성 에이전트 |
| `/assistant/reports/:topicId` | 주제 화면. 탭: **레포트**(목록 + 본문) · **설정** · **공유**(소유자만) |
| `…/:topicId?report=<id>` | 그 레포트를 연다. 알림 링크가 이 형태다 |
| `…/:topicId?tab=settings` · `?tab=sharing` | 설정 · 공유 탭 |

- **사이드바**(`Sidebar.tsx` `renderReportsGroup`): 비서 메뉴의 `Reports` 묶음. 첫 줄 “전체 레포트”(`/assistant/reports`), 그 아래
  내 주제(이름순) → 공유된 주제(이름순, “공유” 표시, 툴팁에 소유자). 묶음 줄의 `+` 가 새 주제 화면을 연다. 작성 중 · 일시 중지 ·
  최근 실행 실패는 줄의 상태 점으로 보인다. 목록은 `report_update` 이벤트로 다시 읽는다(몰려 오면 한 번). 비서 작업 공간이
  아닐 때는 목록을 요청하지 않는다.
- **화면 크기와 스크롤** — `ReportsPage`는 비서의 남은 폭과 높이를 쓰고 헤더와 탭은 고정한다. 주제 목록과 설정은 안쪽 한 곳에서
  스크롤하고, 편집 중에는 저장 버튼을 하단에 둔다. 넓은 화면에서 지난 레포트 목록과 본문은 독립적으로 스크롤한다.
  본문의 글줄은 최대 54rem이다. 다른 레포트를 열면 맨 위부터 보여 주며 읽어주기는 재생 버튼 아래에서 본문만 움직인다.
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
| 이름 · 지시 · 주기 · 작성 제한 시간 바꾸기, 일시 중지 · 다시 시작 | ✓ | ✓ | ✗ (403) | ✗ |
| 지금 실행 · 작성 중지 | ✓ | ✓ | ✗ | ✗ |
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

## 작성 제한 시간

소유자와 편집자는 설정에서 서버 기본값, 30분, 1시간, 2시간, 4시간, 8시간 또는 직접 입력을 선택할 수 있다.
`run_timeout_minutes`는 10~1440 사이의 정수다. 수정할 때 생략하면 기존 값을 유지하고, `null`로 저장하면
서버의 `REPORT_RUN_TIMEOUT_MS`를 따른다. 환경 변수가 없으면 2시간이다.

수동 실행과 예약 실행 모두 시작 시점에 적용한 값을 `reports.run_timeout_ms`로 저장하고 작성자에게 마감 시각을 알린다.
주제 설정이나 서버 기본값을 바꿔도 이미 시작한 실행은 저장된 시간을 쓴다. 배포 전에 시작해 저장된 값이 없는 실행에는
서버 기본값을 적용한다. 정기 점검과 같은 주제의 재실행은 동일한 기준으로 시간 초과를 판단하고 실패 사유에 적용 시간을 표시한다.

## 작성 중지와 턴 종료

소유자와 편집자는 주제 상단의 **작성 중지**를 누르고 확인해 현재 실행 하나만 취소할 수 있다.
서버는 제출과 같은 `status = 'running'` 조건으로 상태를 `cancelled`로 바꾼다. `cancelled_by`는 사용자 또는
MCP 호출자의 실행 신원이고 `finished_at`이 중지 시각이다. 응답의 `cancelled_at`에도 같은 시각이 들어간다.
취소된 실행의 뒤늦은 제출은 409다. 다음 예약 시각은 유지한다.

서버는 실행 당시의 Host, 작성자, 실행 방으로 `stop_chat_session`을 보내 지속 세션, 단발 프로세스 또는 ACP 실행을 멈춘다.
응답의 `stop_confirmed`가 false이면 서버가 취소를 기록했지만 호스트에서 중지를 확인하지 못했다.
매니저는 실행을 준비하던 중 중지가 들어온 경우 프로세스 등록 직후에도 취소 상태를 확인한다.

- 실행 방을 여는 시스템 메시지의 `chat_room_message`에만 `report_id`가 있다. 매니저가
  `POST /api/agent/chat-rooms/:roomId/session-status`로 `agent_id`와 `report_turn { report_id, status, reset? }`를 보낸다.
  서버는 호출 Host, 계정, 실행 방, 작성자, 레포트가 모두 일치하는지 검사한다.
- `started`는 현재 상태를 확인한다. 턴이 정상 종료돼도 `submit_report` 없이 작성 중이면 즉시 실패한다.
  한도, 인증 오류, 중단, 세션 없음도 종료 이벤트에서 처리한다. 한도 초기화 시각은 CLI가 알려 준 경우만 표시한다.
  이미 제출하거나 중지한 실행은 바꾸지 않는다.
- 같은 Host에 새 매니저 인스턴스가 등록되면 이전 인스턴스에서 시작한 실행만 중단으로 처리한다.
  연결이 잠시 끊기거나 같은 인스턴스가 다시 등록된 경우에는 유지한다.
  이전 매니저의 CLI 종료 오류와 턴 실패 안내도 실행 방 메시지 이벤트에서 처리한다.
  종료 신호가 유실되면 정기 점검과 작성 제한 시간이 남은 실행을 정리한다.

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

## 읽어주기 · 리포터 대화

완성된 레포트의 제목 아래에 한 줄이 붙는다. 평소에는 **읽어주기**와 **리포터에게 묻기** 두 버튼뿐이다. 읽는 동안에는
같은 줄이 ⏮ ⏸ ⏭ ■ · `n/N` · 🎙 리포터 · 💬 로 바뀌고, 화면을 내려도 위에 붙어 있다. 지금 읽는 문단은 본문에서 옅게
칠해지고, 읽는 동안 화면 밖으로 나가면 가운데로 따라온다. 문단을 누르면 거기서부터 읽는다. 480px 이하에서는 `n/N`
을 숨긴다(칠한 문단이 위치를 보여 준다). 구현: `apps/client/src/reports/ReportReadAloud.tsx`(화면) ·
`readAloudController.ts`(재생) · `readAloud.logic.ts`(규칙, 순수 함수).

### 읽어주기

- **무엇을 읽나**: 본문 Markdown 을 화면과 **같은 파서**(remark + GFM)로 단위로 나눈다 — 제목 · 문단 · 인용 · 표 · 코드 블록,
  목록은 항목마다(`markdownReadingUnits`, `components/common/markdownReading.ts`). 같은 번호가 화면 블록의
  `data-read-unit` 이다(`<Markdown readingUnits>`). 각 단위는 서버가 읽을 문장으로 바꾼다:
  `POST /api/voice/speakable {units}` → `{units: string[][]}`(`toReadingChunks`). 답 낭독과 **같은 `toSpeakable` 규칙**
  하나다 — 표 · 코드 · URL · 이미지 · UUID · 커밋 해시는 읽지 않고, 링크는 글자만, 경로는 마지막 조각만, 각주 번호는 빼고,
  AWB 참조(`@[ticket:…|제목]`)는 제목만, 제목 · 목록은 표지를 떼고 문장으로 끝맺는다. 읽을 것이 없는 단위(표만, 코드만)는
  건너뛰고 칠하지도 않는다. 대체 문구(“표는 화면을 보세요”)는 넣지 않는다(언어 중립). 한 단위는 8,000자까지 끝까지 읽는다.
- **소리**: 조각마다 `POST /api/voice/speech` — Admin → Voice 에서 고른 TTS 엔진 그대로다(이 기능이 엔진을 고르지 않는다).
  한 조각을 듣는 동안 다음 조각을 받아 둔다. 탭의 하나뿐인 스피커(`speechPlayer.beginReading`)로 틀므로, 읽는 동안 온 음성
  알림은 줄을 서서 멈춘 뒤 · 다 읽은 뒤에 나온다. operator 의 답처럼 다른 목소리가 스피커를 가져가면 읽기는 그 자리에서
  멈춘다(▶ 로 이어 듣는다).
- **조작**: ⏸ 는 듣던 조각을 그 자리에서 멈추고 ▶ 는 이어서 튼다. ⏮ ⏭ 는 문단 단위. ■ 는 처음으로. 마지막 문단 뒤에는
  “다시 읽기”. 조각 합성이 실패하면 그 문단에서 멈추고 사유를 보여 준다 — ▶ 가 그 조각부터 다시 시도한다.
- **권한**: 음성 기능 전체와 같은 `voice.use` 다. 레포트 권한은 **보기**면 충분하다 — 읽어주기는 주제를 바꾸지 않는다.
  `voice.use` 가 없거나 TTS 가 꺼져 있으면 읽어주기 버튼이 없고, 리포터에게 묻기(글)만 남는다.

### 리포터 대화

- **부르기**: 🎙 리포터 칩이 이 화면의 마이크를 켠다(단말마다 기억, 처음에는 음성 지원이 켜져 있으면 켜짐). 켜져 있으면
  **읽는 동안** “리포터”를 듣고, **대화 중에는** 하는 말을 모두 듣는다. 다른 때는 마이크를 열지 않는다. 마이크가 열려 있으면
  칩에 빨간 점이 붙고, 말소리가 들리면 깜빡이며, 칩의 설명(스크린 리더에도)이 지금 무엇을 듣는지 말한다. 처음 켤 때
  브라우저가 마이크 권한을 묻는다 — 거부하면 칩 아래에 그 사유가 뜬다. 이 화면이 마이크를 쓰는 동안 상시 청취(operator
  이름 부르기)는 비켜선다(`wakeStore.claimMic`, 단말 하나에 마이크 하나).
- **듣는 방식**: 읽는 동안 들린 발화는 operator 이름처럼 **자체 호스팅 STT**(`/api/voice/transcribe?purpose=wake`)로만
  받아 적는다 — 그래서 읽는 중의 부르기는 자체 호스팅 STT 가 있을 때만 된다(없으면 칩이 그렇게 말하고, 💬 로 연다).
  대화 중에는 일반 STT 다(operator 대화 모드와 같다). 브라우저 안의 VAD(Silero)가 말의 시작과 끝을 가르고 그 구간만 보낸다.
- **“리포터”로 인정하는 말**: 발화 **맨 앞**의 이름 — “리포터”, “헤이 리포터”, “리포터야, …”. 이름만 불러도 된다(이 이름은
  STT 용어집에 없어서 엔진이 잡음에 이름을 지어내지 않는다). 소리 그대로만 맞춘다 — 한 소리 다른 “리포트”는 레포트에
  흔한 낱말이라 부름이 아니다. 낱말 경계에서 끝나야 한다(“리포터들은 …” 아님). 철자는 `리포터` · `레포터` · `reporter`.
  읽고 있는 문장이 마이크로 되돌아온 것(메아리)은 무시한다.
- **operator 와 겹치지 않는다**: “리포터”는 operator 이름 판정(`matchWake`)에 걸리지 않고, operator 이름은 리포터 부름이
  아니다(`reports-read-aloud.test.mjs` 가 둘 다 고정). 이 화면이 마이크를 쥔 동안 “헤이 <operator>”가 들리면(음성 지원이 켜져
  있을 때) 읽기를 멈추고 그 operator 의 세션으로 넘긴다.
- **흐름**: 부르면 신호음과 함께 읽기가 그 문단에서 멈추고(`conversation`) 대화 칸이 열린다. 이름 뒤에 이어 한 말(“리포터,
  이 숫자 어디서 나왔어?”)은 첫 질문이 된다. 대화 중 “계속 읽어” · “이어서” · “continue” 만 말하면 멈춘 **문단의 처음부터**
  다시 읽고, “그만” · “멈춰” · “stop” 이면 읽기를 끝낸다. 그 밖의 말은 모두 질문이다. 문장 속의 바람(“고마워, 이제 계속
  읽어 줘”)은 에이전트가 답 끝에 `[[resume]]` · `[[stop]]` 을 붙여 알린다. 답은 첫 문단(말로 할 요약)만 소리로 읽고, 전체는
  대화 칸에 보인다. 답을 읽는 동안은 마이크를 쉰다. 60초 동안 아무 말이 없으면 대화가 조용해지고(읽기는 그 자리에서 멈춘
  채) 마이크를 닫는다. 답이 2분 넘게 오지 않으면 “답이 늦어지고 있습니다”를 보여 준다.
- **글로 묻기**: 💬(읽기 전에는 “리포터에게 묻기”)가 같은 대화를 마이크 없이 연다. 음성 권한이 없어도 된다.

### 대화 경로 (결정)

**묻는 사람 자신의 에이전트가 답한다.** 소유자는 주제의 작성 에이전트와, 공유받은 사람(편집 · 보기)은 **자기 Runtime
Host 의 에이전트**와 이야기한다(처음 한 번 고르면 그 주제에서 기억한다 — 직전 대화의 에이전트).

- **왜 작성 에이전트를 모두에게 열지 않나**: 작성 에이전트는 소유자의 Host · 폴더 · 로그인으로 돌고 AWB MCP · host MCP
  를 모두 쥔다. 보기 권한 사용자의 자유 질문이 거기로 가면 “이 레포트를 읽어도 된다”가 “소유자의 에이전트에게 무엇이든
  시킬 수 있다”로 바뀐다. 세션 · Host 와 같은 경계다([소유권](ownership.md)). 실행 방과 같은 이유로 편집자도 작성 에이전트의
  CLI · 모델 · Effort 만 바꿀 수 있고 직접 지시하지는 못한다.
- **길은 레포트 실행과 같다**: 시스템 방(`ChatRoom.run_kind = 'report_chat'`)에 답할 에이전트(`runtime_spec`)와 묻는 사람을
  앉히고, 질문을 `RoomMessagingService.sendMessage` 로 보낸다. 에이전트는 `send_chat_room_message` 로 답한다. 이 방은
  채팅 목록에 나오지 않고(`room-crud.service.ts`), “직접 하라”는 지시를 받는 방(`is_action_room`)이라 알림 · 안 읽음에 섞이지
  않는다. 화면은 그 방의 `chat_room_message` 이벤트로 답을 받는다(답을 기다리는 동안 8초마다 다시 읽어 놓친 이벤트를 메운다).
  Claude 는 방 세션을 이어 가고, 다른 CLI 는 방 기록을 받고 `get_report` 로 본문을 다시 읽을 수 있다.
- **맥락**(`report-conversation-prompt.ts`): 첫 질문에 레포트 본문(60,000자까지, 넘으면 `get_report`), 주제 이름 · 소유자 ·
  지시, 이전 레포트 5개(id · 제목 · 날짜 · 요약), 멈춘 곳(“paragraph 7 of 15: …”)을 붙인다. 답하는 법: 말로 할 1–3문장을
  먼저, 자세한 것은 빈 줄 뒤에. **레포트에 적힌 것 · 지금 확인한 것(출처) · 추측을 나눠 말하고**, 추측을 사실처럼 말하지
  않는다. 아무것도 바꾸지 않는다(티켓 · 주제 · 레포트). 사용자의 언어로. 이어지는 질문에는 한 줄(레포트 id · 멈춘 곳)만
  붙인다. 화면은 이 블록을 떼고 사람이 한 말만 보여 준다.
- **조건**: 레포트가 완성돼 있어야 한다(409 `report_not_ready`). 답할 에이전트의 Host 가 켜져 있고(409 `host_offline`)
  그 CLI 에 AWB MCP 가 있어야 한다(409 `agent_without_mcp`). 공유받은 사람이 아직 에이전트를 고르지 않았으면 409
  `conversation_agent_required` — 화면이 대화 칸에 에이전트 고르기(내 계정의 Host)를 띄운다. 남의 Host 의 에이전트는 400
  `conversation_agent_not_yours`. 실행 예산은 쓰지 않는다(채팅과 같다).

### 대화 저장

대화는 DB 에 남기고 레포트에 묶는다: `report_conversations`(레포트 · 사용자마다 하나) → 그 방. 메시지는 방의
`chat_room_messages` 다.

| 무엇 | 규칙 |
| --- | --- |
| 누가 보나 | **묻는 사람만**. 소유자도 공유받은 사람의 대화를 보지 않는다 |
| 열 수 있는 동안 | 지금 그 레포트를 볼 수 있을 때만(보기 이상). 공유를 해제하면 404 |
| 지우기 | `DELETE …/conversation` 은 내 대화를 잊는다(다음 질문은 새 대화, 에이전트를 다시 고를 수 있다). 주제를 지우면 그 주제의 대화 행도 지운다. 방(채팅 기록)은 실행 방처럼 남는다 |
| 바꾸는 것 | 없음. 대화는 주제 · 레포트 · 공유를 바꾸지 않는다 — 보기 사용자는 대화 뒤에도 설정을 바꾸지 못한다(403) |

### 화면이 꺼지거나 숨을 때

| 환경 | 다른 탭 · 창(화면 켜짐) | 화면 꺼짐 · 다른 앱 | 확인 |
| --- | --- | --- | --- |
| 데스크톱 브라우저 | 계속 읽고, 마이크도 계속 듣는다(소리가 나는 탭은 브라우저가 멈추지 않는다) | — | 1280px, 운영 CSP 서버 빌드: 읽기 · 강조 · 일시정지 · 다음 문단, 가짜 마이크로 “리포터” 부름 → 질문(멈춘 문단 7/15 포함) → 답 낭독 → `[[resume]]` 으로 7/15 에서 다시 읽기. 숨은 탭은 설계대로(따로 재지 않음) |
| 휴대폰 브라우저 | 읽는 동안 · 대화 중에는 화면 꺼짐을 막는다(Screen Wake Lock). 탭이 숨으면 마이크를 닫는다 | 마이크를 닫는다. 듣던 조각은 브라우저가 허락하는 만큼 이어지고, 막히면 그 문단에서 멈춘다(▶ 로 이어 듣기) | 390px(터치) 화면 배치 · 읽기 · 글로 묻기. 실기기의 화면 꺼짐은 확인하지 않았다 |
| Android 앱 | 읽는 동안 · 대화 중에는 화면 꺼짐을 막는다 | **그 자리에서 멈춘다.** 앱은 숨을 때 WebView 를 쉬게 하고 1.5초 뒤 타이머를 세운다 — 그 사이 읽기가 스스로 멈춘다(`useHiddenInAndroidApp` → `interrupt`). 숨은 동안 합성 요청도 없다. 돌아오면 같은 문단에서 ▶. 상시 음성(VoiceService)은 리포터를 모른다 — 숨은 동안 “리포터”는 듣지 않는다 | 에뮬레이터(API 36, WebView 133, 디버그 APK): 홈 → 3/14 에서 멈춤 · 복귀 후 3/14 · ▶ 로 이어짐, 화면 끄기 → 5/14 에서 멈춤 · 켠 뒤 5/14 |

### REST

| 메서드 · 경로 | 권한 | 설명 |
| --- | --- | --- |
| `GET /api/reports/topics/:id/reports/:reportId/conversation` | 보기 | 내 대화 `{ conversation, messages, waiting_since, agent, needs_agent }`. `agent.source`: `writer` · `previous` · `conversation` |
| `POST …/conversation/messages` `{ text, reading?, agent_runtime? }` | 보기 | 질문(4,000자). `reading {unit, total, text}` 는 멈춘 문단. 첫 질문에서 `agent_runtime`(내 Host)을 고를 수 있다 |
| `DELETE …/conversation` | 보기 | 내 대화를 잊는다 |
| `POST /api/voice/speakable {units}` | `voice.use` | 단위마다 읽을 조각(2,000단위 · 200,000자까지) |

## 실행 경로 (결정)

**자동화 일정(`AutomationSchedule`) 행을 쓰지 않는다.** 자동화 일정은 UTC cron · 보내고 끝(fire-and-forget) · 고정 프롬프트이고,
관리 화면에 섞인다. 레포트는 시간대 주기, 실행마다의 결과 행, 이전 레포트를 넣은 프롬프트, 사용자별 메뉴 · 공유가 필요하다.
대신 같은 부품을 다시 쓴다: cron 파서, 커서 선이동, quiesce 게이트, 실행 방(room) 디스패치, 조건부 완료, 시간 초과 정리,
실행 예산(`enforceRunBudget`, 종류 `report`).

한 번의 실행:

1. 예산을 먼저 본다(초과면 429 / 스케줄은 “Skipped: …” 실패 행). 같은 주제에 작성 중인 실행이 있으면 409 — 작성 제한 시간이
   지났으면 시간 초과로 닫고 새로 시작한다.
2. `reports` 에 `running` 행을 만들고 주제의 `last_status` · `last_report_id` 를 그 행으로 둔다. 읽는 사람 모두에게 `run_started`.
3. 실행 방을 만든다: `ChatRoom.run_kind = 'report'`(채팅 목록에 안 보임), 작성 에이전트(`runtime_spec`, 참가자 id =
   `runtimeIdentityKey(spec)`)와 `system` 사용자. 프롬프트를 `RoomMessagingService.sendMessage` 로 보낸다. 실행 방은
   “직접 하라”는 지시를 받는 방(`is_action_room`: mail · business · report)이다.
4. 에이전트는 AWB MCP `submit_report`(본문 · 제목 · 요약 · 모델)로 제출하거나 `fail_report`(사유)로 실패를 알린다. 방에 쓴 글은
   레포트가 아니다.
5. 제출 · 작성 중지 · 실패 · 시간 초과는 모두 `status = 'running'` 조건부 갱신이라 한 번만 닫힌다. 닫힌 뒤 알림을 보낸다.

- **프롬프트**(`report-prompt.ts`): 주제 · 실행 종류 · 그 시간대의 현재 시각 · 주기 · 소유자, 소유자의 지시, 직전 완성 레포트의
  제목 · 날짜 · 요약(없으면 본문 앞 1,500자)과 “달라진 점을 써라”, 그 전 레포트 목록(`get_report` · `list_reports` 로 읽을 수
  있음), 제출 방법. 지시의 언어로 쓰고 출처를 링크로 단다.
- **작성 에이전트는 AWB MCP가 있어야 한다**: Claude · Codex · OpenCode · Pi 처럼 네이티브 MCP가 있는 CLI. Host가 그 CLI를
  `native_mcp: false` 로 보고하면 주제 저장(400)과 지금 실행(409)을 거부하고, 예약 실행은 즉시 실패 행으로 남긴다(시간 초과를
  기다리지 않는다). 보고가 없으면(오프라인 · 구버전 매니저) 막지 않는다.
- **Host 오프라인**: 지금 실행은 409(`host_offline`, 행을 만들지 않음). 예약 실행은 10분까지 기다렸다가 실패 행
  (“Runtime Host was offline”)을 남긴다.
- 작성 CLI가 0이 아닌 코드로 종료해 매니저가 실행 방에 종료 안내를 남기면 즉시 실패로 닫는다. 놓친 안내는 다음 점검 또는 수동 재실행에서 처리한다.
  계정, 실행 방, 지정 작성자가 일치하는 종료 안내만 인정한다. 개별 도구의 진행 경고는 무시한다.
  종료 코드와 식별 가능한 오류 유형만 표시하며 CLI 출력 원문은 레포트와 알림에 넣지 않는다.
- **실패와 재시도**: 실패는 사유와 함께 행으로 남고, 다음 주기에 다시 돈다(즉시 재시도하지 않는다).

환경 변수: `REPORT_SCHEDULER_ENABLED`(기본 `true`), `REPORT_SCHEDULER_TICK_MS`(30초), `REPORT_RUN_TIMEOUT_MS`(2시간),
`REPORT_OFFLINE_GRACE_MS`(10분).

## 저장

| 테이블 | 내용 |
| --- | --- |
| `report_topics` | `account_id`, `owner_user_id`, `name`(120자), `instructions`(20,000자), `schedule_kind`, `cron`, `timezone`, `agent_runtime`(RuntimeSpec), `run_timeout_minutes`, `enabled`, `next_run_at`, `last_run_at`, `last_status`, `last_report_id`, 만든 · 고친 사람 |
| `report_topic_shares` | `topic_id`, `user_id`(주제마다 유일), `permission`(`view` \| `edit`), `created_by` |
| `reports` | `topic_id`, `account_id`, `status`(`running` \| `succeeded` \| `failed` \| `cancelled`), `cancelled_by`, `manager_instance_id`, `trigger_type`(`schedule` \| `manual`), `triggered_by`, `title`, `summary`, `body`(Markdown, 500,000자), `error`, `agent_label`, `agent_runtime`, `agent_id`, `model`, `room_id`, `run_timeout_ms`, `started_at`, `finished_at` |
| `report_conversations` | `topic_id`, `report_id`, `user_id`(레포트 · 사용자마다 유일), `account_id`(답하는 에이전트의 계정), `room_id`, `agent_label`, `agent_runtime`, `agent_id` — [대화 저장](#대화-저장) |

- 두 제한 시간 열은 모두 nullable이며 TypeORM이 부팅할 때 추가한다. 인덱스는 엔티티에 선언했고 네 엔티티 모두 `MIGRATION_ENTITY_ORDER` 에 있다.
- 주제를 지우면 한 트랜잭션에서 레포트 · 공유 · 대화 · 주제를 지운다. 실행 방 · 대화 방(채팅 기록)은 남는다.

## 알림

| 결과 | 소유자 | 공유받은 사용자 |
| --- | --- | --- |
| 완성 | 앱 알림 + 외부 채널 | 앱 알림 + 외부 채널 |
| 작성 중지 | 목록 갱신 | 목록 갱신 |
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
| `PATCH /topics/:id` | 편집(`agent_runtime` 은 소유자) | 이름 · 지시 · 주기 · `run_timeout_minutes` · `enabled` · `agent_settings { cli?, model?, effort? }` |
| `GET /topics/:id/agent-choices` | 편집 | 작성 에이전트 호스트의 CLI · 모델 · Effort 목록 `{ host, clis, models, current }` |
| `DELETE /topics/:id` | 소유자 | 레포트 · 공유와 함께 삭제 |
| `POST /topics/:id/run` | 편집 | 지금 실행 → `running` 레포트 |
| `POST /topics/:id/reports/:reportId/stop` | 편집 | 현재 실행 중지 |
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
| `get_report_topic` | 주제 하나. 목록과 상세에 `run_timeout_minutes` 포함 | 보기 |
| `update_report_topic` | `topic_id`로 지정한 주제의 `run_timeout_minutes`만 변경 | full 범위 Host 키와 소유자 또는 편집 권한 |
| `list_reports` | 주제의 레포트(본문 없음) | 보기 |
| `get_report` | 레포트 하나(본문 포함) | 보기 |
| `stop_report` | `topic_id`와 `report_id`로 지정한 실행의 작성 중지 | full 범위 Host 키와 소유자 또는 편집 권한 |
| `submit_report` | 작성 중인 레포트 제출(제목 · 요약 · 본문 · 모델) | **그 실행에 지정된 에이전트만**, 실행 중일 때 한 번 |
| `fail_report` | 작성 중인 레포트를 사유와 함께 실패로 | 같음 |

- 에이전트의 주체는 키의 계정과 그 계정의 사용자다. OAuth(ChatGPT · Claude 앱) 연결은 계정 소유자일 때만 읽을 수 있고,
  제출 · 실패는 할 수 없다.
- 작성 중이거나 실패한 레포트의 상세 조회(REST와 `get_report`)에는 소유자에게만 `last_writer_activity`가 있다.
  작성 당시 자격 증명 선택 여부를 표시한다. 실행 방의 최근 작성자 메시지 최대 50개에서 마지막 활동 시각과 유형, 경고 여부, CLI 종료 코드와 검색·제출 도구의 진행 표시 시각을
  추린다. 대화 내용과 도구 인자는 노출하지 않는다. 진행 표시에는 횟수 제한이 있어 기록이 없어도 중단을 단정할 수 없다.
- 도구 권한 등급은 `update_report_topic`과 `stop_report`는 `full`이고 나머지는 `caller`(`tool-authz-gate.ts`)이고, 계정 앱 접근 규칙은 읽기만 허용한다(`account-app-access.ts`).
  `submit_report` · `fail_report` 는 compact 프로필에 있다. 매니저의 티켓 참조 분류: 읽기 4개는 `read`, 제한 시간 변경 · 작성 중지 · 제출 · 실패는 `non-ticket`.

## 검사

| 테스트 | 확인하는 것 |
| --- | --- |
| `apps/server/test/reports-http.test.mjs` (SQLite + `test-qa-pg` 의 PostgreSQL) | 사용자별 메뉴, 소유자 · 편집 · 보기 · 공유 안 됨 권한, 공유 규칙, 지금 실행(오프라인 409 · 실행 방 · 프롬프트 · 중복 409), MCP 제출 권한(다른 에이전트 · 다른 계정 거부), 저장 · 조회, 알림 대상과 링크, MCP 읽기 권한, 실패 알림, MCP 없는 CLI 거부, 스케줄(CAS · 시간 초과 · 오프라인 대기 후 실패 · 일시 중지 · 재개), 목록 페이지, 공유 해제 · 삭제 |
| `apps/server/test/report-schedule.test.mjs` | 시간대별 다음 실행, 주기 문구, 거부 규칙, UTC에서 QA cron과 같은 결과, 서머타임 |
| `apps/server/test/run-budget-dispatch-gate.test.mjs` | 예산 검사가 실행 행 · 방보다 먼저 |
| `apps/client/test/reports-sidebar.test.mjs` | 실제 사이드바: 사용자마다 다른 Reports 메뉴, 공유 표시와 소유자 툴팁, 상태 점, 이벤트 묶음 다시 읽기, 다른 작업 공간에서는 요청 없음 |
| `apps/client/test/reports-logic.test.mjs` | 메뉴 순서 · 표시, 편집 권한, 주기 폼이 보내는 값과 검증, 주기 문구, 열 레포트 고르기, 목록 새로 고침 병합 |
| `apps/client/test/reports-read-aloud.test.mjs` | 읽기 단위 = 화면 블록(`data-read-unit`), 읽기 상태 전이, 재생기(조각 이어 틀기 · 제자리 멈춤 · 문단 이동 · 대화로 넘기고 같은 문단으로 돌아오기 · 다른 목소리에 밀림 · 실패 뒤 재시도), “리포터” 판정 · 명령 · 발화 분류 · 메아리, operator 이름과 겹치지 않음, `[[resume]]` · `[[stop]]` |
| `apps/server/test/reports-http.test.mjs` 9b | 리포터 대화: 소유자 = 작성 에이전트(방 · 참가자 · 맥락 · 멈춘 곳), 보기 사용자는 자기 Host 의 에이전트만(작성 에이전트 · 남의 Host 거부, 오프라인 409), 대화는 묻는 사람만, 고른 에이전트 기억, 보기 사용자는 대화 뒤에도 수정 403, 공유 안 됨 · 공유 해제 404, 작성 중 409, 주제 삭제 때 함께 삭제, 채팅 목록에 안 보임 |
| `apps/server/test/voice-speakable.test.mjs` · `voice-http.test.mjs` | 단위마다 읽을 조각(표 · 코드는 빈 칸, 각주 · 참조 링크 · AWB 참조 정리, 긴 문단 끝까지), `{units}` 검증 |

## 남은 일

- 리포터 대화는 앱의 상시 음성(VoiceService)에 없다 — Android 앱이 숨은 동안에는 읽기도 부르기도 멈춘다.
- 휴대폰 브라우저(Chrome · Safari)에서 화면을 끈 뒤 다음 조각이 이어지는지는 실기기로 확인하지 않았다(설계상 막히면 그
  문단에서 멈춘다).
- 공유받은 사람은 대화하려면 자기 Runtime Host 의 에이전트가 필요하다. Host 가 없는 보기 사용자는 대화할 수 없다(읽어주기는 된다).
- Android 네이티브 알림(앱이 닫혀 있을 때)은 없다.
- 공유 후보가 활성 사용자 전체의 이름이다. 조직 · 팀 단위 디렉터리가 생기면 그 범위로 줄인다.
- 매니저가 종료를 알리지 않고 제출도 없는 실행은 작성 제한 시간이 지나야 실패가 된다.
