# 세션 MCP 서버

**설정 → 연결 → 세션 MCP 서버**(`/settings/mcp-servers`)에 MCP 서버를 한 번 등록하면, AWB가 이 계정의 Runtime Host에서 시작하는 모든 CLI에 붙는다. 컴퓨터마다, CLI마다 설정할 필요가 없다. AWB 자신의 `awb`·`host` 서버 옆에 추가된다.

반대 방향, 곧 ChatGPT나 Claude 앱을 AWB에 연결하는 일은 [MCP 연결](mcp-connections.md)이다.

## 어디에 붙나

세션, 티켓, 채팅, 미션, Action, QA, 레포트, 자동 실행처럼 매니저가 CLI를 띄우는 모든 경우다. 프로세스가 시작할 때 붙으므로 **이미 실행 중인 세션은 다시 시작해야** 바뀐 내용을 받는다. 터미널에서 사람이 직접 실행한 CLI에는 붙지 않는다. 그 세션을 AWB에서 열면 그때부터 붙는다.

| CLI | HTTP | SSE | 명령 |
| --- | --- | --- | --- |
| Claude · OpenCode | ✓ | ✓ | ✓ |
| Codex · Hermes | ✓ | — | ✓ |
| Pi · Antigravity | — | — | — |

Runtime Host의 Agent Manager가 이 기능을 알아야 한다(capability `account_mcp`). 모르는 호스트는 서버 목록을 무시하고 평소대로 시작하며, 설정 화면에 업데이트가 필요하다고 나온다.

서버의 도구 설명은 붙은 모든 세션의 컨텍스트를 차지한다. 어디서나 쓸 서버만 등록한다. 한 저장소에서만 쓸 서버는 그 저장소의 `.mcp.json` 같은 CLI 설정에 둔다.

## 등록

- **이름**: 영문 소문자, 숫자, `-`, `_`로 32자까지. CLI가 도구 이름에 쓴다(`mcp__<이름>__<도구>`). AWB와 CLI가 이미 쓰는 이름(`awb`, `host`, `claude-in-chrome` 등)은 쓸 수 없다.
- **주소(HTTP · SSE)**: 로그인은 헤더에 넣는다. 대부분 `Authorization`에 `Bearer <토큰>`이다. OAuth로 로그인하는 서버는 지원하지 않는다. 그런 서버라도 개인 토큰을 발급하면 쓸 수 있다.
- **명령**: 호스트에서 실행할 프로그램이다. 쓰는 호스트마다 설치되어 있어야 한다. 경로의 `~/`는 매니저를 실행하는 사용자의 홈이다.
- **설정(JSON) 붙여넣기**: 서버 안내서에 있는 Claude · Cursor · VS Code · OpenCode용 JSON을 넣으면 양식이 채워진다.
- **호스트**: 모든 호스트, 또는 고른 호스트만. 모든 호스트를 고르면 나중에 추가하는 호스트에도 붙는다.

`${NAME}`, `{env:NAME}`, `{file:경로}` 같은 자리 표시는 받지 않는다. 채워 주는 CLI도 있고 글자 그대로 보내는 CLI도 있어서, 토큰 대신 `${NAME}`이 전송되는 일이 생긴다.

한 계정에 30개까지 등록할 수 있다. `agent_sessions.use` 권한이 필요하다. 명령은 그 계정의 호스트에서 실행되므로 세션을 여는 것과 같은 권한이다.

## 연결 확인

설정 화면을 열거나 저장하거나 **연결 확인**을 누르면, 그 서버를 쓰는 **각 호스트가 직접** 접속해서 도구 이름이나 실패한 까닭을 알려 준다. AWB 서버가 확인하지 않는 까닭은, 주소가 호스트의 네트워크에만 있을 수 있고 명령은 호스트에만 있기 때문이다.

## 연결되지 않는 서버

세션과 실행이 시작되기 전에 매니저가 등록된 주소를 한 번씩 불러 본다.

- **10초 안에 아무 응답이 없는 주소는 이번 시작에서 뺀다.** 그대로 넘기면 OpenCode와 Hermes는 세션을 열지 못하고, Claude는 첫 답이 30초쯤 늦어진다(실측).
- 로그인 거부 같은 그 밖의 실패는 CLI에도 바로 실패로 끝나므로 서버를 그대로 넘긴다. 호스트의 Node와 CLI는 인증서 저장소와 프록시 설정이 달라서, 매니저가 못 붙어도 CLI는 붙을 수 있다.
- 세션에는 어느 서버가 왜 연결되지 않았는지 한 줄로 남는다(`system{code:'mcp_servers_missing', servers:[{name, code, detail}]}`). CLI의 기록에는 없는 줄이라, 세션이 실행 중인 동안 매니저가 기록(`history`) 답에서 시작한 시각의 자리에 넣는다. 그래서 나중에 연 화면에도 보인다. 티켓과 채팅 실행은 매니저 로그에 남는다.
- 명령은 미리 불러 보지 않는다. 두 번 띄우게 되고, 처음 실행할 때 패키지를 내려받느라 오래 걸리기도 한다. Codex와 OpenCode에는 30초를 기다리게 하고, Hermes 세션을 여는 제한은 90초로 늘린다.

호스트의 Codex · OpenCode 설정에 **같은 이름**의 서버가 이미 있으면 티켓과 채팅 실행에서는 호스트의 것을 쓴다. 두 정의가 섞이면 Codex는 시작하지 못하기 때문이다. Codex 세션도 같다(`codex-acp`가 이미 있는 이름을 건너뛴다).

## 비밀 값

- 정의 전체를 암호화해 저장한다(`account_mcp_servers.encrypted_data`). 주소나 인자에도 토큰이 들어갈 수 있어서다. 화면과 API는 헤더와 환경 변수의 값을 가려서(`abcd••••wxyz`) 준다. 가린 값을 그대로 저장하면 원래 값이 유지된다. 주소를 다른 사이트로 바꾸면 값을 다시 입력해야 한다.
- 호스트에는 프로세스를 띄울 때마다 로그인과 함께 전달한다(`GET /api/agent-manager/agent-env`의 `mcp_servers`, [Credential env](agent-manager.md#credential-env-for-agent-runs)). SSE payload와 로그에는 싣지 않는다.
- 호스트에서 헤더와 환경 변수의 값은 프로세스 인자에 나타나지 않는다. 세션과 Hermes는 ACP 연결로, Claude 실행은 본인만 읽는 임시 파일로, Codex와 OpenCode 실행은 환경 변수로 받는다. 다만 **Codex 실행에서는 주소가 인자에 보인다**. 토큰은 주소가 아니라 헤더에 넣는다.
- 명령은 `mcp-stdio.js`를 거쳐 시작한다. AWB의 키(`AWB_*`)는 그 프로그램에 전달되지 않고, 실행이 끝날 때 남은 프로세스로 잘못 세지도 않는다.
- 에이전트가 이 목록을 바꾸는 MCP 도구는 없다.

## 개발자용

| 무엇 | 어디 |
| --- | --- |
| 정의 규칙(이름, 헤더, 가린 값, 자리 표시) | `apps/server/src/common/account-mcp-servers.ts` |
| REST(`/api/session-mcp-servers`, `/:id`, `/:id/check`)와 호스트별 확인 | `apps/server/src/modules/session-mcp/` |
| 호스트가 받은 목록 읽기, CLI로 넘기는 형태 | `apps/agent-manager/src/lib/account-mcp-servers.ts`, `cli-adapters/*`의 `accountMcp()` |
| 접속해 보기(`mcp_check` RPC와 시작 전) | `apps/agent-manager/src/lib/mcp-check.ts` |
| 명령 시작 | `apps/agent-manager/src/mcp-stdio.ts` |
| 화면 | `apps/client/src/components/SessionMcpPage.tsx`, `sessionMcp.logic.ts` |

서버와 매니저가 함께 보는 계약은 `mcp_servers`의 모양(`McpServerLaunch` ↔ `AccountMcpServer`), `mcp_check` 요청과 답, capability `account_mcp`, 실패 코드다. 실패 코드를 늘리면 화면의 문구(`mcpReason`)도 함께 늘린다. 새 CLI를 연결할 때는 세션이 ACP의 `mcpServers`를 받는지 확인하고, 일회성 실행에는 `accountMcp()`를 구현한다. 구현하지 않으면 서버를 빼고 까닭을 로그에 남긴다.

회귀 테스트: 서버 `account-mcp-servers.test.mjs` · `session-mcp-servers.test.mjs` · `credential-agent-env.test.mjs`, 매니저 `account-mcp-servers.test.mjs` · `mcp-check.test.mjs`, 클라이언트 `session-mcp.test.mjs`.
