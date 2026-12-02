# 개인 보관함과 에이전트 사이트 작업

**설정 → 개인 비밀번호 관리자**에서 소유자 본인의 개인 계정 보관함을 만든다. 보관함은 현재 브라우저에 저장된다. 사이트 도메인, 사용자명, 비밀번호를 등록하고 비밀번호를 생성·수정·복사할 수 있다. 기존 Bitwarden 링크도 이 화면에서 열 수 있다. 수동 로그인을 지원하는 사이트 범위와 에이전트가 실행할 수 있는 작업 범위는 다음과 같다.

| 사용 목적 | 지원 범위 | 필요한 승인 |
| --- | --- | --- |
| 소유자가 사이트에 로그인 | 보관함에 저장한 HTTPS 사이트. 해당 사이트를 열고 복사한 비밀번호로 직접 로그인한다. | 보관함을 열 때 보관함 암호문구 입력 |
| 에이전트가 GitHub 저장소 정보 조회 | 지정한 저장소의 공개 여부, 보관 처리 여부, 별표 수 | 해당 런타임에 조회 한 건 허용. 소유자가 보관함 화면을 열고 잠금을 해제한 동안 처리 |
| 에이전트가 GitHub 저장소에 별표 추가 | 지정한 GitHub 계정과 저장소 한 곳 | 해당 런타임에 요청 한 건 허용. 요청이 도착하면 소유자가 대상 계정과 저장소를 확인하고 다시 승인 |

## 네이버 메일·메모와 Google Keep

보관함을 잠금 해제한 뒤 **에이전트 사이트 접근**에서 서비스별 지원 범위를 확인하고 공식 웹 화면을 열 수 있다. 아래 세 서비스는 현재 AWB 에이전트에 작업 권한을 발급하지 않는다. 링크는 소유자가 직접 선택한 때에만 새 탭에서 열린다.

| 서비스 | 개인 계정에서 확인한 경로 | 에이전트 연동 조건 |
| --- | --- | --- |
| 네이버 메일 | 네이버는 2단계 인증, 전용 애플리케이션 비밀번호, IMAP 사용 설정을 갖춘 외부 메일 클라이언트를 지원한다. | 수신 서버는 `imap.naver.com:993`의 TLS 연결을 요구한다. 일반 AWB 웹 페이지의 HTTPS Worker에서는 이 연결을 열 수 없다. 기기에서 자격을 보관하고 메일을 읽을 실행 환경이 필요하다. [네이버 IMAP 안내](https://help.naver.com/service/30029/contents/21344) · [Chrome의 직접 소켓 지원 범위](https://developer.chrome.com/docs/iwa/direct-sockets) |
| 네이버 메모 | 네이버 메모 웹에서 메모를 확인하고 편집할 수 있다. | 네이버가 공개한 개인 계정용 Open API 목록에서는 메모 조회·수정 권한을 확인하지 못했다. 네이버 로그인에 동의해 제공되는 프로필 정보만으로는 메모 접근 권한을 부여할 수 없다. [네이버 Open API 목록](https://developers.naver.com/docs/common/openapiguide/apilist.md) · [메모 편집 도움말](https://help.naver.com/service/5605/contents/18438?lang=ko&osType=PC) |
| Google Keep | 개인 Google 계정은 Keep 웹에서 메모를 확인하고 편집한다. Google은 개인 계정을 Keep API 지원 대상에서 제외한다. | 지원되는 Workspace 조직에서는 관리자의 위임 승인이 필요하다. 공식 API는 조회·목록·생성·삭제를 제공하며 기존 메모 본문과 체크 상태를 수정하는 메서드는 제공하지 않는다. [Google의 계정 지원 안내](https://workspaceupdates.googleblog.com/2021/05/keep-audit-logs-and-api.html) · [위임 방식](https://developers.google.com/workspace/keep/api/guides) · [메모 API](https://developers.google.com/workspace/keep/api/reference/rest/v1/notes) |

기존 AWB 업무용 IMAP 연결은 서버의 Credentials에 저장한 자격을 복호화한다. 개인 메일용으로 재사용하면 소유자 기기에 비밀번호를 보관한다는 조건이 달라진다. AWB의 기존 Google 로그인은 사용자 식별 범위만 요청한다. [업무용 메일 연결](../apps/server/src/modules/business/business-mail.service.ts) · [Google 로그인](../apps/server/src/services/google-oauth.service.ts)

## 소유자 사용 절차

1. 보관함 활성화를 선택하고 **AWB 로그인 비밀번호와 다른 긴 암호문구**를 설정한다. 생성·잠금 해제·복구 시 AWB에 연결해 계정 소유권을 다시 확인한다. 암호화 백업을 내려받아 별도 장소에 보관한다. 브라우저 데이터를 지우거나 기기를 바꾸면 같은 AWB 서버·사용자·개인 계정에서 암호문구와 백업으로 복구한다. AWB 운영자에게 복구 키가 없으므로 암호문구를 잃으면 복호화할 수 없다.
2. GitHub 작업을 사용하려면 GitHub가 발급한 전용 **fine-grained personal access token**을 `github.com` 항목에 보관한다. 사용자명에는 토큰 소유자의 GitHub 로그인명을 입력한다. 필요한 저장소만 선택하고 토큰 만료를 설정한다. 조회에는 저장소 Metadata 읽기, 별표 추가에는 이 읽기 권한과 사용자 Starring 쓰기 권한이 함께 필요하다. 실제 각 작업 직전 브라우저가 GitHub에 토큰 소유자를 확인한다. [사용자 확인](https://docs.github.com/en/rest/users/users#get-the-authenticated-user) · [저장소 조회](https://docs.github.com/en/rest/repos/repos#get-a-repository) · [별표 추가](https://docs.github.com/en/rest/activity/starring#star-a-repository-for-the-authenticated-user)
3. 보관함이 열린 상태에서 **에이전트 사이트 접근 활성화**를 선택하고 AWB 로그인 비밀번호로 재인증한다. AWB 로컬 비밀번호가 없는 Google 전용 계정은 현재 이 단계에서 중단된다. 보관함 자체는 사용할 수 있다. 직접 잠그면 같은 계정의 다른 탭도 잠기며, 창이 포커스를 잃거나 5분간 활동이 없는 경우 해당 탭이 잠긴다. 사이트 접근 활성화와 실행은 AWB가 같은 출처에서 제공하는 화면에서 지원한다.
4. 토큰 항목, 런타임 식별자, 저장소 소유자·이름, 작업을 선택한다. 허용은 한 건, 최대 10분이다. 동일한 호스트·런타임 키를 공유하는 세션에는 같은 권한이 적용된다. 해당 런타임은 전체 MCP 도구 프로필에서 `site_action`의 `list`, `request`, `poll`로 허용된 작업을 찾고 요청하고 결과를 확인한다. 소유자 화면이 닫혀 있으면 작업이 대기한다. 요청 후 승인 유효 시간은 최대 3분이다.
5. 권한 회수 또는 사이트 접근 중지로 대기 중인 작업을 취소할 수 있다. 이미 브라우저에 전달된 작업은 공급자에 적용될 수 있다. 전송 후 응답이 끊기면 재실행하지 않고 처리 결과를 미확인으로 둔다. 이 경우 소유자가 GitHub에서 상태를 확인한다. 권한 중지는 AWB의 실행 권한을 회수한다. GitHub 토큰은 GitHub에서도 직접 회수할 수 있다.

## 암호화와 권한 검토

| 경계 | 구현 |
| --- | --- |
| 브라우저 저장·백업 | Web Crypto의 PBKDF2-HMAC-SHA-256 600,000회, 128비트 무작위 salt로 비추출형 AES-256 키를 파생한다. AES-GCM은 저장할 때마다 96비트 무작위 IV를 생성하고 서버·사용자·계정·형식 버전을 인증 데이터에 결합한다. 백업에는 같은 인증 암호문만 담긴다. Web Locks와 이전 저장본 비교로 다른 탭의 편집을 덮어쓰지 않는다. [보관함 구현](../apps/client/src/components/personalVault.crypto.ts) |
| 소유권·활성화 | 서버가 활성 사용자와 개인 계정의 실제 `owner_user_id`를 검사한다. 등록 도전값은 세션, 소유자, 계정, 새 공개키, 등록 세대에 묶인다. 2분 내 한 번만 쓸 수 있고 로컬 AWB 비밀번호 확인은 사용자당 15분에 최대 5회다. 등록된 기기의 일반 세션만으로는 키를 등록할 수 없다. [활성화](../apps/server/src/modules/site-access/site-activation.ts) · [계정 경계](../apps/server/src/modules/site-access/site-access.service.ts) |
| 작업 승인 | 브라우저에서 생성한 P-256 개인 서명키는 보관함과 함께 암호화된다. 도전값의 대상, 보관함 항목 식별자, 런타임, 작업, HTTP 메서드와 경로, 만료, 세대를 검증하고 ECDSA로 서명한다. 조회는 등록된 키로 자동 서명한다. 별표 추가 서명은 해당 요청의 승인 버튼에서만 생성한다. 토큰·사용자명 변경은 새 항목 식별자를 부여한다. [승인 화면](../apps/client/src/components/SiteAccessSettings.tsx) · [서명 형식](../apps/server/src/modules/site-access/site-access-protocol.ts) |
| 실행·기록 | 서버가 런타임의 계정·활성 호스트·키·범위와 만료를 확인하고 DB에서 요청을 한 번 소비한다. 브라우저 전용 Worker가 GitHub의 고정 API만 호출한다. 리디렉션, 쿠키, referrer, 캐시 사용을 차단하고 응답에서 허용된 결과만 반환한다. 페이지의 기존 CSP는 유지하며 해당 Worker에만 GitHub 연결을 허용한다. 서버에는 등록 공개키, 권한 범위와 제한된 결과가 남는다. HTTP 본문 캡처를 건너뛴다. 권한 행은 만료 후 최대 다음 10분 정리 주기에 삭제하며 DB 백업 보존기간은 별도다. [공급자 호출](../apps/client/src/components/siteAccessGithub.ts) · [Worker CSP](../apps/server/src/common/security-headers.ts) |
| 기존 Credentials | 프로젝트 자격은 서버에서 복호화하여 해당 Runtime Host에 제공할 수 있다. 기존 저장소는 인스턴스 키를 쓰고 레거시 평문을 처리할 수 있다. 개인 보관함은 이 엔티티, 환경변수 주입, 프로젝트 자격 연결을 사용하지 않는다. [Runtime Host 자격 경로](../apps/server/src/modules/agent-manager/agent-manager.controller.ts) · [기존 암호화 서비스](../apps/server/src/services/encryption.service.ts) · [기존 MCP 메타데이터](../apps/server/src/modules/mcp/tools/credential-tools.ts) |

HTTPS는 전송을 보호한다. 기기 보관함의 암호화·복호화는 브라우저에서 일어난다. 클립보드로 복사하면 OS 및 클립보드 기록에 평문이 남을 수 있다. 브라우저 확장, 악성 클라이언트 업데이트, AWB 동일 출처 스크립트 침해, 이미 잠금 해제된 기기 탈취까지 보호하지는 못한다. 브라우저가 보내는 작업 결과는 공급자의 서명된 영수증이 아니다. 클라이언트의 메모리 소거 및 백업 파일 폐기는 보장되지 않는다.

## 검증과 운영 범위

합성 데이터로 보관함 잠금·복구·변조·계정 격리, HTTP 재인증과 런타임 MCP 경계, PostgreSQL 및 SQL.js의 동시 승인 소비·회수·실패 복구를 검사한다. 공급자 요청은 합성 응답으로 검증한다. 실제 계정·토큰·운영 데이터와 공인 보안 감사는 이 검증 범위 밖이다. [암호화 검사](../apps/client/test/personal-vault-crypto.test.mjs) · [공급자 검사](../apps/client/test/site-access-github.test.mjs) · [인증 진입점 검사](../apps/server/test/site-access-entry.test.mjs) · [권한 및 DB 검사](../apps/server/test/site-access-grants.test.mjs)

검토 시 거래별 승인과 암호화 키의 저장 주체를 확인했다. 향후 사이트를 추가할 때는 작업·대상·실제 로그인 신원을 공식 인터페이스에서 고정할 수 있는지, 읽기와 외부 변경을 구분할 수 있는지부터 확인한다. [OWASP 거래 승인](https://cheatsheetseries.owasp.org/cheatsheets/Transaction_Authorization_Cheat_Sheet.html) · [OWASP 암호화 저장](https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html) · [OWASP 비밀번호 키 파생](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)
