# ChatGPT와 Claude에서 AWB 연결하기

호스트에서 실행하는 세션에 다른 MCP 서버를 붙이려면 [세션 MCP 서버](session-mcp-servers.md)를 보세요.

AWB의 **설정 → MCP 연결**에서 이 인스턴스의 서버 주소를 복사하세요. 주소는 `https://<AWB 도메인>/mcp` 형태입니다. 두 앱 모두 AWB에서 쓰는 Google 계정으로 연결할 수 있습니다.

## ChatGPT 웹

1. **Plugins → + → Add custom MCP server**를 여세요.
2. 이름에 `AWB`를 입력하고 **Server URL**에 복사한 주소를 붙여 넣으세요. 인증 방식은 **OAuth**, 클라이언트 등록 방식은 **Dynamic Client Registration (DCR)**을 선택하세요. AWB가 클라이언트를 자동 등록합니다.
3. 안내를 확인하고 플러그인을 생성한 뒤 설치하세요. **Connect**를 누르면 Google 로그인이 열립니다. AWB에서 사용할 계정을 확인하고 **작업 권한 허용**을 누르세요.
4. 새 대화에서 AWB를 선택하거나 `@AWB`를 입력한 뒤 “내 AWB 프로젝트 목록을 보여줘”라고 물어보세요.

ChatGPT에서 세션에 메시지를 보내려면 Business, Enterprise 또는 Edu 요금제가 필요합니다. Pro는 조회 작업을 지원합니다. Business에서는 소유자나 관리자가 커스텀 서버를 등록할 수 있고, Enterprise·Edu에서는 관리자가 지정한 구성원도 등록할 수 있습니다. 이미 게시한 AWB 앱에 세션 도구가 보이지 않으면 워크스페이스 관리자가 앱 설정의 **Refresh**로 도구 목록을 새로 고치고 세션 작업을 활성화하세요. [OpenAI의 연결 및 이용 조건](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)

## Claude 웹·데스크톱

1. **Connectors → Add → Add custom connector**를 여세요. Team·Enterprise에서는 조직 소유자 또는 권한 있는 관리자가 **Organization settings → Connectors → Add → Custom**에서 먼저 등록합니다.
2. 이름에 `AWB`를 입력하고 서버 주소를 붙여 넣으세요. **Continue**가 보이면 누르세요.
3. 인증은 **Sign in now**, OAuth 클라이언트는 **Register automatically**를 선택하세요. 한 화면에 표시되는 버전에서는 **Advanced**에서 OAuth 설정을 찾을 수 있습니다.
4. **Add → Connect**를 누르세요. 본인의 Google 계정으로 로그인하고 AWB에서 연결할 계정을 선택한 뒤 **작업 권한 허용**을 누르세요. 새 대화의 **+** 메뉴에서 AWB를 켜고 “내 AWB 티켓을 보여줘”라고 물어보세요. [Claude의 커스텀 커넥터 안내](https://claude.com/docs/connectors/custom/add-unlisted)

## 호스트 세션과 대화하기

새 대화에서 AWB를 선택하고 “실행 중인 Codex 세션을 보여줘. 내가 고른 세션에 빌드 결과를 물어보고 답을 읽어줘”라고 요청하세요. 로그인한 사용자에게 `agent_sessions.use` 권한이 있어야 합니다.

1. `list_sessions`에 `running_only: true`를 주면 실행 중인 세션의 제목과 주소를 찾을 수 있습니다. 새 세션을 만들 때는 `list_session_hosts`에서 호스트를 고른 뒤 `open_session`에 호스트·CLI·작업 폴더를 넘기세요. 모델과 추론 강도는 `open_session`의 `model`·`effort`나 `update_session_settings`로 그 세션에만 정할 수 있습니다(저장된 기본값은 그대로).
2. `send_session_message`에 세션 주소와 메시지를 보내세요. `submitted`는 호스트에 전달했다는 뜻입니다. 세션이 작업 중이면 해당 CLI가 메시지를 현재 작업에 반영하거나 대기열에 둡니다.
3. `get_session_messages`로 같은 세션의 답변을 읽으세요. 처리 중이면 잠시 후 다시 조회하세요. 후속 질문에는 같은 주소를 사용하고 이전 대화는 `next_before`로 읽을 수 있습니다.

호스트 에이전트에서 개인 앱 연결도 보이는 경우, 에이전트는 조회와 변경 모두 호스트의 `awb`를 우선합니다. 이 연결에 문제가 생기면 알리고, 사용자가 개인 앱을 명시적으로 선택할 때 그 연결을 사용합니다.

## 자료실에서 앱과 파일 다루기

“자료실에 올라온 최신 APK의 버전과 크기를 알려줘”라고 요청하세요. 웹의 `/library`와 MCP는 같은 자료와 파일을 사용합니다. 도구의 `account_id`를 생략하면 연결한 계정을 사용합니다. 다른 계정이나 Global 파일은 등록할 수 없습니다.

| 도구 | 사용법 |
|---|---|
| `list_library_items` | 최신순으로 조회합니다. `kind`를 `app` 또는 `file`로 좁힐 수 있습니다. 기본 50건, 최대 200건이며 다음 페이지는 `next_offset`을 `offset`에 넣습니다. |
| `get_library_item` | 목록의 `id`를 `item_id`로 전달하면 제목·설명·버전·파일명·크기(바이트)와 로그인한 브라우저에서 사용할 `download_path`를 돌려줍니다. |
| `get_latest_library_app` | 설치물 중 등록 시각이 가장 최근인 한 건을 찾습니다. 버전 문자열은 순서에 영향을 주지 않습니다. |
| `download_library_file` | `item_id`로 파일을 읽습니다. `offset`과 `limit`은 바이트 단위이며 기본 12 KiB, 최대 48 KiB입니다. 각 응답의 `file_data`를 Base64로 디코딩한 뒤 순서대로 이어 붙입니다. `next_offset`이 `null`이면 끝입니다. |
| `create_library_item` | `title`과 같은 계정의 파일 `resource_id`를 전달합니다. 직접 업로드하려면 `resource_id`를 생략하고 `file_name`과 표준 Base64 `file_data`를 보냅니다. `file_mimetype`, `description`, `version`, `kind`는 선택 사항입니다. 기본적으로 .apk는 설치물로 분류합니다. |
| `delete_library_item` | `item_id`로 자료를 삭제합니다. 마지막 자료가 삭제될 때 그 계정의 자료실 전용 파일(`library_file`)도 삭제합니다. |

직접 업로드는 디코딩 후 6 MiB까지 지원합니다. 더 큰 파일은 기존 `POST /api/resources/upload`에 `type=library_file`로 먼저 올린 뒤 응답의 `id`로 등록합니다. 메타데이터 응답에는 파일 본문이나 인증 토큰이 들어가지 않습니다.

Runtime Host의 기본 MCP 목록에서 조회·다운로드는 읽기 키로도 가능하며 등록·삭제는 `full` 키가 필요합니다. 앱 연결에서는 **작업 권한 허용**(`awb.manage`)이 필요합니다. 등록자는 연결된 계정의 활성 소유자로 기록합니다. 삭제도 해당 소유자가 업로더 또는 관리자인 경우에만 허용합니다. 관리자도 다른 계정의 자료에는 접근할 수 없습니다.

## 메모 읽고 쓰기

“장보기 메모에 우유 추가해줘”나 “여권 번호 적어 둔 메모 찾아줘”라고 요청하세요. 도구는 `list_memos`, `get_memo`, `save_memo`, `delete_memo`, `get_memo_file`, `add_memo_file` 이며 **작업 권한 허용**(`awb.manage`)이 필요합니다. 잠근 메모도 메모 비밀번호 없이 읽습니다. 이 권한을 준 앱에는 잠근 메모의 내용도 전달될 수 있으니 연결할 앱을 정할 때 고려하세요. [메모](memos.md)

## 공유 범위와 연결 해제

**작업 권한 허용**(`awb.manage`)은 선택한 계정에서 기존 MCP 도구 목록을 제공합니다. 티켓·프로젝트 변경, 채팅, 세션 실행은 로그인한 사용자의 AWB 권한을 따릅니다. 배정된 에이전트나 오퍼레이터 신원이 필요한 작업은 해당 세션에서 처리합니다. 호스트 승인은 AWB의 기존 승인 절차를 따릅니다.

이전에 **조회 허용**(`awb.read`)으로 연결한 앱도 도구 목록을 새로 고치면 세션 도구를 발견할 수 있습니다. 이 권한으로 실행할 수 있는 작업은 프로젝트·티켓 목록과 상세 조회 네 가지입니다. 앱에서 “실행 중인 세션을 보여줘”라고 요청한 뒤, 연결 안내가 뜨면 Google로 로그인하고 **작업 권한 허용**을 선택하세요. 각 연결의 권한은 AWB **설정 → MCP 연결 → 연결된 앱**에서 확인할 수 있습니다.

API 키를 관리하는 사용자는 앱이 `awb.keys`도 요청한 경우 동의 화면에서 키 발급과 관리를 따로 허용할 수 있습니다. 앱을 통해 발급한 독립 API 키는 **설정 → API Keys**에서 개별 폐기합니다.

AWB **설정 → MCP 연결 → 연결된 앱 → 연결 해제**에서 해당 연결의 접근과 갱신을 즉시 종료할 수 있습니다.

## 연결 갱신과 재인증

Google 로그인은 연결할 때 소유자의 신원을 확인합니다. 이후 앱은 AWB가 발급한 액세스 토큰으로 최대 1시간 동안 MCP를 호출합니다. 동의 화면에서 **앱의 연결 갱신 허용**을 선택하면 AWB는 갱신 토큰도 발급합니다. 앱이 `offline_access`를 요청하지 않았어도 같습니다. 앱은 저장해 둔 도구 목록의 권한 범위로 승인을 요청하므로, 요청에 이 범위가 빠져도 연결이 1시간마다 끊기지 않게 하기 위해서입니다. 앱은 각 갱신 응답의 새 토큰을 저장해야 합니다.

| 연결 상태 | 재인증 시점 |
| --- | --- |
| 새 정책으로 갱신을 허용한 연결 | 처음에는 30일 안에 갱신해야 합니다. 갱신에 성공할 때마다 그때부터 30일 동안 다시 갱신할 수 있습니다. 정상 갱신이 이어지면 최초 동의일로부터 몇 달이 지나도 같은 연결을 사용할 수 있습니다. |
| 동의 화면에서 갱신을 허용하지 않은 연결 | 액세스 토큰이 만료되면 다시 승인해야 합니다. |
| 이전 정책으로 승인한 연결 | 기존에 승인한 최대 30일 기한이 적용됩니다. 새 정책을 쓰려면 앱에서 한 번 다시 연결하고 갱신을 허용하세요. 이미 만료했거나 해제한 연결에도 새 승인이 필요합니다. |

앱이 갱신 요청에 `awb.read` 같은 작업 권한만 다시 적어도, 처음 동의할 때 허용한 연결 갱신은 유지됩니다. AWB는 요청한 작업 권한을 확인하고 교체할 갱신 토큰을 응답에 포함합니다. 이전 버전에서 이미 갱신 토큰이 사라진 연결은 앱에서 다시 승인해야 합니다.

연결된 앱 목록의 만료 시각은 현재 연결의 기한입니다. 유휴 기한을 연장하는 시점은 **갱신 성공 시각**입니다. 두 요청이 같은 갱신 토큰을 쓰면 이전 토큰의 재사용으로 판단해 해당 연결을 종료합니다. 계정 접근을 잃으면 갱신과 MCP 접근이 거부되며, 개별 작업에는 현재 AWB 권한이 적용됩니다. [AWB 연결 처리](../apps/server/src/modules/mcp-oauth/mcp-oauth.service.ts) · [도구별 권한 검사](../apps/server/src/modules/mcp/shared/account-app-access.ts)

**설정 → MCP 연결**에서 갱신 토큰이 발급됐는지, 앱이 첫 갱신에 성공했는지 확인할 수 있습니다. 최근 기록은 지난 24시간 동안 갱신 권한 없이 만료된 연결과 이미 사용한 갱신 토큰 때문에 종료된 연결을 보여줍니다. 같은 앱이 여러 요청을 동시에 보낼 때는 한 요청만 토큰을 갱신하고 나머지는 그 결과를 사용해야 합니다.

Runtime Host에서는 `get_mcp_connection_diagnostics`를 인수 없이 호출하세요. 해당 호스트의 계정 소유자가 승인한 연결의 생성 시각, 액세스·갱신 기한과 갱신 상태를 볼 수 있습니다. 최근 7일의 발급·갱신·거부·해제 기록은 연결 ID로 대조할 수 있고, 각 갱신 기록에는 요청 범위에 `offline_access`가 있었는지도 표시됩니다. 새 버전 배포 전에 승인된 연결도 남아 있는 상태를 표시합니다. 개별 요청 이력은 배포 시점부터 쌓입니다.

서버 로그의 `[McpOAuth]` 항목에는 토큰 엔드포인트가 응답한 시각, HTTP 상태, OAuth 결과, 갱신 토큰 발급 여부가 남습니다. 서버가 요청을 계정에 연결하기 전에 거부한 경우도 이 로그에서 확인할 수 있습니다.

클라이언트에서 만료된 AWB 액세스 토큰을 보내면 서버는 HTTP 401과 `WWW-Authenticate: Bearer`의 `error="invalid_token"`을 반환합니다. 갱신 토큰이 있는 앱은 기존 승인 범위에서 새 액세스 토큰을 받아 요청을 다시 보낼 수 있습니다. 서버 재시작이나 유휴 세션 정리 뒤에 유효한 토큰과 예전 MCP 세션 ID로 요청하면 HTTP 404가 반환됩니다. 이 경우 앱은 같은 액세스 토큰으로 MCP 세션을 다시 초기화할 수 있습니다.

ChatGPT는 갱신 권한이나 갱신 토큰을 받지 못하면 첫 액세스 토큰이 만료된 뒤 다시 로그인을 요청할 수 있습니다. Claude는 HTTP 401 응답을 받거나 토큰 만료가 가까워지면 갱신하며 갱신 응답을 최대 30초 기다립니다. 클라이언트가 연결을 삭제했거나 새 토큰을 저장하지 못한 경우에도 앱에서 다시 연결해야 할 수 있습니다. [ChatGPT OAuth 연결 안내](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) · [Claude 커넥터 토큰 갱신](https://claude.com/docs/connectors/building/authentication#token-refresh)

## 다른 MCP 클라이언트와 자체 호스팅

다른 OAuth 앱도 Google 로그인을 사용할 수 있습니다. 관리자가 신뢰할 앱의 정확한 HTTPS 콜백 URI를 서버 환경 변수 `MCP_OAUTH_REDIRECT_URIS`에 쉼표로 구분해 등록하고 AWB를 다시 시작하세요. 클라이언트에서 **OAuth → 자동 등록(DCR)**을 선택하면 AWB 동의 화면에 콜백의 도메인이 표시됩니다.

사용자 지정 HTTP 헤더를 지원하는 MCP 클라이언트는 같은 주소에 **Streamable HTTP**로 연결할 수 있습니다. AWB **설정 → API Keys**에서 읽기 전용 키를 발급하고 클라이언트의 보안 설정에 `Authorization: Bearer <AWB_API_KEY>`를 넣으세요. 키 발급에는 API 키 관리 권한이 필요합니다.

자체 호스팅 관리자는 AWB의 공개 HTTPS 주소와 **관리 → System Settings → Google OAuth**를 확인하세요. Google Cloud의 웹 애플리케이션에 등록할 승인된 리디렉션 URI는 `https://<AWB 도메인>/api/auth/oauth/google/callback`입니다. ChatGPT와 Claude에는 설치별 공개 MCP 서버 주소만 입력합니다. 리버스 프록시는 `/mcp`, `/.well-known/`, `/api/auth/oauth/google/`, `/api/mcp-oauth/`를 같은 AWB 서버로 전달해야 합니다. [MCP 인증 사양](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)
