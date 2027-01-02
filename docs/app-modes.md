# 작업 공간: 비서 · 개발 · 회사 운영 · 물품 관리 · 건강 · 자동화·AI

AWB는 하나의 도메인·로그인·서버를 유지하면서 화면을 업무 목적별 **작업 공간(workspace, 모드)** 으로 나눈다.
작업 공간은 틀(홈·제목·메뉴·강조색)만 바꾼다. 계정·권한·소유권을 바꾸지 않으며 REST·MCP·내보내기의 권한 검사는 그대로다.
기존 URL·공유 링크·북마크·Android 딥링크는 모두 유지하거나 리다이렉트한다.

| 순서 | 작업 공간 | 홈 | 하는 일 | 전환기 표시 조건 |
| --- | --- | --- | --- | --- |
| 0 | 비서 (`assistant`) | `/assistant` | 요청 하나를 받아 알맞은 작업 공간의 기존 서비스로 업무를 만든다. 다음 할 일 · 승인 대기 · 최근 결과. 주기 레포트([reports.md](reports.md)) | 모든 사용자 |
| 1 | 개발 (`dev`) | `/dev` | 프로젝트·저장소, 자동 실행, 티켓, 세션·호스트별 세션, 터미널, Web Preview, QA, 프로젝트 보안 점검, 코드 온톨로지, 플레이 분석, 호스트 관리(관리자) | 모든 사용자 |
| 2 | 회사 운영 (`business`) | `/business/home` | 회사 운영 홈, 업무, 회사 메일, 현금출납부, 상표, 회사 정보, 커넥터, 마케팅·캠페인·수신자 | `business.manage`, `marketing.manage`, `marketing.approve_spend` 중 하나 |
| 3 | 물품 관리 (`inventory`) | `/inventory` | 품목·장비 목록, 보관 위치, 예약·대여, 입출고 기록, 내보내기([inventory.md](inventory.md)) | 모든 사용자(계정 접근). 기록은 `inventory.manage` |
| 4 | 건강 (`wellness`) | `/wellness` | 이미 쓰는 건강·운동 앱(Garmin, Health Connect, Apple Health, 파일)의 기록을 모은 요약 · 추세 · 운동 · 연결된 앱([wellness.md](wellness.md)) | 모든 사용자. 기록은 계정 소유자만 본다 |
| 5 | 자동화·AI (`automation`) | `/automation` | 실행 목록, Actions, Functions, Schedules, Teams, Missions, Skills, Memory, operator·승인 상태 | 모든 사용자 |

**공통(모든 작업 공간에서 같은 버튼·패널)**: 채팅, 메모, 연락처, 음성 지원, 웨이크 operator, 알림·멘션, 명령 검색, 자료실(Library·Resources).
**설정(공통)**: 계정·기본값 / 보안(개인 비밀번호 · 계정·팀·프로젝트 자격 증명 · API 키) / 연결(채널 · MCP · Claude 프로필) / 관리 시스템.

구현: 작업 공간 정의와 모든 라우트의 분류는 [`apps/client/src/modes/registry.ts`](../apps/client/src/modes/registry.ts) 한 곳에 있다.
`test/app-modes-routes.test.mjs`는 `App.tsx`·`AdminPage.tsx`의 라우트가 하나라도 분류되지 않으면 실패한다.

## 원칙

- **기록 하나에 소유 경로 하나.** 같은 기록이 여러 화면에 보일 수 있지만(예: 홈의 요약), 편집과 상세는 아래 표의 소유 경로에서만 한다.
- **작업 공간 ≠ 계정·권한.** 전환해도 요청 헤더(`X-Account-Id`), 계정 목록, 권한 검사가 바뀌지 않는다. 회사 선택기는 Business 안의 *회사* 선택이며 계정 선택과 다른 위치·이름·모양을 쓴다.
- **URL로 추론.** 직접 들어온 URL이 작업 공간 소유 경로이면 그 작업 공간을 연다. 공통·설정 화면은 그 기록 항목을 열 때의 작업 공간을 유지하고, 새로 열면 최근 작업 공간을 쓴다. 뒤로 가기는 각 기록 항목의 작업 공간으로 돌아간다.
- **중복 구현 금지.** 채팅·지식·자동화·자료실은 한 곳에 두고 다른 작업 공간에서는 문맥 링크로 연다.
- **숨긴 작업 공간은 도달 불가.** 출시 전 작업 공간은 전환기·명령 검색·URL 추론·기억에서 제외하고, 라우트가 없으므로 주소를 직접 입력해도 “화면 없음”만 보인다.

## 화면 배치 표

표기: **소유** = 그 작업 공간이 소유한 경로, **공통**, **설정**, **별칭** = 기존 주소를 유지하는 리다이렉트.
권한은 기존 화면·서버 검사를 그대로 쓴다. “변경 없음”은 URL과 컴포넌트를 그대로 둔다는 뜻이다.

### A. 최상위 라우트 (`App.tsx`)

| 경로 | 화면 | 새 위치 | 권한(기존 그대로) | 보존 방법 |
| --- | --- | --- | --- | --- |
| `/` | 기본 진입 | 최근 작업 공간의 홈, 없으면 비서 | 로그인 | 리다이렉트(쿼리·해시 유지). 이전 기본값 `/sessions` 는 개발 메뉴에서 그대로 열린다 |
| `/assistant` | 예전 Chat-first 첫 화면(→ `/sessions`) | **비서 홈** | 로그인. 생성은 대상 화면 권한 | 같은 URL을 비서 홈으로 사용 |
| `/assistant/reports`, `/assistant/reports/new`, `/assistant/reports/:topicId` (`?report=&tab=`) | (신규) 레포트 주제 목록 · 새 주제 · 주제(레포트 · 설정 · 공유) | 비서 소유 | 로그인. 주제마다 소유자 · 편집 · 보기([reports.md](reports.md)) | 신규 |
| `/dev` | (신규) | 개발 홈 | 로그인 | 신규 |
| `/dev/hosts` (`?tab=cleanup`·`templates`) | Runtime Host 관리 — `/hosts` 와 같은 화면(`HostsPage`) | 개발 소유, “호스트” | `admin.access` | 신규. 개발 메뉴에서 여는 주소 |
| `/projects` (`?project=<id>`, `?project=__new__`, `&tab=`) | 프로젝트 | 개발 소유 | 프로젝트 API 소유권 | 변경 없음 |
| `/auto-runs` | 자동 실행 — 자동 개선·자동 QA 를 맡는 에이전트, 켜진 프로젝트의 상태, 지난 실행([auto-runs.md](auto-runs.md)) | 개발 소유 | `agent_sessions.use` | 신규 |
| `/tickets` (`?ticket=`, `?comment=`, 필터) | 티켓 | 개발 소유 | 티켓 권한 | 변경 없음 |
| `/sessions`, `/sessions/:managerId`, `/sessions/:managerId/:cli/:sessionId` | 세션·호스트별 세션 | 개발 소유 | `agent_sessions.use` | 변경 없음 |
| `/sessions/:managerId/:cli/:sessionId/web-preview` | Web Preview | 개발 소유 | 세션 권한 | 변경 없음 |
| `/terminals`, `/terminals/:managerId`, `/terminals/:managerId/:terminalId` | 터미널 | 개발 소유 | `terminals.use` | 변경 없음 |
| `/qa` | QA 시나리오·일정 | 개발 소유(배포 확인 포함) | QA 권한 | 변경 없음 |
| `/security` | 보안 점검 프로필·일정 | 개발 소유, **“프로젝트 보안 점검”** | 기존 | 변경 없음. 설정의 “보안(비밀·접근)”과 이름·아이콘을 구분 |
| `/ontology-graph` | Ontology Graph | 개발 소유, “코드 온톨로지” | 기존 | 변경 없음 |
| `/play`, `/play/*` (`/play/:appId?tab=sections&section=&range=&who=&version=&os=`) | 플레이 분석 · 게임 목록 · 개요 · 구간 · 리텐션 · 세션 · 성능 · 버전 비교 · 설정([play-analytics.md](play-analytics.md)) | 개발 소유 | 로그인. 게임이 속한 계정을 열 수 있는 사용자만(서버가 요청마다 확인) | 신규 |
| `/business/home` (`?company=`) | 회사 운영 홈 | 선택한 회사의 답장 검토·기한·업무 | business/marketing 권한 | 신규 |
| `/business` (`?company=`) | 회사 정보와 진행 중인 설립 | 회사 운영 소유 | `business.manage` | 변경 없음 |
| `/business/operations` (`?company=&stage=&task=`) | 업무 목록과 영역별 상세·수정 요청 | 회사 운영 소유 | `business.manage` | 변경 없음 |
| `/business/cashbook` (`?company=`) | 현금출납부 | 회사 운영 소유 | `business.manage` | 회계 영역에서도 열 수 있다 |
| `/business/trademarks` (`?company=`) | 상표 | 회사 운영 소유 | `business.manage` | 상표 영역에서도 열 수 있다 |
| `/business/mail` (`?company=&message=`, `view=messages`, 필터) | 메일·메일 연결 | 회사 운영 소유 | `business.manage` | 변경 없음 |
| `/business/connectors` (`?company=&stage=&mcp=`) | 서비스 커넥터 | 회사 운영 소유 | `business.manage`, 키 등록은 `admin.credentials` | 변경 없음 |
| `/marketing` | 캠페인 목록 | 회사 운영 소유 | `marketing.manage` 또는 `marketing.approve_spend` | 변경 없음 |
| `/marketing/contacts` | 수신자 — 메일 수신에 동의한 사람(예전 이름 “연락처”) | 회사 운영 소유 | 마케팅 권한 | 변경 없음 |
| `/marketing/:campaignId` (`?tab=`) | 캠페인 상세 | 회사 운영 소유 | 마케팅 권한 | 변경 없음 |
| `/inventory`, `/inventory/*` | (신규) | 물품 관리 소유 | 계정 접근, 기록은 `inventory.manage` | 신규 |
| `/wellness`, `/wellness/*` | (신규) | 건강 소유 | 계정 소유자만(서버가 요청마다 확인) | 신규 |
| `/automation` | (신규) | 자동화·AI 홈 = 실행 목록 | 각 목록 API 권한 | 신규 |
| `/actions`, `/functions`, `/schedules` | Actions · Functions · Schedules | 자동화·AI 소유 | 기존 | 변경 없음 |
| `/teams` (`?team=`), `/missions`, `/missions/:missionId` (`?step=&tab=`) | 팀·미션 | 자동화·AI 소유 | 기존 | 변경 없음 |
| `/skills` | Skills(범위별 배정) | 자동화·AI 소유 | `admin.agents` | 변경 없음. 서버 관리용 Skill Registry 와 분리 |
| `/memory`, `/memory/:managerId` (`?tab=shared|projects|hosts|review`) | Memory | 자동화·AI 소유 | `cli_memory.use`, `admin.agents` | 변경 없음 |
| `/chat`, `/chat/:roomId` (`?new=1`, `?message=`) | 채팅 | **공통** | 기존 | 변경 없음 |
| `/memo`, `/memo/:memoId` (`/memo/new`) | 메모 — 카드 보기, 메모 하나 열기, 새 메모([memos.md](memos.md)) | **공통** | 로그인. 메모가 속한 계정의 소유자만(서버가 요청마다 확인) | 신규 |
| `/contacts`, `/contacts/:contactId` (`/contacts/new`, `?connect=`, `?due=1`) | 연락처 — 목록과 찾기, 한 사람, 새 연락처, 구글 연결 뒤 돌아오는 곳, 챙길 사람([contacts.md](contacts.md)) | **공통** | 로그인. 연락처가 속한 계정의 소유자만(서버가 요청마다 확인) | 신규 |
| `/voice` (`?account=&operator=`) | 음성 지원 | **공통** | `voice.use`, `voice.call` | 변경 없음 |
| `/library`, `/resources` | 자료실·리소스 | **공통**(자료는 한 곳, 각 작업 공간은 링크) | 기존 | 변경 없음 |
| `/settings` | 설정 개요 | 설정 | 로그인 | 그룹을 계정·보안·연결·관리 시스템으로 재구성 |
| `/settings/defaults` | 업무 기본값 | 설정 › 계정·기본값 | 계정 소유자 | 변경 없음 |
| `/settings/users` | 로그인 사용자 | 설정 › 계정·기본값 | 관리자 | 변경 없음 |
| `/settings/security` | (신규) | 설정 › 보안 개요 | 로그인 | 신규 허브. 비밀 값을 표시하지 않는다 |
| `/settings/password-manager` | 개인 비밀번호 관리자 | 설정 › 보안 | 개인 계정 소유자 | URL·화면 내부 변경 없음. 보안 허브와 사이드바 보안 묶음에서 연다 |
| `/settings/credentials` | 계정·팀·프로젝트 자격 증명 | 설정 › 보안 | `admin.credentials`, Global 은 `admin.global_credentials` | URL·화면 변경 없음, 보안 묶음 |
| `/settings/api-keys` | API 키 | 설정 › 보안 | `admin.api_keys` | URL·화면 변경 없음, 보안 묶음 |
| `/settings/connections` | (신규) | 설정 › 연결 개요 | 로그인 | 신규 허브 |
| `/settings/channels` | 알림 채널 | 설정 › 연결 | 기존 | URL·화면 변경 없음, 연결 묶음 |
| `/settings/mcp` | MCP 연결(ChatGPT·Claude) | 설정 › 연결 | 기존 | URL 유지. 서버 `resource_documentation` 링크 그대로 |
| `/settings/mcp-servers` | 세션 MCP 서버 | 설정 › 연결 | `agent_sessions.use` | 신규. 모든 세션과 실행에 붙일 MCP 서버를 등록한다. [session-mcp-servers.md](session-mcp-servers.md) |
| `/settings/claude-profiles` | Claude 백엔드 프로필 | 설정 › 연결 | 관리자 | URL·화면 변경 없음, 연결 묶음 |
| `/settings/admin` | (신규) | 설정 › 관리 시스템 | `admin.access` 항목만 보임 | 신규 허브 |
| `/hosts` (`?tab=cleanup`·`templates`) | Runtime Host 관리 | 설정 › 관리 시스템. 개발 메뉴에서는 `/dev/hosts` | `admin.access` | 변경 없음 |
| `*` | (없음) | “화면 없음” + 현재 작업 공간 홈 링크 | — | 신규. 예전에는 빈 본문 |

### B. 관리 라우트 (`/admin/*`, `AdminPage.tsx`)

| 경로 | 화면 | 새 위치 | 권한 | 보존 |
| --- | --- | --- | --- | --- |
| `/admin/users` | 사용자 관리 | 관리 시스템 | 관리자 페이지 권한 | 변경 없음 |
| `/admin/settings` | 시스템 설정 | 관리 시스템 | 〃 | 변경 없음 |
| `/admin/voice` | 음성 설정 | 관리 시스템 | 〃 | 변경 없음 |
| `/admin/migration` | Live Import | 관리 시스템 | 〃 | 변경 없음 |
| `/admin/workflow-health` | Workflow Health | 관리 시스템 | 〃 | 변경 없음 |
| `/admin/skill-registry` | Skill Registry(서버 관리) | 관리 시스템 | 〃 | 변경 없음. 일반 Skills(자동화·AI)와 분리 |
| `/admin/logs` · `/admin/agent-logs` | 서버·에이전트 로그 | 관리 시스템 | 〃 | 변경 없음 |
| `/admin`, `/admin/*` 그 외 | — | 별칭 → `/admin/users` | — | 기존 리다이렉트 |
| `/admin/agent-manager` | — | 별칭 → `/hosts` | — | 기존 |
| `/admin/skills` · `/admin/functions` | — | 별칭 → `/skills` · `/functions` | — | 기존 |
| `/admin/global-credentials` · `/admin/claude-backend-profiles` | — | 별칭 → `/settings/credentials` · `/settings/claude-profiles` | — | 기존 |

### C. 예전 주소(별칭)

| 예전 주소 | 도착 | 비고 |
| --- | --- | --- |
| `/ws/:wsId/...` | 같은 경로(`/ws/:wsId` 제거, `canonicalWorkPath`) | 쿼리·해시 유지 |
| `/agents/*`, `/dashboard` | `/sessions` | 기존 |
| `/boards/*`, `/board/settings` | `/tickets` | 기존 |
| `/orchestration/*` | `/teams` 또는 `/missions[/id]` | 기존 |
| `/users` | `/settings/users` | **수정**: 예전에는 없는 `/settings/members` 로 가서 빈 화면이었다 |
| `/settings/members`, `/settings/ownership`, `/settings/workspace` | `/settings/users`, `/settings/defaults` | **신규 별칭**(예전 별칭 대상이 라우트가 없었다) |
| `/channels`, `/api-keys`, `/credentials`, `/claude-backend-profiles` | `/settings/...` | 기존 |
| `/catalog` | `/functions` | 기존 |
| `/settings/agent-site-access` | `/settings/password-manager` | 기존 |

### D. 예전 사이드바 메뉴 → 새 위치

| 예전 위치 | 항목 | 새 위치 |
| --- | --- | --- |
| 머리 | AWB 로고(→`/sessions`) | 고정 헤더 로고 → 현재 작업 공간 홈 |
| 머리 | 멘션 수신함, 알림 설정, 알림음, Artifact 패널 | 고정 헤더(공통) |
| (맨 위) | OPERATORS | 사이드바 공통 영역(모든 작업 공간) |
| (맨 위) | 음성 지원 스위치(👂) | 고정 헤더(공통). 359px 이하에서는 계정 메뉴 |
| (맨 위) | Voice assistant | 헤더 바로가기 + 사이드바 공통 |
| (맨 위) | HOSTS | 개발(“호스트”, `/dev/hosts`) · 설정 › 관리 시스템(“호스트 관리”, `/hosts`) |
| SESSIONS | 호스트·작업 폴더·세션 트리, 새 세션 | 개발(세션 트리 위젯) |
| CHAT | 전체 채팅, 방 목록, 새 채팅 | 공통(모든 작업 공간) + 헤더 바로가기 |
| WORK | Tickets(읽지 않음 배지·모두 읽음) | 개발 |
| WORK | Teams · Missions(하위 목록) | 자동화·AI |
| WORK | Terminals | 개발 |
| BUSINESS | 회사·전체 흐름, 운영 워크플로, 메일, 커넥터, Marketing(승인 대기 배지) | 회사 운영(배지 유지). 답장·마케팅 승인 대기는 비서 홈 “내 확인을 기다리는 일”에도 보인다 |
| AUTOMATION | Functions, Actions, Schedules | 자동화·AI |
| KNOWLEDGE | Projects | 개발 |
| KNOWLEDGE | Resources, Library | 공통 자료실 |
| KNOWLEDGE | Ontology Graph | 개발(코드 온톨로지) |
| KNOWLEDGE | Memory, Skills | 자동화·AI |
| QUALITY | QA, Security | 개발(“프로젝트 보안 점검”) |
| SETTINGS | 설정 개요, Work defaults, Users | 설정 › 계정·기본값 |
| SETTINGS | Credentials, Password manager, API Keys | 설정 › 보안 |
| SETTINGS | Channels, MCP connections, Claude Profiles | 설정 › 연결 |
| SETTINGS(관리자) | User Administration, System Settings, Voice, Live Import | 설정 › 관리 시스템 |
| OPERATIONS(관리자) | Workflow Health, Skill Registry, Server Logs, Agent Logs | 설정 › 관리 시스템 |
| 바닥 | 언어 선택 | 사이드바 바닥(공통, 그대로) |
| 바닥 | 사용자·역할, 서버 전환(Android), 로그아웃 | 헤더 계정 메뉴 |

### E. 설정 개요 카드 (`SettingsOverviewPage.tsx`)

| 예전 그룹 | 카드 | 새 그룹 |
| --- | --- | --- |
| Device | 언어, 서버 주소, PWA 설치, APK, Android 음성 | 기기(변경 없음) + 화면 테마 |
| Account | Password manager | **보안** |
| Account | Work defaults, Login users | 계정·기본값 |
| Connections & secrets | Credentials, API Keys | **보안** |
| Connections & secrets | MCP connections, Channels, Claude Profiles | **연결** |
| Administration | User Administration, System Settings, Live Import | **관리 시스템**(Hosts, Voice, Workflow Health, Skill Registry, 로그 추가) |

### F. 회사 운영 화면과 하위 탭

사이드바와 본문에서 동일한 회사를 선택한다. URL에 회사가 없으면 서버에 저장한 최근 회사를 사용한다.
회사를 바꾸면 현재 메뉴는 유지하고 회사에 종속된 상세·필터·초안을 닫는다. [회사 선택과 메일 연결](business.md)을 참고한다.

| 화면 | 하위 상태(URL) | 소유 경로 |
| --- | --- | --- |
| Business 상단 탭(`BusinessLayout`) | 홈 · 업무 · 메일 · 커넥터 · 회사 · 마케팅은 `?company=` 를 이어 붙인다 | 각 경로 그대로 |
| 운영 단계 | 전체 업무가 기본이며 `stage=`에 formation, trademark, banking, payments, accounting, support, growth 중 하나를 지정 | `/business/operations` |
| 업무 상세·과정·결과·수정 요청 | `task=<id>` | `/business/operations` |
| 입출금 장부 | 왼쪽 메뉴와 회계 단계 | `/business/cashbook`, `/business/operations?stage=accounting` |
| 상표·계약(DocuSign·Clio·USPTO) | 왼쪽 메뉴와 상표 단계 | `/business/trademarks`, `/business/operations?stage=trademark` |
| 고객지원 | 고객지원 단계 | `/business/operations?stage=support` |
| 메일 보기 | `view=messages`, 필터, `message=` | `/business/mail` |
| 공급자 MCP 로그인 복귀 | `mcp=`, `integration=connected` | `/business/connectors`, `/business/operations` |
| 캠페인 탭 | `tab=overview|inbox|channels|content|budget|analytics|feedback|audit` | `/marketing/:campaignId` |

### G. 그 밖의 하위 탭·쿼리

| 화면 | 상태 | 비고 |
| --- | --- | --- |
| 미션 상세 | `step=`, `tab=graph|evidence|brief` | 변경 없음 |
| Memory | `tab=shared|projects|hosts|review` | 변경 없음 |
| Hosts | `tab=templates` | 변경 없음 |
| 프로젝트 | `project=`, `tab=`(branches·history·files) | 변경 없음 |
| 티켓 | `ticket=`, `comment=`, `status`·`tags`·`project`·`q` 필터 | `project` 는 개발의 현재 프로젝트(아래 “프로젝트별 보기”) |
| QA · 프로젝트 보안 점검 · 코드 온톨로지 | `project=<id>`·`project=none` | 개발의 현재 프로젝트 |
| 팀 | `team=` | 변경 없음 |
| 채팅 | `new=1`, `message=` | 변경 없음 |
| 음성 | `account=`, `operator=` | 변경 없음 |

### H. Android 앱·알림·외부 링크

| 진입점 | 형태 | 도착 | 보존 |
| --- | --- | --- | --- |
| 런처 실행 | 서버별 마지막 경로(`Servers.lastPath`) 또는 `/` | 그 경로 → URL로 작업 공간 추론 | 변경 없음 |
| 구글 로그인 복귀 | `awb://oauth?code=…` | 앱이 세션 교환 | 변경 없음 |
| 앱 아이콘 바로가기 | `awb://servers/<id>` | 그 서버의 마지막 경로 | 변경 없음 |
| 상시 음성·작업 알림 | `awb://sessions/<manager>/<cli>/<session>?server=<id>` | `/sessions/...`(개발) | 변경 없음. 웹 `parseAwbDeepLink` 는 `/sessions/` 만 받는다 |
| 웹 브리지 `navigate` 이벤트 | `AwbAndroid` → `navigate(path)` | 같은 경로 | 변경 없음 |
| Android 뒤로 | WebView 기록 | 직전 URL과 그 기록 항목의 작업 공간 | 작업 공간 전환은 기록을 하나 추가(push)하고 `/` 리다이렉트는 교체(replace)한다 |
| 브라우저 알림 클릭(SW `data.url`) | `/chat/<room>?message=`, `/tickets?ticket=…`, `/business/mail?message=`, `/settings/password-manager` | 각 소유 경로 | 변경 없음 |
| PWA `start_url` | `/` | 최근 작업 공간 홈 | 리다이렉트 |

### I. 서버·MCP가 만드는 링크

| 생성 위치 | 링크 | 소유 경로 |
| --- | --- | --- |
| 세션 열기·세션 목록(`session-open`, `session-directory`) | `/sessions/<m>/<cli>/<id>` | 개발 |
| 티켓 참조·알림(`ticketPath`) | `/tickets?ticket=<id>[&comment=]` | 개발 |
| 미션 승인·확인 알림 | `/missions/<id>` | 자동화·AI |
| 채팅 알림 | `/chat/<room>?message=`, `/chat?…` | 공통 |
| 비즈니스 메일 알림 | `/business/mail?message=<id>&company=<id>` | 회사 운영 |
| `authorize_business_mcp_connector`, OAuth 복귀 | `/business/connectors?…`, `/business/operations?…` | 회사 운영 |
| 마케팅 승인 다이제스트 | `/marketing[/<id>]` | 회사 운영 |
| 레포트 완성 · 실패 알림(`reportTopicPath`) | `/assistant/reports/<topic>?report=<id>` | 비서 |
| QA·보안 실패 티켓·결과 전달 | `/qa`, `/security` | 개발 |
| MCP OAuth 메타데이터 `resource_documentation` | `/settings/mcp` | 설정 › 연결 |
| 서버 SPA fallback | 확장자 없는 모든 GET 경로 → `index.html` | 새 경로(`/dev` 등)도 서버 변경 없이 열린다 |

## 화면 틀과 모바일

- **고정 헤더(모든 작업 공간, `shell/AppHeader.tsx`)**: 로고(현재 작업 공간 홈) · 작업 공간 전환기와 현재 작업 공간 이름 · 명령 검색(⌘K / Ctrl+K, “비서에게 요청” 포함) · 비서 · 채팅 · 메모 · 음성 비서 · 음성 지원(👂, operator 가 있을 때) · 멘션 · 알림 설정 · 알림음 · Artifact · 🔒 보안 · ⚙ 설정 · 계정 메뉴.
  헤더 윗변 3px 선과 전환기 글리프가 작업 공간 강조색을 보이지만, 현재 위치는 항상 **이름**으로도 보인다. 문서 제목도 `<작업 공간> · AWB`로 바뀐다.
- **계정 메뉴**: 로그인 사용자·역할, **“새 작업이 만들어지는 곳: <계정 이름>”**, 화면 테마(시스템·라이트·다크), 설정·보안, Android 서버 전환, 로그아웃(“다른 사용자로 로그인”).
  AWB에는 소유 계정 선택기가 없다([소유권](ownership.md)); 이 변경도 계정 선택기를 만들지 않는다. 요구된 “계정 전환”은 이 메뉴의 계정 표시와 다른 사용자 로그인으로 충족하고, 회사 선택(회사 운영 안의 “Company” 필터 — “AWB 계정이 아님”이라고 읽힌다)과 모양·위치·이름을 다르게 둔다.
- **전환기**: `role="menu"` + `menuitemradio`, 화살표·Home·End·Esc, **Alt+1…N**(입력 중에는 무시, macOS Option 은 `event.code`로 처리). 출시된 작업 공간만, 권한이 없는 작업 공간(회사 운영)은 보이지 않는다.
- **사이드바**: 위에서부터 현재 작업 공간 메뉴(개발이면 세션 트리 포함) → 공통(Operators·음성 비서·메모·연락처·채팅) → 문서(Library·Resources) → 설정(개요와 보안·연결·계정·관리 시스템 묶음, 현재 묶음만 펼침) → 언어 선택(바닥, 예전과 같은 자리).
  모양 규칙(`Sidebar.tsx`): 섹션 머리는 아이콘 없이 같은 자리에서 시작하는 작은 대문자 글자다. 펼치고 접는 ▼/▶ 는 머리·묶음 줄·호스트 줄 모두 **오른쪽 끝** 같은 버튼(`renderFoldButton`)이고, “+”(새 세션·새 채팅)는 그 왼쪽에 둔다. Operators 와 Chat 은 같은 **묶음 줄**이다(Teams·Missions 와 같은 모양: 줄 + 오른쪽 조작 + ▼, 그 아래 한 단계 들여 쓴 줄).
  **접히는 줄은 누르면 접고 펴기만 한다**(`renderGroupRow`): 섹션 머리(SESSIONS·SETTINGS), Operators, Chat, Teams, Missions, Reports, 세션 트리의 호스트, 설정의 보안·연결·계정·관리 묶음, 작업 폴더 모두 같다. 화면은 그 아래 줄에서만 열린다. 묶음 줄이 예전에 열던 목록 화면은 그 아래 첫 줄이다 — 모든 채팅(`/chat`), 모든 팀(`/teams`), 모든 미션(`/missions`), 전체 레포트(`/assistant/reports`), 호스트의 모든 세션(`/sessions/<host>`, 작업 폴더별). 설정 묶음의 허브 화면(“아래 메뉴를 고르세요”)은 사이드바에서 열지 않는다(헤더 🔒 와 설정 개요에서는 그대로 열린다). 설정 묶음은 지금 화면이 든 묶음만 펴진 채 시작하고, 그 뒤로는 직접 접고 편 상태가 저장된다(`settings:<area>`). 오른쪽 ▼/▶ 는 줄과 같은 토글을 포인터용으로 비추는 것이라 탭 순서에 없다. 접힌 묶음 안에 지금 화면이 있으면 그 줄의 아이콘 칸이 강조된다. 들여 쓴 줄(operator·채팅방·팀·미션·레포트 주제)의 아이콘은 그 이름의 머리글자(최대 두 글자)를 같은 네모 칸에 쓴다. 칸 안의 그림 문자(🎙 💬 🔒 🛡)는 색 없이 그려 글자·기호 칸과 맞춘다. 세션 트리의 작업 폴더 줄만 트리 모양(왼쪽 ▼, 고정폭 글꼴)을 유지한다.
- **데스크톱**: 헤더 + 왼쪽 메뉴 + 본문 + 필요할 때만 오른쪽 상세(Artifact) 패널.
- **모바일(≤767px)**: 헤더 56px에 메뉴(☰)·전환기(짧은 이름)·검색·비서·채팅과 메모(431px 이상)·음성 지원(360px 이상)·멘션·계정 메뉴. 430px 이하에서는 채팅과 메모가, 359px 이하에서는 음성 지원도 계정 메뉴로 들어가고, 전환기 글리프를 숨겨 이름에 자리를 준다(320–430px에서 헤더가 넘치지 않음을 e2e가 확인). 폭이 모자라면 버튼이 아니라 작업 공간 이름이 줄어든다. 음성·알림음·Artifact·설정·보안은 계정 메뉴에 있다. 전환기·계정 메뉴는 전체 폭 목록으로 열리며 모든 터치 영역은 44px 이상이다.
- **operator 세션은 지금 작업 공간 안에서 열린다**: `/sessions/...`는 개발 소유지만, operator 는 모든 작업 공간의 공통이라 비서의 Operators 목록·사이드바 OPERATORS·이름 부르기(웨이크)·알림 응답·음성 설정의 “열기”로 연 operator 세션은 틀을 바꾸지 않는다(라우터 state `KEEP_FRAME`, `src/modes/registry.ts`). 그 기록 항목에 틀이 남으므로 뒤로·앞으로·새로고침에도 같다. 같은 세션도 평범한 링크(세션 목록·딥링크)로 열면 개발이다.
- **호스트 관리는 두 메뉴에서 연다**: 개발의 “호스트”(`/dev/hosts`)와 설정 › 관리 시스템의 “호스트 관리”(`/hosts`)는 같은 화면이고 권한도 같다(`admin.access`). 주소가 둘이라 연 쪽 메뉴만 강조되고, 설정으로 열면 있던 작업 공간이 그대로 남는다. 다른 화면·문서의 링크는 `/hosts` 를 쓴다. 최신 버전이 아닌 매니저가 하나라도 연결돼 있으면 두 메뉴 줄 오른쪽 끝에 주황 점이 붙고(툴팁에 호스트 이름), 호스트 목록에서도 그 호스트의 점과 버전(`v현재 → v최신`)이 같은 색이다. 판정은 `runtime/managerVersions.ts` 하나로 한다: 자기 확인이 실패한 호스트는 다른 호스트가 읽은 최신 버전과 비교하고, 버전을 고정한 호스트는 표시하지 않는다. 연결이 끊기거나 이상이 있는 호스트의 점은 경고색이 우선이다.
- **프로젝트별 보기(개발)**: 티켓·QA·프로젝트 보안 점검·코드 온톨로지는 한 번에 한 프로젝트만 보인다. 네 화면 위쪽의 같은 “프로젝트” 선택(모든 프로젝트 · 각 프로젝트 · 프로젝트 없음, 알 때는 개수)이 하나의 **현재 프로젝트**를 바꾸고, 그 값은 URL `?project=`와 브라우저 기억(`project-scope`)에 남아 메뉴로 다른 화면에 가도 같은 프로젝트가 열린다(`src/projects/projectScope.ts`, `useProjectScope.ts`). 기억이 없으면 최근에 연 프로젝트, 그것도 없으면 모든 프로젝트다. 지워진 프로젝트를 가리키면 모든 프로젝트로 돌아간다.
  - QA 시나리오의 프로젝트는 `project_id`, 없으면 체크아웃 저장소(`repo_ref.project_id`), 그리고 역할별 프로젝트다. 저장된 시나리오 대부분은 저장소만 적혀 있어 데이터를 바꾸지 않고 이렇게 묶는다.
  - 보안 점검은 검사할 저장소(`target_resource_id`)의 프로젝트다. 호스트·외부(URL) 점검과 AWB 자체 코드 점검은 “프로젝트 없음”이다. 스케줄은 그 프로젝트의 프로파일을 하나라도 돌리거나 전체를 돌리면 보인다.
  - 티켓은 선택이 툴바(제목 옆)에 있고 필터 개수·“필터 지우기”에 들어가지 않는다. “프로젝트 없음”은 서버 목록 `project_id=none`(REST·MCP `list_tickets`)이다.
  - 온톨로지는 저장소 하나를 만들므로 “모든 프로젝트·프로젝트 없음”이면 프로젝트를 고르라고 한다. 새 시나리오·새 보안 프로파일은 지금 프로젝트로 시작한다. 필터 결과 실행은 보이는 항목만 돈다.
- **작업 공간 전환은 탐색만 한다**: 그 작업 공간에서 마지막으로 연 화면(없으면 홈)으로 돌아간다. 로고는 홈으로 간다. 세션 화면의 보내지 않은 입력은 기존 세션별 초안으로, 비서 요청 초안은 탭 단위 `sessionStorage`로 남으므로 다른 작업 공간을 다녀와도 그대로다. 전환은 기록을 하나 추가하므로 뒤로 가기로 돌아온다.
- **화면 없음**: 알 수 없는 주소는 틀 안에서 “없는 페이지” + 현재 작업 공간 홈 링크를 보인다(예전에는 빈 본문).

## 최근 작업 공간 기억

**결정: 브라우저 저장소에 “로그인 사용자 ID + 계정 ID”를 키로 저장한다.** (`awb.ws.v1:<user>:<account>:<이름>`, `apps/client/src/modes/memory.ts`)

| 이름 | 값 | 저장소 |
| --- | --- | --- |
| `workspace` | 최근 작업 공간 ID | localStorage |
| `last-paths` | 작업 공간별 마지막 경로(같은 출처 `/…`, 512자 이하, 그 작업 공간이 소유한 URL만 — 읽을 때 다시 검사) | localStorage |
| `projects`, `sessions` | 최근 프로젝트 ID, 최근 세션 주소(개발 홈 “다시 열 세션”) | localStorage |
| `project-scope` | 개발의 현재 프로젝트(`all`·`none`·프로젝트 ID) — 티켓·QA·보안 점검·온톨로지가 함께 쓴다 | localStorage |
| `assistant-results` | 비서가 만든 기록의 제목·상태·소유 경로 링크(최대 12개) | localStorage |
| `awb.ws.entries` | 기록 항목(router location key) → 그 항목을 연 작업 공간. 뒤로 가기용 | 탭(sessionStorage) |
| `awb.ws.lastUser` | 이 탭의 마지막 로그인 사용자 ID. 바뀌면 `/`로 보낸다 | 탭(sessionStorage) |
| `awb.assistant.draft:<user>:<account>` | 비서 요청 초안(개인 문구일 수 있어 탭에만) | 탭(sessionStorage) |
| `awb.theme` | 화면 테마(system·light·dark) — 기기 선호 | localStorage |

- 작업 공간은 화면 선호이며 권한이 아니다. 서버에 두면 새 테이블·이관 등록·SQLite/PostgreSQL 검증과 REST/MCP 표면이 생기는데, 그만큼의 가치가 없다.
- 키에 사용자와 계정을 모두 넣어 같은 브라우저에서 다른 사용자로 로그인해도 서로의 기억을 읽지 않는다. 값은 작업 공간 ID, 최근 프로젝트 ID, 최근 세션 주소, 비서가 만든 기록의 링크뿐이며 비밀 값이 없다.
- 이름·상태는 항상 현재 계정의 권한 있는 API로 다시 읽는다. 다른 계정의 ID가 남아 있어도 화면에 나오지 않는다.
- 다른 사용자로 로그인하면 이전 사용자의 URL(회사·티켓 ID 등)에 머무르지 않고 그 사용자의 기억(없으면 비서) 홈으로 이동하며, 떠나는 그 URL은 새 사용자의 기억에 쓰지 않는다. 사용자·계정이 바뀌면 본문(`awb-main`)을 다시 마운트해 이전 계정의 화면 상태를 버린다.
- 새로 연 문서의 첫 기록 항목은 React Router 가 항상 `default` 키를 주므로 저장하지 않고 그 문서 안에서만 기억한다(다른 새로고침의 작업 공간이 섞이지 않게).
- 기기 간 동기화는 하지 않는다(Android 앱은 서버마다 별도 저장소). 필요해지면 계정 기본값으로 옮길 수 있다.

## 보안: 비밀 정보와 접근 (설정 › 보안)

- **설정 › 보안**(`/settings/security`)은 모든 작업 공간의 헤더에서 한 번에 열린다(데스크톱 🔒 버튼, 모바일 계정 메뉴).
  허브는 화면 목록만 보이고 비밀 API를 부르지 않는다. 화면은 따로 둔다: 개인 비밀번호(`/settings/password-manager`), 계정·팀·프로젝트 자격 증명(`/settings/credentials`), API 키(`/settings/api-keys`). 연결 설정(채널·MCP·Claude 프로필)은 **설정 › 연결**이다.
- 이번 변경은 **탐색과 문맥만** 바꾼다. 비밀 데이터 이동, 암호화·키 변경, 권한 확대, 자동 공유가 없다. 비밀번호 관리자·자격 증명·API 키 화면의 코드는 바꾸지 않았고 URL도 그대로다(허브·사이드바 묶음·헤더에서 연결만 한다).
- 설정 › 관리 시스템 묶음은 `admin.access` 가 있어야 보이고, 권한 없이 `/settings/admin` 을 열면 안내만 보인다. 각 화면은 자기 권한을 그대로 다시 확인한다.
- 작업 공간 화면(프로젝트·팀·미션·비즈니스 커넥터·마케팅)은 **참조·배정 상태(이름·제공자·범위)** 만 보이고 관리 화면으로 링크한다. 값은 보이지 않는다. 마스킹된 값과 재인증 후 보기는 자격 증명 관리 화면에만 있다.
- 개발의 **프로젝트 보안 점검**(`/security`, 🛡)은 코드 점검 기능이다. 설정의 **보안**(🔒, 비밀·접근)과 이름·아이콘·위치가 다르고, 점검 화면 설명이 “비밀과 접근은 설정 › 보안”이라고 안내한다.
- 프로젝트 편집 화면의 자격 증명은 이름으로 고르는 참조이며 “설정 → 보안에서 추가·관리” 링크를 둔다. 개발·회사 운영 홈은 설정 › 보안으로 가는 안내만 둔다.
- 검사: `test/app-modes-shell.test.mjs`(각 홈이 비밀 API를 부르지 않고, API 응답에 끼운 비밀 필드를 그리지 않음 · 관리 허브 권한 안내) · `test/app-modes.e2e.mjs`(모든 홈에서 헤더 보안 버튼 → 허브, 비밀 요청·표시 없음 · 다른 사용자 로그인 시 이전 사용자의 결과·초안·URL이 보이지 않음). 로그·내보내기 경로는 바꾸지 않았다(서버 변경은 티켓 재시도 처리뿐).
- 비즈니스 커넥터의 키 연결은 `business.manage` + 키 등록 `admin.credentials` 이고, 전역 연결 설정은 각 설정 화면의 권한을 그대로 쓴다. 두 권한을 합치지 않는다.

## 비서 (`/assistant`)

비서는 새 챗봇이 아니다. 기존 `/assistant` 첫 화면, 채팅·음성, 등록된 operator를 한 홈에 모은 **요청 접수 화면**이다.
요청 하나를 받으면 대상을 판단하고, **그 작업 공간의 기존 서비스**로 기록을 만든다. 별도 비서 업무 DB나 모든 작업 공간을 가로지르는 색인을 만들지 않는다.

| 요청 예 | 대상 | 이번 구현 |
| --- | --- | --- |
| “로그인 버그 고쳐 줘” | 개발 티켓(`POST /api/tickets` → `TicketService`) | **실제 생성** |
| “거래처 회신 확인” | 회사 운영 업무(`POST /api/business/companies/:id/tasks` → 기존 업무 서비스) | **실제 생성** |
| “모터 재고 확인” | 물품 조회(`GET /api/inventory/lookup` → `InventoryService.lookupStock`, 기록 없음) | **실제 조회** — 가용·예약·보유를 글로 답하고 품목 링크 |
| “로버 프로젝트에 모터 3개 예약” | 프로젝트 예약(`POST /api/inventory/reservations` → `InventoryService.requestReservation`) | **실제 생성** — 프로젝트·품목·수량이 하나로 정해질 때만. 재고 이동·사용은 하지 않는다 |
| “테스트를 매주 실행” | 자동화 일정 초안 | **미리 보기** — 일정은 실행 대상(RuntimeSpec)이 필수이고 초안 저장 경로가 없다. Schedules 화면으로 이어서 만든다 |

- 대상·프로젝트·회사·계정이 하나로 정해지고 입력이 충분하면 바로 만들고 결과 카드를 보인다. 애매하면 선택지를 묻는다.
- 권한·확인 정책은 그대로다. 결제·외부 발송·비밀 접근·재고 변경 권한을 넓히지 않는다. 권한이 없으면 만들지 않고 이유를 보인다.
- 결과 카드: 어디(작업 공간·프로젝트/회사)에 무엇을 만들었는지, 상태, 원본 링크.
- **재시도 중복 방지**: 요청마다 키 `intake:<uuid>` 를 만들고, 같은 글·같은 대상으로 다시 보내거나 “다시 시도”를 누르면 같은 키를 쓴다.
  - 티켓: `operational_dedupe_key` 로 보낸다. 서버(`tickets.controller.ts`, `ticket-intake-replay.ts`)는 같은 계정·같은 작성자의 같은 키면 새 티켓 대신 처음 티켓을 `200 { …, replayed: true }` 로 돌려준다. 다른 계정·다른 사용자의 키면 `409 intake_key_used`(그 티켓의 내용은 보내지 않는다). 동시에 두 번 들어와 유일 제약에 걸리면 다시 찾아 같은 티켓을 돌려준다. `intake:` 형식이 아닌 키는 예전 그대로 처리한다.
  - 회사 업무: 업무 메모에 `[intake:<uuid>] via Assistant` 표시를 남긴다. 다시 시도하면 회사를 읽어 그 표시가 있는 업무를 찾아 같은 결과 카드를 보이고, 없을 때만 회사 `revision` 조건부로 만든다. 409(다른 변경과 겹침)는 한 번만 다시 읽고, 그래도 겹치면 만들지 않고 알린다.
- **결과 카드 상태**: 만들었음 · 이미 만들어짐(재시도) · 확인함(재고 조회) · 미리 보기 · 선택 필요(작업 공간/프로젝트·계정/회사) · 권한 없음 · 만들지 못함(다시 시도). 상태는 아이콘·글자·색으로 함께 보이고, 실패·권한 없음은 `role="alert"`.
- **계정 모호성**: 프로젝트가 둘 이상의 계정에 있고 글에 이름이 없으면 “어느 프로젝트(계정)에 넣을까요?”를 묻고 선택지에 계정 이름을 붙인다. 티켓은 고른 프로젝트의 소유 계정으로 만든다(헤더 계정 추측 없음). 회사도 같은 규칙이며 “회사는 업무 기록이지 로그인 계정이 아님”을 적는다.
- **권한**: 개발 티켓은 `tickets.create`, 회사 업무는 `business.manage`, 물품 예약은 `inventory.manage` 가 없으면 요청을 보내지 않고 “권한 없음”을 보인다(서버도 다시 검사). 재고 조회는 물품 목록처럼 계정 접근만 필요하다.
- **물품**: 헤더 계정 메뉴의 계정(`currentAccountId`)으로 조회·예약한다. 품목은 조회 서비스로 찾는다(글 전체 → 낱말, 복수형 `s`·조사 제거). 예약은 수량이 없거나 애매하면(단위 없는 수, 서로 다른 수량 여럿) 읽은 수를 보여 주며 묻고 — 모델 번호 · 치수 · 전압은 수량으로 읽지 않는다([수량 해석](inventory.md)) — 프로젝트(그 계정의 것만)·품목이 여럿이면 하나씩 고르게 하며, 고르는 동안에도 같은 요청 키를 쓴다. 요청 키가 예약의 `idempotency_key` 라서 다시 시도해도 예약은 하나다. 가용 수량 판단은 서버(음수 방지 · 동시성 보호)가 하고, 부족하면 409 를 받아 “예약하지 않음”을 보인다.
- 비서가 저장하는 것은 브라우저의 최근 결과 링크와 탭의 입력 초안뿐이다. 명령 검색의 “비서에게 요청”은 글을 URL이 아닌 내비게이션 상태로 넘긴다.
- 구현: 판단은 `apps/client/src/assistant/intake.ts`(순수 함수), 호출은 `assistant/run.ts`(API 주입), 화면은 `components/assistant/AssistantHome.tsx`.

## 물품 관리 연결 (`feat/inventory-mvp`)

**연결됨** — `feat/inventory-mvp`(PR #41)가 이 브랜치 위로 rebase 해서 1–6, 8–10 을 했다:
메뉴 행 다섯 개를 레지스트리 `inventory.nav` 에 직접 적었다(`navigation.ts` 삭제, 첫 행 키는 다른 작업 공간처럼 `inventory-home`). `released: true`, `anyPermission` 없음, `ROUTES` 는 `inventory/*` 하나, App.tsx 주석 자리의 라우트, 사이드바 섹션 제거.
화면 안 탭은 `max-width: 767px` 에서만 보이고(같은 레지스트리 행), 계정 선택은 뺐다(`useAuth().currentAccountId`). `--inv-*` → `--awb-*` 는 `inventory.css` 맨 위 블록이다(`theme.ts` 삭제). 위 6번 블록 그대로이되 입력 테두리만 3:1 을 위해 `color-mix(text-muted 60%, border-strong)` 이다.
비서는 재고 조회·예약을 실제로 한다(위 “비서” 절). 충돌 파일·테스트 기대값도 반영했다. 7(템플릿)은 쓰지 않았다 — 물품 화면이 같은 내용(사진·위치·큰 수량·예약)을 이미 그린다. 아래는 원래 절차다.

물품 관리 브랜치(`feat/inventory-mvp`, PR #41, 커밋 `181e4035` 기준 — `1ddbbdfd` 위)는 이 브랜치가 main 에 들어간 뒤 main 으로 rebase 하고 다음만 바꾼다. 물품 화면(`apps/client/src/inventory/*`)과 서버는 그대로 둔다.

1. **작업 공간 등록** — `apps/client/src/modes/registry.ts` 의 `WORKSPACES` `inventory` 항목
   - `released: true`.
   - `nav` 를 `inventory/navigation.ts` 의 행으로 바꾼다. 레지스트리의 라벨은 함수다:
     `nav: inventoryNavItems().map(...)` 처럼 호출 시점에 만들지 말고(로캘이 바뀌어도 그대로 남는다), 행을 직접 적는다 —
     `{ key: 'inventory', path: inventoryPaths.home, label: () => t('Items & equipment'), icon: '▦', exact: true }`, `inventory-locations`(`/inventory/locations`, ‘Storage locations’), `inventory-reservations`(‘Reservations & loans’), `inventory-history`(‘Stock history’), `inventory-export`(‘Export’). 그런 뒤 `navigation.ts` 는 지우거나 이 배열을 내보내는 곳으로 바꾼다.
   - 읽기는 계정 접근만 필요하므로 `anyPermission` 을 두지 않는다(쓰기 `inventory.manage` 는 화면·서버가 이미 검사한다).
   - `description` 은 그대로 두거나 그 브랜치의 문구로 바꾼다.
2. **라우트 분류** — 같은 파일의 `ROUTES` 에서 `{ path: 'inventory', … }` 행을 지우고 `{ path: 'inventory/*', … }` 만 남긴다(App.tsx 에는 `inventory/*` 하나만 있다). 라우트 분류 테스트는 “출시된 작업 공간의 행은 App.tsx 에 라우트가 있어야 한다”를 검사한다.
3. **App.tsx** — 그 브랜치의 변경 두 줄을 이 브랜치의 App.tsx 에 옮긴다: 지연 로드 `const InventoryApp = lazy(() => import('./inventory/InventoryApp'));` 와,
   `{/* Inventory workspace routes — added by feat/inventory-mvp … */}` 주석 자리의 `<Route path="inventory/*" element={<InventoryApp />} />`. 다른 자리(예전 `orchestration/*` 앞)에 넣지 않는다 — 주석 자리가 작업 공간 순서다.
4. **Sidebar.tsx** — 그 브랜치의 변경(`import { inventoryNavItems }` 와 `title: 'Inventory'` 섹션)은 **버린다**. 이 브랜치의 사이드바는 현재 작업 공간의 `nav` 를 그린다. 충돌이 나면 이 브랜치 쪽을 그대로 쓴다.
5. **InventoryApp.tsx 의 화면 안 메뉴·계정 선택**
   - `.inv-nav` 의 링크 줄(`inventoryNavItems()`)은 사이드바와 같은 목록이므로 뺀다(권장). 모바일에서 하위 탭이 필요하면 회사 운영처럼 `max-width: 767px` 에서만 보이게 한다.
   - `.inv-account` 계정 선택과 `awb.inventory.accountId` 는 **빼기를 권장**한다. 머리줄 계정 메뉴가 “새 작업이 만들어지는 곳: <계정>”을 보이므로, 물품 화면만 다른 계정에 기록하면 사용자가 보는 계정과 실제 기록 계정이 달라진다. `useAuth().currentAccountId` 하나만 쓴다. (사람이 결정할 일 — 아래 “사람이 정할 것”)
6. **토큰** — `inventory/theme.ts` 의 `INVENTORY_TOKENS`/`inventoryCssVariables` 대신 `--inv-*` 를 공통 변수에 연결한다. `<html data-workspace="inventory">` 이면 공통 변수가 이미 물품 관리 값(라이트·다크)이다. `inventory.css` 맨 위에 한 번 적으면 된다:
   ```css
   .inv-root {
     --inv-bg: var(--awb-surface); --inv-surface: var(--awb-surface-card); --inv-surface-sunken: var(--awb-surface-subtle);
     --inv-border: var(--awb-border); --inv-border-strong: var(--awb-border-strong);
     --inv-text: var(--awb-text-primary); --inv-text-secondary: var(--awb-text-secondary); --inv-text-muted: var(--awb-text-muted);
     --inv-accent: var(--awb-accent); --inv-accent-text: #fff; --inv-accent-on-soft: var(--awb-accent-text);
     --inv-accent-soft: color-mix(in srgb, var(--awb-accent) 14%, var(--awb-surface-card));
     --inv-focus: var(--awb-focus-ring);
     --inv-danger: var(--awb-danger-light); --inv-danger-soft: var(--awb-danger-bg);
     --inv-success: var(--awb-success-light); --inv-success-soft: var(--awb-success-bg);
     --inv-info: var(--awb-info); --inv-info-soft: color-mix(in srgb, var(--awb-info) 12%, var(--awb-surface-card));
     --inv-neutral-soft: var(--awb-surface-hover); --inv-scrim: rgba(15, 23, 35, 0.5); --inv-shadow: var(--awb-shadow-dropdown);
   }
   ```
   그리고 `InventoryApp` 의 `style={inventoryCssVariables(theme)}`·`useExplicitTheme`·`resolveInventoryTheme`·`data-inv-theme` 을 지운다(테마는 공통 `design/theme.ts` 가 `<html data-theme>` 로 정한다). 강조 amber 는 공통 값 그대로(라이트·다크 모두 `#9A5400` 채움 + 흰 글자, 다크 글자색 `#f2b86a`)이고, 재고 부족·경고는 amber 가 아니라 `danger` + 글자·아이콘이다. 대비는 `test/contrast.test.mjs` 가 두 테마에서 검사한다(`*Bg` 위 `*Light` 글자 포함). 그 브랜치의 `TEXT_PAIRS` 대비 테스트는 이 매핑으로 바꾸거나 지운다.
7. **템플릿(선택)** — 새 화면을 만들 때는 `components/workspace/WorkspacePage.tsx`(`WorkspacePage workspace="inventory"`, `Section`, `StatusBadge`(재고 부족은 `tone="alert"` = `!` + 글자), `LoadableList`, 로딩·빈·오류·권한 없음)와 `components/workspace/InventoryHomeTemplate.tsx`(`InventoryItemRow`: 사진 `ui-thumb`(없으면 상자 아이콘) · 위치 · 큰 수량 `ui-qty` · 예약 수 · 재고 부족 배지)를 쓸 수 있다. 템플릿 클래스는 `ui.css` 의 `.ws-inventory`. 이미 만든 `inventory/*` 화면을 다시 쓸 필요는 없다. 미리 보기: 개발 서버의 `/test/harness/inventory-template.html`(`?theme=dark`).
8. **비서** — 재고 조회·예약 서비스를 비서에 연결할 때 `assistant/intake.ts` 의 `INTAKE_CREATES['inventory.lookup'|'inventory.reserve']` 를 `true` 로, `INTAKE_PERMISSION` 에 예약 권한(`inventory.manage`)을 넣고 `assistant/run.ts` 에 `createDevTicket` 과 같은 모양(재시도 키 재사용·403·409 처리)의 함수를 더한다. 예약은 프로젝트·품목·수량이 하나로 정해질 때만 만들고 모호하면 묻는다. 재고 변경 권한을 넓히지 않는다. 그 전까지는 지금처럼 미리 보기다.
9. **충돌이 나는 파일**(둘 다 바꿨다)
   - `apps/client/package.json` `test` 목록: 두 쪽 파일을 모두 남긴다(이 브랜치의 앞 4개 + 그 브랜치의 `test/inventory-ui.test.mjs`).
   - `apps/client/test/playwright.config.mjs` 기본 목록: `'app-modes.e2e.mjs'` 와 `'inventory.e2e.mjs'` 를 모두 둔다.
   - `i18n/locales/*.json`: 키 합집합. 네 언어 키 집합이 같아야 한다(`test/i18n.test.mjs`).
   - `apps/client/test/navigation-ia.test.mjs`: 그 브랜치가 더한 “Inventory sits between Business and Automation …” 테스트는 Sidebar 를 읽으므로 레지스트리 기준으로 바꾼다 — `registrySource` 에서 `id: 'business'` < `id: 'inventory'` < `id: 'automation'` 순서, `released: true`, App.tsx 의 `path="inventory/*" element={<InventoryApp />}` 와 지연 로드.
   - `main.tsx`: `import './inventory/inventory.css';` 한 줄은 그대로 더한다.
   - `ProjectDetailPanel.tsx` 의 Inventory 탭은 이 브랜치가 건드리지 않았으므로 충돌하지 않는다(개발 작업 공간 안의 프로젝트 탭으로 남는다).
10. **이 브랜치 테스트의 기대값 갱신**
    - `test/app-modes-routes.test.mjs`: `workspaceForPath('/inventory')`·`('/inventory/items')` 를 `null` 목록에서 빼고 `'inventory'` 기대값으로 옮긴다. `resolveWorkspace` 의 “hidden workspace is never restored”(`remembered: 'inventory'` → 이제 `'inventory'`)와 “hidden workspace URL keeps the frame”(`/inventory` → 이제 `'inventory'`)을 바꾼다. “inventory stays hidden” 단언은 `released === true` 로 바꾼다.
    - `test/app-modes-shell.test.mjs` “Inventory stays hidden until it is released”: 전환기 목록 기대값을 `['assistant', 'dev', 'business', 'inventory', 'automation']` 로, 마지막 단언은 지운다.
    - `test/app-modes-shell.test.mjs` “Alt+digit switches workspace”: Alt+숫자는 *이 사용자에게 보이는* 작업 공간의 순번이다. 그 테스트 사용자(회사 운영 권한 없음)에게 물품 관리가 세 번째가 되므로 `Digit3` → `/inventory`, 자동화는 `Digit4` 로 바꾼다.
    - `test/app-modes.e2e.mjs` 모바일 전환기 테스트의 `toHaveCount(4)` 와 반복 횟수(그 사용자에게 보이는 작업 공간 수).
    - `docs/app-modes.md` 첫 표의 “출시 전까지 숨김”과 이 절을 그 브랜치의 결과로 고친다.

## 디자인 시스템

- **토큰**: `apps/client/src/design/palette.ts` 가 두 테마의 의미 색(바탕·글자·테두리·상태·배지·그림자), 작업 공간별 강조색·바탕(`WORKSPACE_ACCENTS`, `WORKSPACE_SURFACES`), 범주색 7개(`--awb-cat-1..7`, 회사 운영 단계·티켓 상태처럼 글자로도 쓰는 구분색)를 정의하고 `themeCss()` 가 `--awb-*` 변수로 낸다. `<html data-theme data-workspace>` 가 값을 고른다. `update`(주황)는 “새 버전 있음” 표시에만 쓰고, 이상·주의는 `warning` 이다.
  `tokens.colors.*` 는 이제 이 변수를 가리키므로 기존 인라인 스타일 화면도 테마·작업 공간을 따른다. `${색}NN` 식 hex 알파 접미사 129곳은 `alpha(색, 0xNN)`(변수면 `color-mix`)로 바꿨다. Ontology 캔버스는 `resolvedColor()` 로 현재 테마 값을 읽는다.
- **공통 컴포넌트**: `design/ui.css`(머리줄·전환기·명령 검색·팝오버·`ui-page`·`ui-section`·`ui-row`·`ui-status`·`ui-chip`·`ui-field`·`ui-callout`·`ui-state`·`ui-skeleton`)와 `components/workspace/WorkspacePage.tsx`(페이지 틀, 섹션, 상태 배지 ○계획 ▶실행 ⏸대기 ✕실패 !주의 ✓완료, 로딩·빈·오류·권한 없음 목록 상태). 작업 공간 템플릿은 `.ws-assistant/.ws-dev/.ws-business/.ws-inventory/.ws-automation` 이 밀도·바탕만 바꾼다. 디자인 코드베이스를 나누지 않는다. 작업 공간 색은 선택·강조 역할에만 쓴다.
- **단계적 적용**: 새 홈 4개·비서·설정 허브·화면 없음은 템플릿으로 만들었다. 기존 화면은 토큰 변수화로 라이트·다크·작업 공간 색을 따르게 했고(`business.css`, `McpConnectionsPage.css`, `markdown.css` 의 hex 를 변수로, 티켓 상태·회사 운영 단계 색을 변수로), 화면 구조는 바꾸지 않았다. 비밀번호 관리자(`personalVault.css`)는 그때 다른 작업과의 충돌을 피하려고 미뤘다가, 로그인 목록을 표·카드로 바꿀 때 같은 변수로 옮겼다.
- **라이트·다크**: 설정 › 기기와 계정 메뉴의 화면 테마(시스템·라이트·다크, `awb.theme`). 첫 그리기 전에 적용하고(`initializeTheme`), `index.html` 은 시스템 테마에 맞는 바탕색을 먼저 칠한다. WCAG AA 대비는 `test/contrast.test.mjs` 가 두 테마 × 기본·다섯 작업 공간 바탕 × 본문·상태·강조·포커스·범주색, 그리고 칩·배너 배경(`*Bg`) 위 글자를 모두 검사한다. 상태는 색만으로 표시하지 않는다(아이콘·글자 함께).
  `successBg`·`dangerBg`·`warningBg`·`badgeAgentBg`·`badgeUserBg`·`badgeSystemBg` 는 칩·배너의 **틴트**다(다크는 깊은 색, 라이트는 옅은 색). 그 위 글자는 같은 계열 상태색(`successLight` on `successBg`, `accentSubtle` on `badgeAgentBg` 등)이나 본문색이고 흰 글자(`textInverse`)는 얹지 않는다 — 라이트에서 세션 CLI 배지·도구 상태 칩이 읽히지 않던 문제를 이 규칙과 테스트로 막는다.
- **머리줄 버튼**: 아이콘 버튼은 모두 같은 얇은 테두리·36px(모바일 44px) 버튼이다(`.awb-hbtn`; 메뉴 열기·계정 아바타만 테두리 없음). 멘션·알림·산출물 버튼은 각자 컴포넌트의 테두리 스타일을 그대로 쓰고 높이만 맞춘다.
- **글꼴**: `--awb-font-sans` = Pretendard Variable → Pretendard → Noto Sans KR → Inter → 시스템 글꼴, `--awb-font-mono` 는 고정폭(로그·코드·ID). 글꼴 파일을 새로 싣거나 새 CDN 을 열지 않는다(운영 CSP 유지) — 설치된 글꼴을 쓰고 없으면 다음으로 넘어간다.
- 4/8 간격, 8–12px 모서리(`--awb-radius`), 얇은 테두리, 장식용 그라디언트·카드 남용 없음(목록은 줄, 섹션은 테두리 한 겹). 포커스는 2px 링, 메뉴·팝오버는 Esc 로 닫고 여는 버튼으로 포커스를 돌린다.

| 작업 공간 | 바탕 | 강조 | 성격 |
| --- | --- | --- | --- |
| 비서 | 공통 중립 | 중립 잉크 | 요청 입력 하나, 다음 할 일·승인 대기·최근 결과 |
| 개발 | slate | cobalt `#2457D6` | 촘촘한 목록, 로그·코드 고정폭, 목록/상세 분할, 실행 상태 우선. 다크 우선 확인 |
| 회사 운영 | ivory + ink | teal `#08796B` | 넉넉한 문서·표, 기한 중심, 메일 목록/본문과 승인 사유 표시 |
| 물품 관리 | 밝은 중립 | amber `#9A5400` | 사진·위치·큰 수량, 모바일 엄지 조작 |
| 자동화·AI | 중립 | indigo `#5A46BE` | 실행 목록 기본, 계획·실행·대기·실패·완료를 색+글자/아이콘으로 |

## 사람이 정할 것

- **계정 전환**: AWB에는 소유 계정 선택기가 없다([소유권](ownership.md)). 머리줄의 “계정 전환”은 계정 메뉴(새 작업이 만들어지는 계정 표시 + 다른 사용자로 로그인)로 두었다. 한 사용자가 여러 계정을 오가는 선택기가 필요하면 인증·소유권 쪽의 별도 작업이다.
- **최근 작업 공간 기억 위치**: 브라우저(localStorage)에 두었다. 기기 간 동기화가 필요하면 계정 기본값(서버)으로 옮긴다.
- **물품 관리 화면 안의 계정 선택**(`.inv-account`): 빼기를 권장했다(위 5번). 남기면 머리줄 계정 메뉴와 실제 기록 계정이 달라질 수 있다. `feat/inventory-mvp` 는 권장대로 뺐다 — 되살리려면 그 브랜치에서 결정한다.
- **비서의 미리 보기 범위**: 자동화 일정 초안만 미리 보기다(물품 조회·예약은 연결됨). 일정 초안을 실제로 저장하려면 실행 대상(RuntimeSpec) 없는 초안 저장 경로가 서버에 있어야 한다.
- **비밀번호 관리자 브라우저 테스트**: `test/i18n.e2e.mjs` 의 비밀번호 관리자 테스트 두 개가 예전 사이드바 순서(“인증 정보” 다음 “비밀번호 관리자”)와 설정 개요의 “계정” 묶음을 따라가고 있었다. 이 브랜치에서 **탐색 줄만** 설정 › 보안 경로로 바꿨다(보관함 화면·요청·계정 검사는 그대로). 비밀번호 관리자 작업과 합칠 때 이 부분만 확인하면 된다.
- **기본 테마**: 시스템 설정을 따른다(라이트·다크). 라이트를 기본으로 고정하려면 `design/theme.ts` 의 기본값만 바꾼다.

## 스크린샷

같은 가짜 데이터로 main(전)과 이 브랜치(후)를 찍었다(`apps/client/test/app-modes-capture.e2e.mjs`, 데스크톱 1440×900 · 모바일 390×844, 라이트 테마). “후”의 개발 홈·회사 운영 홈·물품 관리 템플릿·전환기는 새 화면이라 “전”이 없다.

| 화면 | 전 | 후 |
| --- | --- | --- |
| 세션 | [데스크톱](assets/app-modes/before-sessions-desktop.png) · [모바일](assets/app-modes/before-sessions-mobile.png) | [데스크톱](assets/app-modes/after-sessions-desktop.png) · [모바일](assets/app-modes/after-sessions-mobile.png) · [다크](assets/app-modes/after-sessions-desktop-dark.png) |
| 회사 운영 메일·승인 | [데스크톱](assets/app-modes/before-business-mail-desktop.png) · [모바일](assets/app-modes/before-business-mail-mobile.png) | [메일 데스크톱](assets/app-modes/after-business-mail-desktop.png) · [메일 모바일](assets/app-modes/after-business-mail-mobile.png) · [홈(승인 대기) 데스크톱](assets/app-modes/after-business-home-desktop.png) · [홈 모바일](assets/app-modes/after-business-home-mobile.png) |
| 자동화 실행 | [`/missions` 데스크톱](assets/app-modes/before-automation-runs-desktop.png) · [모바일](assets/app-modes/before-automation-runs-mobile.png) | [`/automation` 데스크톱](assets/app-modes/after-automation-runs-desktop.png) · [모바일](assets/app-modes/after-automation-runs-mobile.png) |
| 비서 | [`/assistant`(예전 첫 화면) 데스크톱](assets/app-modes/before-assistant-desktop.png) · [모바일](assets/app-modes/before-assistant-mobile.png) | [데스크톱](assets/app-modes/after-assistant-desktop.png) · [모바일](assets/app-modes/after-assistant-mobile.png) |
| 개발 홈 | — | [데스크톱](assets/app-modes/after-dev-home-desktop.png) · [모바일](assets/app-modes/after-dev-home-mobile.png) |
| 물품 관리 템플릿(미출시, 미리 보기) | — | [데스크톱](assets/app-modes/after-inventory-template-desktop.png) · [모바일](assets/app-modes/after-inventory-template-mobile.png) |
| 모바일 작업 공간 전환기 | — | [모바일](assets/app-modes/after-switcher-mobile.png) |

다시 찍기: `CAPTURE_OUT=docs/assets/app-modes CAPTURE_PREFIX=after PLAYWRIGHT_TEST_MATCH=app-modes-capture.e2e.mjs npx playwright test --config test/playwright.config.mjs`(`apps/client` 에서, 경로는 절대 경로로). “전”은 main 체크아웃에 이 파일을 복사해 `CAPTURE_PREFIX=before` 로 찍는다.

## 검증

기준: main `0cc6cfaf`(작업 시작점)과 그 뒤 main `1ddbbdfd`(비밀번호 관리자 브라우저 테스트·Windows 프로필 잠금 수정). 이 브랜치는 `1ddbbdfd` 위에 있다.

| 항목 | 명령 (`apps/client` 또는 `apps/server` 에서) | 이 브랜치 | 기준 |
| --- | --- | --- | --- |
| 라우트 분류·별칭·URL 추론 | `node --import tsx --test test/app-modes-routes.test.mjs` | 통과 (`npm test -w client` 에 포함) | 새 테스트 |
| 클라이언트 단위·상호작용 | `npm test -w client` | pretest 72/72, test 1362/1362 | `0cc6cfaf`: 72/72, 1311/1311 |
| 대비(WCAG AA) | `node --import tsx --test test/contrast.test.mjs` | 11/11 | — |
| 브라우저 전체(데스크톱·모바일) | `npx playwright test --config test/playwright.config.mjs` (기본 목록 + `app-modes.e2e.mjs`) | 165개 중 162 통과 → 실패 3개(i18n: 사이드바에서 사용자 이름·비밀번호 관리자 위치)를 탐색 줄만 고친 뒤 `i18n.e2e.mjs` 9/9 | `0cc6cfaf`: 154개 중 150 통과·4 실패(비밀번호 관리자 3, site-access 1). `1ddbbdfd`: `i18n.e2e.mjs` 9/9 |
| 작업 공간 브라우저 | `PLAYWRIGHT_TEST_MATCH=app-modes.e2e.mjs npx playwright test …` | 11/11 (별칭, 1280·390 직접 진입, 화면 없음, 세션 초안·뒤로 가기, 모바일 머리줄 44px·넘침 없음, 다른 사용자, 보안 허브 비밀 없음, 비서 계정 선택·오류·재시도·권한 없음) | 새 테스트 |
| 빌드 | `npm run build`(저장소 루트) | 성공 | 성공 |
| 서버 전체(SQLite) | `npm test -w server` | 단계 18/18 · 329/329(그 안의 qa 68/68) · 16/16, 테스트 3221개 중 3214 통과 · 0 실패 · 7 건너뜀(PostgreSQL 전용) | CI `0cc6cfaf`·`1ddbbdfd` 서버 전체 성공 |
| 서버 비서 재시도(PostgreSQL) | `DB_TYPE=postgres DB_HOST=127.0.0.1 DB_PORT=<임시 클러스터> node --test test/ticket-intake-idempotency.test.mjs` | 2/2 (임시 클러스터·임시 스키마, 동시 재시도의 유일 제약 경로 포함). 운영 DB 사용 안 함 | 새 테스트 |
| CI (PR #42) | GitHub Actions `CI` | 모든 작업 성공(클라이언트, 브라우저, 서버 SQLite, PostgreSQL qa-flows, agent-manager Ubuntu·Windows) | `0cc6cfaf`: 브라우저·agent-manager Windows 실패. `1ddbbdfd`: 모두 성공 |

| 요구 | 확인한 곳 |
| --- | --- |
| 전환해도 세션·초안 유지, 뒤로 가기 | `app-modes-shell.test.mjs`(전환 후 마지막 경로, 공통·설정 화면은 틀 유지, Back, 비서 초안), `app-modes.e2e.mjs`(세션 입력 초안 + Back) |
| 예전 URL | `app-modes-routes.test.mjs`(별칭 대상), `app-modes.e2e.mjs`(별칭 리다이렉트), `sessions-navigation`·`work-navigation` 등 기존 테스트 |
| 모바일 | `app-modes.e2e.mjs`(390px 직접 진입, 머리줄 44px·넘침 없음, 전환기), `business-header.e2e.mjs`·`responsive-layout.e2e.mjs`(320–1440px, 667×375 가로) |
| 접근·비밀 격리 | 각 홈이 비밀 API 를 부르지 않고 응답에 끼운 비밀 필드를 그리지 않음, 보안 허브 요청 없음, 관리 허브 권한 안내, 다른 사용자 로그인 시 이전 사용자의 URL·결과·초안이 보이지 않음 (shell·e2e) |
| 작업 공간별 업무 만들기 | `assistant-intake.test.mjs`·`app-modes-shell.test.mjs`(개발 티켓, 회사 업무, 미리 보기, 재시도 시 같은 기록, revision 409 다시 읽기) |
| 계정 모호성·권한 없음·오류 | 같은 두 파일 + `app-modes.e2e.mjs`(계정 선택지, 403 권한 없음, 500 오류 후 다시 시도) |
