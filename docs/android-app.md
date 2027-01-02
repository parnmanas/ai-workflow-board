# Android 앱 (`apps/android`)

AWB Android 앱은 **서버가 서빙하는 AWB 웹 화면 전체를 앱 안의 WebView 로 띄우고**, 웹이 할 수 없는 것만 네이티브로
한다. 웹 빌드를 앱에 묶지 않는다 — 화면은 서버 배포를 그대로 따라가고, 앱 업데이트는 네이티브가 바뀔 때만 필요하다.

| 네이티브가 맡는 것 | 왜 웹으로 안 되나 |
|---|---|
| 상시 음성(백그라운드 듣기 · 대화 · 낭독) | 브라우저는 화면이 꺼지거나 다른 앱이 앞에 오면 마이크를 끊는다 |
| 끊기지 않는 로그인(단말 자격) | 사용자 세션은 서버 메모리에만 있어 24시간 · 배포 재시작마다 끊긴다 |
| 구글 로그인 왕복 | Google 은 WebView 안의 로그인을 막는다(disallowed_useragent) |
| 다른 사이트 링크 · 내려받기 · 이미지 복사 · 파일 고르기 · 마이크 권한 | WebView 기본값으로는 아무 일도 일어나지 않는다 |
| Health Connect 기록 읽기(건강) | Health Connect 는 단말의 앱만 읽을 수 있다 — 웹 · 서버에는 API 가 없다 |

예전 Capacitor 껍데기(`apps/client/android`)는 웹 빌드를 묶어 `https://localhost` 에서 돌았다 — 서버와 오리진이 달라
CORS 설정이 필요했고, 구글 로그인은 페이지째 이동이라 시스템 브라우저로 빠져나가 앱으로 돌아오지 않았다. 그래서 버렸다.

## 구성

```
MainActivity      AWB WebView + 서버·웹 페이지 전환 목록 / 오프라인 화면 + 딥링크(awb://oauth · awb://sessions/…)
Servers · Server  서버 목록 · 현재 서버 · 서버별 단말 자격과 음성 설정
ServerUrls        서버 주소 정규화 · 오리진 중복 검사
WebPages · WebPage  단말에 저장한 커스텀 웹 페이지 이름·URL·열기 방식·순서·마지막 선택
WebPageBrowser    Chrome 로그인 상태를 사용하는 Custom Tab (없으면 다른 브라우저)
WebPageView       앱 내부 보기를 선택한 페이지용 WebView
WebBridge         window.AwbAndroid — 서버 오리진의 최상위 문서에만 주입(androidx.webkit WebMessageListener)
Auth              서버별 세션 토큰의 단일 출처. 해당 서버의 단말 자격으로 세션을 다시 받는다
GoogleLogin       PKCE + Custom Tab
Downloads         화면이 든 바이트(blob: · data:)를 다운로드 폴더에(file.* 브릿지) — 10+ MediaStore, 8–9 공개 폴더
ClipboardImages   이미지 한 장을 클립보드에(clipboard.image) — 캐시 파일 + FileProvider URI
voice/VoiceService  상시 음성 포그라운드 서비스(microphone|mediaPlayback)
voice/Vad · VoiceApi · EventStream · Speaker · VoiceRules
health/HealthSync   Health Connect → 서버 수신 주소(언제 · 묶음 · 실패 처리) · HealthJobService(주기 작업)
health/HealthReader · HealthMapping  기록 읽기(프레임워크 API) · 수신 형식(순수 함수, JVM 단위 테스트)
health/HealthStore · HealthLink · HealthAccess  암호화한 연결 · 수신 주소 검사 · 권한 목록
health/HealthPrivacyActivity  Health Connect 권한 화면의 "개인정보처리방침" 링크가 여는 안내
```

웹 쪽 짝: `apps/client/src/native/androidBridge.ts`(요청/응답 · 이벤트), `native/AndroidAppBridge.tsx`(이동 · 스위치 맞추기 ·
숨으면 대화 내려놓기), `components/AndroidVoiceCard.tsx`(설정 → Device).

### 서버 전환

앱 상단의 **☰ / 현재 서버 이름**을 누르면 **서버 · 웹 페이지** 목록을 연다. 웹 사이드바 사용자 줄의 전환 버튼이나
설정의 **서버 전환 · 관리**에서도 같은 목록을 연다. 본문 폭이 600dp 이상인 태블릿·가로 화면에는 왼쪽에 전환 바가
항상 보인다. AWB 서버가 위에, 커스텀 웹 페이지가 그 아래에 온다. 항목을 누르면 저장한 방식으로 열린다.
서버를 추가하고 이름을 붙이거나 삭제할 수 있으며, 각 서버의 로그인 상태를 유지한 채 전환한다.
WebView 저장소는 오리진 단위라 같은 오리진을 중복 등록하지 않는다. 2.1 이하의 단일 서버 설정은
처음 실행할 때 목록의 첫 서버로 옮기며 로그인 정보와 음성 설정도 보존한다.
서버마다 마지막으로 보던 경로(쿼리·해시 포함)를 저장하므로 앱 프로세스를 다시 띄워도 같은 화면으로 돌아온다.

화면과 상시 음성은 현재 선택한 서버를 사용한다. 전환하면 이전 서버의 음성 연결을 정리하고,
알림에는 서버 이름과 해당 서버를 가리키는 딥링크를 넣는다. 각 서버의 인증 정보는 그 서버에만 보낸다.

### 커스텀 웹 페이지 (APK)

목록 아래 **+ 웹 페이지 추가**에서 URL과 이름을 저장한다. AWB 서버를 아직 등록하지 않았어도 사용할 수 있다.
일반 대시보드 URL의 경로, 끝 슬래시, 쿼리 필터와 `#` 라우트를 그대로 보존한다. 같은 사이트의 서로 다른 대시보드도
따로 추가할 수 있다. 목록과 마지막 선택은 이 단말에 저장되며 서버로 동기화하지 않는다.

- 페이지가 두 개 이상이면 왼쪽의 점 여섯 개를 잡고 위아래로 끌어 순서를 바꾼다. 화면 위나 아래 가장자리에
  손가락을 대고 있으면 목록이 자동으로 스크롤된다. 손잡이를 눌러 **위로 이동**이나 **아래로 이동**을 선택할 수도 있다.
  바꾼 순서는 태블릿의 왼쪽 전환 바에도 적용된다. 목록만 스크롤할 때는 이름이나 주소 부분을 쓸어 올리거나 내린다.
- **Chrome 로그인 사용**이 기본이다. 기존에 등록한 페이지도 업데이트 뒤 이 방식을 쓴다. Chrome이 있으면
  Chrome Custom Tab으로 페이지 전체를 열어 해당 Chrome 프로필의 로그인·저장된 비밀번호를 이용한다. Chrome이
  없으면 사용 가능한 다른 브라우저로 연다. Google 로그인과 사이트로 돌아오는 리다이렉트도 같은 브라우저에서
  처리한다. 계정 선택·동의·서비스가 요구하는 재인증은 표시될 수 있다.
- Chrome으로 여는 페이지는 바로가기다. 탭을 닫으면 사용하던 AWB 서버나 앱 내부 페이지의 같은 화면과 입력 내용으로 돌아온다.
  선택한 항목이 없으면 전환 목록으로 돌아온다. 앱을 다시 실행해도 마지막으로 선택한 서버나 내부 페이지를 연다.
  예전 버전에서 Chrome 페이지를 마지막으로 선택했으면 업데이트 후에는 활성 서버를 열고, 서버가 없으면 목록을 연다.
- 목록의 **⋯** 또는 전환 바 길게 누르기로 페이지의 이름·URL·열기 방식을 수정하거나 삭제할 수 있다.
  내부 페이지 상단의 **⋯**에서는 등록 URL로 돌아가거나 브라우저에서 열 수 있다.
- **웹 페이지 수정 → Chrome 로그인 사용**을 끄면 기존처럼 앱 내부의 별도 WebView로 연다(iframe 아님).
  이 경우 **↻**는 현재 페이지 새로고침이고, Android 뒤로는 페이지 기록을 거쳐 전환 목록으로 이동한다. 페이지를
  바꾸면 이전 기록을 비운다. WebView는 Chrome과 쿠키·로그인을 공유하지 않으므로 Google 등 브라우저 인증이
  필요한 사이트는 기본 방식을 쓴다. **브라우저에서 열기**는 등록 URL에서 시작하며, 진행 중인 WebView OAuth
  URL을 복사하지 않는다(브라우저에 해당 인증 요청의 쿠키·state가 없기 때문이다).
- 두 방식 모두 `AwbAndroid` 브릿지, AWB 앱 user-agent 표시, 네이티브 세션 헤더를 넣지 않는다. 같은 AWB 오리진을
  커스텀 URL로 등록해도 네이티브 인증 기능을 쓸 수 없다. 브라우저 쿠키를 앱으로 복사하지 않는다.
  `file:`, `javascript:`, 자격을 포함한 URL 등은 등록하지 못한다.
- AWB에서 커스텀 페이지로 갔다가 같은 서버로 돌아오면 AWB 문서를 유지해 작성 중인 입력을 보존한다. 커스텀
  페이지를 보는 동안 상시 음성은 마지막 선택한 AWB 서버에 연결된 서비스가 맡는다. 여러 서버를 동시에 듣지는 않는다.
- 앱 내부 보기의 네트워크·인증서 오류에는 재시도 또는 브라우저에서 열기를 제공한다. 내부 보기의 마이크·카메라에는
  네이티브 권한을 제공하지 않는다. 브라우저 방식의 사이트 권한은 브라우저가 관리한다.

근거: [Custom Tabs의 로그인·쿠키 공유](https://developer.chrome.com/docs/android/custom-tabs/),
[Google의 임베디드 브라우저 OAuth 정책](https://developers.google.com/identity/protocols/oauth2/policies).

이 전환 셸과 커스텀 페이지는 APK 기능이다. 서로 다른 서버의 웹 앱을 브라우저 한 오리진에 합치거나 인증을 공유하지 않는다.

### 화면 테마(라이트 · 다크)

앱 테두리(상단 바 · 전환 바 · 서버 목록 · 대화상자 · 상태/내비게이션 표시줄)는 웹과 같은 팔레트
(`apps/client/src/design/palette.ts` — `values/colors.xml` 은 light, `values-night/colors.xml` 은 dark)를 쓴다.

- 앱 테마는 라이트 기본 + `values-night` 다크다. WebView 의 `prefers-color-scheme` 은 앱 테마의 밝기를 따르므로
  웹의 **시스템** 테마가 단말의 다크 모드와 같아진다. 예전 앱은 다크 테마 고정이라 단말이 라이트여도 화면이 늘 다크였다.
- 웹에서 라이트 · 다크를 직접 고르면 화면이 `ui.theme {theme, preference}` 로 알리고(`AndroidAppBridge`), 앱이 테두리를
  그 색으로 다시 칠한다(`MainActivity.applyChrome` — 반대 테마 자원은 `createConfigurationContext`). 직접 고른 값은 단말에
  저장해 다음 실행의 첫 화면부터 쓰고, **시스템** 으로 돌리면 지운다. 단말의 다크 모드를 바꿔도 액티비티를 다시 만들지
  않고(`configChanges` 의 `uiMode`) 다시 칠한다.
- 2.3 이전 앱은 `ui.theme` 에 `unknown_type` 으로 답한다 — 화면은 그 답을 무시하고, 그 앱의 테두리는 예전 색 그대로다.
- 웹 팔레트를 바꾸면 앱 색도 바꾼다 — `apps/client/test/android-bridge.test.mjs` 가 두 테마의 바탕 · 카드 · 글자 · 강조색을 비교한다.

### WebView 가 대신 해 주지 않는 것 — 화면 쪽에서 맞춘다

- **당겨서 새로고침**은 공통 웹 셸의 `components/PullToRefresh.tsx`가 맡는다. 본문 스크롤이 맨 위일 때
  아래로 당겨 놓으면 현재 주소를 다시 읽는다. 입력창·버튼·대화상자·터미널·캔버스, 가로 이동과 여러 손가락
  제스처는 가로채지 않는다. 프로젝트·Host 선택, 스킬·미션·티켓 상세 탭은 URL에 남겨 앱과 웹 새로고침 후에도
  같은 화면을 연다(`hooks/usePageQuery.ts`). 웹 배포로 적용되며 APK 갱신은 필요 없다.
- **페이지 확대가 꺼져 있다**(WebView 기본값: built-in zoom off). 두 손가락 확대가 필요한 화면은 웹이 직접 계산한다 —
  첨부 이미지/영상 라이트박스(`components/common/ZoomStage.tsx`, 계산은 `zoomPan.logic.ts`)가 핀치 · 드래그 · 더블탭 ·
  스와이프(넘기기/닫기)를 다룬다. 새 확대 화면도 이것을 쓴다 — 웹 · 앱 · 데스크톱이 같은 제스처를 탄다.
- **뒤로 버튼은 `WebView.goBack()`** 이다. history 항목이 없는 오버레이는 뒤로를 누르면 화면째 사라진다 —
  라이트박스는 `components/common/useCloseOnBack.ts` 로 열려 있는 동안 같은 주소의 항목 하나를 얹어 뒤로가 그것을 닫게 한다.
  네이티브 변경 없이 웹 배포만으로 따라온다.

### 내려받기 · 이미지 복사

세션의 이미지 · 영상과 첨부는 인증 헤더로 받아 `blob:` 주소로 그린다. WebView 의 내려받기(DownloadManager)는 `blob:` 을
읽지 못하고, WebView 의 async Clipboard API 는 이미지를 쓰지 못한다. 그래서 앱 안에서는 바이트를 앱에 넘긴다.

- **파일 첨부** — 활성 AWB 서버의 WebView가 허용 형식과 복수 선택 여부를 시스템 파일 선택기에 전달한다.
  사진 한 장만 골라도 `<input multiple>`에는 `Intent.data` 없이 `ClipData`만 올 수 있다.
  `MainActivity`는 두 형식을 모두 처리하고 앱에 읽기 권한을 부여한 외부 `content://` 항목만 돌려준다.
  취소하거나 페이지를 벗어나면 대기 중인 콜백을 해제한다. WebView의 일반 파일·콘텐츠 접근은 계속 꺼 둔다.
- **내려받기** — `interceptDownloadsInAndroidApp`(`components/common/mediaActions.ts`, `AndroidAppBridge` 가 건다)이 문서의
  모든 `<a download>` 클릭을 캡처 단계에서 받는다. 화면이 든 바이트(`blob:` · `data:`)는 `file.begin` → `file.chunk`(2MiB,
  답을 받은 뒤 다음 조각) → `file.end` 로 넘기고, `Downloads` 가 Android 10+ 는 MediaStore Downloads(권한 없음, 다 쓸 때까지
  `IS_PENDING`)에, 8–9 는 공개 Download 폴더(`WRITE_EXTERNAL_STORAGE`)에 써서 내려받기 목록에 올린다. 실패 · 취소 · 크기
  불일치 · 10분 넘게 버려진 전송 · 화면 닫힘은 반쪽 파일을 지운다. http(s) 주소는 `download.url` 로 DownloadManager 에
  맡긴다(지금 서버의 주소에만 그 서버의 세션을 붙인다).
- 코드로 여는 내려받기 링크도 **문서에 붙여** 누른다(`triggerBlobDownload`) — 문서 밖 링크의 `a.click()` 은 가로채기에
  닿지 않아 앱에서는 아무 일도 일어나지 않는다. `apps/client/test/android-bridge.test.mjs` 가 소스 전체를 검사한다.
- **이미지 복사** — 라이트박스의 Copy 가 `clipboard.image` 로 바이트를 넘기면 `ClipboardImages` 가 앱 캐시(`clipboard/`)에
  쓰고 FileProvider(`${applicationId}.files`) content URI 로 클립보드에 둔다 — 붙여 넣는 앱에는 시스템이 읽기 권한을 준다.
  Android 13+ 는 시스템이 복사한 그림을 미리 보여 주므로 앱의 알림은 12 이하에서만 띄운다. 브라우저는 async Clipboard API(PNG).
- 서버는 세션 이미지 바이트를 형식 없이(`application/octet-stream`) 준다 — 화면이 이벤트의 형식을 붙인다
  (`typedSessionMedia`, SVG 제외). 안 붙이면 내려받은 파일에 확장자가 없고 앱의 클립보드가 거절한다.
- 화면이 자기 `blob:` · `data:` 를 다시 읽는 `fetch` 는 CSP `connect-src 'self' blob: data:` 가 연다.
- 옛 앱(이 요청들을 모른다)은 `unknown_type` 으로 답한다 — 바이트 내려받기는 "앱을 업데이트하세요" 를 보이고, http(s) 는
  예전처럼 WebView 의 내려받기로 넘긴다(`data-awb-native="skip"` 표시로 다시 가로채지 않는다).

## 로그인

1. 화면(WebView)에서 로그인한다 — 이메일/비밀번호는 웹 폼 그대로, 구글은 `oauth.google` 브릿지 → Custom Tab →
   `GET /api/auth/oauth/google/start?app=android&code_challenge=<S256>` → Google → callback 이
   `awb://oauth?code=…` 로 앱을 연다 → 앱이 `POST /api/auth/oauth/app/exchange {code, code_verifier}` 로 세션을 받는다.
   코드는 PKCE 로 묶여 있어 같은 스킴을 가로챈 다른 앱은 쓸 수 없다. 세션 토큰은 리다이렉트에 실리지 않는다.
2. 웹이 `session.loggedIn` 을 보내면 앱이 `POST /api/auth/devices` 로 **단말 자격**(`awbd_…`, 서버는 sha256 만 저장 —
   `UserDevice`)을 받아 둔다.
3. 세션이 끊기면(배포 재시작 · 24시간) — 웹의 401 은 `session.refresh`, 앱 부팅은 `session.get`, 서비스는 스스로 —
   `POST /api/auth/devices/session {device_token}` 으로 새 세션을 받는다. 다시 로그인하지 않는다.
4. 로그아웃은 `POST /api/auth/devices/revoke` 로 단말 자격을 회수한다. 잃어버린 단말은 `GET/DELETE /api/auth/devices[/:id]`.

구글 로그인의 `state` 는 무작위 · 한 번만 · 10분이다(웹 흐름도 같다 — 예전의 고정 `'awb'` 는 로그인 CSRF 를 막지 못했다).

## 상시 음성

같은 단말에서 둘이 같이 들으면 같은 부름에 두 번 깨어나고 같은 답을 두 번 읽는다. 그래서 **앱 화면이 보이는가**
(`AppState`) 하나로 나눈다.

| | 앱 화면이 보일 때 | 안 보일 때(다른 앱 · 화면 꺼짐 · 잠금) |
|---|---|---|
| 듣기 · 깨우기 · 대화 | 웹 화면(WakeListener · 대화 모드) | `VoiceService` |
| 알림 낭독 · 알림음 | 웹 화면(VoiceAnnouncer) | `VoiceService` |
| 마이크 | WebView | 서비스(`VOICE_RECOGNITION`) |

웹은 앱 안에서 숨으면 손을 뗀다(`hiddenInAndroidApp()`), 서비스는 앱이 보이면 마이크를 놓는다.

서비스는 웹과 **같은 엔드포인트 · 같은 규칙**을 쓴다(새 경로 없음):

- 잠듦: 발화 → `POST /api/voice/transcribe?purpose=wake`(자체 호스팅 엔진) → `POST /api/voice/operators/match`.
  알림 뒤 15초는 이름 없이, 10분 안의 "보고해" 는 그 operator 로.
- 깨어남: 신호음 → 호출어를 포함한 발화 전체 · 이어지는 말이 `POST /api/agent-sessions/hosts/…/prompt` 로(첫 요청에만
  `WAKE_PROMPT_NOTE`). 이름만 불러도 operator 가 직접 답한다. 바쁘면 줄 세운다. 답은 `/api/events/stream` 의
  `agent_session_event` 로 받아 문장이 완성될 때부터 `POST /api/voice/speakable {summary:true,partial:true}` 로
  다듬는다. Qwen 은 `POST /api/voice/speech/stream` 의 PCM 을 AudioTrack 으로 즉시 읽으며, 다른 공급자는
  기존 `/api/voice/speech` 를 쓴다. 세그먼트·턴 완료 시 남은 문장을 읽고 이미 말한 부분은 반복하지 않는다.
  `[[sleep]]` 이나 60초 조용하면 잠든다. 깨어 있는 동안 `PUT /api/voice/presence` 로 "이 단말이 맡았다" 를 알린다.
- 알림: `voice_announcement` 의 `operator_reply` 는 낭독(`/api/voice/announcements/:id/audio`), 나머지는 알림음 + 알림.
- 스위치: 헤더 👂 음성 지원 스위치와 앱의 상시 음성은 **같은 스위치**다(`wakeStore.setEnabled` ↔ `voice.setEnabled`).
  서버에는 `PUT /api/voice/support {device_id: "android-<단말 id>"}` 로 알린다.

`VoiceRules.java` 는 `apps/client/src/voice/wake.logic.ts` 의 사본이다 — 바꾸면 둘 다 바꿀 것
(`apps/client/test/android-voice-rules.test.mjs` 가 글자 그대로 비교한다). 브릿지 요청 이름은
`apps/client/test/android-bridge.test.mjs` 가 `WebBridge.java` 와 맞춘다.

### Android 제약

- 마이크 포그라운드 서비스는 **앱이 보이는 동안에만 시작할 수 있다**(while-in-use). 그래서 `MainActivity.onStart` 가
  서비스를 (다시) 띄운다. 재부팅 뒤에는 "탭하면 다시 듣습니다" 알림만 띄운다(`BootReceiver`, Android 15+ 는
  BOOT_COMPLETED 에서 마이크 서비스를 막는다). OS 가 화면 밖에서 서비스를 되살리면 마이크가 0 만 주는데, 서비스가
  이를 알아채 알림에 "앱을 한 번 열어 주세요" 를 띄운다.
- 절전 예외가 없으면 몇 시간 뒤 서비스가 멈춘다 — 상시 음성을 처음 켤 때 한 번 묻고, 설정 카드에서 다시 열 수 있다.
- http 서버는 쓸 수 있지만, 서버 CSP 의 `upgrade-insecure-requests` 와 WebView 의 보안 컨텍스트 규칙 때문에 화면과
  음성은 **https 서버**에서만 제대로 돈다.

## 푸시 알림(FCM)

앱이 닫혀 있거나 상시 음성을 꺼 둔 휴대폰에도 알림이 가도록, 서버가 Firebase Cloud Messaging(HTTP v1)으로 그 사용자의
단말에 보낸다. 웹 푸시(VAPID)는 없다.

- **키** — 설정 → Credentials 의 **전역** `Firebase (FCM push)` credential 하나(`service_account_json`: Firebase 콘솔 → 프로젝트
  설정 → 서비스 계정 → 새 비공개 키 생성의 JSON 전체). 서버만 쓴다 — 에이전트 env 로 내보내는 키는 거절하고(`problem`),
  계정 credential 은 보지 않는다. 저장소 · 설정 파일 · 환경 변수에 두지 않는다. 키가 없으면 아무것도 보내지 않는다.
- **보내는 법** — 라이브러리 없이 `services/push/fcm.ts`: 키로 서명한 RS256 assertion → `oauth2.googleapis.com/token`(scope
  `firebase.messaging`, 만료 5분 전 갱신) → `fcm.googleapis.com/v1/projects/<id>/messages:send`. 메시지는 **data 전용 · HIGH**
  이고 알림은 앱이 그린다(채널 · 누르면 열 화면 · 같은 알림 합치기). `UNREGISTERED` · `SENDER_ID_MISMATCH` · 토큰의
  `INVALID_ARGUMENT` 는 그 토큰을 지운다. 429 · 5xx 는 두 번까지 다시 보내고(Retry-After, 최대 60초), 401 은 접근 토큰을
  새로 받아 한 번 더 보낸다. 실패는 로그만 남기고 알림을 만든 쪽(채널 발송 · 음성 알림)을 붙잡지 않는다. 로그에 토큰 값을 남기지 않는다.
- **등록** — 앱이 단말 자격으로 `POST /api/auth/devices/push {device_token, fcm_token, project_id}` 를 부른다. 답은
  `{push:'fcm', project_id}` 또는 `{push:'off', reason}`(`no_token` · `not_configured` · `project_mismatch` — 서버 키의 프로젝트가
  앱의 프로젝트와 다르다). 400 `invalid_fcm_token`, 401 `device_revoked`. 휴대폰 하나에는 받는 사람 하나다 — 같은 토큰을 쥔 다른
  단말 행은 놓는다. 로그아웃(단말 회수)한 단말에는 보내지 않는다.
- **자체 호스팅 서버** — FCM 토큰은 앱을 빌드한 Firebase 프로젝트에 묶인다. 공식 앱의 토큰으로는 그 프로젝트의 키를 가진
  서버만 보낼 수 있으므로, 다른 서버는 `not_configured` · `project_mismatch` 를 받고 상시 음성의 알림(SSE)만 쓴다. 자체 서버에서
  푸시가 필요하면 자기 Firebase 프로젝트로 앱을 따로 빌드한다.

| 원천 | `kind` | `channel` | 여는 화면 |
|---|---|---|---|
| 사용자 채널 알림(`UserChannelDispatcherService.dispatchForUser` — Discord · Slack · Telegram 과 같은 알림) | `mention` · `chat` · `report` · `mail` · `approval` | `messages` · `updates` · `approvals` | 알림의 링크 경로 |
| `voice_announcement`(세션 턴 끝 · 실패 · 입력 필요 · operator 보고 · 답) | 음성 알림 종류 | `work`, 결정 · 입력이 필요하면 `approvals` | `/sessions/<host>/<cli>/<id>` · `/missions/<id>` |
| `vault_handoff`(로그인 도움 요청, 대기 중일 때만) | `vault_handoff` | `approvals` | `/settings/password-manager` |
| `vault_otp_proposal`(일회용 코드 키 제안, 대기 중일 때만) | `vault_otp_proposal` | `approvals` | `/settings/password-manager` |
| `vault_payment`(결제 승인 요청, 대기 중일 때만) | `vault_payment` | `approvals` | `/settings/password-manager` |

티켓 변경(`notify_ticket`)은 너무 잦아 보내지 않는다. data 필드는 `awb:'1'` · `kind` · `channel` · `title`(120자) · `body`(1,500자,
전체 3,600바이트 안) · `device`(받는 단말 id — 앱은 그 단말 자격을 가진 서버로 연다) · `sent_at` · `path`(같은 서버 안의 경로만,
`//host` · `\` 는 버린다) · `tag`(같은 알림 합치기: `chat:<경로>` · `voice:<id>` · `vault:<id>` · `otp:<id>` · `pay:<id>`) · `announcement`(음성
알림 id — 상시 음성이 이미 띄운 알림이면 앱이 건너뛴다)다. TTL 은 기본 12시간, 로그인 도움 30분, 코드 키 제안과 결제 승인 요청 1시간이다.

- **화면** — 설정 첫 화면의 **휴대폰 푸시 알림** 카드(`components/PhonePushCard.tsx`)가 서버 상태(`GET /api/auth/devices/push-status`),
  내 단말과 푸시 받음 여부(`GET /api/auth/devices` 의 `push`), **테스트 알림 보내기**(`POST /api/auth/devices/push-test`)를 보여 준다.
  앱이 알림을 눌러 연 화면은 `navigate {path}` 로 웹에 넘기고, 웹은 `nativeNavigationPath` 의 목록(`/sessions/` · `/chat` · `/tickets` ·
  `/missions` · `/assistant/reports` · `/business/mail` · `/marketing` · `/settings`)만 연다.
- **앱의 Firebase 설정** — `apps/android/app/google-services.json` 을 저장소에 커밋한다. 프로젝트 id · 앱 id · API 키는 APK 에 그대로
  들어가 공개되는 값이고, 보내는 권한은 서버의 서비스 계정 키에만 있다. 대신 API 키를 Google Cloud 콘솔에서 Android 앱(패키지 +
  서명 인증서 SHA-1)과 FCM 이 쓰는 API(FCM Registration · Firebase Installations)로 제한한다. 패키지가 다른 포크 빌드는 푸시 없이
  빌드된다. 앱 쪽(토큰 받기 · 알림 채널 · 누르기)은 Android 앱 갱신과 함께 들어간다 — 그 전의 앱은 토큰을 올리지 않으므로
  서버는 아무 단말에도 보내지 않는다.
- **개인정보** — 알림 제목 · 본문 · 경로는 Google FCM 을 거친다. 공개 개인정보처리방침 `https://<서버>/privacy.html`
  (`apps/client/public/privacy.html`)에 적었다. 앱이 다루는 정보가 바뀌면 그 페이지와 Play 의 데이터 보안 답을 같이 고친다
  ([Google Play 게시](runbooks/android-play-release.md)).
- 단위 테스트: `apps/server/test/push-fcm.test.mjs`(키 검사 · 서명 · 오류 분류 · 재시도 · 등록 · 보내기), 웹은
  `apps/client/test/android-bridge.test.mjs`(`nativeNavigationPath`).

## Health Connect (건강 기록)

앱이 Health Connect(Android 14+ 프레임워크 API `android.health.connect`, Jetpack 없음)에서 기록을 읽어 **사용자 본인의 AWB
서버** `POST /api/wellness/ingest`(`Authorization: Bearer awbh_…`)로 보낸다. 서버는 (연결, 기록 id)로 중복을 지우므로 같은
기록을 다시 보내도 된다. Android 13 이하이거나 Health Connect 가 없으면 쓸 수 없음으로 답한다.

1. 웹(건강 → 연결된 앱의 Health Connect 카드, `wellness/HealthConnectCard.tsx`)이 소유자 세션으로
   `POST /api/wellness/connections {provider:'health_connect', device_id}` 를 불러 `ingest_token` 을 받고, 화면에 띄우지 않고
   `health.connect {ingest_url, token}` 으로 넘긴다. 앱은 사용자의 로그인 세션을 쓰지 않는다.
2. 앱은 주소가 **지금 서버와 같은 오리진**의 `/api/wellness/ingest` 인지(https, http 는 단말 자신 `localhost` · `127.0.0.1` ·
   `[::1]` 만, 사용자 정보 · 쿼리 · 조각 없음), 토큰이 `awbh_…` 인지 본다. 아니면 `invalid_url` · `invalid_token`.
   웹은 `location.origin` 으로 만든 주소를 넘긴다 — 서버가 알려 준 공개 주소가 앱에 등록한 주소와 다르면 거절된다.
3. 주소와 토큰은 Android Keystore 의 AES-GCM 키(`awb_health_link`)로 암호화해 `awb_health` 설정에 둔다. 단말의 연결은 하나다
   — 다른 서버에서 연결하면 그쪽은 멈춘다(`connected_elsewhere`).
4. Health Connect 권한을 묻는다 — 데이터 종류 15개를 먼저, 하나라도 받았으면 선택 권한(30일 이전 기록
   `READ_HEALTH_DATA_HISTORY` · 백그라운드 읽기 `READ_HEALTH_DATA_IN_BACKGROUND`)을 따로 묻는다. 고른 뒤 첫 동기화를 시작하고
   상태로 답한다. 권한 화면에서 돌아올 때의 "앱이 보일 때" 동기화는 건너뛴다(첫 동기화가 두 번 돌지 않게).

**읽는 것** — 운동(경로 제외) · 걸음 · 거리 · 활동/총 소모 열량 · 오른 층 · 수면(단계 포함) · 심박(운동의 평균 · 최고에만) ·
안정 시 심박 · HRV(RMSSD) · 체중 · 체지방 · 산소포화도 · 호흡수 · VO2 max. 받은 권한의 종류만 읽고, 쓰지 않는다.

| 수신 항목 | 만드는 법 |
|---|---|
| `workouts[]` | 운동 한 건. `type` 은 `EXERCISE_SESSION_TYPE_*` 상수 이름(리플렉션), 걸음 · 거리 · 활동 열량 · 심박은 **그 운동을 기록한 앱의 기록만** 운동 시간 안에서 집계(`addDataOriginsFilter`). 활동 열량이 없으면 운동 시간보다 길지 않은 총 소모 열량 기록만 겹친 만큼 더한다(하루 전체 기록을 나눠 넣지 않는다) |
| `sleep[]` | 수면 한 건과 단계(`STAGE_TYPE_*` 상수 이름) |
| `metrics[]` 쌓이는 값 | `steps · distance · active_kcal · total_kcal · floors` — 원본 기록을 **현지 날짜 · 출처 앱(`app`)별**로 더한다. 날짜는 기록 자신의 오프셋, 자정을 넘는 기록은 시간 비율로 나눈다. 총 소모 열량은 집계 API 를 쓰지 않는다(기록이 없는 시간을 기초대사량으로 채운다) |
| `metrics[]` 측정값 | `resting_hr · hrv · weight · body_fat · spo2 · respiratory_rate · vo2max` 한 건씩(`at`, 원본 `id`) |

단위: kcal = `Energy.getInCalories()/1000`, kg = `Mass.getInGrams()/1000`, m = `Length.getInMeters()`, % = `Percentage.getValue()`.
시각은 기록의 오프셋을 붙인 ISO, `app` 은 기록의 `DataOrigin` 패키지 이름이다(이름 목록을 코드에 두지 않는다). 한 요청에 운동
2,000 · 수면 2,000 · 측정 20,000건 · 약 2MB 를 넘으면 나눠 보내고, 묶음마다 `{utc_offset_minutes, device:{name}}` 를 싣는다.

**언제** — 처음(또는 다시 연결)에는 30일, 그다음부터는 마지막 성공 이틀 전부터(최근 3일) 다시 읽는다. 앱이 보일 때(15분에 한 번) ·
웹의 `health.sync` · 백그라운드 읽기 권한이 있으면 6시간마다(유연 2시간, 네트워크 필요, `HealthJobService` — 최선 시도).
동기화는 한 번에 하나이고, 도는 중에 온 요청은 그 결과를 같이 받는다. Health Connect 횟수 제한(`ERROR_RATE_LIMIT_EXCEEDED`)이면
15분부터 두 배씩 최대 6시간 쉰다(`retry_at`).

**끊기** — 서버가 401 이면 토큰이 회수된 것이다: 앱이 연결을 지우고 `last_error: revoked` 를 남긴다. 웹의 `health.disconnect`
(연결 설정에서 이 폰이 보내던 연결을 끊을 때 화면이 부른다) ·
그 서버에서 로그아웃 · 앱의 서버 목록에서 서버 삭제도 연결을 지운다(서버 쪽 연결 · 기록은 웹이 지운다). 값과 토큰은 로그에
남기지 않는다(디버그 시드도 건수만).

| 브릿지 | 답 |
|---|---|
| `health.status` | `{available, unavailable_reason('' · android_version · health_connect_missing), connected, connected_elsewhere, device_id, granted[], missing[](READ_* 짧은 이름), background, history, syncing, last_sync_at, last_error, last_result{workouts, sleep, metrics, skipped, requests, from}, retry_at}` — 던지지 않는다 |
| `health.connect {ingest_url, token}` | 권한을 고른 뒤 상태. 실패: `unavailable` · `invalid_url` · `invalid_token` · `storage` |
| `health.sync` | `{workouts, sleep, metrics, skipped, requests, from, last_sync_at}`. 실패: `not_connected` · `unavailable` · `permission_denied` · `rate_limited` · `health_connect` · `network` · `rejected`(4xx) · `server_error` · `revoked` · `internal` |
| `health.disconnect` | 상태(토큰을 지운 뒤) |
| `health.settings` | `{}` — Health Connect 설정(앱 권한 → AWB)을 연다 |
| 알림 `health-status` | `{event, status}` — 연결 · 동기화 시작 · 끝마다 |

웹 쪽 짝은 `androidBridge.ts` 의 `nativeHealthStatus` · `connectNativeHealth` · `syncNativeHealth` · `disconnectNativeHealth` ·
`openNativeHealthSettings` · `onNativeHealthStatus` 다. 웹(앱 밖)과 이 요청들을 모르는 옛 앱에서는 `available:false` 와
`unavailable_reason`(`not_android_app` · `app_update_required`)을 돌려준다.

- **개인정보 안내** — Health Connect 권한 화면의 "privacy policy" 링크는 `ViewPermissionUsageActivity` 별칭
  (`VIEW_PERMISSION_USAGE` + `HEALTH_PERMISSIONS`, `START_VIEW_PERMISSION_USAGE` 로 보호)을 열고, 별칭은 `HealthPrivacyActivity`
  (무엇을 · 어디로 · 언제 · 끄는 법)를 띄운다. Health Connect 지침상 이 안내가 있어야 권한을 요청할 수 있다.
- **설정 화면** — 이 앱만의 권한 화면(`ACTION_MANAGE_HEALTH_PERMISSIONS`)은 `GRANT_RUNTIME_PERMISSIONS` 를 가진 시스템만 열 수
  있다. 그래서 Health Connect 첫 화면(`android.health.connect.action.HEALTH_HOME_SETTINGS`, Jetpack 이 여는 것과 같다)을 연다.
- 단위 테스트: `HealthMappingTest`(날짜 · 오프셋 · 단계 이름 · 단위 · 앱별 하루 합계 · 묶음 나누기) · `HealthLinkTest` · `HealthAccessTest`
  (매니페스트의 권한 · 별칭 · `<queries>`). 웹 쪽은 `apps/client/test/android-bridge.test.mjs`.

### 에뮬레이터에서 확인

Play 스토어가 없는 API 36 Google APIs 에뮬레이터(`awb36`)에서도 사이드로드한 디버그 APK 가 Health Connect 권한을 받는다 —
처음 한 번 "Get started with Health Connect" 안내 뒤 권한 화면(모두 허용 → 허용), 이어서 선택 권한 화면이 뜬다.

- 합성 기록: 디버그 빌드에만 있는 `adb shell am start -n com.parnmanas.awb/.health.DebugHealthActivity --es op seed`
  (쓰기 권한을 한 번 묻는다, 최근 5일의 걸음 · 거리 · 열량 · 층 · 운동 둘 · 수면 두 밤 · 측정값, 68건). `--es op clear` 는 이
  앱이 쓴 기록만 지운다. 출처 앱별 합계는 `applicationId` 만 바꾼 두 번째 디버그 APK(임시 폴더에서 빌드)로
  `--ef scale 2` 를 넣어 같은 시간대에 두 배 값을 만들고 앱마다 따로 더해지는지 본다.
- 서버: `adb reverse tcp:<port> tcp:<port>` 로 `http://localhost:<port>` 에 가짜 서버(화면 한 장, `/api/health` · `/api/auth/*`
  응답, 수신 주소는 토큰을 검사하고 본문을 파일로)를 붙인다. 브릿지는 CDP 로 부른다(`navigation.e2e.mjs` 의 `native()`).
  권한 화면은 사용자가 고를 때까지 답이 오지 않으므로 요청을 보내 두고 답을 나중에 읽는다.
- 백그라운드 작업은 `adb shell cmd jobscheduler run -f com.parnmanas.awb 1096237640` 으로 바로 돌린다(마지막 시도 뒤 15분이
  지나야 읽는다).

## 빌드 · 배포

```
cd apps/android
JAVA_HOME=<jdk 17+> ./gradlew assembleRelease      # local.properties 의 awb.keystore.* 로 서명
JAVA_HOME=<jdk 17+> ./gradlew testDebugUnitTest    # ServerUrls · VoiceRules · Vad · Downloads · Health* 단위 테스트
```

전환·인증 분리·커스텀 URL·수정/삭제·재실행·320dp/태블릿/가로 배치는 debug APK와 Chrome이 설치된 **일회용 에뮬레이터**에서
다음으로 검증한다. 해당 에뮬레이터의 AWB·Chrome 데이터를 초기화하며 실제 서버 대신 loopback fixture 두 개를 사용한다.
웹 페이지 21개가 있는 목록에서 맨 아래와 첫 서버까지 스크롤하고, 손잡이로 바꾼 순서가 앱 재실행 후에도 유지되는지 확인한다.
Chrome에만 테스트 로그인 쿠키를 만들고, 앱이 연 Custom Tab에서 다른 오리진의 인증·state 확인·사이트 복귀가
통과하는지도 검사한다. 실제 Google 계정은 사용하지 않는다. Chrome 첫 실행 안내를 건너뛰는 테스트 플래그는 종료 시 지운다.
테스트 이미지와 결과는 기본 `/tmp/awb-android-navigation-test/`에 남는다.

```
AWB_ANDROID_TEST_SERIAL=emulator-5580 ANDROID_HOME=<sdk> \
  node apps/android/app/src/androidTest/navigation.e2e.mjs  # 저장소 루트에서
```

같은 명령에 `AWB_ANDROID_TEST_ATTACH=1`을 추가하면 사진 선택 전용 검사를 실행한다.
사진이 없는 영어 API 36 일회용 에뮬레이터에 테스트 PNG 두 장을 넣고 취소 후 재선택, 한 장과 두 장의
multipart 전송을 확인한다. 이 검사는 Chrome 설치 없이도 실행할 수 있다.

- `applicationId com.parnmanas.awb` 와 릴리즈 키가 Capacitor 껍데기와 같아 덮어 설치로 올라간다. 자동 배포의 `versionCode`는
  기존 릴리스·미완료 초안의 최댓값 다음 번호다. 소스 값은 최초 하한이며 손으로 올릴 필요가 없다.
- 배포는 GitHub release 의 `awb-android.apk` 자산이다 — 설정 · 자료실의 "Android 앱 받기" 가 `releases/latest` 를 본다
  (`apps/client/src/githubRelease.ts`).
- **서버를 먼저 배포한다.** 앱의 로그인 유지 · 구글 로그인은 서버의 `/api/auth/devices*` · `oauth/app/exchange` 가 있어야 한다.
  Health Connect 는 서버의 `/api/wellness/connections` · `/api/wellness/ingest` 와 그 연결을 만드는 웹 화면이 있어야 쓸 수 있다.

### 하루 한 번 변경 확인 · 자동 게시

`.github/workflows/publish-android.yml`이 **매일 한국 시간 06:17** (`17 21 * * *` UTC)에 `main`을 확인한다.
GitHub 예약 실행은 지연될 수 있다. Actions → **Publish Android APK** → Run workflow로 같은 검사를 수동 실행할 수 있다.

- `scripts/android-release.mjs`가 마지막으로 게시된 APK와 현재 `apps/android/`의 Git 파일 내용·경로·모드를 비교한다.
  Java, Manifest, 리소스, Gradle 설정·의존성·wrapper 변경은 빌드 대상이다. 웹·서버만 변경됐거나 Android 문서·테스트만
  변경됐으면 빌드하지 않는다. 중간 변경이 원래 내용으로 되돌아왔어도 건너뛴다. 웹은 서버 배포로 즉시 반영되기 때문이다.
- 변경이 있으면 웹/네이티브 계약 테스트, Android 단위 테스트와 린트를 통과한 **서명된 release APK**만 게시한다.
  `versionName`은 소스 기본값에 `+versionCode`를 붙인다. 버전을 저장소에 다시 커밋하지 않는다.
- 기존 설치본과 같은 인증서·패키지인지, APK 안의 버전이 계획과 맞는지 검사한다. 키가 없거나 다르면 실패한다.
- GitHub의 [태그별 REST 조회](https://docs.github.com/en/rest/releases/releases#get-a-release-by-tag-name)는 공개 릴리스만 찾는다.
  초안 생성 응답이나 릴리스 목록에서 `android-build-<versionCode>`의 숫자 ID를 얻어 업로드와 공개에 계속 사용한다.
  같은 커밋의 최신 초안은 검증된 파일을 재사용하고 빠진 파일만 올린다. 내용이 다른 파일은 덮어쓰지 않는다.
- 공개 직전에 초안 ID, 태그와 대상 커밋, 소스 지문, 버전, 인증서, 두 파일의 크기·SHA-256을 다시 확인한다.
  이미 더 높은 버전이 공개됐거나 같은 이름의 Git 태그가 다른 커밋을 가리키면 중단한다.
  ID로 공개한 뒤 같은 ID가 정식 릴리스와 `releases/latest` 양쪽에 나타나고 Git 태그가 빌드 커밋을 가리켜야 성공이다.
- 동시 실행은 workflow concurrency로 직렬화한다. 네트워크 오류나 5xx가 발생하면 상태를 다시 확인한다.
  초안 생성 응답이 유실되면 목록에서 찾으며, 업로드와 공개는 초안 상태를 확인한 뒤에만 제한적으로 재시도한다.
  공개가 확인되면 Latest 반영을 기다린다. 403·404는 즉시 실패한다. 게시 성공 뒤에는 같은 입력의 재빌드를 건너뛴다.
  예전 수동 릴리스에는 메타데이터가 없으므로 해당 태그의 Android 파일과 Gradle 버전을 기준으로 시작한다.

GitHub 저장소 설정에 기존 설치본의 키를 등록한다(새 키를 만들면 덮어 설치할 수 없다):

| 종류 | 이름 | 내용 |
| --- | --- | --- |
| Secret | `AWB_ANDROID_KEYSTORE_BASE64` | 기존 keystore의 base64 |
| Secret | `AWB_ANDROID_STORE_PASSWORD` | keystore 암호 |
| Secret | `AWB_ANDROID_KEY_PASSWORD` | `awb` alias의 키 암호 |
| Variable | `AWB_ANDROID_CERT_SHA256` | 기존 배포 APK 서명 인증서의 SHA-256 |

키와 암호는 runner 임시 파일(0600)로만 복원하고 종료 시 삭제한다. 서명·패키지·버전 검증 뒤 게시 작업이 실패하면
Actions가 `awb-android.apk`와 `awb-android-release.json` 두 파일만 14일간 보존한다. `main` 이외의 ref에서는 게시하지 않는다.

### 업로드 완료 후 게시 실패 복구

1. 실패한 실행의 계획에서 커밋 SHA와 버전을 확인한다. `gh api --paginate repos/{owner}/{repo}/releases`에서
   해당 릴리스 ID와 공개 상태를 확인한다. 공개됐다면 같은 ID인지, Latest와 다운로드가 반영됐는지 확인한다.
   더 높은 버전이 공개된 경우 예전 릴리스를 Latest로 지정하지 않는다.
2. 두 파일 모두 있는 초안이면 해당 실행의 artifact를 별도 폴더에 푼다. artifact가 없으면 초안의 각 자산을
   `gh api -H 'Accept: application/octet-stream' repos/{owner}/{repo}/releases/assets/<자산 ID>`로 내려받는다.
   파일이 모자라면 일반 배포 워크플로를 다시 실행한다.
3. 최신 `main`에서 Android build-tools 36.0.0, `ANDROID_HOME`, 저장소 변수의 `AWB_ANDROID_CERT_SHA256`을 준비하고
   아래 명령을 실행한다. 원래 커밋의 지문과 버전을 다시 계산하고 APK 서명과 원격 파일을 대조한다.
   검증에 성공하면 지정한 초안을 **즉시 공개**한다. 새 초안 생성이나 파일 교체는 하지 않는다.

```sh
node scripts/android-release.mjs recover <두-파일이-있는-폴더> <릴리스-ID> <실행-로그의-40자리-커밋-SHA>
```

변경 판정·버전·서명 검증 회귀: `node --test scripts/test/android-release.test.mjs`.

## 에뮬레이터 E2E

에뮬레이터에는 마이크 소리를 넣을 길이 없어서, 디버그 빌드에만 발화 주입 훅이 있다:
`adb shell am broadcast -a com.parnmanas.awb.DEBUG_UTTERANCE -p com.parnmanas.awb [--es file x.wav]`.
서버는 운영과 따로 띄운다(scratch SQLite, 다른 포트). 앱은 `adb reverse tcp:<port> tcp:<port>` 로 `http://localhost:<port>`
에 붙인다 — `10.0.2.2` 는 보안 컨텍스트가 아니라 CSP 가 자원을 https 로 올려 화면이 비어 버린다. 로그는 `adb logcat -s AWB-Voice`.

영상을 재생하는 확인은 에뮬레이터를 `-feature -HardwareDecoder` 로 띄운다 — 호스트 디코더(swiftshader GPU)로 세션 영상을
재생하다 에뮬레이터 프로세스째 죽은 적이 있고, 끈 뒤로는 게스트의 소프트웨어 디코더로 끝까지 재생된다.
