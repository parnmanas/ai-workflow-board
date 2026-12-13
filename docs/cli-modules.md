# CLI 모듈 — LLM CLI 를 플러그인처럼 붙이는 구조

AWB 가 다루는 LLM CLI(Claude Code, Codex, OpenCode, Pi, Antigravity, DeepSeek, Hermes)는
세 앱에 걸쳐 **각각 하나의 선언**으로 존재한다. 소비자 코드는 CLI 이름을 비교하지
않고 그 선언을 조회한다.

| 앱 | 선언 위치 | 조회 API |
|---|---|---|
| agent-manager | `apps/agent-manager/src/lib/clis/<id>/index.ts` (`CliModule`) | `src/lib/clis/index.ts` — `cliModule()`, `findCliModule()`, `cliLogin()`, `cliSessions()`, `cliCredentials()`, `cliEffort()`, `cliDispatch()`, `cliModulesWith()` |
| server | `apps/server/src/common/cli-catalog.ts` (`CLI_CATALOG`, `CliDescriptor`) | `cliDescriptor()` + 파생 상수(`CLI_TYPES`, `EXECUTABLE_RUNTIMES`, `ACP_SESSION_CLIS`, `PROVIDER_FIELDS`, `EffortPresetSchema` …) |
| client | `apps/client/src/cli/catalog.ts` (`STATIC_CLI_CATALOG` + `GET /api/cli-catalog` 로 갱신) | `useCliCatalog()`, `cliLabel()`, `cliSupportsCredential()`, `cliEffortKeys()`, `cliLoginInfo()` … / 표현 전용은 `src/cli/presentation.ts` |

세 선언이 서로 어긋나면 테스트가 깨진다:
- `apps/agent-manager/test/cli-catalog-contract.test.mjs` — 매니저 모듈 ↔ 서버 카탈로그
- `apps/client/test/cli-catalog-contract.test.mjs` — 클라이언트 정적 미러 ↔ 서버 카탈로그
- `apps/agent-manager/test/cli-modules.test.mjs` — 모듈 선언 불변식 + 예전 손표와의 동치

## 왜 이렇게 나눴나

리팩토링 전에는 CLI 하나를 추가하려면 매니저 7~16개, 서버 7개, 클라이언트 14개 파일에
흩어진 `if (cli === 'claude')` 분기와 손으로 미러링한 표를 고쳐야 했다. 빠뜨린 분기는
컴파일 에러 없이 조용히 빠졌고(예: 서버 effort 스키마의 `.strict()` 가 새 CLI 의 preset
을 거부), 어느 표가 어느 표의 미러인지는 주석에만 적혀 있었다.

이제 **관심사별 슬라이스**를 CLI 가 선언하고, 슬라이스가 없으면 "그 기능을 지원하지
않는다"는 뜻이다. 소비자는 그 사실을 조용히 무시하지 않고 예전과 같은 오류 문구로
드러낸다.

## agent-manager: `CliModule`

`apps/agent-manager/src/lib/clis/cli-module.ts` 가 계약이다. 기존 런타임 플러그인
manifest(`RuntimePluginManifest` — id/transport/capabilities/어댑터 팩토리)의 **상위
집합**이라 같은 레지스트리(`runtime/composition/plugin-registry.ts`)에 그대로 등록된다.

| 슬라이스 | 담는 것 | 이걸 읽는 소비자 |
|---|---|---|
| (manifest) `createCliAdapter` / `createOwner` | spawn argv, stdout 파싱, cli-home 준비, `listModels`, `cliUpdate`/`updatePackage`(설치·업데이트), `configDirEnv`/`authEnvKeys`, 권한 등급, trust — **어댑터 클래스** (`cli-adapters/<id>.ts`) | subagent/base-session manager, cli-update, cli-latest, available-models, runtime-health |
| `binary` | 실행 파일 이름, well-known 설치 경로(unix/windows), 빌려 쓰는 CLI(`borrowsFrom`), `delegation.<key>` override, 부팅 버전 프로브 | `cli-resolver.ts`(등록은 `clis/builtin.ts` 가 함), `main.ts` 부팅 프로브 |
| `credentials` | provider 접두어, provider 별 필드/필수 필드/하트비트 kind | `agent-manager-commands.ts`(spawn 시 필수 필드 검사, `credentialKind`), `agent-session-runner.ts` |
| `login` | device-auth 로그인: 격리 홈 spawn 계획, stdout 줄 파서(URL/코드), 수확 파일 → credential 필드 | `cli-login.ts` |
| `sessions` | Agent Session: PATH 감지, ACP 명령, 운영자 홈, 기록 링크 디렉터리, env 보정, backend profile 지원, 기록 스캐너(`store`) | `agent-session-runner.ts`, `agent-session-store.ts`, `runtime/runtime-health.ts`(ACP 런타임 프로브) |
| `effort` | preset 슬라이스 키와 표현 가능한 키(`model`/`effort`/`ultracode`) | `clis/effort.ts` → spawn 사이트, `event-dispatcher.ts` preset 파서 |
| `dispatch` | 게이트 플래그: `ticketDispatch: 'blocked'`(pi), `inlineImages`(claude), `pluginUpdates`(claude), `cliHomePrepFatal`(codex), `runtimeProfile`(claude), `scanStderrForTools`(pi) | event-dispatcher, chat-session-manager, agent-manager-commands, subagent/base-session manager, launch-spec |
| `listProfiles` | 이름 붙은 프로필 열거(hermes) | runtime-health → 하트비트 `runtime_capabilities.<id>.profiles` |

규칙:
- `clis/<id>/index.ts` 는 어댑터 클래스를 **import** 한다(반대는 금지 — 어댑터는 `cli-resolver`, `self-path` 같은 leaf 만 본다).
- `cli-resolver.ts` 와 `agent-session-history.ts` 는 leaf 다. CLI 이름을 모르고, `clis/` 를 import 하지 않는다. 바이너리 표는 `clis/builtin.ts` 가 로드될 때 `registerCliBinarySpec()` 으로 넘긴다.
- 기본값이 필요하면 `constants.ts` 의 `DEFAULT_CLI_ID` 를 쓴다. "이 빌드가 아는 CLI 목록"은 `KNOWN_CLI_IDS`(레지스트리) 하나다.
- `transport: 'acp'` 런타임(hermes)은 CLI 어댑터 spawn 경로 대신 `RuntimeSupervisor` 가 맡는다 — 소비자는 `isAcpRuntime(cli)` 로 판정한다.

`sessions.adjustEnv(env, configDefaults)`는 세션 프로세스를 띄우기 전에 저장된 설정을 받는다.
Codex는 `model`과 `reasoning_effort`를 프로세스 전용 `CODEX_CONFIG`의 `model`과
`model_reasoning_effort`에 넣어 `thread/start`·`thread/resume`부터 적용한다. 재개 뒤에만
`set_config_option`으로 복원하면 기본 모델로 재개했다는 경고와 모델 전환 지시가 이미 생긴다.
기존 `CODEX_CONFIG`의 다른 항목은 보존하며, 여러 세션이 공유하는 credential 홈의
`config.toml`은 모델 복원을 위해 수정하지 않는다. 헤더는 계속 ACP가 보고한 설정을 표시한다.
회귀: `apps/agent-manager/test/agent-session-runner.test.mjs`의 Codex 시작·재개·공유 홈 격리 검사.

## server: `CliDescriptor`

`cli-catalog.ts` 의 한 항목이 CLI 하나다. 여기서 파생되는 것:

- `cli-types.ts` → `CLI_TYPES`, `CliType`, `ALLOWED_CLI_TYPES`
- `runtime-config.ts` → `EXECUTABLE_RUNTIMES`, `COLLABORATION`
- `effort-presets.ts` → `EffortPresetSchema`(effort 를 선언한 CLI 마다 `.strict()` 블록 하나)
- `types/agent-sessions.ts` → `ACP_SESSION_CLIS`; `agent-sessions.service.ts` → `SESSION_CLI_CREDENTIAL_PREFIX`, `BACKEND_PROFILE_CLIS`
- `credential-providers.ts` → `PROVIDER_FIELDS`, `REVEALABLE_OAUTH_FIELDS`(비-CLI provider github/gitlab/openai/custom 는 그 파일의 손표)
- `cli-login-session.service.ts` → `CLI_PROVIDER`, `PROVIDER_SCOPED_CLIS`, `REQUIRED_FIELD`
- `credential-fields.ts` → `MULTILINE_CREDENTIAL_FIELDS`
- `orchestration-member-spec.ts` → `TEAM_SLOT_CLIS`, CLI 변경 시 `runtime_config` 정리 규칙

`GET /api/cli-catalog` 가 로그인한 사용자에게 `{ clis: CliDescriptor[] }` 를 준다.

## client

`src/cli/catalog.ts` 는 서버와 같은 `CliDescriptor` 를 정적 미러로 갖고, 로그인 뒤
`loadCliCatalog()` 가 서버 값으로 바꿔 끼운다(`useSyncExternalStore`). 색·약어·빈
credential 안내문처럼 **표현만** 다루는 값은 `src/cli/presentation.ts` 에 두고 모르는 id
에는 중립 기본값을 준다 — 서버가 새 CLI 를 내려보내면 클라이언트 수정 없이도 picker,
credential 폼, 로그인 화면, effort 편집기가 그 CLI 를 그린다.

## 모델 목록 — 화면마다 다르게 읽지 않는다

호스트 × CLI 의 모델 목록은 **그 호스트에서 지금 새 세션을 열면 어댑터가 내놓을 선택지**다. 매니저가 새 세션과
같은 경로(같은 ACP 어댑터 · CLI 코어 · 로그인/credential · backend profile · CLI 별 env 보정)로 어댑터를 띄워
ACP `session/options` 를 묻고 바로 닫는다(RPC op `session_options`, `agent-session-runner.ts`
`#probeSessionOptions`). 세션도 기록도 만들지 않는다. 서버는 그 답을 `agent_session_cli_settings.known_config_options`
에 출처·시각·지문(`known_config_meta`)과 함께 저장한다(`AgentSessionsService.probeSessionOptions`).

언제 다시 묻는지는 서버의 `HostModelsService`(`modules/agent-manager/host-models.service.ts`)가 정한다.

| 때 | 동작 |
| --- | --- |
| 매니저가 붙음. 하트비트의 어댑터(`acp_adapters`)·CLI(`cli_versions`)·매니저(`plugin_version`) 버전이 바뀜 | 바로 다시 묻는다 |
| CLI 설정에서 credential·backend 를 바꿈 | 다음 조회 때 다시 묻는다 |
| 마지막 답이 6시간(`CATALOG_TTL_MS`)보다 오래됨. 제공자가 계정에 새 모델을 여는 것은 지문을 바꾸지 않는다 | 다음 조회나 5분 점검 때 |
| Refresh 버튼(`POST …/models/refresh` 본문 `{ "force": true }`) | 무조건 다시 묻고, 끝날 때까지 기다려 새 목록을 준다 |
| 실패(시간 초과·어댑터 오류) | 이전 목록을 두고 이유를 `catalogs[cli].error` 로 보인다. 같은 지문으로는 10분 뒤에 다시 |
| 어댑터가 `session/options` 를 모름(`unsupported`) | 그 지문인 동안 그 CLI 만 예전처럼 세션 보고를 쓴다 |

화면 조회(`GET …/models`, CLI 설정)는 기다리지 않고 뒤에서 다시 묻게 한다. 목록이 아직 하나도 없을 때만 CLI
설정 조회가 첫 답을 20초까지 기다린다. 스냅샷의 `catalogs[cli]` 는 출처(`probe`/`session`/`heartbeat`)·시각·
어댑터·마지막 실패·`stale`(다시 묻는 중이거나 물어야 함)을 싣는다. 화면은 `stale` 이면 자동 갱신으로 새 목록을
기다리고, 모델 선택기 아래에 출처와 실패 이유를 한 줄로 보인다.

**살아 있는 세션의 선택지는 그 세션의 것이다.** 세션이 뜰 때의 어댑터·코어·로그인의 목록이라 세션 화면
드롭다운과 그 세션의 MCP 설정 변경만 그것을 쓴다. 호스트 목록(새 세션·CLI 설정·팀 슬롯·Agent 다이얼로그·
Runtime Hosts·MCP `open_session`)은 바꾸지 않는다 — 서버(`noteObservedModels`·`persistKnownOptions`)도
클라이언트(예전 `noteHostSessionModels`)도 그 통로를 닫았다. `session_options` 를 모르는 구버전 매니저
(`manager_capabilities` 에 없음)만 예전처럼 세션 보고를 쓴다.

하트비트의 `available_models`(어댑터 `listModels()` 열거, 부팅·15분마다·`refresh_available_models` 커맨드 때)는
세션을 열 수 없는 CLI 와 구버전 매니저를 위한 마지막 출처다. 세션을 여는 CLI 는 probe 답이 있으면 쓰지 않는다.
같은 열거가 어댑터 `listModelEfforts()` 로 모델별 effort 단계를 `available_model_efforts` 에 싣는다(지금은 opencode —
`opencode models --verbose` 의 `variants`). claude · codex 의 단계는 probe 답의 모델 선택지마다 온다. effort 의 출처 전체는
`docs/agent-sessions.md` → "Effort 선택지".

claude 는 두 출처가 **같은 바이너리**를 본다: 하트비트 스캔도, 세션(ACP 어댑터)도 장비의 `claude` 다 —
어댑터가 SDK 와 함께 번들한 claude 가 아니라(`clis/claude/session-executable.ts`, 장비의 것이 번들보다
오래됐을 때만 번들). 예전에는 세션이 번들 CLI 를 띄워서 어댑터 버전에 따라 호스트마다 세션 모델 목록이
달랐다(2026-11-10, Fable 5.2 vs 5.1). 상세: `docs/agent-sessions.md` → 매니저 `agent-session-runner.ts` 항목.

codex 도 같다: 장비에 설치된 codex 가 codex-acp 번들 코어(`@openai/codex`)보다 새 버전이면 세션과 probe 가
그것을 쓴다(`clis/codex/core-path.ts` → `CODEX_PATH`). OpenAI 는 새 모델을 클라이언트 버전으로 연다 — 같은
계정·같은 홈에서 0.177.1 은 `gpt-6.3-astra` 를 받았고 번들 0.176.1 은 받지 못했다(2026-12-12). codex-acp 는
0.x 캐럿(`^0.176.0` = `<0.177.0`)으로 코어를 묶어 최신 어댑터도 코어가 한 단계 뒤처질 수 있다.

클라이언트는 `src/cli/hostModels.ts` 의 `useHostModels(managerAgentId, cli)` 하나를 쓴다 —
Agent 템플릿/RuntimeSpec 선택기, 팀 슬롯 편집기, 세션 CLI 설정, 새 세션 모달, Runtime Hosts 화면 전부.
훅은 열릴 때 스냅샷을 다시 읽고(30초보다 오래됐으면), 목록이 비었거나(host×cli 당 한 번) 서버가 `stale` 이라
하거나 재열거 시각이 10분보다 오래됐으면 조용히 갱신한다(force 없음). 각 화면의 Refresh 버튼은 `refresh()`
(force)다. 모델을 보여주는 새 화면을 만들 때 `available_models` 를 직접 읽거나 `refresh_available_models` 를
직접 보내지 말 것. 살아 있는 세션의 선택지를 이 스토어에 넣지 말 것.

### 실행 설정 UI 공통 모듈

Business 업무·메일 자동화, 티켓, 채팅, Action/QA/예약, 팀 슬롯, Agent 템플릿, 세션은
`components/runtime/`의 필드를 조합한다. 페이지마다 Host·CLI·모델·인증·작업 폴더 선택기를 다시 만들지 않는다.

- `RuntimeSelectionFields`: 템플릿 불러오기와 직접 편집, Host·CLI·모델·Effort·실행 권한/전략.
- `RuntimeModelSelect` + `hostModels.modelChoices`: 모든 화면에서 같은 모델 ID·이름·순서와 ACP `default`를 표시한다.
  저장된 값이 보고 목록에 없으면 표시를 달아 보존한다. 목록을 모르면 생성/편집은 직접 입력하고,
  실행 중인 ACP 세션은 보고된 선택지만 전송한다. 세션 헤더·새 세션·CLI 기본 설정은 `RuntimeOptionControl`로 추가 옵션도 렌더한다.
- `WorkingDirectoryField`: 동일한 절대경로 입력·검사·`DirectoryPicker` 탐색. 호스트가 바뀌면 열린 탐색기를 닫는다.
  Business도 이 필드를 사용한다. 팀/템플릿은 폴더를 저장하지 않고 실행 시 프로젝트/업무에서 정한다.
- `RuntimeConnectionFields`: CLI별 인증 정보와 backend 선택, 사용할 수 없는 저장값과 로딩 오류 표시.
  이미 조회한 목록이 없으면 같은 Host CLI settings API로 읽는다. 인증 secret은 폼으로 가져오지 않는다.
- `RuntimeSpecEditor`: 위 필드와 업무의 작업 폴더·표시명·역할을 묶는 실행 선언 폼.
  Host 후보는 `useRuntimeHosts`에서 받으며, 서버가 보고한 CLI 목록과 채팅 폴더 메타데이터를 보존한다.

회귀: `runtime-fields.test.mjs`는 Business·팀·템플릿·직접 설정·새 세션·CLI 기본값·라이브 선택지의
모델 목록을 실렌더로 비교하고, 추가 옵션 보존·호스트 전환·폴더 탐색·인증 필터를 확인한다.
`business-header.e2e.mjs`는 모바일·태블릿·가로 화면에서 업무 실행 폼의 폴더 탐색과 실행을 검증한다.

### 목록은 어디서 합쳐지는가 (2026-09-27, 2026-12-12 개정)

"한 경로"는 **서버 안에서도** 지켜야 한다. `HostModelsService.modelsFor()` /
`modelsByCli()` 가 유일한 답이고, 그 값은 아래 출처 중 **처음으로 비어 있지 않은 하나**다
(합치지 않는다, 2026-10-02):

1. 구버전 매니저·`unsupported` CLI 에서만: 지금 살아 있는 세션의 ACP 보고(`noteObservedModels()`, TTL 24시간).
2. 저장된 새 세션 선택지 — `known_config_options`. `session_options` probe 의 답이다(구버전 경로에서는 세션
   보고). 계정마다 행이 있으면 **목록이 가장 최근에 만들어진 행**(`known_config_meta.at`)을 쓴다. 서버 재시작
   뒤에도 유효하며, `onModuleInit` + 스냅샷 조회(60초 간격) + probe 직후에 읽는다.
3. 하트비트 `available_models[cli]`.

이름(`labels`, id → 표시 이름)도 같은 출처에서 함께 내려가 팀 슬롯·Agent 템플릿/RuntimeSpec 선택기가 세션과
같은 이름(`sonnet` → `Sonnet 5.5`)으로 그린다.

합치지 않는 이유: 하트비트 열거는 CLI 바이너리 문자열 스캔이라(claude: alias + 바이너리에서
찾은 `claude-sonnet-5-5` 같은 id) 어댑터 보고(CLI 자신의 모델 선택지)와 **원래 다른 목록**이다.
예전엔 합집합이었는데(ACP 먼저, 하트비트 나머지 뒤), 그래서 새 세션 모달·팀 슬롯에는
`claude-sonnet-5-5` 가 있고 세션 안 드롭다운에는 없었다(운영 보고 2026-10-02, ragnar).
세션 안은 어댑터가 아는 값만 받으므로(모르는 id 는 거절) 그쪽을 넓힐 수는 없고, 그래서 모든
화면이 어댑터 목록 하나로 좁혀진다. 어댑터 값(`sonnet`·`opus`·`claude-fable-5-1`)은 CLI
`--model` 도 받으므로 팀 슬롯·RuntimeSpec 에서도 유효하다. 어댑터나 CLI 를 올리면 하트비트 지문이 바뀌어
서버가 바로 다시 묻는다(세션을 열 필요가 없다).

2번이 없으면 "이 서버 프로세스에서 세션을 한 번 열었는가"에 따라 목록이 갈린다 — 실측
(2026-09-27 운영 DB): Ralf 의 opencode 는 ACP 가 108개(`opencode-go/*`)를 보고해 세션
화면에는 그게 나왔지만, `opencode models` 열거는 짧은 `opencode/*` 목록이라 팀 슬롯
(mission)은 그것만 봤다. 라이브 관측만 합치는 수정으로는 이 경우가 남는다.

전에는 두 곳이 자기만의 합집합을 만들었다:

- 세션 화면: 하트비트를 직접 읽고 ACP 목록과 합쳤지만, 그 ACP 지식이 화면 밖으로 나가지
  않아 Agent 템플릿/RuntimeSpec 선택기·팀 슬롯은 더 가난한 목록을 봤다.
- 오케스트레이션 로스터: 하트비트 + **기존 agent 행에 핀된 `model`** 을 합쳐 알파벳순으로
  재정렬했다. 그래서 같은 호스트의 opencode 목록이 mission 과 다른 화면에서 내용도 순서도
  달랐다(운영 보고). 저장된 값이 목록에 없을 때의 대비는 화면이 이미 한다 — 팀 슬롯이
  저장된 model 을 "(not listed by this host)" 로 덧붙이고, 목록이 비면 자유 입력으로
  떨어진다. 그 대비를 **목록 자체를 갈라놓는 것**으로 대신하지 말 것.

### 왜 몇 달 동안 고쳐지지 않았나 (2026-12-12)

새 모델(Fable 5.1·5.2, `gpt-6.3-astra` …)이 나올 때마다 "모델이 안 보인다"가 되풀이됐다. 원인이 여러 겹이라
한 겹을 고치면 다른 겹이 같은 증상을 냈다.

1. **Refresh 가 보이는 목록을 바꾸지 않았다.** Refresh 와 15분 재열거는 하트비트 목록만 갱신했는데, 세션을 한
   번이라도 연 host×cli 는 세션이 남긴 목록이 이겼다. 새로고침 시각만 움직여 화면은 최신처럼 보였다.
2. **오래 사는 세션이 옛 목록을 계속 다시 써 넣었다.** 세션의 목록은 그 세션이 뜰 때의 어댑터·코어·로그인의
   것인데, 서버는 그것을 24시간 관측으로 올리고 계정 행에 영속했으며, 클라이언트는 세션 화면이 열릴 때마다 그
   목록을 호스트 스토어에 밀어 넣고 그동안 도착한 서버 응답까지 버렸다.
3. **하트비트 열거는 세션과 다른 방법이었다.** claude 는 바이너리 문자열 스캔, codex 는 오래된 캐시 파일이라
   id 형식도 내용도 세션 목록과 달랐다.
4. **실행 파일이 뒤처졌다.** 번들 어댑터는 캐럿 범위(`^0.90.0`, `^1.12.0`)에 묶여 최신 버전에 닿지 못했고,
   codex-acp 의 번들 코어는 설치된 codex 보다 뒤처져 버전으로 열리는 새 모델을 받지 못했다.

지금 규칙은 하나다: **호스트 목록 = 새 세션 경로로 물은 답.** 그 밖의 어떤 경로도 호스트 목록을 쓰지 않는다.
목록이 이상하면 모델 선택기 아래의 출처 줄(어댑터·확인 시각·실패 이유)과 Runtime Hosts 의 어댑터 버전을 먼저 본다.

회귀: `apps/server/test/host-models-session-options.test.mjs`(probe 가 목록을 만들고, 세션 보고가 덮지 못하고,
지문 변경·Refresh 가 다시 묻고, 실패·미지원·구버전 매니저를 처리하는지), `apps/agent-manager/test/agent-session-options.test.mjs`
(같은 경로로 묻고 세션을 만들지 않으며 어댑터를 닫는지), `apps/agent-manager/test/codex-acp-core-path.test.mjs`·
`codex-model-list.test.mjs`(설치된 codex 코어·하트비트 열거), `apps/server/test/host-models-single-source.test.mjs`
(스냅샷·로스터·세션 fallback 세 경로의 결과가 글자 그대로 같은지), `apps/client/test/host-models-store.test.mjs`·
`cli-settings-defaults.test.mjs`(스토어가 서버 답만 보이고, Refresh 는 force·자동 갱신은 `stale` 일 때만인지),
`apps/client/test/mission-slot-model-list.test.mjs`(팀 슬롯 dropdown 이 로스터 스냅샷을 그리지 않는지).

## 새 CLI 추가

절차는 [runbooks/cli-module-wiring.md](runbooks/cli-module-wiring.md).
