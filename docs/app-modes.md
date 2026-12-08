# 작업 공간: 비서 · 개발 · 회사 운영 · 물품 관리 · 자동화·AI

AWB는 하나의 도메인·로그인·서버를 유지하면서 화면을 업무 목적별 **작업 공간(workspace, 모드)** 으로 나눈다.
작업 공간은 틀(홈·제목·메뉴·강조색)만 바꾼다. 계정·권한·소유권을 바꾸지 않으며 REST·MCP·내보내기의 권한 검사는 그대로다.
기존 URL·공유 링크·북마크·Android 딥링크는 모두 유지하거나 리다이렉트한다.

| 순서 | 작업 공간 | 홈 | 하는 일 | 전환기 표시 조건 |
| --- | --- | --- | --- | --- |
| 0 | 비서 (`assistant`) | `/assistant` | 요청 하나를 받아 알맞은 작업 공간의 기존 서비스로 업무를 만든다. 다음 할 일 · 승인 대기 · 최근 결과 | 모든 사용자 |
| 1 | 개발 (`dev`) | `/dev` | 프로젝트·저장소, 티켓, 세션·호스트별 세션, 터미널, Web Preview, QA, 프로젝트 보안 점검, 코드 온톨로지 | 모든 사용자 |
| 2 | 회사 운영 (`business`) | `/business/home` | 회사·전체 흐름, 운영 워크플로, 비즈니스 메일, 커넥터, 마케팅·캠페인·연락처 | `business.manage`, `marketing.manage`, `marketing.approve_spend` 중 하나 |
| 3 | 물품 관리 (`inventory`) | `/inventory` | `feat/inventory-mvp`가 채운다. **출시 전까지 숨김** | 출시 후 그 브랜치가 정한다 |
| 4 | 자동화·AI (`automation`) | `/automation` | 실행 목록, Actions, Functions, Schedules, Teams, Missions, Skills, Memory, operator·승인 상태 | 모든 사용자 |

**공통(모든 작업 공간에서 같은 버튼·패널)**: 채팅, 음성 지원, 웨이크 operator, 알림·멘션, 명령 검색, 자료실(Library·Resources).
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
| `/dev` | (신규) | 개발 홈 | 로그인 | 신규 |
| `/projects` (`?project=<id>`, `?project=__new__`, `&tab=`) | 프로젝트 | 개발 소유 | 프로젝트 API 소유권 | 변경 없음 |
| `/tickets` (`?ticket=`, `?comment=`, 필터) | 티켓 | 개발 소유 | 티켓 권한 | 변경 없음 |
| `/sessions`, `/sessions/:managerId`, `/sessions/:managerId/:cli/:sessionId` | 세션·호스트별 세션 | 개발 소유 | `agent_sessions.use` | 변경 없음 |
| `/sessions/:managerId/:cli/:sessionId/web-preview` | Web Preview | 개발 소유 | 세션 권한 | 변경 없음 |
| `/terminals`, `/terminals/:managerId`, `/terminals/:managerId/:terminalId` | 터미널 | 개발 소유 | `terminals.use` | 변경 없음 |
| `/qa` | QA 시나리오·일정 | 개발 소유(배포 확인 포함) | QA 권한 | 변경 없음 |
| `/security` | 보안 점검 프로필·일정 | 개발 소유, **“프로젝트 보안 점검”** | 기존 | 변경 없음. 설정의 “보안(비밀·접근)”과 이름·아이콘을 구분 |
| `/ontology-graph` | Ontology Graph | 개발 소유, “코드 온톨로지” | 기존 | 변경 없음 |
| `/business/home` | (신규) | 회사 운영 홈 | business/marketing 권한 | 신규 |
| `/business` (`?company=`) | 회사·전체 흐름 | 회사 운영 소유 | `business.manage` | 변경 없음 |
| `/business/operations` (`?company=&stage=&task=`) | 운영 워크플로(단계·상세·추가·수정 요청) | 회사 운영 소유 | `business.manage` | 변경 없음 |
| `/business/mail` (`?message=`, `view=messages`, 필터) | 메일·메일 연결 | 회사 운영 소유 | `business.manage` | 변경 없음 |
| `/business/connectors` (`?company=&stage=&mcp=`) | 서비스 커넥터 | 회사 운영 소유 | `business.manage`, 키 등록은 `admin.credentials` | 변경 없음 |
| `/marketing` | 캠페인 목록 | 회사 운영 소유 | `marketing.manage` 또는 `marketing.approve_spend` | 변경 없음 |
| `/marketing/contacts` | 연락처 | 회사 운영 소유 | 마케팅 권한 | 변경 없음 |
| `/marketing/:campaignId` (`?tab=`) | 캠페인 상세 | 회사 운영 소유 | 마케팅 권한 | 변경 없음 |
| `/inventory`, `/inventory/*` | (미출시) | 물품 관리 소유 | 그 브랜치가 정함 | 라우트 없음 → 화면 없음 |
| `/automation` | (신규) | 자동화·AI 홈 = 실행 목록 | 각 목록 API 권한 | 신규 |
| `/actions`, `/functions`, `/schedules` | Actions · Functions · Schedules | 자동화·AI 소유 | 기존 | 변경 없음 |
| `/teams` (`?team=`), `/missions`, `/missions/:missionId` (`?step=&tab=`) | 팀·미션 | 자동화·AI 소유 | 기존 | 변경 없음 |
| `/skills` | Skills(범위별 배정) | 자동화·AI 소유 | `admin.agents` | 변경 없음. 서버 관리용 Skill Registry 와 분리 |
| `/memory`, `/memory/:managerId` (`?tab=shared|projects|hosts`) | Memory | 자동화·AI 소유 | `cli_memory.use`, `admin.agents` | 변경 없음 |
| `/chat`, `/chat/:roomId` (`?new=1`, `?message=`) | 채팅 | **공통** | 기존 | 변경 없음 |
| `/voice` (`?account=&operator=`) | 음성 지원 | **공통** | `voice.use`, `voice.call` | 변경 없음 |
| `/library`, `/resources` | 자료실·리소스 | **공통**(자료는 한 곳, 각 작업 공간은 링크) | 기존 | 변경 없음 |
| `/settings` | 설정 개요 | 설정 | 로그인 | 그룹을 계정·보안·연결·관리 시스템으로 재구성 |
| `/settings/defaults` | 업무 기본값 | 설정 › 계정·기본값 | 계정 소유자 | 변경 없음 |
| `/settings/users` | 로그인 사용자 | 설정 › 계정·기본값 | 관리자 | 변경 없음 |
| `/settings/security` | (신규) | 설정 › 보안 개요 | 로그인 | 신규 허브. 비밀 값을 표시하지 않는다 |
| `/settings/password-manager` | 개인 비밀번호 관리자 | 설정 › 보안 | 개인 계정 소유자 | URL 유지, 보안 탭으로 감싸기만 한다(내부 변경 없음) |
| `/settings/credentials` | 계정·팀·프로젝트 자격 증명 | 설정 › 보안 | `admin.credentials`, Global 은 `admin.global_credentials` | URL 유지, 탭으로 감싸기 |
| `/settings/api-keys` | API 키 | 설정 › 보안 | `admin.api_keys` | URL 유지, 탭으로 감싸기 |
| `/settings/connections` | (신규) | 설정 › 연결 개요 | 로그인 | 신규 허브 |
| `/settings/channels` | 알림 채널 | 설정 › 연결 | 기존 | URL 유지, 탭으로 감싸기 |
| `/settings/mcp` | MCP 연결(ChatGPT·Claude) | 설정 › 연결 | 기존 | URL 유지. 서버 `resource_documentation` 링크 그대로 |
| `/settings/claude-profiles` | Claude 백엔드 프로필 | 설정 › 연결 | 관리자 | URL 유지, 탭으로 감싸기 |
| `/settings/admin` | (신규) | 설정 › 관리 시스템 | `admin.access` 항목만 보임 | 신규 허브 |
| `/hosts` (`?tab=templates`) | Runtime Host 관리 | 설정 › 관리 시스템 | `admin.access` | 변경 없음 |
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
| (맨 위) | OPERATORS · 웨이크 토글 | 사이드바 공통 영역(모든 작업 공간) |
| (맨 위) | Voice assistant | 헤더 바로가기 + 사이드바 공통 |
| (맨 위) | HOSTS | 설정 › 관리 시스템 |
| SESSIONS | 호스트·작업 폴더·세션 트리, 새 세션 | 개발(세션 트리 위젯) |
| CHAT | 전체 채팅, 방 목록, 새 채팅 | 공통(모든 작업 공간) + 헤더 바로가기 |
| WORK | Tickets(읽지 않음 배지·모두 읽음) | 개발 |
| WORK | Teams · Missions(하위 목록) | 자동화·AI |
| WORK | Terminals | 개발 |
| BUSINESS | 회사·전체 흐름, 운영 워크플로, 메일, 커넥터, Marketing(승인 대기 배지) | 회사 운영. 다른 작업 공간에서는 전환기에 승인 대기 수 표시 |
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
| 바닥 | 언어 선택 | 사이드바 바닥(공통) |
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

| 화면 | 하위 상태(URL) | 소유 경로 |
| --- | --- | --- |
| Business 상단 탭(`BusinessLayout`) | 전체 흐름 · 운영 · 메일 · 커넥터 · 마케팅 — `?company=` 를 이어 붙인다 | 각 경로 그대로 |
| 운영 단계 | `stage=formation|trademark|banking|payments|accounting|support|growth` | `/business/operations` |
| 업무 상세·과정·결과·수정 요청 | `task=<id>` | `/business/operations` |
| 입출금 장부 | 회계 단계 안 | `/business/operations?stage=accounting` |
| 상표·계약(DocuSign·Clio·USPTO) | 상표 단계 안 | `/business/operations?stage=trademark` |
| 고객지원 | 고객지원 단계 | `/business/operations?stage=support` |
| 메일 보기 | `view=messages`, 필터, `message=` | `/business/mail` |
| 공급자 MCP 로그인 복귀 | `mcp=`, `integration=connected` | `/business/connectors`, `/business/operations` |
| 캠페인 탭 | `tab=overview|inbox|channels|content|budget|analytics|feedback|audit` | `/marketing/:campaignId` |

### G. 그 밖의 하위 탭·쿼리

| 화면 | 상태 | 비고 |
| --- | --- | --- |
| 미션 상세 | `step=`, `tab=graph|evidence|brief` | 변경 없음 |
| Memory | `tab=shared|projects|hosts` | 변경 없음 |
| Hosts | `tab=templates` | 변경 없음 |
| 프로젝트 | `project=`, `tab=`(branches·history·files) | 변경 없음 |
| 티켓 | `ticket=`, `comment=`, `status`·`tags`·`project`·`q` 필터 | 변경 없음 |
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
| 비즈니스 메일 알림 | `/business/mail?message=` | 회사 운영 |
| `authorize_business_mcp_connector`, OAuth 복귀 | `/business/connectors?…`, `/business/operations?…` | 회사 운영 |
| 마케팅 승인 다이제스트 | `/marketing[/<id>]` | 회사 운영 |
| QA·보안 실패 티켓·결과 전달 | `/qa`, `/security` | 개발 |
| MCP OAuth 메타데이터 `resource_documentation` | `/settings/mcp` | 설정 › 연결 |
| 서버 SPA fallback | 확장자 없는 모든 GET 경로 → `index.html` | 새 경로(`/dev` 등)도 서버 변경 없이 열린다 |

## 화면 틀과 모바일

- **고정 헤더(모든 작업 공간)**: 로고(현재 홈) · 작업 공간 전환기와 현재 작업 공간 이름 · 명령 검색(⌘K / Ctrl+K) · 비서 요청 · 채팅 · 음성 · 멘션 · 알림 설정 · 설정(보안 바로가기 포함) · 계정 메뉴.
  계정 메뉴는 로그인 사용자·소유 계정을 보여 주고 **다른 계정으로 로그인**(로그아웃 후 로그인)과 Android 서버 전환을 제공한다.
  AWB에는 소유 계정 선택기가 없다([소유권](ownership.md)); 이 변경도 계정 선택기를 만들지 않는다.
- **데스크톱**: 헤더 + 왼쪽 메뉴 + 본문 + 필요할 때만 오른쪽 상세(Artifact) 패널.
- **모바일(≤767px)**: 헤더에 메뉴(☰)·작업 공간 전환기·비서·채팅·더보기. 전환기는 전체 폭 목록으로 열리며 모든 터치 영역은 44px 이상이다. 홈 → 목록 → 상세 순서로 이동한다.
- 작업 공간을 바꾸면 그 작업 공간의 홈으로 간다. 세션 화면의 보내지 않은 입력은 세션별 로컬 초안으로 남으므로 다른 작업 공간을 다녀와도 그대로다.

## 최근 작업 공간 기억

**결정: 브라우저 저장소에 “로그인 사용자 ID + 계정 ID”를 키로 저장한다.** (`awb.ws.v1:<user>:<account>:…`)

- 작업 공간은 화면 선호이며 권한이 아니다. 서버에 두면 새 테이블·이관 등록·SQLite/PostgreSQL 검증과 REST/MCP 표면이 생기는데, 그만큼의 가치가 없다.
- 키에 사용자와 계정을 모두 넣어 같은 브라우저에서 다른 사용자로 로그인해도 서로의 기억을 읽지 않는다. 값은 작업 공간 ID, 최근 프로젝트 ID, 최근 세션 주소, 비서가 만든 기록의 링크뿐이며 비밀 값이 없다.
- 이름·상태는 항상 현재 계정의 권한 있는 API로 다시 읽는다. 다른 계정의 ID가 남아 있어도 화면에 나오지 않는다.
- 다른 사용자로 로그인하면 이전 사용자의 URL(회사·티켓 ID 등)에 머무르지 않고 그 사용자의 홈으로 이동한다. 계정이 바뀌면 화면 틀 전체를 다시 마운트해 이전 계정의 화면 상태를 버린다.
- 기기 간 동기화는 하지 않는다(Android 앱은 서버마다 별도 저장소). 필요해지면 계정 기본값으로 옮길 수 있다.

## 보안: 비밀 정보와 접근 (설정 › 보안)

- **설정 › 보안**은 모든 작업 공간의 헤더(설정 메뉴)에서 열린다. 화면은 따로 둔다: 개인 비밀번호(`/settings/password-manager`), 계정·팀·프로젝트 자격 증명(`/settings/credentials`), API 키(`/settings/api-keys`). 연결 설정(채널·MCP·Claude 프로필)은 **설정 › 연결**이다.
- 이번 변경은 **탐색과 문맥만** 바꾼다. 비밀 데이터 이동, 암호화·키 변경, 권한 확대, 자동 공유가 없다. 비밀번호 관리자 내부 코드는 바꾸지 않고 라우트를 탭으로 감싸기만 한다.
- 작업 공간 화면(프로젝트·팀·미션·비즈니스 커넥터·마케팅)은 **참조·배정 상태(이름·제공자·범위)** 만 보이고 관리 화면으로 링크한다. 값은 보이지 않는다. 마스킹된 값과 재인증 후 보기는 자격 증명 관리 화면에만 있다.
- 개발의 **프로젝트 보안 점검**(`/security`, 🛡)은 코드 점검 기능이다. 설정의 **보안 · 비밀·접근**(🔑)과 이름·아이콘·위치가 다르다.
- 비즈니스 커넥터의 키 연결은 `business.manage` + 키 등록 `admin.credentials` 이고, 전역 연결 설정은 각 설정 화면의 권한을 그대로 쓴다. 두 권한을 합치지 않는다.

## 비서 (`/assistant`)

비서는 새 챗봇이 아니다. 기존 `/assistant` 첫 화면, 채팅·음성, 등록된 operator를 한 홈에 모은 **요청 접수 화면**이다.
요청 하나를 받으면 대상을 판단하고, **그 작업 공간의 기존 서비스**로 기록을 만든다. 별도 비서 업무 DB나 모든 작업 공간을 가로지르는 색인을 만들지 않는다.

| 요청 예 | 대상 | 이번 구현 |
| --- | --- | --- |
| “로그인 버그 고쳐 줘” | 개발 티켓(`POST /api/tickets` → `TicketService`) | **실제 생성** |
| “거래처 회신 확인” | 회사 운영 업무(`POST /api/business/companies/:id/tasks` → 기존 업무 서비스) | **실제 생성** |
| “모터 재고 확인” | 물품 조회(기록 없음) | **미리 보기** — 물품 관리 출시 전. 화면에 “아직 조회하지 않음”으로 표시 |
| “모터 3개 예약” | 프로젝트 예약 | **미리 보기** — 물품 관리 서비스가 생기면 연결 |
| “테스트를 매주 실행” | 자동화 일정 초안 | **미리 보기** — 일정은 실행 대상(RuntimeSpec)이 필수이고 초안 저장 경로가 없다. Schedules 화면으로 이어서 만든다 |

- 대상·프로젝트·회사·계정이 하나로 정해지고 입력이 충분하면 바로 만들고 결과 카드를 보인다. 애매하면 선택지를 묻는다.
- 권한·확인 정책은 그대로다. 결제·외부 발송·비밀 접근·재고 변경 권한을 넓히지 않는다. 권한이 없으면 만들지 않고 이유를 보인다.
- 결과 카드: 어디(작업 공간·프로젝트/회사)에 무엇을 만들었는지, 상태, 원본 링크.
- **재시도 중복 방지**: 티켓은 요청마다 `operational_dedupe_key = intake:<uuid>` 를 보내며, 같은 사용자·계정의 같은 키로 다시 보내면 서버가 새 티켓 대신 처음 만든 티켓을 돌려준다(`replayed: true`). 회사 업무는 회사 `revision` 조건부 쓰기라 같은 요청을 다시 보내면 충돌로 거부되고, 화면이 처음 요청의 업무를 찾아 같은 결과 카드를 보인다.

## 물품 관리 연결 (`feat/inventory-mvp`)

물품 관리 브랜치는 이 브랜치 위로 rebase한 뒤 다음만 바꾼다.

1. `apps/client/src/modes/registry.ts` — `WORKSPACES`의 `inventory` 항목: `released: true`, `nav`(메뉴 항목), 필요하면 `anyPermission`. `ROUTES`의 `inventory`, `inventory/*` 행은 이미 있다(하위 경로를 더 쪼개면 행 추가).
2. `apps/client/src/App.tsx` — `{/* Inventory workspace routes */}` 표시 자리에 라우트 추가. 홈은 `WorkspaceHome` 틀을 쓴다.
3. 화면은 `ws-inventory` 템플릿 클래스와 공통 토큰(`--awb-*`)을 쓴다. 강조색은 `--awb-accent`(물품 관리에서는 amber `#9A5400`)이고 경고색으로 쓰지 않는다.
4. 비서 연결: 재고 조회·멱등 예약 서비스가 생기면 `apps/client/src/assistant/intake.ts`의 `inventory.lookup`·`inventory.reserve` 미리 보기를 실제 호출로 바꾼다.

## 디자인 시스템

- 공통 의미 토큰(`apps/client/src/design/palette.ts` → CSS 변수 `--awb-*`)과 공통 컴포넌트, 작업 공간별 템플릿(`ws-<id>`). 디자인 코드베이스를 나누지 않는다. 작업 공간 색은 선택·강조 역할에만 쓴다.
- 라이트·다크(설정 › 기기 › 화면 테마: 시스템·라이트·다크), WCAG AA 대비는 `test/contrast.test.mjs` 가 두 테마·다섯 강조색 모두 검사한다. 상태는 색만으로 표시하지 않는다(아이콘·글자 함께).
- 글꼴: Pretendard → Noto Sans KR → 시스템 글꼴. 4/8 간격, 8–12px 모서리, 얇은 테두리, 장식용 그라디언트 없음.

| 작업 공간 | 바탕 | 강조 | 성격 |
| --- | --- | --- | --- |
| 비서 | 공통 중립 | 중립 잉크 | 요청 입력 하나, 다음 할 일·승인 대기·최근 결과 |
| 개발 | slate | cobalt `#2457D6` | 촘촘한 목록, 로그·코드 고정폭, 목록/상세 분할, 실행 상태 우선. 다크 우선 확인 |
| 회사 운영 | ivory + ink | teal `#08796B` | 넉넉한 문서·표, 기한 중심, 메일 목록/본문과 승인 사유 표시 |
| 물품 관리 | 밝은 중립 | amber `#9A5400` | 사진·위치·큰 수량, 모바일 엄지 조작 |
| 자동화·AI | 중립 | indigo `#5A46BE` | 실행 목록 기본, 계획·실행·대기·실패·완료를 색+글자/아이콘으로 |

## 검증

- 라우트 분류: `node --import tsx --test test/app-modes-routes.test.mjs` (분류되지 않은 라우트, 별칭 대상, URL 추론)
- 클라이언트: `npm test -w client`, 브라우저: `npm run test:e2e:responsive -w client`(작업 공간 전환·예전 URL·모바일·계정 전환 격리·비밀 미표시·초안 보존 포함)
- 서버(비서 티켓 재시도): `test/ticket-intake-idempotency.test.mjs` 를 SQLite와 임시 PostgreSQL 클러스터에서 실행
