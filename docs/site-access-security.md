# 개인 보관함과 에이전트 사이트 작업

**설정 → 개인 비밀번호 관리자**에서 소유자 본인의 개인 계정 보관함을 만든다. 보관함은 현재 브라우저에 저장된다. 항목 종류는 웹사이트, VPN, 애플리케이션(예: 사내 전용 브라우저), 사내 디렉터리(LDAP)다. 웹사이트는 도메인, 나머지는 이름과 선택 입력인 서버·주소로 구분하며 모두 사용자명과 비밀번호를 등록하고 비밀번호를 생성·수정·복사할 수 있다. 수동 로그인을 지원하는 사이트 범위와 에이전트가 실행할 수 있는 작업 범위는 다음과 같다.

| 사용 목적 | 지원 범위 | 필요한 승인 |
| --- | --- | --- |
| 소유자가 사이트에 로그인 | 보관함에 저장한 HTTPS 사이트. 해당 사이트를 열고 복사한 비밀번호로 직접 로그인한다. | 보관함을 열 때 보관함 암호문구 입력 |
| 소유자가 VPN·애플리케이션·사내 디렉터리에 로그인 | 보관함에 저장한 계정. 복사한 비밀번호를 VPN 클라이언트, 애플리케이션, 사내 로그인 화면에 직접 붙여 넣는다. | 보관함을 열 때 보관함 암호문구 입력 |
| 에이전트가 호스트 화면의 로그인 창에 입력 | 보관함의 모든 항목. 요청한 Runtime Host에서 포커스된 창에 사용자명, 비밀번호 또는 사용자명 → Tab → 비밀번호를 입력한다. 제출(Enter)은 하지 않는다. | 요청마다 소유자가 호스트와 창 제목을 확인하고 항목을 골라 승인. 요청은 5분 뒤 만료 |
| 에이전트가 GitHub 저장소 정보 조회 | 지정한 저장소의 공개 여부, 보관 처리 여부, 별표 수 | 해당 런타임에 조회 한 건 허용. 소유자가 에이전트 사이트 접근 화면을 열고 보관함 잠금을 해제한 동안 처리 |
| 에이전트가 GitHub 저장소에 별표 추가 | 지정한 GitHub 계정과 저장소 한 곳 | 해당 런타임에 요청 한 건 허용. 요청이 도착하면 소유자가 대상 계정과 저장소를 확인하고 다시 승인 |

## 소유자 사용 절차

1. 보관함 활성화를 선택하고 **AWB 로그인 비밀번호와 다른 10자 이상의 암호문구**를 설정한다. 생성·잠금 해제·복구 시 AWB에 연결해 계정 소유권을 다시 확인한다. 암호화 백업을 내려받아 별도 장소에 보관한다. 브라우저 데이터를 지우거나 기기를 바꾸면 같은 AWB 서버·사용자·개인 계정에서 암호문구와 백업으로 복구한다. AWB 운영자에게 복구 키가 없으므로 암호문구를 잃으면 복호화할 수 없다.
2. GitHub 작업을 사용하려면 GitHub가 발급한 전용 **fine-grained personal access token**을 `github.com` 항목에 보관한다. 사용자명에는 토큰 소유자의 GitHub 로그인명을 입력한다. 필요한 저장소만 선택하고 토큰 만료를 설정한다. 조회에는 저장소 Metadata 읽기, 별표 추가에는 이 읽기 권한과 사용자 Starring 쓰기 권한이 함께 필요하다. 실제 각 작업 직전 브라우저가 GitHub에 토큰 소유자를 확인한다. [사용자 확인](https://docs.github.com/en/rest/users/users#get-the-authenticated-user) · [저장소 조회](https://docs.github.com/en/rest/repos/repos#get-a-repository) · [별표 추가](https://docs.github.com/en/rest/activity/starring#star-a-repository-for-the-authenticated-user)
3. **설정 개요 → 에이전트 사이트 접근**에서 보관함 잠금을 해제한 뒤 **에이전트 사이트 접근 활성화**를 선택하고 AWB 로그인 비밀번호로 재인증한다. AWB 로컬 비밀번호가 없는 Google 전용 계정은 현재 이 단계에서 중단된다. 보관함 자체는 사용할 수 있다. 직접 잠그면 같은 계정의 다른 탭도 잠기며, 창이 포커스를 잃거나 5분간 활동이 없는 경우 해당 탭이 잠긴다. 사이트 접근 활성화와 실행은 AWB가 같은 출처에서 제공하는 화면에서 지원한다.
4. 토큰 항목, 런타임 식별자, 저장소 소유자·이름, 작업을 선택한다. 허용은 한 건, 최대 10분이다. 동일한 호스트·런타임 키를 공유하는 세션에는 같은 권한이 적용된다. 해당 런타임은 전체 MCP 도구 프로필에서 `site_action`의 `list`, `request`, `poll`로 허용된 작업을 찾고 요청하고 결과를 확인한다. 소유자 화면이 닫혀 있으면 작업이 대기한다. 요청 후 승인 유효 시간은 최대 3분이다.
5. 권한 회수 또는 사이트 접근 중지로 대기 중인 작업을 취소할 수 있다. 이미 브라우저에 전달된 작업은 공급자에 적용될 수 있다. 전송 후 응답이 끊기면 재실행하지 않고 처리 결과를 미확인으로 둔다. 이 경우 소유자가 GitHub에서 상태를 확인한다. 권한 중지는 AWB의 실행 권한을 회수한다. GitHub 토큰은 GitHub에서도 직접 회수할 수 있다.

## 호스트 화면에 로그인 입력

API가 없는 VPN 클라이언트, 사내 전용 브라우저, 사내 로그인 화면은 에이전트가 호스트의 화면 도구(`screenshot`, `mouse_click`, `send_keys` 등)로 조작한다. 비밀번호는 `vault_type` 도구로 입력한다. 티켓·채팅·미션 에이전트와 Agent Session이 같은 호스트 도구 서버를 쓴다.

1. 에이전트가 대상 창의 사용자명(또는 비밀번호) 입력란을 클릭한 뒤 `vault_type`을 호출한다. 호스트는 포커스된 창의 제목과 일회용 공개키를 AWB에 보낸다. 같은 호스트의 새 요청은 답하지 않은 이전 요청을 대체한다.
2. 소유자가 **설정 개요 → 에이전트 사이트 접근**에서 보관함을 열면 요청한 호스트, 창 제목, 에이전트 메모가 보인다. 입력할 항목과 범위를 고르고 승인한다. 보관함 화면은 포커스를 잃으면 잠기므로 요청이 온 뒤에 연다. 에이전트는 승인을 기다리는 동안 소유자에게 알린다.
3. 브라우저가 고른 로그인을 그 호스트의 일회용 키로 암호화해 보낸다. 호스트는 암호문을 한 번만 수거하고, 요청 당시의 창을 다시 앞으로 가져와 입력한다. 그 창을 앞으로 가져오지 못하면 입력하지 않는다.
4. OTP처럼 보관함에 없는 값은 에이전트가 화면 도구로 읽거나 소유자에게 묻는다. 로그인 제출과 이후 화면 조작은 에이전트가 한다.

에이전트는 평문을 받지 않는다. 다만 입력된 애플리케이션을 조작할 수 있으므로, 비밀번호 입력란이 아닌 곳에 입력되면 화면에서 읽을 수 있다. 승인 전에 창 제목이 로그인 화면인지 확인한다. 호스트에서 같은 사용자로 실행 중인 다른 프로세스와 키 입력을 가로채는 프로그램도 보호 범위 밖이다. Windows는 Unicode 키 이벤트로 입력해 한글 IME와 키보드 배열의 영향을 받지 않는다. macOS는 손쉬운 사용 권한이, Linux는 X11과 `xdotool`이 필요하다. [호스트 입력](../apps/agent-manager/src/lib/host-mcp/vault-typing.ts) · [승인 화면](../apps/client/src/components/SiteTypingRequests.tsx)

## 암호화와 권한 검토

| 경계 | 구현 |
| --- | --- |
| 브라우저 저장·백업 | Web Crypto의 PBKDF2-HMAC-SHA-256 600,000회, 128비트 무작위 salt로 비추출형 AES-256 키를 파생한다. AES-GCM은 저장할 때마다 96비트 무작위 IV를 생성하고 서버·사용자·계정·형식 버전을 인증 데이터에 결합한다. 백업에는 같은 인증 암호문만 담긴다. Web Locks와 이전 저장본 비교로 다른 탭의 편집을 덮어쓰지 않는다. 웹사이트 항목은 처음 형식 그대로 저장하고 다른 종류만 `kind`, `name`, `address`를 더한다. 따라서 이전 백업을 그대로 복원할 수 있다. 다른 종류가 담긴 보관함은 이 형식을 아는 클라이언트에서만 열린다. [보관함 구현](../apps/client/src/components/personalVault.crypto.ts) |
| 소유권·활성화 | 서버가 활성 사용자와 개인 계정의 실제 `owner_user_id`를 검사한다. 등록 도전값은 세션, 소유자, 계정, 새 공개키, 등록 세대에 묶인다. 2분 내 한 번만 쓸 수 있고 로컬 AWB 비밀번호 확인은 사용자당 15분에 최대 5회다. 등록된 기기의 일반 세션만으로는 키를 등록할 수 없다. [활성화](../apps/server/src/modules/site-access/site-activation.ts) · [계정 경계](../apps/server/src/modules/site-access/site-access.service.ts) |
| 작업 승인 | 브라우저에서 생성한 P-256 개인 서명키는 보관함과 함께 암호화된다. 도전값의 대상, 보관함 항목 식별자, 런타임, 작업, HTTP 메서드와 경로, 만료, 세대를 검증하고 ECDSA로 서명한다. 조회는 등록된 키로 자동 서명한다. 별표 추가 서명은 해당 요청의 승인 버튼에서만 생성한다. 토큰·사용자명 변경은 새 항목 식별자를 부여한다. [승인 화면](../apps/client/src/components/SiteAccessSettings.tsx) · [서명 형식](../apps/server/src/modules/site-access/site-access-protocol.ts) |
| 실행·기록 | 서버가 런타임의 계정·활성 호스트·키·범위와 만료를 확인하고 DB에서 요청을 한 번 소비한다. 브라우저 전용 Worker가 GitHub의 고정 API만 호출한다. 리디렉션, 쿠키, referrer, 캐시 사용을 차단하고 응답에서 허용된 결과만 반환한다. 페이지의 기존 CSP는 유지하며 해당 Worker에만 GitHub 연결을 허용한다. 서버에는 등록 공개키, 권한 범위와 제한된 결과가 남는다. HTTP 본문 캡처를 건너뛴다. 권한 행은 만료 후 최대 다음 10분 정리 주기에 삭제하며 DB 백업 보존기간은 별도다. [공급자 호출](../apps/client/src/components/siteAccessGithub.ts) · [Worker CSP](../apps/server/src/common/security-headers.ts) |
| 호스트 입력 요청 | 호스트는 그 호스트에 묶인 쓰기 권한 키로만 요청·수거한다. 호스트가 요청마다 만든 P-256 키와 브라우저의 일회용 키로 ECDH를 하고 HKDF-SHA-256으로 요청 식별자에 묶인 AES-256-GCM 키를 만든다. 소유자 서명은 요청 식별자, 호스트, 호스트 키, 창 제목, 메모, 입력 범위, 암호문 해시를 포함한다. 서버는 암호문을 수거 즉시 지우고 요청 행은 만료 10분 뒤 삭제한다. 줄바꿈이나 제어 문자가 든 값은 입력하지 않는다. [봉인](../apps/client/src/components/siteTyping.ts) · [요청 상태](../apps/server/src/modules/site-access/site-access.service.ts) |
| 기존 Credentials | 프로젝트 자격은 서버에서 복호화하여 해당 Runtime Host에 제공할 수 있다. 기존 저장소는 인스턴스 키를 쓰고 레거시 평문을 처리할 수 있다. 개인 보관함은 이 엔티티, 환경변수 주입, 프로젝트 자격 연결을 사용하지 않는다. [Runtime Host 자격 경로](../apps/server/src/modules/agent-manager/agent-manager.controller.ts) · [기존 암호화 서비스](../apps/server/src/services/encryption.service.ts) · [기존 MCP 메타데이터](../apps/server/src/modules/mcp/tools/credential-tools.ts) |

HTTPS는 전송을 보호한다. 기기 보관함의 암호화·복호화는 브라우저에서 일어난다. 클립보드로 복사하면 OS 및 클립보드 기록에 평문이 남을 수 있다. 브라우저 확장, 악성 클라이언트 업데이트, AWB 동일 출처 스크립트 침해, 이미 잠금 해제된 기기 탈취까지 보호하지는 못한다. 브라우저가 보내는 작업 결과는 공급자의 서명된 영수증이 아니다. 클라이언트의 메모리 소거 및 백업 파일 폐기는 보장되지 않는다.

## 검증과 운영 범위

합성 데이터로 보관함 잠금·복구·변조·계정 격리, HTTP 재인증과 런타임 MCP 경계, PostgreSQL 및 SQL.js의 동시 승인 소비·회수·실패 복구를 검사한다. 공급자 요청은 합성 응답으로 검증한다. 실제 계정·토큰·운영 데이터와 공인 보안 감사는 이 검증 범위 밖이다. 호스트 입력은 브라우저 봉인과 호스트 복호화의 왕복, 서명 대상 일치, 일회 수거를 검사하고 Windows 데스크톱에서 시험용 창에 사용자명·Tab·비밀번호 입력을 확인했다. 실제 VPN·사내 브라우저의 화면 캡처 차단 여부는 대상 호스트에서 확인해야 한다. [암호화 검사](../apps/client/test/personal-vault-crypto.test.mjs) · [봉인 검사](../apps/client/test/site-typing.test.mjs) · [호스트 입력 검사](../apps/agent-manager/test/vault-typing.test.mjs) · [공급자 검사](../apps/client/test/site-access-github.test.mjs) · [인증 진입점 검사](../apps/server/test/site-access-entry.test.mjs) · [권한 및 DB 검사](../apps/server/test/site-access-grants.test.mjs)

검토 시 거래별 승인과 암호화 키의 저장 주체를 확인했다. 향후 사이트를 추가할 때는 작업·대상·실제 로그인 신원을 공식 인터페이스에서 고정할 수 있는지, 읽기와 외부 변경을 구분할 수 있는지부터 확인한다. [OWASP 거래 승인](https://cheatsheetseries.owasp.org/cheatsheets/Transaction_Authorization_Cheat_Sheet.html) · [OWASP 암호화 저장](https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html) · [OWASP 비밀번호 키 파생](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)
