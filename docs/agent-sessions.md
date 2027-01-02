# Agent Sessions (CLI 직접 세션)

Runtime Host 장비에 있는 CLI(Claude Code / Codex / OpenCode / Hermes)의 세션을 AWB 화면에서 직접 모는 표면이다.
세션의 단위는 **(Runtime Host, CLI, CLI 네이티브 세션 id)** 이고, **AWB 는 세션 내용을 저장하지 않는다.**
Claude Code 는 `~/.claude/projects/<cwd>/<id>.jsonl`, Codex 는 `~/.codex/sessions/…/rollout-*.jsonl`, opencode 는
`~/.local/share/opencode/opencode.db`(SQLite) 에
전문을 이미 갖고 있으므로, 서버는 매니저에게 reverse RPC 로 "이 장비의 이 CLI 에 어떤 세션이 있는가 /
이 세션의 기록은 무엇인가" 를 묻고, 살아 있는 턴의 스트림만 브라우저로 중계한다. 그 장비에서 터미널로
쓰던 기존 세션도 그대로 목록에 뜨고 이어서 쓸 수 있다.

기존 Chat(ChatRoom) 과는 별개의 기능이며, 기본 작업 랜딩이 `/sessions` 다. 작업 화면에는
소유 계정 전환기가 없다. Account는 세션의 소유권·접근 권한·credential·기본 실행 정책을
정하는 관리 경계다([ownership.md](ownership.md)).

세션에서 받은 작업은 규모와 관계없이 그 세션에서 바로 수행하는 것이 기본이다. **티켓 생성은
사용자가 명시적으로 요청한 경우에만** 한다(하위·후속 티켓 포함). 구현·수정·조사·계획·운영 요청이나
도구 부족을 티켓 생성 요청으로 해석하지 않고, 발견한 추가 작업과 막힌 이유는 답변으로 알린다.
매니저는 이 지침을 매 일반 prompt에 전달한다. Git 저장소가 없는 폴더와 기존 네이티브 세션도
동일하며, 어댑터로 전달하는 슬래시 명령에는 이 지침을 덧붙이지 않는다. 기존 티켓 작업을 요청받으면 해당 티켓을 사용한다.

## 호스트의 오래된 세션 정리

계정 소유자가 **HOSTS → 세션 정리**에서 계정 기본값을 정한다. 호스트를 선택한 뒤
**계정 기본값 사용**을 해제하면 그 호스트만 다르게 설정할 수 있다. 기본은 매일 한 번,
마지막 사용 후 10일이 지난 세션을 휴지통에 7일 보관한다. 자동 정리를 끄면 휴지통의
영구 삭제도 멈춘다. 수동 실행은 가능하다. 사용 기간은 1~365일, 휴지통은 0~365일이다.
0일은 즉시 영구 삭제하되 첫 실행은 7일 동안 복구할 수 있다. 휴지통에 들어갈 때 만료
시각이 정해진다. 이미 옮긴 항목은 설정을 바꿔도 만료 시각을 유지한다.

- **정리 미리보기**로 대상과 용량을 확인한 뒤 **지금 정리**를 누른다. 화면에서 확인한
  목록에 없던 세션은 옮기지 않는다. **최근 실행**에서 개수, 크기와 건너뛴 이유를 본다.
  크기는 파일 길이와 SQLite 메시지 본문 등의 논리 크기다. 휴지통 이동으로 디스크 여유 공간이
  늘어나지는 않는다. SQLite에서 영구 삭제한 페이지도 파일 내부에서 재사용된다.
- **휴지통 → 복원**은 원래 위치가 비어 있는지 확인하고 마지막 사용 시각을 갱신한다.
  세션의 헤더 메뉴에서 **보관(고정)**을 켜면 계속 보존한다.
- 서버는 계정 소유자와 호스트를 확인하고 등록된 오퍼레이터, 승인·질문 대기, 미결 제안과
  위임, 고정, 진행 중인 티켓·미션·보고서·비즈니스 작업의 연결을 보호한다. 매니저는 열고
  있거나 실행 중인 프로세스와 파일 변경을 재확인한다. 식별이 불명확하거나 공유 중인
  항목은 건너뛴다. 생성 시각은 사용하지 않는다. 매니저 인덱스와 CLI의 마지막 활동 중
  더 최근 값을 쓰며 파일 기반 CLI의 활동 시각은 파일 수정 시각이다.

| CLI | 정리 범위 |
| --- | --- |
| Claude Code | `CLAUDE_CONFIG_DIR` 또는 `~/.claude` 아래 `projects/<project>/<uuid>.jsonl` |
| Codex | `CODEX_HOME` 또는 `~/.codex` 아래 `sessions/**/rollout-*-<uuid>.jsonl`. 독립 세션으로 확인되지 않는 하위 기록은 제외 |
| OpenCode | `$XDG_DATA_HOME/opencode/opencode.db` (기본 `~/.local/share/opencode/opencode.db`)의 공유되지 않은 최상위 세션. 연결된 자식과 미처리 입력이 있으면 제외 |
| Hermes | `HERMES_HOME/state.db` (기본 `~/.hermes`, Windows는 `%LOCALAPPDATA%/hermes`)에서 매니저에 등록된 ACP 세션만 처리. 프로필, 기본 메모리, 하위 에이전트는 제외 |

매니저 홈은 `AWB_AGENT_MANAGER_HOME`, Windows의 `%APPDATA%/awb-agent-manager`, 그 외
`$XDG_CONFIG_HOME/awb-agent-manager` 또는 `~/.config/awb-agent-manager` 순으로 정한다.
`session-homes/<cli>/<credential_id>`는 같은 인증을 쓰는 세션들의 공유 홈이다.
`projects`, `sessions` 등은 운영자 홈으로 향하는 링크나 junction일 수 있다. 정리기는
홈이나 프로젝트 폴더를 통째로 옮기지 않는다. 설정·인증·메모리·스킬·저장소·worktree와
`session-workspaces`를 보존한다. 이벤트는 서버로 중계하며 별도의 세션별 이벤트 로그를
삭제하지 않는다. 공유 로그와 첨부 원본도 유지한다.

`session-trash`에 계정·호스트별 복구 명세와 `agent-sessions.json`의 해당 행, 본문 파일,
`session-images/<cli>/<id>`의 이미지 캐시만 보관한다. 다른 볼륨이거나 하드 링크를 지원하지
않아 안전하게 이동할 수 없는 파일은 원본을 유지한다. SQLite는 공유 DB를 이동하지 않고
세션에 보관 표시를 한다. 만료 때 보관 표시와 마지막 활동을 다시 검사하고 해당 세션 행과
연관 기록만 트랜잭션으로 지운다. 지원하지 않는 DB 형식은 건너뛴다.

서버는 매니저가 `session_cleanup` 기능을 하트비트로 알리면 시작 직후와 이후 하루 간격으로
같은 이름의 reverse RPC를 보낸다. 매니저는 최근 실행을 디스크에 기록해 재접속 중 중복
실행을 막는다. 서버와 연결되지 않거나 보호 목록을 얻지 못하면 실행하지 않는다. 처음에는
읽기 전용 검사를 먼저 마쳐야 하며 요약은 `list_session_hosts`의 `first_cleanup_preview`로 확인한다.

소유자용 MCP 도구는 `get_session_cleanup`, `set_session_cleanup`, `preview_session_cleanup`,
`run_session_cleanup`, `list_session_trash`, `restore_session`이다. 설정 도구에서 `manager_id`를
생략하면 계정 기본값을 다룬다. 호스트에 `policy: null`을 보내면 기본값으로 돌아간다.
나머지는 `manager_id`, 복원은 휴지통의 `trash_id`도 받는다. HTTP 화면은 같은 서비스의
`POST /api/agent-sessions/cleanup`을 사용한다.

## MCP에서 세션 열기

`open_session`은 화면과 같은 네이티브 세션 생성·재연결 경로를 사용한다. 새 세션에는 `cli`와
Host의 작업 폴더 `cwd`를 지정한다. 기존 세션은 `cwd` 대신 네이티브 `session_id`로 이어 연다.
`manager_id`를 생략하면 호출자의 Host를 사용하며, 같은 Account의 다른 Host UUID를 지정할 수도 있다.
`title`은 새 세션의 선택적 제목이다.

```json
{ "cli": "codex", "cwd": "/mnt/data/repositories/ai-workflow-board", "credential": "Codex.Auth.Parn", "title": "작업 세션" }
```

반환값은 `manager_id`, `cli`, `session_id`, `status`, `cwd`, `title`과 화면 경로 `path`다.
네이티브 세션 호출자는 이 주소로 `send_session_message`를 보내 작업을 전달할 수 있다.
operator의 작업 전달은 기존 `propose_session_prompt` 승인 절차를 따른다.

DB에 등록된 full-scope Host MCP 키와 Account 소유자의 `agent_sessions.use` 권한이 필요하다.
read-only·runtime·환경 키는 세션을 열 수 없다. 호출 때마다 Host의 현재 소유 Account와
소유자 상태·권한을 확인하며, 다른 Account의 세션이나 다른 사용자가 운전 중인 세션은 거절한다.
`credential`을 생략하면 새 세션은 저장된 CLI 설정을, 재연결은 기존 실행 설정을 사용한다.
지정하면 **그 세션에만** 선택한 로그인을 고정한다. 계정과 호스트의 기본 로그인은 유지된다.
세션을 열 때 프롬프트 전송, 권한 모드 변경, 잠긴 CLI의 강제 인수는 지원하지 않는다.
`model`·`effort`를 주면 연 뒤 그 세션에만 적용한다(아래 `update_session_settings`와 같다). 값이 거절돼도
열린 세션의 주소는 돌려주고 `settings_error`에 이유를 싣는다. 적용하면 `settings`에 고른 값을 싣는다.
full·compact 도구 프로필에 모두 포함되며, NestJS 통합 MCP 서버에서 제공한다.

## MCP에서 세션 로그인 바꾸기

`open_session`과 `update_session_settings`의 `credential`에는 호환되는 인증의 ID나 정확한 이름을 쓴다.
`get_session_info`의 `credential_candidates`에는 소유 계정과 global 범위에서 이 CLI와 호환되는
후보의 ID·이름·provider·범위만 나온다. 현재 선택은 `awb.credential`에서 확인한다.
이름이 겹치면 ID를 사용한다. API 키나 토큰을 인자로 보내지 않는다.

```json
{ "cli": "codex", "session_id": "…", "credential": "Codex.Auth.Parn", "effort": "high" }
```

기존 세션은 화면과 같이 실행 설정의 변경 여부와 backend 호환성을 확인한다. 실행 중인 턴이나
승인·답 대기가 끝나면 바꿀 수 있다. 로그인 변경으로 매니저가 프로세스를 다시 열며, 함께 지정한
모델과 effort는 새 로그인으로 연 뒤 확인한다. 로그인 변경 후 모델이나 effort를 거절하면
`applied`에 로그인 변경을, `settings_error`에 거절 사유를 담는다. 재개에 실패하면 오류를 반환한다.
등록된 operator는 사용자가 시작한 턴에만 로그인을 지정할 수 있다. 권한을 묻지 않는 모드에서도
작업 보고나 연결 앱의 메시지가 시작한 턴은 `not_user_turn`으로 거절한다.

## MCP에서 세션의 모델·effort 바꾸기

`update_session_settings`는 세션 화면의 모델·effort 선택과 같은 경로(`setConfigOption` → 매니저의
`session/set_config_option`)로 **그 세션에만** 모델과 추론 강도를 바꾼다.

```json
{ "cli": "claude", "session_id": "…", "manager_id": "…", "model": "Fable 5.2", "effort": "max" }
```

- 값은 세션이 알려 준 선택지(category `model`·`thought_level`)에서 고른다. value 그대로, 대소문자를 무시한 value,
  표시 이름(공백·`-`·`_` 무시) 순으로 맞추고, 맞는 것이 없으면 고를 수 있는 값 목록을 오류로 돌려준다.
  세션이 살아 있지 않으면 그 Host×CLI 에 캐시된 선택지로 고르고, 화면처럼 세션을 띄워 적용한다.
- 모델을 먼저 바꾼다(모델마다 effort 선택지가 다르다). effort 는 **그 세션이 쓸 모델**의 단계로 확인한다: 같은 호출이 바꾸는
  모델 → 살아 있는 세션이면 그 세션의 선택지 → 아니면 세션에 고정된 모델(없으면 새 세션 기본 모델). 단계는 effort 피커와 같은
  출처(`HostModelsService.effortsFor`, 아래 "Effort 선택지")다. 모든 값을 먼저 확인하고 적용한다 — effort 가 거절되면 모델도
  바꾸지 않는다. 반환값의 `applied`가 실제로 고른 value·표시 이름이다.
- 화면에서 고른 값은 그 Host×CLI 의 새 세션 기본값으로도 기억되지만, 에이전트가 바꾼 값은 그 세션의 실행
  snapshot에만 남는다 — 사람이 저장한 기본값을 에이전트가 바꾸지 않는다.
- 권한 모드(category `mode`)와 프롬프트는 이 도구로 바꿀 수 없다. `open_session`과 같이 full-scope
  Host 키와 소유자 권한을 확인한다. 다른 계정의 호스트나 다른 사용자가 운전 중인 세션은 거절한다.
- operator도 모델·effort만 바꿀 때는 사용자 턴 확인 없이 쓸 수 있다.

## MCP에서 세션 찾기

`open_session`·`send_session_message`에 넘길 주소(`manager_id`·`cli`·`session_id`)를 사람이 알려 주지 않아도
에이전트가 직접 찾도록 네 도구가 있다(`SessionDirectoryService`, 도구는 `session-message-tools.ts`). 모두 읽기다. 같은 곳의
`set_host_tags` 만 호스트의 [태그](tags.md)를 바꾼다.

| 도구 | 답 |
|---|---|
| `list_session_hosts` | 이 Account 의 Runtime Host — `manager_id`·이름·`tags`·`online`·세션 CLI·`last_seen_at`·등록된 project 폴더, 호출자 Host 는 `is_you` |
| `list_session_folders` | Host 별 작업 폴더 — 경로·project·세션 수·실행 중 수·CLI·`last_used_at`. 세션 없는 project 폴더도 싣는다 |
| `list_sessions` | 세션 목록(최근 사용 순) — 주소·제목·`cwd`·`created_at`·`last_used_at`·`status`·`model`·`effort`·`mode`·`context_tokens`·`opened_in_awb` |
| `get_session_info` | 세션 하나 — 위 항목 + 설정별 출처, 기록 원문(CLI 버전·git branch·sandbox), AWB 상태(처음 연 시각·credential 이름·실행 snapshot) |

- `list_sessions` 필터: `manager_id`·`cli`·`cwd`(그 폴더와 **하위 폴더** — 작업 트리 `.awb/wt/…` 도 포함, Windows 경로는
  대소문자·구분자 무시)·`query`(제목·id·cwd)·`active_within_hours`·`running_only`·`opened_in_awb`·`limit`(기본 30, 최대 200).
  다음 페이지는 같은 필터에 `cursor: next_cursor`를 붙인다. 마지막 페이지의 `next_cursor`는 `null`이다.
  `opened_in_awb: true`는 이 계정의 실행 기록을 사용해 호스트의 최근 목록에서 밀린 세션도 조회한다.
  `manager_id` 를 생략하면 연결된 모든 Host 에 묻고, 답하지 못한 Host×CLI 는 `unreachable` 로 따로 싣는다 — 한 곳의 실패가
  나머지를 가리지 않는다.
- `get_session_info` 는 `session_id` 만으로도 찾는다: AWB 실행 snapshot → 서버가 아는 라이브 세션 → 연결된 Host 의 목록 순.
  같은 id 가 둘 이상이면 409 `session_ambiguous` 로 후보를 알려 주고 `manager_id`·`cli` 를 받는다.
  Host 가 꺼져 있으면 AWB 가 저장한 것(실행 snapshot)만 `notes` 와 함께 돌려준다.
- `status` 는 프로세스 상태(`starting`·`ready`·`busy`·`awaiting_*`)이거나, 프로세스가 없으면 `idle`/`not_running` 이다.
  Claude에서는 매니저가 띄운 CLI 프로세스의 등록 파일로 네이티브 세션 ID를 확인한다. 그 프로세스가 다른 기록으로 전환하면 현재 턴이 끝난 뒤 원래 ID를 다시 열고 대기 중인 입력을 전달한다.
- **모델·effort·모드의 출처**(칸마다 앞에서부터): 지금 돌고 있는 어댑터의 선택(`live`) → CLI 기록의 마지막 턴(`record`) →
  돌지 않는 세션의 마지막 라이브 상태 → AWB 가 다시 열 때 거는 실행 snapshot(`awb_launch`). `list_sessions` 는 기본으로
  `live`·`awb_launch` 만 보고, `details: true` 면 앞의 20개까지 기록도 읽는다.
- 기록 읽기는 새 RPC op `info` 다 — 트랜스크립트를 만들지 않고 기록의 머리(제목·생성 시각)와 끝에서부터 1MiB 조각씩
  (필요한 칸을 찾으면 멈추고, 최대 32MiB) 읽는다. Claude 는 assistant 레코드의 `message.model`(합성 답이면 `requestedModel`)·
  `effort`, 사람이 쓴 프롬프트의 `permissionMode`, Codex 는 마지막 `turn_context` 의 `model`·`effort`·`approval_policy`·
  `sandbox_policy` 와 `session_meta` 의 CLI 버전·branch 를 읽는다. 다른 CLI 는 아직 기록 설정이 없다(`record: null`).
  `info` 를 모르는 구버전 매니저면 `notes` 에 `manager_outdated` 를 싣고 목록에서 본 요약으로 답한다.
- **`context_tokens`** 는 그 세션의 모델 컨텍스트가 지금 담고 있는 토큰 수다 — **가장 최근 모델 호출 하나의 입력 쪽**
  (캐시 포함)이고, 턴이나 세션의 합계가 아니다. 일을 맡기기 전에 컨텍스트가 작은 세션을 고를 때 본다. `list_sessions` 는
  `details` 없이도 싣고 `get_session_info` 도 싣는다. 모르면 칸이 없다(0 으로 채우지 않는다) — 답이 아직 없는 세션,
  기록 저장소가 없는 CLI(hermes), usage 를 남기지 않는 provider, 이 칸을 모르는 구버전 매니저.
  매니저가 CLI 기록에서 읽어 `list`·`info` RPC 의 세션 요약에 싣는다(실행 중인 세션도 기록에서 읽는다).

  | CLI | 읽는 곳 |
  |---|---|
  | Claude | `<id>.jsonl` 의 마지막 main-chain assistant 레코드 `message.usage` 의 `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`. 서브에이전트(sidechain)와 usage 가 0 인 합성 답은 건너뛴다 |
  | Codex | rollout 의 마지막 `token_count` 의 `last_token_usage.input_tokens`(캐시 포함), `token_usage_record` 만 있으면 그 `usage.input_tokens`. 세션 누적(`total_token_usage`)·턴 합계(`turn_token_usage`)는 쓰지 않는다 — 전사의 usage 줄(`ctx`)도 같은 값이다 |
  | OpenCode | 마지막 assistant 메시지(`message.data`)의 `tokens.input + tokens.cache.read + tokens.cache.write` |

  압축 직후에는 압축 **전** 크기를 내지 않는다: Claude 는 `compact_boundary` 의 `compactMetadata.postTokens`, Codex 는 압축 뒤에
  남는 `input_tokens: 0`·`total_tokens: <추정치>` 인 `token_count` 를 쓴다(둘 다 CLI 의 추정치라 다음 호출의 실제 입력과
  다르다). 추정치가 없거나 OpenCode 의 압축 요약 호출(`summary: true`)이 마지막이면 다음 답이 올 때까지 칸이 없다.
  Claude·Codex 는 파일 끝에서부터 줄 단위로 거꾸로 훑어 처음 만나는 값에서 멈춘다 — 목록은 세션마다 꼬리 1MiB, `info` 는
  32MiB 까지 읽고, 답은 경로·크기·mtime 으로 기억해 파일이 그대로면 다시 읽지 않는다. 마지막 호출 뒤로 큰 줄만 1MiB 넘게
  이어지는 세션은 목록에는 칸이 없고 `get_session_info` 가 찾는다. OpenCode 는 목록 질의에 부질의를 더해 한 번에 읽는다.
- `send_session_message` 는 이 목록에 나오는 세션이면 받는다 — AWB 에서 연 적 없는(터미널에서만 쓰던) 세션도 된다. 주소는
  `locate()`(위의 id 찾기와 같은 순서)로 찾고, 주소만 받은 모르는 세션은 `info` 로 그 Host 에 있는지 먼저 확인한다(없는 id 로
  실행 설정을 고정하지 않게). 받는 세션이 돌고 있지 않으면 화면의 Connect 와 같은 `openSession` 으로 **먼저 연다** —
  잠금·폴더 없음 같은 열기 실패는 매니저가 말한 코드·사유 그대로 보낸 쪽에 돌려주고 메시지는 보내지 않는다. 열기는
  30초(`SESSION_MESSAGE_OPEN_WAIT_MS`, Codex MCP 도구 기본 제한 60초 안)만 기다리고, 넘으면 `open_timeout` 으로 알린다 —
  여는 일은 계속되므로 다시 보내면 곧 닿는다. 열었으면 답에 `opened: true` 가 실린다.
- 경계는 `open_session` 과 같다(`session-caller.ts` `resolveSessionCaller`): DB 의 full-scope Host 키(runtime 키 제외),
  Host 의 **현재** 소유 Account, 소유자의 `agent_sessions.use`. 그 Account 의 Host 만 보이고, 다른 Account 가 연 세션은
  목록에서도 상세에서도 보이지 않는다. 조회는 driver 를 잡지 않으므로 사람이 보고 있는 세션을 빼앗지 않는다.
- full·compact 도구 프로필에 모두 포함된다.

같은 경계로 `check_host_projects` 가 Host 들의 프로젝트 저장소에 남은 git 상태를 읽는다 — [Project check](project-check.md).

## 세션 헤더

- 헤더에는 늘 같은 것만 보인다: 제목(호스트 · CLI) · 상태 · **Mode · Model · Effort** 셀렉트 ·
  Connect/Stop · **☰ 메뉴**. 셀렉트는 ACP category(`mode` / `model` / `thought_level`)로 고르고
  폭이 고정이라, 제목·폴더·옵션 이름 길이와 상관없이 헤더 모양이 같다.
- **☰ 메뉴**에 나머지를 둔다 — 정보(Host · CLI · 작업 폴더 · 세션 id · 로그인 · operator),
  그 밖의 설정(Collaboration mode · Fast mode 같은 boolean 등), 동작(Restart process ·
  Reload transcript · New session · Read replies aloud · Operator). 낭독 중에만 헤더에
  "■ Stop reading" 이 나온다.

## 작은 화면에서 사용하기

- 헤더 자신의 폭이 좁으면(container query, 900px 이하) Mode · Model · Effort 가 제목 아래 한 줄로
  내려가 그 폭을 나눠 쓴다. 사이드바나 Artifact 패널로 본문이 좁아져도 같은 규칙이다.
  상태 · Connect/Stop · ☰ 메뉴는 제목 줄에 그대로 있다.
- 프롬프트 왼쪽에는 버튼을 두 개까지만 둔다: **+**(프롬프트에 추가)와 대화 모드 🎙. 이미지 첨부 📎 · 카메라 촬영 📷 ·
  작업 폴더 파일 📁 · 슬래시 명령 / 은 **+** 메뉴(`common/ComposerAddMenu`, `role=menu`)에 있다. 화살표·Home/End 로
  고르고 Esc·바깥 클릭으로 닫는다. 메뉴는 body 에 fixed 로 띄워 어느 폭에서도 화면 안에 맞춘다(가로 화면에서
  컴포저가 스크롤돼도 잘리지 않는다). 잠금(전송 중·비활성)과 명령이 없는 CLI 의 숨김은 항목에 그대로 적용하고,
  첨부한 그림 수는 **+** 에 배지로 보인다. `/` 입력·붙여넣기 첨부는 그대로다. 회귀: `session-interactive-ui.test.mjs`,
  `responsive-layout.e2e.mjs`.
- 입력 영역 자체의 폭이 좁으면 프롬프트가 전체 너비를 차지하고, **+**·마이크와
  Send/Cancel은 그 아래 행으로 내려간다. 사이드바나 Artifact 패널로 본문이 좁아져도
  같은 배치를 적용한다. 실행 중 입력도 계속 가능하며 Send 가 진행 중인 턴에 바로 넣는다([턴 중 입력](#턴-중-입력-steering)).
- 알림 음소거 벨은 상단에 있다. 하단 전송 버튼을 가리지 않는다.
- AWB 하단에 뜨는 알림은 왼쪽이나 오른쪽으로 밀어 하나씩 닫는다. 짧게 끌었다 놓으면 제자리로 돌아온다.
  터치로 밀어 닫을 때는 `touchend`가 끝난 뒤 알림을 제거한다. 탭은 포인터 이동·취소 여부로 판별해
  브라우저가 스와이프 직후 합성 클릭을 생략해도 한 번만 대상 화면을 연다.
  링크가 있는 알림은 탭하거나 키보드로 Enter 또는 Space를 누르면 대상 화면을 연다. 밀어서 닫아도 작업 제안은 그대로 남는다.
- 브라우저의 동적 높이와 visual viewport 변화를 따라 입력 영역을 배치한다.
  모바일 입력 글자 크기는 16px로 유지하고, 사용자의 확대/축소는 제한하지 않는다.

검증 범위와 브라우저 회귀 테스트는 [반응형 UI 점검 기록](audit/2026-10-responsive-ui.md)을 참고한다.

## 소유권과 실행 설정 고정

Codex의 위임된 subagent rollout은 부모가 제어하므로 독립 세션 목록에서 제외한다.
목록은 일반 세션과 독립 fork를 유지하며, 하위 세션의 원본 기록은 그대로 읽을 수 있다.
Codex v2가 하위 세션 단독 재개를 거절하면 부모 세션에서 이어서 작업한다.

Codex는 첫 프롬프트를 받기 전까지 rollout을 만들지 않을 수 있다. 매니저는 새로 만든 세션을
로컬 인덱스에 미사용으로 표시하고 첫 프롬프트를 전달하기 전에 표시를 지운다. 미사용 세션을 다시
열 때 해당 스레드의 rollout이 없다는 오류가 나오고 실제 파일도 없으면 새 스레드를 받아 원래 AWB
주소와 연결한다. 목록, 기록, MCP, 고정 및 휴지통은 원래 주소를 쓴다. 이전 매니저가 만든 기록처럼
미사용 여부를 모르는 경우나 이미 프롬프트를 보낸 경우에는 빈 대화로 교체하지 않는다.

전사는 계속 CLI가 보관한다. AWB DB의 `AgentSessionExecution`은
`(manager_id, cli, session_id)`별 소유 `account_id`, `credential_id`,
`config_defaults`, `runtime_profile`만 저장한다. 새 독립 세션은 기본 접근 계정을
사용하고, 기존 네이티브 세션을 처음 실행할 때도 같은 방식으로 실행 메타데이터를
고정한다. 이미 고정된 세션의 상세·실행 권한은 화면이나 요청의 계정 힌트가 아니라
그 세션의 실제 소유 계정으로 검사한다.

Account × Runtime Host × CLI 설정은 새 실행의 기본값이다. 이후 기본 credential,
backend, 모델·승인 모드를 바꿔도 기존 세션의 snapshot은 바뀌지 않는다. 사용자가
해당 세션에서 명시적으로 바꾼 mode/config는 snapshot에 기록하여 재개할 때 유지한다.
세션 메뉴에서 인증을 직접 고르지 않은 기존 세션의 **Restart**는 세션 소유 계정의 현재 CLI 설정 credential
(비었으면 호스트 자체 로그인)로 snapshot의 `credential_id`를 다시 묶고 그 로그인으로 연다.
usage limit에 걸린 credential을 호스트 CLI 설정에서 바꾼 뒤 재시작하는 것이 정식 경로다
(예전엔 고정된 옛 credential로 다시 열려 재시작이 아무것도 바꾸지 못했다 — 2026-10-07, Ralf codex).
바뀌는 것은 인증뿐이고 소유권·mode/config·backend snapshot은 유지한다. 모든 credential 전용 홈은
기록 디렉터리를 운영자 홈으로 링크하므로 대화는 이어진다. 고정 backend가 옛 credential을
요구하면(`credential_ref`) 다른 키로 붙이지 않고 409 `backend_credential_mismatch`로 거절한다.

세션 햄버거 메뉴의 **Process settings**에서는 이 세션의 credential, Claude backend,
호스트가 지원하는 실행 권한 설정을 바꾼다. 변경하면 재시작 확인 팝업을 표시하고 **Yes, restart**를
선택했을 때만 설정을 저장하고 같은 세션 id로 프로세스를 다시 연다. 취소하면 저장·재시작하지 않는다.
여기서 선택한 credential은 `AgentSessionExecution.credential_override`로 구분해 이후 일반 재시작에도
유지하며, 다른 세션이나 호스트 기본 설정을 바꾸지 않는다. 호스트 자체 로그인(null)도 명시적 선택이다.
모델·reasoning 등 ACP가 실행 중 변경할 수 있는 설정은 기존 즉시 적용 경로를 사용한다.
Git workflow는 기존 작업 디렉터리를 복원하는 계약상 재시작으로 바꿀 수 없어 이 메뉴에서 제외한다.

`GET …/sessions/:id/settings`는 실행 snapshot과 선택지, `revision`을 읽기만 한다.
`POST …/sessions/:id/restart`는 선택적으로 `{ expected_revision, credential_id?, backend_profile_id?, config_overrides? }`를 받는다.
소유권·credential provider·backend 호환·실행 옵션을 모두 검증하고 snapshot을 비교 갱신한 뒤 재시작을 보낸다.
그 사이 다른 화면에서 설정이 바뀌었으면 409 `session_settings_changed`로 거절하며 기존 프로세스를 유지한다.
기존 CLI 전사, 세션 id, credential 전용 홈과 기록 링크는 이 소유권 이관으로 이동하지 않는다.

**New session**에서 credential을 직접 선택할 수 있다. 인증 변경은 CLI 설정에 저장하며,
모델·실행 옵션은 기본적으로 이번 세션에만 적용한다. **Save these options as defaults**를
선택하면 소유 Account × Host × CLI의 다음 세션 기본값으로 저장한다.
아직 credential이 없으면 **Add / manage credentials**로 등록한 뒤 **Refresh credentials**를
누른다. 새 호스트에서 **Host's own login**을 쓰려면 먼저 그 호스트의 CLI에 로그인해야 한다.
삭제된 기본 credential이나 설정 조회 실패는 시작 전에 표시하고, 인증을 선택하거나 조회를
다시 성공시키기 전까지 세션 생성을 막는다. 기존 세션의 인증 snapshot은 그 세션을 Restart할 때만 바뀐다.

세션 화면 ⋯ 메뉴의 **New session**(비즈니스 업무의 세션 화면 포함)은 그 세션과 같은 Host·CLI·폴더·설정으로
모달을 채운다. 폴더는 세션의 작업 폴더이고, 관리형 worktree(`<repo>/.awb/session-wt/<token>`) 안이면 원래
저장소 폴더로 되돌린다. credential·권한·Git workflow는 그 세션의 실행 설정을 쓴다. 모델·effort는 지금 프로세스가 쓰는
값을 쓴다. 바꿀 것이 없으면 **Start session**만 누르면 된다. 요청에는 `settings_from: <세션 id>`를 싣는다.
그러면 서버는 Host 기본값 대신 그 세션의 `AgentSessionExecution`(credential·backend·`config_defaults`)에서 시작한다.
폼에서 바꾼 값(`config_overrides`)은 그 위에 덮어쓴다. 그 세션이 AWB에서 열린 적이 없으면 Host 기본값으로 시작한다.
여기서 고른 다른 credential은 `credential_id`로 새 세션에만 고정한다(`credential_override`). Host 기본 로그인은
바꾸지 않는다. 새 세션은 `settings_from`을 생략해도 명시적인 `credential_id`를 받을 수 있다. Host나 CLI를 바꾸면 보통의 새 세션처럼 연다.
세션 목록·사이드바의 New session은 그대로 Host 기본값을 쓴다. 입력창의 `/new`는 확인 없이 바로 같은 설정의 빈 대화를 연다.
대신 진행 중인 턴이 끝나야 하고, 관리형 worktree를 원래 세션과 함께 쓴다.

### 실행 옵션과 Git 작업 방식

매니저 `CliModule.sessions.launchOptions`가 CLI별 옵션·설명을 선언하며 하트비트
`session_launch_options` → CLI settings의 `launch_options`로 전달한다. 첫 ACP 세션을
열기 전에도 선택할 수 있다. Codex의 `--dangerously-bypass-approvals-and-sandbox`는
ACP `agent-full-access`, Claude의 `--dangerously-skip-permissions`는 `bypassPermissions`로
첫 prompt 전에 적용한다. 지원되지 않거나 적용되지 않은 권한 모드는 세션 열기를 실패시킨다.
다른 CLI는 지원을 선언한 실행 옵션과 공통 Git workflow를 보여준다. 임의 shell 인자를 받지 않는다.
매니저가 보낸 옵션 이름과 설명은 영어 원문이다. 클라이언트가 아는 문구는 사용자의 언어로 바꾸어 보인다(`launchOptionText.ts`).

`POST …/sessions`의 `config_overrides`는 새 세션 전용 부분 덮어쓰기다. `null`은 저장된
기본값을 이번 세션에서 해제한다. 합쳐진 값은 `AgentSessionExecution.config_defaults`에
고정하여 재개/재시작에도 유지한다. 예약 키 `__permission_mode`, `__git_workflow`, `__claude_artifacts`는
server·manager 공동 contract다(양쪽 `session-launch-options.ts`의 `SESSION_LAUNCH_KEYS`). 기존 헤더에서 명시적으로 권한 모드를 바꾸면 이전 실행 옵션보다 우선한다.

Git workflow의 기본은 **Main / master**다. 새 세션은 선택한 저장소의 로컬 main/master로
이동하고 해당 폴더에서 작업한다. 다른 브랜치에 미커밋·미추적 파일이 있으면 전환을 거부한다.
Git 저장소가 아닌 폴더는 그대로 사용한다. **Worktree** 또는 **Worktree + pull request**를
선택하면 `.awb/session-wt/<uuid>`와 `awb/session-<uuid>`를 만들고 ACP cwd로 사용한다.
선택한 방식과 작업 종료 지침은 매 prompt에 전달하며, PR 생성은 에이전트가 수행한다.

매니저는 `session-workspaces/`에 직접 만든 폴더·브랜치·base를 기록한다. 명시적 **Close**에서
프로세스를 종료한 뒤, 깨끗하고 로컬 base에 병합된 worktree와 브랜치만 제거한다. Squash merge는
base와 작업 브랜치의 tree가 같은 경우에도 확인된다. 미완료 작업은 보존하고 전사에 이유를 남긴다.
원격에서 병합했다면 로컬 base를 갱신한 뒤 Close를 다시 실행한다. 유휴 회수·매니저 종료·Restart는
정리하지 않아 재개할 수 있다. 정리된 세션의 기록은 남지만 새 작업은 main 폴더에서 새 세션으로 연다.
기존 네이티브 세션·다른 작업 폴더는 이 기능이 자동 전환하거나 삭제하지 않는다.
이 계약은 `/sessions` 전용이며 티켓의 dispatch worktree 계약은 별도다.

### Claude artifact 와 3D Builds

Claude Code는 claude.ai에 artifact를 게시할 수 있다. **3D Builds**는 그 종류 가운데 하나로, 말로 부탁한 물건을 CAD로
설계해 부품과 치수가 있는 3D 모델로 만든다(베타, claude.ai 유료 요금제). 편집과 시험, 제작 안내(Editor · Try it · Build it)는
claude.ai 페이지에 있다. AWB 세션에서는 다음과 같이 쓴다.

1. **켜는 일은 매니저가 한다.** 터미널의 Claude Code와 달리 Agent SDK로 띄운 세션은 artifact를 끈 채 시작한다. 매니저가
   세션 프로세스에 `CLAUDE_CODE_ARTIFACT=1`을 준다(`clis/claude/artifacts.ts`). 실행 옵션 `Claude artifacts`
   (`__claude_artifacts`, 기본 `on`)를 새 세션, CLI 설정, 세션 메뉴에서 `off`로 바꾸면 `CLAUDE_CODE_DISABLE_ARTIFACT=1`을 준다.
   아무것도 고르지 않았으면 그 장비에서 매니저를 띄운 환경 변수가 이긴다.
2. **claude.ai 로그인으로 도는 세션만 된다.** 게시물은 계정에 속한다. API 키, backend profile, Bedrock 같은 다른 로그인에서는
   옵션과 관계없이 끈다. 게시물은 세션이 쓴 로그인의 계정에만 보인다. 공유는 사용자가 claude.ai에서 직접 한다.
3. **페이지 대신 모델을 답에 보인다.** claude.ai 페이지는 다른 사이트의 틀 안에 뜨지 않는다(`frame-ancestors 'self'`).
   그래서 세션 지침(`CLAUDE_ARTIFACTS_INSTRUCTION`)이 3D Build를 만들거나 고칠 때마다 전체 조립을 STEP으로 작업 폴더의
   `.awb/3d/`에 내보내고, 답에 그 경로와 artifact 링크를 함께 적게 한다. 화면은 [답에 적은 3D 모델](#답에-적은-3d-모델-local_model-rpc)로
   그린다. 고친 판은 새 이름으로 내보내므로 지난 답의 모델이 바뀌지 않는다.
4. **게시는 부탁받았을 때만 한다.** artifact를 켜면 "끝낸 일은 묻지 말고 게시하라"는 CLI 자신의 지침이 들어온다. AWB에서는 답이
   곧 결과물이므로 위 지침이 이를 artifact나 공유할 페이지를 부탁했을 때와 물건을 3D로 설계할 때로 좁힌다. 지침은
   `systemInstructions.own`으로 시스템 프롬프트에 붙어 컴팩션과 재시작 뒤에도 남고, 오퍼레이터 지침은 그 뒤에 온다.
5. 사용자는 다른 장비에서 보므로 게시할 때 호스트에 브라우저를 띄우지 않는다(`CLAUDE_CODE_ARTIFACT_AUTO_OPEN=0`). claude.ai에
   달린 댓글이 세션을 스스로 움직이지도 않는다(`CLAUDE_CODE_ARTIFACT_COMMENTS_AUTOREACT=0`).
6. 켜 두면 도구 설명으로 세션마다 약 8,000토큰이 는다. 볼 사람이 없는 [자동 실행](auto-runs.md)은 `off`로 연다. 이 옵션을 모르는
   예전 매니저에는 보내지 않는다(`offersLaunchOption`).

새 세션의 모델 선택기와 생성 후 헤더는 같은 `SessionModelSelect`를 사용한다.
모델 id·표시 이름·순서·기본 선택지까지 동일하며, 라이브 ACP 보고를 브라우저의
호스트 모델 스토어에 즉시 반영한다. 오래된 계정 설정의 모델은 최신 목록에 합치지 않는다.
ACP의 `default` 항목은 그대로 표시하고, 그 항목이 없는 CLI만 공통 `CLI default` 선택지를
표시한다(라이브 헤더에서는 기본값 안내용이며 어댑터에 빈 id를 보내지 않는다).

CLI 설정이나 기존 세션이 참조하는 credential은 삭제할 수 없다(409). 이미 삭제된
credential을 참조하는 기존 세션에는 오류 배너의 `Reconnect using CLI settings`로
복구할 수 있다(`POST …/sessions/:sessionId/repair-credential`). 사용자가 명시적으로
요청한 경우에만 같은 세션을 재시작하며, 인증 참조를 다시 묶는 것은 위 Restart와 같은 경로다.
기존 credential이 유효하거나(그때는 그냥 Restart) 세션이 실행 중이면 거절한다. CLI 설정 응답의 `credential_id`는
대상이 없어도 유지되어, 화면에서 잘못된 기본 연결을 명시적으로 해제할 수 있다.

## 왜 Chat 을 개편하지 않고 따로 두는가

| | Chat (ChatRoom) | Agent Session |
|---|---|---|
| 단위 | 방(room) — DM/그룹 + Action/QA/Mission run 방 등 9종이 한 엔티티에 다중화 | (Runtime Host, CLI, 네이티브 세션 id) |
| 저장 | AWB DB (chat_room_messages) | 전사는 CLI 원본, 소유권·실행 설정은 `AgentSessionExecution` |
| 에이전트 답변 | `send_chat_room_message` MCP 툴 호출로만 | ACP 스트림(text/tool/permission) 그대로 |
| 프롬프트 | 매 턴 AWB 정책 프롬프트로 래핑, DB 히스토리를 재조립 | 사용자 텍스트가 그대로 `session/prompt` |
| 실행 identity | RuntimeSpec 기반 실행 identity | 운영자 로그인 또는 고정된 credential 전용 cli-home |
| 권한 | CLI 어댑터는 사전 결정(tier) | `session/request_permission` 을 사용자에게 릴레이 |
| 의존 모듈 | 16개 모듈이 dispatch 버스로 재사용 | 없음 — 독립 모듈 |

## 이름 규약 (헷갈리지 않게)

| 계층 | Chat | Session |
|---|---|---|
| 엔티티 | `ChatRoom` / `ChatRoomMessage` / `ChatRoomParticipant` | `AgentSessionExecution`(소유권·실행 설정), 라이브 상태는 메모리 |
| 서버 모듈 | `modules/chat-rooms` | `modules/agent-sessions` |
| 사용자 REST | `/api/chat-rooms/*` | `/api/agent-sessions/hosts/:managerId/:cli/sessions[/:id/...]` |
| agent-manager REST | `/api/agent/chat-rooms/*` | `/api/agent/sessions/rpc/:requestId`, `/api/agent/sessions/:managerId/:cli/:id[/events]` |
| SSE | `chat_request`, `chat_room_message`, … | `agent_session_request`(→manager, scope=manager_id), `agent_session_update` / `agent_session_event`(→driver UI) |
| 권한 | `chat.view` / `chat.send` | `agent_sessions.use` (기본 admin 전용) |
| 클라이언트 | `components/chat/*`, `/chat/:roomId` | `components/sessions/*`, `/sessions/:managerId/:cli/:id` |
| 사이드바 | "Chat" 섹션 | "Sessions" 섹션 (Chat 위) — 행은 Runtime Host × CLI |
| manager | `chat-session-manager.ts` | `agent-session-runner.ts` + `agent-session-store.ts` |

## 구성 요소

- **서버 `modules/agent-sessions`** — 전사를 복제하지 않는 RPC·스트림 중계자. 실행 소유권과 설정은 DB에 고정한다.
  `InstanceRegistryService`(하트비트)에서 살아 있는
  Runtime Host 와 그 장비의 세션 CLI(`acp_session_clis`)를 읽고, list/history/info/open 은 `agent_session_request{request_id}`
  → `POST /api/agent/sessions/rpc/:id` 로 왕복한다(fs-browser 와 같은 패턴, 타임아웃 list 20s / history 40s / info 20s / open 120s).
  라이브 상태(status/mode/driver)만 메모리에 두고, 매니저가 중계한 이벤트를 driver(마지막으로 그 세션을 **연**
  사용자 — history 로 읽은 것도 포함, open/prompt 같은 쓰기뿐 아니라)에게 SSE 로 흘린다. 다른 매니저 키는 남의 RPC 를 풀거나 이벤트를 중계할 수 없다.
  **서버 재시작 직후**: 매니저는 하트비트(HTTP)와 SSE 를 따로 다시 붙이므로, 호스트가 "연결됨" 인데 스트림은 아직
  없을 수 있다. 그때 보낸 요청은 SSE 로 가므로 사라진다. 그래서 스트림이 없을 때 보낸 **읽기** RPC(list/history/info/image/
  local_image/local_video/local_model — `open` 은 중복 실행 위험으로 제외)는 그 매니저 스트림이 붙으면(`AgentConnectivityRegistry.onBecameReachable`)
  같은 request_id 로 다시 보내고 타임아웃도 새로 잰다. 사이드바도 목록 실패를 "세션 없음" 으로 저장하지 않고 마지막
  목록을 유지한 채 다시 묻는다(`Sidebar.tsx` `loadHostSessions`).
  **RPC 실패의 기본 HTTP 상태는 502/504 가 아니다**: 매니저가 실패를 답하면 기본 422, 시간 초과는 503(사유는 `message`).
  `not_found`(404), 잘못된 경로(400), 이미지·영상·3D 모델 형식(415)·크기(413)·조각 범위(416) 오류는 기존 상태를 유지한다.
  앞단 Cloudflare 가 origin 의 502/504 를 자기 HTML 오류 페이지로 바꿔, 매니저가 정확히 말한 사유("The repository is
  on … with local changes")가 화면에 "Request failed" 로만 보였다(2026-10-20). 터미널 RPC 도 같다 —
  `common/host-rpc-status.ts`. 화면은 그래도 가려진 응답을 받으면 본문 대신 상태 코드를 말한다(`api.ts` `apiErrorMessage`).
  open 타임아웃은 120s다. 배포 환경의 프록시 제한이 먼저 걸리면 서버 응답 대신 524를 받을 수 있다.
- **매니저 `agent-session-store.ts`** — CLI 홈 리더. Claude: `projects/*/*.jsonl` (`agent-*.jsonl` 서브에이전트 파일과
  프롬프트 없는 빈 세션 제외, `custom-title` 우선, sidechain 행 제외). Claude Code 가 모델에게만 보낸 user 행은
  사람이 친 말이 아니다 — `isMeta`(이미지 주석·skill 본문·hook 피드백·다른 세션의 메시지)는 그리지 않고, 컨텍스트 압축
  요약(`isCompactSummary`, "This session is being continued …")은 라이브 어댑터와 같은 `Compact conversation`
  카드(입력: `compact_boundary` 의 압축 사실, 출력: 머리말·지시문을 뗀 요약)로 접는다. Codex: `sessions/**/rollout-*.jsonl`
  (`session_meta` → id/cwd, developer/environment_context 메시지는 제목에서 제외). 기록은 같은 파일을 트랜스크립트
  이벤트(`user_prompt / text / reasoning / tool_call / tool_update / turn`)로 접는다. opencode 는 파일이 아니라
  **SQLite**(`~/.local/share/opencode/opencode.db`, WAL)에 세션을 넣으므로 그 파일을 직접 열지 않고 opencode 자신의
  `opencode db "<SQL>" --format json` 에 질의한다 — 스키마의 주인이 opencode 이고 WAL 락도 그쪽이 관리하게 두는 편이
  안전하며, 매니저에 sqlite 의존성을 새로 들이지 않아도 된다. `session` 테이블에서 `time_archived IS NULL AND
  parent_id IS NULL` 만 가져온다(보관됨·하위 세션은 사용자가 열 수 없다). 질의 실패(미설치·스키마 변경·타임아웃 10초)는
  **빈 목록으로 접는다** — 목록 하나가 세션 화면 전체를 못 쓰게 만들면 안 된다. Hermes 는 AWB 가 만든 세션만
  로컬 인덱스(`$AWB_AGENT_MANAGER_HOME/agent-sessions.json`)로 기억한다.
  - **opencode 출력은 파이프가 아니라 temp 파일로 받는다** (`runToFile`, 2026-09-30 실측). `opencode db` 는 결과가
    파이프 버퍼(64KB)를 넘기면 stdout 플러시를 기다리지 않고 종료해 잘린 JSON 을 내놓고도 exit 0 으로 끝난다
    (파이프 5회 중 4회 잘림, 파일 리다이렉트는 항상 온전). 잘린 JSON 은 파싱이 깨져 `[]` 로 접히므로, 일 좀 시킨
    세션(기록 수십 KB 이상)의 history 가 통째로 비어 보이는 사고가 났다 — 새 세션(작은 출력)에서는 정상이라
    "가끔 된다" 처럼 보였다. 작은 출력·테스트 seam 은 기존 pipe(`exec`) 그대로다.
- **매니저 `agent-session-runner.ts`** — 세션당 ACP 어댑터 프로세스. 명령 우선순위(`clis/bundled-acp.ts`):
  env `AWB_ACP_COMMAND_<CLI>` → **managed / bundled 중 더 새 것** → PATH 의 `claude-agent-acp` / `codex-acp` /
  `hermes-acp` → `npx --yes <pkg>`. 어댑터 버전이 세션의 ACP capability 를 정한다(0.79.0 이 세 호스트에서 조용히
  5버전 썩어 Opus 5.5 가 세션에 안 뜬 적이 있다).
  - **claude 세션이 띄우는 claude 는 장비의 것이다** (`clis/claude/session-executable.ts`, 2026-11-10). claude-agent-acp 는
    `@anthropic-ai/claude-agent-sdk` 를 쓰고 그 SDK 는 **자기 버전의 claude 네이티브 바이너리를 같이 깐다**
    (`claude-agent-sdk-<platform>-<arch>/claude`); `CLAUDE_CODE_EXECUTABLE` 이 없으면 그것을 띄운다. 그래서 세션의 모델
    목록이 장비의 `claude`(하트비트 모델 스캔 · 티켓 디스패치가 쓰는 파일)가 아니라 **어댑터가 번들한 CLI 버전**을 따라갔고,
    같은 계정 · 같은 credential 인데 호스트마다 Fable 5.2 / 5.1 로 갈렸다(rolf/ralf 어댑터 0.102.0 = CLI 2.1.321, ragnar
    0.101.0 = CLI 2.1.318). 이제 claude 모듈의 `resolveAcpCommand` 가 명령과 함께 env(`CliAcpCommand.env`)로
    `CLAUDE_CODE_EXECUTABLE` 을 낸다: 장비의 claude(`resolveCliBin` + Windows shim 을 따라간 실제 파일)가 번들 CLI 보다
    **같거나 새로우면 장비의 claude**, 더 오래됐으면 번들 CLI(SDK 가 모르는 플래그로 세션이 못 뜰 수 있다 — 로그에
    `claude update` 를 권한다), claude 가 없는 장비는 번들 CLI. 버전은 `--version` 으로 재고 파일 mtime 이 바뀌면 다시 잰다.
    결정은 매니저 로그 `[claude] sessions use <경로> — <사유>` 로 남는다(바뀔 때만). 운영자가 매니저 env 에
    `CLAUDE_CODE_EXECUTABLE` 을 두면 그것이 이긴다(러너는 이미 있는 키를 덮지 않는다). 그러니 **새 모델이 세션에 안 보이면
    어댑터가 아니라 그 장비의 `claude` 를 올린다**(화면의 CLI Update) — 어댑터 업데이트는 ACP 기능을 위한 것이다.
    CLI 를 올리면 하트비트의 `cli_versions` 가 바뀌어 서버가 새 세션 선택지를 바로 다시 묻는다(아래 "모델 목록").
  - **bundled** — `awb-agent-manager` 의존성(2026-12-12 부터 `^0.117.1` / `^2.14.0`, 둘 다 `session/options` 를 안다).
    매니저와 함께 깔리지만 범위에 묶여, 새 어댑터가 나와도 매니저를 다시 깔아서는 따라오지 않는다(0.x 캐럿은 다음 minor
    를 막는다). 범위를 올릴 때는 운영 호스트의 managed 어댑터로 먼저 검증된 버전을 쓴다.
  - **managed** — 운영자가 Runtime Hosts 의 어댑터 줄 **Update**(`update_acp_adapter`, "전부 업데이트" 에도 포함)로
    매니저 홈 `acp-adapters/` 에 `npm install --prefix … <pkg>@latest` 한 것. 홈에 두므로 **매니저 업데이트에도
    살아남고**, 전역 prefix 를 건드리지 않아 권한 상승이 필요 없다. 둘 다 있으면 더 새 쪽을 쓴다 — 운영자가 올린 것이
    매니저 재설치로 되돌아가지 않고, 나중에 번들이 더 새 걸 가져오면 낡은 홈 설치본이 그것을 가리지도 않는다.
  - 전역 `npm i -g <adapter>` 는 **효과가 없다**(번들이 PATH 보다 앞이다). 이미 열린 세션은 옛 어댑터 프로세스를 그대로
    쓰므로 업데이트 후 세션 Restart 가 필요하다. 하트비트 `acp_adapters[].source` 가 지금 무엇이 쓰이는지 알려 준다.
  - **어댑터는 두 패키지 모두 `@agentclientprotocol/*`** — zed-industries 의 codex-acp 는 2026-07 에 archive 됐고 옛 Codex
    코어(rust-v0.137)라 새 모델을 "requires a newer version of Codex" 로 거부한다. `@agentclientprotocol/codex-acp` 는
    설치된 codex CLI 와 같은 세대의 `@openai/codex` 를 번들한다.
  - **codex 코어는 설치된 codex 가 더 새면 그것을 쓴다.** OpenAI 는 새 모델을 새 클라이언트에만 내려준다. 2026-12-12에는
    codex-acp 2.14.0의 번들 코어가 `@openai/codex ^0.176.0`(npm 에선 0.176.x)이었다. 그래서 같은 계정이어도 `model/list` 에
    `gpt-6.3-astra` 가 없었고, 설치된 codex 0.177.1 에는 있었다. 세션이 남긴 모델 선택지가 모든 화면의 목록이 됐으므로
    (`HostModelsService`) 모든 호스트에서 astra 가 보이지 않았다. 지금은 매니저가 세션을 띄울 때(그리고 같은 경로로 묻는
    `session_options` 도)
    설치된 codex(`codex --version`)가 실행할 codex-acp 의 번들 `@openai/codex` 보다 새면 `CODEX_PATH` 로 그것을 넘긴다
    (`clis/codex/core-path.ts`). 같거나 오래됐거나 버전을 못 읽으면 번들 코어를 그대로 쓰고, 매니저 환경에 `CODEX_PATH` 가 있으면 그 값이 우선한다.
    매니저 로그의 `[codex-acp] using the installed codex …` 줄이 교체를 알린다.
  - 하트비트의 codex 모델 열거(`listModels`)도 같은 이유로 운영자 홈의 `models_cache.json` 만 읽지 않는다. 설치된 codex 의
    app-server `model/list` 를 먼저 묻는다. 실패하면 같은 계정(`identity`)의 캐시 중 가장 최근 것을 쓰며, 운영자 홈과
    `session-homes/codex/*` 가 후보다(`cli-adapters/codex-models.ts`). 다른 계정의 캐시는 섞지 않는다.
  env 는 매니저 프로세스 그대로(운영자 CLI 홈), AWB MCP 서버는 매니저 키로 주입. codex 에는 `NO_BROWSER=1` 을 더해
  브라우저 로그인 auth method 를 숨긴다. `session/new`/`load` 가 auth required(-32000) 로 거부되면 환경에 API 키가 있을 때
  api-key 계열 ACP `authenticate` 를 한 번 시도하고, 아니면 "장비에서 `<cli> login` 하거나 credential 을 묶으라" 는 오류를 낸다.
  **opencode 만 예외로 사이드카가 없다** — ACP 서버를 자기 안에 갖고 있어 `opencode acp` 를 그대로 띄운다. 어댑터와
  CLI 코어의 세대가 어긋나는 문제(codex-acp 전례)가 원천적으로 없고 별도 설치도 필요 없다. rolf 실측(opencode 1.18.32):
  `initialize` 가 `loadSession:true` + `sessionCapabilities{close,fork,list,resume}` 를 주고, `session/new` 가
  `configOptions`(모델 select, `id` 키)와 `available_commands_update` 를 준다 — 모델 선택·슬래시 커맨드·재개가 모두
  기존 경로 그대로 동작한다. credential 을 안 묶으면 세션은 운영자 홈에서 돌고, 그 홈의 DB 가 위 목록 조회가 읽는
  바로 그 DB 다(같은 세션이 양쪽에 보인다). `opencode_auth` credential 을 묶으면 전용 홈이 생기므로 그때는 데이터
  디렉터리(`.local/share/opencode`, DB 가 그 안에 있다)를 운영자 홈으로 링크한다(모듈의 `sessions.storeSubdir`) — 계정
  격리는 그 디렉터리가 아니라 `OPENCODE_AUTH_CONTENT` env 가 맡으므로(cli-adapters/opencode.ts) 기록을 공유해도
  자격증명은 섞이지 않는다.
  기존 세션은 `session/load`(cwd 는 기록에서), 새 세션은 `session/new`. load 재생분은 버린다(UI 가 history 로 이미 가짐).
  프로세스 회수는 close, 또는 **진행 증거가 없는 유휴**(`agent_sessions.idle_minutes` 기본 180분, 0 이하면 끔).
  예전 기본값 30분은 `live.turn` 과 대기 중 권한/질문만 보고 판정했는데, 세션이 내부적으로 띄운 서브에이전트·
  백그라운드 셸·긴 빌드는 ACP 턴 경계와 일치하지 않는다 — 턴이 끝난 뒤에도 도는 자식이 있고, 그걸 모른 채
  세션을 죽이며 같이 날렸다. 지금은 chat/ticket 세션과 **같은 3-신호 진행 gate**(`session-progress.ts`)를 쓴다:
  타이머 만료는 **CHECK 이고 KILL 이 아니다**. ①어댑터 출력 ②살아있는 비-benign 자손 프로세스 ③이 세션 cwd
  서브트리의 cli-home mtime — 하나라도 신선하면 재무장한다. gate 판정 자체가 실패하면 죽이지 않는다(증거 없음과
  확인 실패는 다르다). 타이머는 턴이 도는 동안 아예 걸리지 않으므로, 회수 후보는 "턴도 없고 세 신호도 없는"
  세션뿐이다. 회수되면 전사는 디스크에 남아 다음 prompt 가 `--resume` 으로 이어 붙인다(따뜻한 컨텍스트만 잃는다).
  **턴에는 기한이 없다.** `session/prompt` 는 기한 없이 기다리고, 턴의 끝은 어댑터의 답·프로세스 종료·멎은 턴의 취소만
  정한다. 예전엔 6시간 JSON-RPC 기한이 있었는데, 지나면 매니저만 기다리기를 그만두고(턴 실패 → 오류 상태 → operator 에
  "타임아웃으로 종료" 보고) 어댑터에는 아무것도 알리지 않아 CLI 는 그 턴을 계속 돌렸다 — 2026-10-19 ralf 에서 6시간 넘게
  커밋·push 하던 claude 턴이 "종료됐다" 고 보고된 뒤 6분 더 일했다(steering·백그라운드 서브에이전트로 턴은 얼마든지 길어진다).
  지금은 같은 3-신호 gate 로 30분마다 **확인**하고(신호 ①은 어댑터 출력만 — 매니저가 스스로 찍는 행은 세지 않는다),
  6시간(`turnStallMs`) 내내 증거가 하나도 없을 때만 `system{code:'turn_stalled'}` 를 남기고 `session/cancel` 을 보낸다.
  어댑터가 1분 안에 답하지 않으면 멎은 것이므로 프로세스를 내린다(`error{code:'turn_stalled'}`, 상태 idle — 다음 prompt 가
  `--resume`). 사용자 결정(권한·질문)을 기다리는 동안과 판정이 실패한 경우는 멈추지 않는다. 어느 경로든 AWB 가 "끝났다" 고
  말하는 턴은 실제로 끝난 턴이다. 사용자가 멈춘 턴은 6시간을 기다리지 않는다 — [멈춤](#멈춤).
- **클라이언트 `components/sessions`** — 호스트 목록 → 호스트×CLI 세션 목록(장비의 기록) → 트랜스크립트(history + 라이브
  스트림) + 컴포저. 목록은 최근 3일(`SESSION_RECENCY_WINDOW_MS`)을 기준으로 접는다 — **세션 행과 작업 폴더 그룹이 같은 창**을
  쓴다(`splitRecentSessions` / `splitRecentCwdGroups`). 사이드바가 폴더는 전부 펼쳐 놓고 세션만 접던 어긋남을 없앤 것이고,
  둘 다 "전부 오래됐으면 가장 최신 하나는 남긴다" 를 지켜 빈 목록이 되지 않는다. 권한 카드 버튼이 `POST …/permission` 을 부른다. 라이브 행은 도착 순서로 붙이고 id 로만 중복을 거른다.

## 상호작용 (모델 선택 · slash command · 질문/폼 · plan)

모델과 명령 목록은 ACP 어댑터에서 가져온다. 터미널에서 대화를 열거나 전환하는 명령은 AWB 세션 화면에서도 실행할 수 있다.

| ACP | AWB 상태/이벤트 | 사용자 조작 |
|---|---|---|
| `session/new`·`load` 응답의 `configOptions`, `config_option_update` | 스냅샷 `config_options[]` (`config_id, name, category, type: select\|boolean, current_value, options[]`) | 헤더의 Mode·Model·Effort 셀렉트, 그 밖의 것은 ☰ 메뉴의 셀렉트/체크박스 → `POST …/config-option {config_id, value}` → op `set_config_option` → `session/set_config_option` → 어댑터가 준 전체 목록으로 갱신 + system 행 |
| `available_commands_update` | 스냅샷 `available_commands[]` (`name, description, input_hint?`) | 컴포저에서 `/`로 검색하고 Tab으로 완성한다. 완성된 명령은 Enter로 실행한다. 어댑터가 제공한 명령에는 입력한 인자를 그대로 전달한다. |
| `session/request_permission` (`title`/`description`/`toolCall`, claude 의 `_meta.permission`) | `permission_request` 행 + `awaiting_permission` | 권한 카드 → `POST …/permission` |
| `elicitation/create` (form: JSON Schema, url) — claude 의 AskUserQuestion 등 | `elicitation_request` 행 + **`awaiting_input`** (form 만). url 은 링크 카드만 남기고 바로 accept, 완료는 `elicitation/complete` → `elicitation_decision{decided_by:'agent'}` | 폼 카드(문자열/숫자/불리언/단일·다중 선택, required 검사) → `POST …/elicitation {elicitation_id, action: accept\|decline\|cancel, content}` → op `elicitation` |
| `_auth/status_update` (claude-agent-acp · codex-acp 공통 `_meta` 확장, push 전용) | 스냅샷 `auth` — 어댑터가 준 신원(`kind`/`label`/`detail`/`account`)에 매니저가 아는 **출처**(`source`: 계정 Credential 인지 장비 운영자 로그인인지)를 더한 것 | 세션 헤더 ☰ 메뉴의 Login 줄에 표시(🔑 = credential, 👤 = 운영자 로그인). 어댑터가 알려 주지 않으면 **아무것도 그리지 않는다** — "모른다" 와 "로그아웃(`kind:'none'`)" 은 다르다 |
| `plan` / `plan_update` | `plan` 행(`entries[{content, priority, status}]`) — 같은 turn 의 최신 것이 이전 것을 대체 | 체크리스트 카드 |
| `session_info_update` | 제목 패치 | — |

재접속 시 작업 폴더 전달 여부와 관계없이 기존 저장소의 제목을 복원한다. 입력문으로 제목을 만드는 것은 새로 만든 무제목 세션의 첫 입력에만 적용하며, 기존 세션의 제목을 읽지 못한 경우에도 후속 입력으로 대체하지 않는다. CLI의 `session_info_update`는 `session/new`·`session/load` 응답 전과 라이브 턴 중 모두 반영하고, AWB 인덱스가 있는 세션은 갱신된 제목을 보존한다.

client capabilities 로 `elicitation: {form, url}`, `session.configOptions.boolean`, `plan` 을 광고하므로 어댑터가 이 기능을 켠다.

Codex의 `send_message_to_user_async` 알림은 별도 에이전트 답변으로 표시한다. 실시간 ACP의
`agent_message_chunk.messageId`와 기록의 `event_msg.item_completed` 안에 있는 `AgentMessage.id`는
같은 호출 ID다. 기록을 읽을 때는 `delivery: "async"`이고 질문이 없는 메시지를 원래 호출 위치에
복원한다. 완료 이벤트가 없으면 결과의 `metadata.delivered_assistant_message` 또는 전송에 성공한
호출의 본문을 쓴다. 화면은 호출 ID로 중복을 제거한다.

1.6.389까지의 매니저는 도구 호출과 결과만 돌려준다. 서버가 같은 턴과 호출 ID의 결과에서
`accepted: true`를 확인하면 웹 세션과 MCP `get_session_messages` 양쪽에 원래 호출 위치의
`text` 한 건으로 보낸다. 페이지가 성공 결과로 시작하면 바로 앞 호출을 대조하고, 복원한 경우에만
과거 페이지의 커서를 그 호출 앞으로 옮긴다. 기존 서버에 연결한 화면도 같은 페이지 안의
호출과 결과를 직접 복원할 수 있다.

질문 도구의 실행 행과 `tool_call_id`로 연결된 폼은 화면에서 카드 하나로 표시한다. 도구의 입력·결과는 그 카드의
접힌 상세에 남기고, 같은 `elicitation_id`의 요청 재전송은 새 카드를 만들거나 이미 답한 질문을 다시 열지 않는다.
Codex의 `request_user_input_async`는 네이티브 기록의 비동기 질문을 `elicitation_request{async:true}`로 옮긴다.
질문 폼과 답변 전달은 이 기록 감시 경로가 소유한다. codex-acp 2.6은 같은 질문을
`_meta.codex.delivery: 'async'`인 ACP form으로도 보내지만 호출 ID를 싣지 않으므로 ID 기반 중복 제거로는
합칠 수 없다. 감시기가 실행 중이면 그 ACP 요청은 카드·입력 대기 상태를 만들기 전에 `cancel`로 닫는다.
두 생성 경로의 도착 순서에 의존하지 않으며, 기록의 안정된 호출 ID와 턴 종료 후 답변 전달을 유지한다.
감시기를 시작하지 못했으면 ACP 폼으로 답할 수 있고, 일반 동기 질문과 URL 요청은 이 제외 대상이 아니다.
이때 네이티브 호출 ID를 `tool_call_id`로 보존한다. 어댑터가 질문을 일반 텍스트로도 보낼 때는
네이티브 `content`의 원문을 `echo_text`로 전달해 같은 턴의 정확히 일치하는 텍스트만 폼으로 합친다.
다른 진행 문장이나 다른 턴의 같은 문장은 남긴다. 추가 답변 입력란과 필수 입력 안내에는 질문 전문을
반복하지 않는다. ACP form 요청 재전송은 같은 턴·호출 식별자·내용의 기존 응답 Promise를 공유하므로
한 번의 사용자 답변으로 모두 해소된다. 문구만 같고 호출이 다른 질문은 별개다.
이 질문은 CLI를 멈추지 않으므로 뒤에 진행 메시지와 도구 실행이 이어질 수 있다. 화면에도 작업이 계속될 수 있음을
안내하고, 컴포저의 입력 대기 판정에서 제외한다. 답변 시 실행 중인 턴이 있으면 그 턴이 끝난 뒤 새 프롬프트로
전달하고, 없으면 바로 전달한다. 일반 form elicitation은 응답 전까지 해당 요청을 열어 두는 기존 대기 방식을 유지한다.
턴이 끝나 `ready`가 되어도 CLI 프로세스와 미답변 비동기 질문은 살아 있다. 세션 화면의 선택·제출·거절 버튼은
`ready`에서도 활성화한다. 화면을 다시 열거나 답을 고르는 도중 턴이 끝나도 같은 규칙이며, 답변 전송 중에는
중복 제출을 막기 위해 잠근다. `closed`·`idle`·`error`·`starting`에서는 아직 답변을 받을 프로세스가 준비되지 않았으므로 잠근다.

**모델 목록은 `HostModelsService` 한 경로로 해소한다.** 호스트 목록은 매니저가 새 세션과 같은 경로로 어댑터에
ACP `session/options` 를 물은 답이다(RPC op `session_options` — 세션은 만들지 않는다). 서버가
`agent_session_cli_settings.known_config_options` 에 출처·시각·지문(`known_config_meta`)과 함께 저장하고, 어댑터·CLI·
매니저 버전이나 credential·backend 가 바뀌거나 6시간이 지나거나 Refresh(force)를 누르면 다시 묻는다. 그 답이 없을 때만
하트비트 `available_models[cli]` 를 쓰며, 둘을 합치지 않고 표시 이름도 같은 출처에서 가져온다. 클라이언트는
`useHostModels()`로 같은 목록을 읽으므로 새 세션·CLI 설정·팀 slot·MCP `open_session` 사이에서 출처나 순서가 갈리지 않는다.

**살아 있는 세션의 선택지는 그 세션의 것이다.** 세션이 뜰 때의 어댑터·코어·로그인의 목록이라 세션 화면 드롭다운과
그 세션의 MCP `update_session_settings` 만 쓴다. 호스트 목록에 올리지 않는다 — 옛 어댑터로 오래 살아 있는 세션이 새 세션의
목록을 덮던 것이 2026-12-12 `gpt-6.3-astra` 사건의 한 원인이었다. 어댑터를 올린 뒤 기존 세션에서 새 모델을 쓰려면 그 세션을
Restart 한다. `session_options` 를 모르는 구버전 매니저와 `session/options` 를 모르는 어댑터(`unsupported`)만 예전처럼 세션
보고를 호스트 목록으로 쓴다. 규칙과 경위: `docs/cli-modules.md` → "모델 목록". 현재 세션의 선택값은 별도 실행 snapshot에서 재개한다.

config option 의 id 키는 어댑터 세대에 따라 `id`(SDK 1.x 스키마 — codex-acp 1.12, claude-agent-acp 0.79 실측) 또는
`configId`(v2 초안) 로 오므로 매니저는 둘 다 받는다(요청 `session/set_config_option` 은 항상 `configId`).
**고른 설정은 기억된다.** 어댑터 프로세스는 매번 자기 기본값으로 시작하므로, 기억해 두지 않으면 유휴 회수·재접속마다
approval 모드와 모델이 어댑터 기본값으로 돌아간다. `agent_session_cli_settings.default_config` 에 계정 × 호스트 × CLI의
새 실행 기본값 `{ [configId]: value }` 를 남긴다(레거시 `session/set_mode` 는 예약 키 `__mode`).
첫 실행에서 그 값을 `AgentSessionExecution.config_defaults`에 고정하고, 기존 세션에서는 명시적으로 바꾼 값을
그 세션 snapshot에 반영한다. open/prompt payload는 계정의 최신 기본값 대신 고정된 `config_defaults`를
매니저에 실어 보내 세션이 열린 직후 다시 건다. 이미 그 값이면 왕복하지 않고, 어댑터가 더는 제공하지 않는 키는 조용히 건너뛴다.
선택지는 매니저가 새 세션과 같은 경로로 어댑터에 물어(`session_options`) `known_config_options` 에 저장한다(row 가 없으면
만든다. 구버전 매니저는 세션을 열 때 저장한다). 아직 비었으면 CLI 설정 조회가 첫 답을 20초까지 기다린다. 덕분에 **세션을
열기 전에** approval 모드와 모델을 고를 수 있다: 새 세션 모달과 호스트 목록의 "CLI settings" 패널 두 곳에서. 그 둘만 여기 두고 나머지 설정은 세션 헤더에서 바꾼다.
`PUT …/settings` 의 `default_config` 는 부분 갱신이고 `null` 은 그 키를 지운다(= 어댑터 기본값으로).

설정 변경(`set_config_option` / `set_mode`)은 **언제든 된다**. 프로세스가 없으면 서버가 `starting` 으로 올리고 매니저가
prompt 와 같은 경로로 먼저 연 뒤 적용하므로 첫 프롬프트 전에도 고를 수 있고, **턴 중에도 승인 대기 중에도 바꿀 수 있다** —
어댑터가 그 상태에서도 받아들이고(codex-acp 1.12 실측: 턴 중 `set_config_option`·`set_mode` 모두 성공, 대기 중인 permission
도 그대로 유지), 오히려 그때가 가장 바꾸고 싶은 순간이다(계속 묻는 게 번거로워 "Approve for me" 로 옮기는 경우).
설정 목록 자체는 어댑터가 살아 있어야 오므로, 세션 페이지에 들어오면 `idle` 세션은 자동으로 한 번 연결한다(`POST …/sessions
{session_id}` → session/load, 터미널의 `--resume` 과 같다). `closed`/`error` 는 헤더의 Connect/Reconnect 버튼으로만 다시 연다.

codex-acp 1.12 실측(rolf): `session/new` 가 modes(read-only / agent / agent-full-access) 와 config options
Mode·Collaboration mode(default/plan)·Model(gpt-5.6-sol, gpt-6-astra, …)·Reasoning effort·Fast mode 를 준다. approval 은
`session/request_permission` 으로 온다(예: plan 확정 "Implement this plan?" 의 implement_plan/revise_plan). 질문은
Collaboration mode 가 plan 일 때 `elicitation/create` 폼(oneOf 선택지 + 메모)으로 온다. read-only 모드에서도 작업 폴더 안의
쓰기는 codex 샌드박스가 그냥 허용하므로 approval 이 뜨지 않는 게 codex 의 동작이다.
`awaiting_input` 은 `awaiting_permission` 과 같은 대기 상태다: 서버가 대신 보내는 prompt 는 409 `session_busy`(화면의 입력은
[턴 중 입력](#턴-중-입력-steering)으로 그 턴에 들어간다), 유령 되돌림 대상, 프로세스 종료·close 때
미결 질문은 `elicitation_decision{action:'cancel', decided_by:'system'}` 으로 닫히고, history RPC 가 미결 질문을 같은 id 로 다시 실어 보낸다.

## CLI 설정 (credential · backend · 기본 설정)

계정 × Runtime Host × CLI 마다 **어떤 Credential(Settings → Credentials)로 인증할지** 와 **새 세션에 적용할 기본 설정**
(`default_config`, 위 "상호작용" 절 참조)을 정한다
(`agent_session_cli_settings`, `GET/PUT /api/agent-sessions/hosts/:managerId/:cli/settings`, 화면은 호스트 세션
목록의 "CLI settings"). 비워 두면 장비 운영자의 CLI 로그인(`claude login` / `codex login`)을 그대로 쓴다.

구독 로그인이 만료되면 Settings → Credentials → **Log in with CLI**에서 CLI를 선택하고,
**Save login to → Update 기존 Credential 이름**을 고른 뒤 브라우저 로그인을 완료한다.
성공한 로그인 정보만 기존 Credential에 갱신하며, ID·이름·소유 계정과 세션/런타임의 연결은 유지한다.
로그인 실패·취소 시 기존 인증 정보도 유지한다. **Import from File**에서도 같은 기존 Credential을
선택해 인증 파일을 갱신할 수 있다. 기존 Credential과 로그인 CLI의 provider가 일치해야 하며,
global Credential 갱신에는 global 관리 권한이 필요하다.

- 후보는 소유 계정 + global credential 중 provider 접두어가 CLI 와 맞는 것(`claude_*`, `codex_*`, `opencode_*`)이다.
  불일치는 400, 다른 계정 것은 404, hermes 는 아직 미지원(409).
- 매니저는 open/prompt 요청에 실린 `credential_id` 로 `GET /api/agent/sessions/credential/:id?account_id=` 를 부른다.
  서버는 그 매니저의 CLI 설정 또는 세션 실행 설정에 묶인 credential을 확인한다. 새 세션은 ID가 나오기
  전까지 같은 계정·호스트의 진행 중인 `open` RPC에 지정한 credential만 추가로 허용한다. RPC가
  완료되거나 시간 초과되면 이 임시 권한은 사라진다. 그 밖의 요청은 403으로 거절한다.
- **기록 링크는 존재만으로 믿지 않는다.** 세션 전용 홈의 기록 디렉터리(`projects` / `sessions`)는 운영자 홈으로
  심볼릭 링크(Windows 는 junction)하는데, junction 은 끊어져도 경로가 남아 빈 디렉터리처럼 보인다. 그대로 두면
  codex 가 `no rollout found for thread id …` 로 재개를 거부하고, 그 credential 로 여는 **모든** 세션이 영영
  재개 불가가 된다(실측: ralf). 그래서 열 때마다 대상의 첫 항목이 링크를 통해 보이는지 확인하고, 안 보이면 다시 만든다.
  링크가 아니라 내용이 있는 진짜 디렉터리면 지우지 않고 로그만 남긴다.
- 적용 방식: 운영자 홈의 로그인 파일은 절대 건드리지 않는다. credential 이 묶이면
  `$AWB_AGENT_MANAGER_HOME/session-homes/<cli>/<credential_id>` 를 세션 전용 cli-home 으로 만들고, 기존 어댑터
  `prepareCliHome` 이 자격증명 파일(`.credentials.json` / `auth.json`) 또는 env(`CLAUDE_CODE_OAUTH_TOKEN`,
  `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`)를 만든다. `CLAUDE_CONFIG_DIR` / `CODEX_HOME` 을 그 홈으로 돌리고, 운영자
  셸의 API 키(`authEnvKeys`)는 걷어내며, 워크스페이스 trust 를 시드한다. **기록 디렉터리만**(`projects` / `sessions`)
  운영자 홈으로 심볼릭 링크해 장비의 기존 세션이 그대로 보이고 이어진다.
- **회전하는 로그인(Codex 구독 `auth.json`)은 최신 사본이 이긴다.** 이 로그인은 10일짜리 access token 과 한 번만
  쓸 수 있는 refresh token 이고, cli-home 마다 사본이 있어 Codex 가 그 사본을 회전시킨다. 호스트는 회전한 쌍을
  AWB 로 올리고(`POST /api/agent-manager/credentials/:id/rotated-login`, 1분 주기), cli-home 을 준비할 때마다 AWB 사본과
  자기 사본 중 `last_refresh` 가 더 최신인 쪽을 쓴다. 그래서 토큰이 만료되는 순간 Codex 가 떠 있지 않던 호스트도 다음에
  열 때 살아 있는 쌍을 받는다. 서버는 호스트가 마지막으로 받은 사본의 해시(`base_sha256`)가 지금 저장된 것과 같고,
  같은 ChatGPT 계정의 더 최신 로그인일 때만 받는다 — 다른 호스트의 회전이 먼저 들어왔으면 409 로 거절하고, 그 호스트는
  다음 준비 때 그 사본을 받는다. 세션·티켓·채팅·미션이 모두 어댑터 `prepareCliHome` 아래의 같은 규칙을 쓴다
  (`apps/agent-manager/src/lib/rotating-login-sync.ts`, `apps/server/src/common/rotating-login.ts`).
  credential 로 도는 세션에서 CLI 가 로그인을 거부하면 매니저는 그 사본을 버리고 "AWB credential 의 로그인이
  거부됐다"고 알린다 — 다시 열면 AWB 의 지금 사본으로 시작한다. 그래도 실패하면 AWB 사본 자체가 죽은 것이므로
  새로 로그인해 credential 을 다시 저장한다.
- **Backend(Claude backend profile)**: `agent_session_cli_settings.backend_profile_id` 로 이 호스트×CLI 세션이 말을 걸
  엔드포인트·모델을 고른다(Admin → Claude backends 의 인스턴스 전역 목록). 고르면 open/prompt payload 의 `runtime_profile`
  로 매니저에 실려 가고, 매니저가 디스패치와 **같은 기계**(`startRuntimeProfile` → `lease.claudeEnv()`)로 `ANTHROPIC_BASE_URL`·
  모델 env 를 세션 프로세스에 건다. 프로필이 어댑터 사이드카를 요구하면 그 프로세스도 lease 가 관리하고 세션이 닫힐 때 반납한다.
  claude 전용이다(Claude backend profile 이므로 codex 는 409). 비밀은 CLI 설정에 묶인 credential 에서 오며, 프로필이 특정
  credential 을 가리키는데 다른 것이 묶여 있으면 거부한다 — 조용히 엉뚱한 키로 붙는 것보다 낫다.
  **전역 기본값으로 떨어지지 않는다**: 디스패치 경로와 달리, 고르지 않았으면 CLI 기본 엔드포인트를 그대로 쓴다 —
  세션은 "그 장비의 CLI 를 그대로 몬다" 는 표면이라 조용히 다른 백엔드로 돌아가면 안 된다.
- 권장 credential 은 `claude_oauth_token`(`claude setup-token`, 1년, 회전 없음). `claude_subscription` 은 회전하는
  토큰이라 여러 장비에서 쓰면 재로그인이 잦다(docs/managed-agent-relogin.md).

## 상태

`idle`(프로세스 없음) → `starting` → `ready` ⇄ `busy` ⇄ `awaiting_permission` / `awaiting_input`; `error`(last_error); `closed`(사용자가 멈춤).
idle / closed / error 에서 prompt 하면 매니저가 다시 연다. 진행 중(busy / awaiting_* / starting)에 화면이 보낸 prompt 는
새 턴을 열지 않고 그 턴에 들어간다(아래 "턴 중 입력"). 서버가 사용자 대신 보내는 prompt(작업 보고·작업 제안)만 409 `session_busy`
를 받고 턴이 끝난 뒤 보낸다. 상수는 `apps/server/src/common/types/agent-sessions.ts` 가 단일 원천이다.

### 보내지 않은 입력 (초안)

컴포저에 쓰다 만 글은 **이 브라우저의 localStorage** 에 세션마다(`awb.sessionDraft:<계정>/<호스트>/<cli>/<세션>`) 남아,
새로고침·서버 재시작·배포 뒤 다시 열면 돌아온다. 서버에는 보내지 않는다 — 부담이 없고, 초안은 쓰던 단말의 것이다.
입력이 600ms 멈추면 저장하고, 화면을 떠나거나 탭이 가려질 때(모바일 백그라운드 포함) 바로 남긴다. 보내면 지운다.
첨부 그림은 남기지 않는다(장당 수 MB 라 localStorage 상한을 넘는다). 14일 지난 초안과 최근 50개 밖의 초안은 컴포저를
열 때 정리하고, 저장 공간이 차면 오래된 초안부터 지운다. 같은 세션을 여러 탭에서 쓰면 마지막에 저장한 쪽이 남는다
(`apps/client/src/components/sessions/sessionDraft.ts`).

### 턴 중 입력 (steering)

Claude Code/Codex 데스크탑처럼 에이전트가 일하는 중에 보낸 말은 **그 턴에 바로 들어간다** — 에이전트가 다음 틈(도구 호출
사이, 또는 지금 생성을 끊고)에 읽고 같은 턴 안에서 이어서 답한다. 화면은 붙잡아 두지 않는다(예전엔 컴포저가 큐에 쌓았다가
턴이 끝난 뒤에야 보내서, 에이전트는 그 말을 끝까지 모른 채 일했다).

- 경로: 화면 `POST …/prompt` → 서버(`prompt(…, { duringTurn: true })`, 상태는 그대로) → 매니저 `op: 'prompt'` →
  `#promptDuringTurn` → ACP 확장 `_session/steering`. 서버가 대신 보내는 프롬프트(`promptOnBehalf`)는 `duringTurn` 이 없다.
- 지원 여부는 CLI 이름이 아니라 어댑터가 정한다 — initialize 응답의 `_meta.steering.supported`(claude-agent-acp 0.84+/0.91,
  codex-acp 1.13+/2.2 실측 true).
- 권한 요청이나 질문이 열려 있으면 매니저가 그 결정까지 들고 있다가(`prompt_queued`) 도는 턴에 넣는다. 에이전트는 결정 전에는
  아무것도 읽지 못하고, claude 어댑터에 맡기면 멈출 때 그 턴과 함께 버린다.
- 끼워 넣지 못하면 **매니저가** 들고 있다가 턴이 끝나는 즉시 새 턴으로 보낸다: 어댑터가 steering 을 광고하지 않음 ·
  slash command(새 프롬프트로 받아야 명령으로 실행된다) · 사용자가 멈춘 턴 · 어댑터의 턴이 이미 끝나 남은 출력만 흘려보내는 중.
  앞의 셋은 전사에 `system{code:'prompt_queued'}` 로 남고, 프로세스가 그 전에 죽으면 각 행에 `error{code:'prompt_dropped'}` 가 남는다.
- steer 는 `_meta.steering.idleBehavior: 'promptRequired'` 를 싣는다 — 보내는 사이 턴이 끝나면 claude 는 `promptRequired`
  로 돌려주고 매니저가 새 턴으로 보낸다. codex 는 이 옵션을 모르고 `startedNewTurn`(어댑터가 따로 연 턴)으로 답하는데,
  그 턴은 AWB 가 끝을 모르므로 `system{code:'steer_new_turn'}` 로 알린다. 그 틈을 좁히려고 매니저는 `session/prompt` 답이
  온 뒤(`turn.settled`)에는 steer 하지 않는다.
- 재시작 중 들어온 프롬프트는 재시작 전체가 `#opening` 에 걸려 있어 재시작된 프로세스를 기다린다(닫히는 옛 프로세스 옆에
  하나 더 띄우지 않는다).

**진실은 매니저 쪽 프로세스다.** 서버 메모리의 상태는 매니저의 마지막 상태 패치에 의존하는데, 매니저가
self-update·SIGTERM 으로 재시작하면(systemd 는 cgroup 전체에 신호를 보내 세션 프로세스가 먼저 죽는다) 그 패치가
오지 못해 목록에 "Needs your approval" 유령이 남고 prompt 가 409 로 막히던 문제가 있었다. 그래서:

- `list` RPC 답의 세션별 `live_status`, `history` RPC 답의 `live`(프로세스가 없으면 `null`)로 서버가 메모리를 **되맞춘다**.
  매니저가 "없다" 고 하면 진행 중·준비(`ready`) 상태는 idle 로 — `starting`과 아직 매니저가 받지 않은 새 프롬프트는
  open RPC 타임아웃(120s) 동안 지킨다. 서버 재시작 뒤 목록에서 처음 확인한 라이브 세션도 메모리에 등록하고,
  driver가 없으면 목록을 읽은 사용자에게 연결한다. 상세 화면을 열지 않아도 이후 상태 변경이 사이드바에 전달된다.
- `open`·`list`·`history`를 기다리는 동안 같은 세션에 새 이벤트나 상태가 도착했으면, 늦게 돌아온 RPC의 상태는
  적용하지 않는다. 서버 내부 관측 순번으로 비교하므로 같은 밀리초에 발생한 전환도 보존한다. 이전에는 `open`만
  보호해, 늦은 목록/기록 조회의 `ready`가 새 작업의 `busy`를 덮고 새 시각으로 화면까지 전달될 수 있었다.
  반대로 더 새로운 관측이 없으면 매니저의 상태를 적용해 유령 `busy`를 계속 복구한다.
  브라우저의 목록도 요청을 시작한 뒤 받은 SSE를 응답 위에 반영하며, 실패 시 사용하는 마지막 목록에도 반영한다.
  상세 상태 비교에 쓰는 서버 `updated_at`은 같은 세션 안에서 밀리초 단위로 항상 증가한다.
- 매니저 인스턴스가 사라지면(`agent_instance_update` action=removed, 같은 identity 의 다른 인스턴스 없음) 그 장비의 진행 중
  세션과 준비(`ready`) 세션을 모두 idle 로 되돌리고 driver 에게 `agent_session_update{reason:'host_offline'}` 를 보낸다.
- **하트비트가 살아 있는 세션 전체를 싣는다** (`agent_sessions: [{cli, session_id, status, state_id, state_seq, turn_id}]`, 매니저 `InstanceMeta.agentSessionsProvider`
  → `AgentSessionRunner.liveStates()`). 서버는 매 하트비트(30초)마다 그 목록으로 메모리를 맞춘다 — 보고된 세션은 그 상태로,
  보고에 없는 진행 중·준비 세션은 idle 로(`reason:'heartbeat'`). 비어 있어도 `[]` 를 보내는 이유가 이것이다
  (구버전 매니저가 `agent_sessions`를 생략하면 아무것도 바꾸지 않는다). 새 프롬프트의 전송 유예 동안은 예외다.
- 이벤트 패치·하트비트·목록/기록/open RPC는 같은 `state_id`(프로세스 식별자), `state_seq`(상태 증가 순번),
  `turn_id`(그 상태의 턴)를 공유한다. 서버는 더 낮은 순번과 이미 교체된 프로세스의 늦은 상태를 무시한다.
  새 프롬프트를 보낸 직후에는 이전 턴의 준비 상태로 되돌리지 않는다. 필드는 선택적이라 구버전 매니저도 계속 연결되지만,
  전송 경로 사이 순서 보장은 업데이트된 매니저에서 적용된다.
- CLI가 턴을 끝내도 앞선 이벤트 전송이 대기 중이면 매니저는 `busy`를 유지한다. 마지막 상태 배치의 전송을 시작하면
  하트비트·기록 조회도 그 배치와 같은 `ready` 및 순번을 보고한다. 완료 HTTP 응답을 기다리는 동안 다시 `busy`로 보고하지 않는다.
  느린 요청 뒤에 쌓인 출력은 최대 128행·512KiB로 묶되, 승인 요청·턴 완료 등 상태 패치 경계는 합치지 않는다.
  개별 이벤트의 기존 크기 제한과 전송 실패 처리 정책은 그대로다. 회귀: `agent-session-delivery.test.mjs`,
  `agent-session-runner.test.mjs`의 전송 지연 중 heartbeat/history 상태 검사.
- **MCP 연결의 세션 식별** — 매니저가 세션 프로세스에 주입하는 AWB MCP 연결은 `X-AWB-Session-Id` 를 싣는다(operator 판정의
  근거, `docs/voice-operator.md` "권한"). 불러온 세션은 세션 id 를 그대로 싣지만, **새 세션은 프로세스를 띄울 때 id 를 아직
  모른다** — 매니저는 고유 참조값(`pending-<uuid>`)을 싣고, 하트비트 `agent_sessions[].mcp_session_ref` 로 "이 참조는 이 세션"
  을 알린다. 서버는 그 대응으로 바꿔 본다(`AgentSessionsService.resolveMcpSessionRef`). 예전 매니저는 글자 그대로 `'new'` 를
  실어, AWB 에서 새로 연 세션은 Restart 전까지 어느 세션의 연결인지 알 수 없었다(실측: 운영 operator 가 도구를 못 썼다).
- 서버가 처음 보는 세션에 매니저가 먼저 이벤트를 보내면(서버 재시작 뒤) 상태를 배치에서 읽는다 — 패치가 있으면 그것,
  턴 중에만 나오는 행(text/tool/permission …)이 있으면 busy, system 행뿐이면 idle. 예전엔 무조건 busy 로 심었다.
- **driver 도 메모리에만 있다 — 그래서 세션을 읽는 것 자체가 driver 를 (다시) 잡는다.** 서버가 재시작하면 driver 가
  사라지고, 그 뒤 매니저가 보내오는 이벤트는 받을 사람이 없다는 이유로 조용히 버려진다(전사와 driver는 서버 DB에 저장하지 않는다).
  진행 중이던 세션은 busy 라 prompt 가 409 이고 Connect 버튼도 나오지 않아, driver 를 쓰기 동작으로만 잡던 예전
  규칙 아래서는 되찾을 길이 아예 없었다 — 화면은 이미 끝난 작업을 "Working" 인 채로 붙들고 그 뒤 대화가 하나도
  흐르지 않았다. 화면 쪽도 짝을 이룬다: SSE 가 끊겼다 붙으면 세션 화면이 스스로 다시 읽어(`isConnected` 전이) 끊긴
  동안의 기록을 매니저에서 메꾸고 driver 를 되찾는다.
- 사이드바·호스트 목록은 driver 전용 `agent_session_update` 로 행을 고치고, 매니저 인스턴스가 등록/제거되면 그 장비 목록을 다시 묻는다.

### 멈춤

화면의 Cancel 과 자동 실행의 멈춤은 모두 op `cancel` 로 온다. 매니저(`#stopTurn`)는 `session/cancel` 을 보내고, **열려 있는 권한
요청과 질문에 모두 취소로 답한다.** ACP 가 취소한 쪽에 정한 일이다. 카드는 `decided_by: 'stop'` 으로 닫히고, 턴이 끝나면 `ready` 가
되어 기다리던 메시지가 나간다.

- **기다리는 한도는 45초(`STOP_TURN_GRACE_MS`)다.** 보통은 1초 안에 끝난다. claude 어댑터는 CLI 가 답하지 않으면 30초 뒤에 스스로 턴을
  끝내므로, 그보다 짧으면 살릴 수 있는 프로세스를 죽인다. 15초는 그 답이 오는 여유다. 다시 눌러도 한도는 늘지 않는다.
- 한도가 지나면 프로세스를 내린다(닫기의 5초를 더해 길어야 50초쯤). 턴은 취소로 끝나고 전사에 까닭이 남는다. 사용자가 이미 버린 턴이라
  진행 증거는 묻지 않는다. 턴이 끝나기를 기다리던 메시지는 다시 연 세션으로 보낸다.
- 멈추는 동안 온 메시지는 턴에 끼워 넣지 않고 다음 턴으로 보낸다. 이미 턴에 들어간 메시지는 그 턴과 함께 멈춘다.
- 멈추는 턴이 새로 보낸 요청은 묻지 않고 취소로 답한다.
- Codex 의 비동기 질문은 남긴다. 턴을 막지 않고, 답하면 새 턴으로 간다.
- **어댑터가 요청을 거두면(`$/cancel_request`) 그 요청만 닫는다** — `decided_by: 'agent'`. 예전에는 로그에 적기만 해서 카드가 남았다.
- 결정 뒤의 상태는 남은 요청과 도는 턴에서 다시 읽는다. 예전에는 무조건 `busy` 로 적었다. 멈춤이 카드를 닫지 않았으므로, 남은 카드를
  나중에 누르거나 그 카드의 시간이 다 되면 끝낼 턴도 없는 세션이 "작업 중" 에 묶이고 그 뒤의 메시지가 전달되지 않았다.
- 회귀: `agent-session-stop.test.mjs`(가짜 어댑터로 Claude · Codex · OpenCode · Hermes).

### 로그인을 받지 못한 세션

매니저는 프로세스를 띄우기 전에 계정의 로그인(git · npm 등, [Credential env](agent-manager.md#credential-env-for-agent-runs))과
[세션 MCP 서버](session-mcp-servers.md)를 서버에 묻는다. 답이 없거나 연결이 끊기거나 서버 오류면 짧게 세 번까지 묻는다(한 번에 5초, 사이 0.5초와 1.5초 — 길어야 17초).

- 그래도 못 받으면 **세션은 그대로 연다.** 로그인이 필요 없는 일도 많고, 사람이 보고 정할 수 있다. 전사에 `system{code:'logins_missing'}` 이
  남고, 상태의 `logins_missing`(까닭)으로 화면 위쪽에 안내와 **다시 시작** 버튼이 뜬다. 로그인은 프로세스의 env 라 다시 띄워야 들어간다.
  아직 대화가 없는 세션은 기록이 없어 CLI 가 다시 열지 못하므로 버튼이 **다시 열기**다: 같은 폴더와 설정으로 새 세션을 열고 빈 세션은 닫는다.
  MCP 의 `open_session` 과 `get_session_info` 도 같은 값을 준다.
- **자동 실행은 시작 실패로 친다.** op `open`·`prompt` 에 `require_logins` 를 실으면 매니저가 프로세스를 띄우지 않고
  `logins_unavailable` 로 답한다. 안내를 볼 사람이 없고, 일을 다 해 놓고 push 에서 막히며, 까닭은 대개 곧 풀린다.
  쉬었다가 다시 하는 편이 낫다([자동 실행](auto-runs.md)).
- 까닭에는 실패의 종류만 적는다(`no answer within 5s, 3 tries`, `HTTP 503, 3 tries`). 답의 내용은 로그에도 남기지 않는다.
- 회귀: `agent-env-credentials.test.mjs`, `agent-session-logins.test.mjs`, 서버 `session-open.test.mjs` · `auto-runs-ends.test.mjs`.

### 세션을 닫을 때 도는 턴

닫기 · 재시작 · 매니저 종료(업데이트)로 끊긴 턴은 실패가 아니라 **취소**다 — `turn{phase:'finished', stop_reason:'cancelled'}`,
`last_error` 없음. 오류로 알리면 끊긴 작업이 실패로 보고되고, 이어서 끝낸 결과가 맡긴 operator 에게 가지 않는다
([보낸 작업의 결과](voice-operator.md#보낸-작업의-결과--재시작해도-맡긴-operator-에게-돌아온다-2026-12-26)).

- 매니저는 `session/cancel` 과 `session/close` 를 보내고, 그 턴이 끝나기를 최대 5초(`CLOSE_TURN_GRACE_MS`) 기다린 뒤 프로세스를
  내린다. 닫기의 답은 턴이 끝났다는 뜻이 아니다: codex 는 턴을 끝낸 뒤에 답하지만, opencode 는 곧바로 답하고 턴은 그 뒤에
  끝나며, hermes 는 `session/close` 를 모른다. 5초 안에 끝나지 않아도 취소로 알린다.
- systemd 는 종료 신호를 서비스의 모든 프로세스에 보내므로 어댑터가 먼저 죽기도 한다. 매니저가 내려가기 시작한 뒤에
  (`noteShutdown`) 죽은 어댑터의 턴도 취소다.
- 어댑터가 스스로 죽은 턴(`acp_process_exited`)과 멎어서 멈춘 턴(`turn_stalled`)은 그대로 오류다.
- 회귀: `agent-session-runner.test.mjs`(늦게 끝나는 턴 · 답하지 않는 어댑터 · 닫기와 재시작 · 먼저 죽은 어댑터),
  `voice-operator-restart.test.mjs`(옛 매니저가 오류로 알린 끊김).

### 세션 잠금 (`already has an active writer`)

codex 는 스레드마다 writer 잠금을 건다(`<CODEX_HOME>/thread-writer-locks/<thread-id>.lock`). 그 스레드가
장비의 터미널이나 Codex 데스크톱 앱에서 열려 있으면 AWB 의 재개는 `thread … already has an active writer`
로 거절된다. 잠금 파일은 **0바이트**라 안에 주인 정보가 없다 — 그래서 매니저가 OS 에 직접 묻는다
(`apps/agent-manager/src/lib/file-lock-holders.ts`: Windows 는 Restart Manager `rstrtmgr.dll`, POSIX 는
`lsof` + `ps`). 조회는 절대 던지지 않는다: 못 알아내면 빈 목록이고, 그것은 "아무도 안 쥐었다" 가 아니라
**"모른다"** 로 취급한다.

잠금 파일의 위치는 CLI 모듈이 선언한다(`CliSessionSpec.lockRelativePath`) — 러너에 `if (cli === 'codex')`
를 두지 않는다. 선언하지 않은 CLI 에는 잠금 주인이라는 개념이 없다고 보고 강제 열기를 제공하지 않는다.

회복 정책은 **기본 안전 + 확인 후 강제** 다 (`selectKillTargets()` 한 곳에 있다):

| 잠금 주인 | 기본 Connect | 확인을 거친 `force` |
| --- | --- | --- |
| AWB 가 띄운 ACP 어댑터 (`codex-acp` 등) | 묻지 않고 정리하고 **한 번** 재시도 | 같음 |
| 그 밖의 프로세스 (Codex 앱, 터미널 codex) | 건드리지 않는다. 이름·PID 를 오류 문구에 실어 보낸다 (`resume_locked_external`) | 종료하고 재시도 |
| 매니저 자신 | 대상 아님 | 대상 아님 |
| 못 알아냄 | `resume_locked` — "그 장비에서 닫아라". 강제 열기를 내놓지 않는다 | — |

외부 프로세스를 자동으로 죽이지 않는 이유는 측정된 사실이다: ralf 에서 잠금 주인은 스레드 전용 프로세스가
아니라 Codex 앱의 공용 `codex.exe … app-server` 였다. 죽이면 이 세션 하나가 아니라 그 앱의 **다른 대화까지**
끊긴다. 그래서 화면(`SessionsPage`)은 `resume_locked_external` 일 때만 "강제로 열기…" 를 띄우고, 매니저가
말한 주인의 이름·PID 를 그대로 담은 확인 대화상자를 거친 뒤에야 `force: true` 를 보낸다. 자동 연결과 평범한
Connect 는 절대 `force` 를 켜지 않는다 — 페이지를 여는 것만으로 운영자의 앱이 죽으면 안 된다.

잠금 조회는 재개가 실제로 거절된 뒤에만 돈다(Windows 의 PowerShell 왕복이 1초 가까이 걸린다). 정상 Connect
경로에는 비용이 없다.

### 긴 세션 (기록 창과 라이브 창)

기록 파일은 몇 GB 까지 자란다(실측 2026-12-26: codex rollout 3.75GB, 한 턴이 1GB, 한 줄이 61MB). 어느 쪽도 통째로 다루지 않는다.

- **매니저**: Claude·Codex 기록은 **요청받은 페이지만큼만** 파일 끝(또는 커서)에서부터 거꾸로 읽는다. 자세한 규칙은 아래
  [기록 읽기](#기록-읽기-claude--codex-의-큰-파일)에 있다.
- **화면**: 라이브 행도 `LIVE_EVENT_WINDOW`(4000)을 넘으면 앞에서 버리고 `Earlier messages trimmed (N events)` 한 줄을
  남긴다(마커는 항상 하나, 누적 개수만 올라간다). 상한이 없으면 오래 켜 둔 세션에서 배열이 무한히 자라고
  매 스트림 청크마다 전체를 다시 접느라(`buildTranscript`) 점점 느려진다.

### 어댑터의 MCP 연결 알림 (`mcp_startup.<server>`)

codex-acp 는 주입된 MCP 서버의 연결 결과를 **update 가 따라오지 않는 한 번짜리 `tool_call`** 로 알린다
(`toolCallId: 'mcp_startup.awb'`, 새 버전은 뒤에 `.<uuid>` 가 더 붙는다. `title: 'mcp__awb__startup'`, status 가 곧 결과). 게다가 이 알림은
`session/new` **응답보다 먼저** 온다. 그래서 두 가지가 겹쳐 있었다:

- 상태를 버리고 중계하면 update 가 영원히 오지 않으므로 카드가 계속 "running" 으로 남는다. 이건 에이전트가 한
  일이 아니라 세션이 열리는 과정이므로 **카드로 만들지 않는다** — 성공은 조용히 버리고, 실패만 "이 서버의 툴을
  못 쓴다" 는 사실이라 `system` 행으로 남긴다. 계정이 등록한 서버는 매니저가 먼저 접속해 보고 까닭과 함께
  `mcp_servers_missing` 행으로 알리므로([세션 MCP 서버](session-mcp-servers.md#연결되지-않는-서버)), 그 서버의 실패는 여기서 다시 적지 않는다.
- 세션 id 를 알기 전의 행은 보낼 곳이 없다. 예전엔 seq 만 올리고 버려서 이후 행의 seq 가 한 칸씩 어긋났고,
  UI 의 유실 감지(`hasSeqGap`)가 계속 재조회를 돌게 했다. 지금은 `preSessionEvents` 에 모아 뒀다가 세션이 열리는
  즉시 순서대로 내보낸다.

그 실패의 실제 원인이었던 것: AWB 의 MCP 게이트가 `X-AWB-Client-Type: agent-session` 을 면제 목록에 넣지 않아
세션마다 handshake 가 `schemaVersion mismatch` 로 실패했다. CLI 네이티브 MCP 클라이언트는 AWB 확장 capability 를
모르므로 subagent / managed-subagent / runtime-child 와 같은 면제다(`mcp-schema-version.test.mjs` 가 네 종류를 모두 고정).

### 기록 읽기 (Claude · Codex 의 큰 파일)

예전에는 요청마다 파일을 처음부터 끝까지 풀고 마지막 4000건을 남겼다. 시간이 파일 크기에 비례해서 0.7GB 를 넘는 세션은 서버의
조회 제한(40초) 안에 한 번도 답하지 못했다. 지금은 필요한 구간만 읽는다(`apps/agent-manager/src/lib/transcript-pages.ts`,
줄 읽기는 `transcript-file.ts`, CLI 별 풀이는 `clis/<cli>/transcript.ts`). 여는 시간과 메모리는 파일 크기와 무관하다.

- **이벤트 id 는 파일 안의 위치다**: `<세션>:b<줄의 바이트 위치>.<줄 안의 순서>`. 끝에 `u` 가 붙은 것은 사용량 줄, `e<파일 크기>` 는
  파일 끝에서 닫은 것(진행 중인 턴의 사용량)이다. 앞을 읽지 않고도 알 수 있고 파일이 뒤로 자라도 그대로라서, 화면이 라이브 행과
  중복을 거르고 어느 이벤트의 id 든 커서로 쓸 수 있다. 줄 시작이 아닌 위치(바뀐 파일)는 `history_cursor_expired` 다.
- **풀이 규칙은 하나다**: 파서는 줄을 차례로 받는 상태 기계이고, 전체든 구간이든 같은 것을 쓴다. 구간은 1MiB 에서 네 배씩(32MiB 까지)
  넓히며 거꾸로 이어 붙이고, 앞줄이 있어야 풀리는 항목을 위해 조금 앞(최대 8MiB)에서 읽기 시작한다. 뒷줄이 앞 이벤트를 고치는
  항목(codex 알림)이 남아 있으면 조금 더 읽는다.
- **페이지보다 앞에서 시작한 턴**은 이름과 사용량을 따로 찾는다. 사용량은 턴의 호출을 모두 더한 값이라 Claude 는 턴의 시작까지
  거꾸로 읽는다(훑은 구간은 기억한다). 6초 안에 못 찾으면 그 사용량 줄을 뺀다 — 일부만 더한 수를 보이지 않는다. 다음 조회는 훑은 곳부터 잇는다.
- **한 요청이 읽는 양**: 이벤트를 찾은 뒤에는 256MiB 또는 2.5초에서 멈추고 찾은 만큼 준다(덜 찬 페이지일 수 있고, 다음 페이지가 이어
  읽는다). 한 건도 없으면 20초까지 읽는다. 같은 파일의 요청은 차례로 읽고, 똑같은 요청은 한 번 읽어 나눈다(파일이 자라면 나누지 않는다).
- **과거의 끝은 파일의 처음이다**: 4000건/6MiB 창은 페이지를 모르는 옛 서버의 요청에만 남아 있다. 32MiB 를 넘는 기록이면 앞을 세지
  않으므로 생략 안내에 건수가 없다(`Earlier history omitted.`).
- **업데이트 전의 커서**(`<세션>:<앞에서부터 센 번호>`)도 받는다. 처음부터 세어 위치를 찾고, 28초 안에 못 찾으면 오류 대신
  `Reload this session to read earlier history.` 한 줄을 준다.
- 192MiB 를 넘는 한 줄은 풀지 않고 크기를 적은 `system` 행으로 보인다.
- 회귀: `transcript-pages.test.mjs` 가 합성 기록을 작은 페이지부터 큰 페이지까지 읽어 예전 전체 풀이
  (`test/fixtures/legacy-transcript-reader.mjs`)와 이벤트별로 견준다. 풀이 규칙을 일부러 바꾸면 그 사본도 함께 고친다. 1GB 를 넘는 비교는
  `AWB_LARGE_TRANSCRIPT_TEST=1` 로 따로 돌린다(디스크 1.4GB, 몇 분). opencode 는 자기 DB 에 물어보므로 이 경로를 쓰지 않는다.

### 긴 기록 (history 응답 크기)

기록 응답은 서버의 JSON 본문 상한(10MB)을 넘으면 413 으로 버려지고, 화면은 40초 뒤 타임아웃 에러만 본다.
실측(ralf codex 세션): 응답이 **21.16MiB**, 개별 `tool_update` 하나가 1.37MB 였다. 원인은 codex 의 tool 출력이
문자열이 아니라 content block **배열**로 와서 `truncate(...)` 갈래를 비껴간 것이다. 그래서:

- payload 크기 정리는 CLI 별 파서가 아니라 이벤트를 담는 **한 곳**에서 한다(`boundHistoryPayload`) — 갈래마다 자르면
  한 곳만 빠뜨려도 응답 전체가 죽는다. 문자열은 자르고, 배열·객체는 개수를 제한하고, 그래도 크면 미리보기로 대체한다.
- 마지막 방어선으로 응답 전체를 바이트로 자른다(`fitHistoryBytes`, 6MiB). **오래된 것부터** 버려 최근 대화를 지키고,
  한 건도 못 담을 만큼 큰 이벤트만 있어도 최소 한 건은 남긴다. 버린 건수는 기존 `Earlier history omitted` 안내에 합산된다.

같은 파일 기준 응답이 21.16MiB → 2.41MiB 로 줄고 786건이 모두 남는다.

화면은 `history_page_bytes: 128KiB`로 최근 페이지부터 받고,
`next_before`가 있으면 대화를 위로 스크롤해 상단 120px 안에 도달할 때 다음 과거 페이지를 자동으로
`GET …/sessions/:id?before=<event-id>`로 읽는다. **이전 기록 더 보기** 버튼도 같은 요청을 사용한다.
읽는 동안 중복 요청을 막고, 응답을 앞에 붙이기 직전의 화면 위치를 기준으로 보정한다. 그 사이 도착한
라이브 답변을 과거 페이지로 오인해 화면을 밀지 않는다. 실패하면 기존 내용을 유지하며 사유와 재시도 버튼을 보인다.
SSE의 `history_before`는 네이티브 이벤트 id라 새 턴이 뒤에 추가되어도 페이지 경계가 밀리지 않는다.
구버전 매니저의 커서 없는 응답도 읽을 수 있다.

오른쪽 말풍선은 사용자가 친 글과 말한 것뿐이다. 다른 세션이나 연결된 앱이 보낸 메시지는 왼쪽 카드에 보낸 쪽(호스트 · CLI ·
세션 제목 — 누르면 그 세션이 열린다 — 또는 앱 이름)과 본문만 보이고, 작업 보고·위임·AWB 의 자동 지시도 이름표를 단 왼쪽 카드다.
CLI 기록에는 글만 남아 화면은 글머리로 보낸 쪽을 알아본다(`sessionTranscript.logic.ts` 의 `relayedPrompt`). 서버가 쓰는 글머리
(`agent-sessions/session-message-text.ts`)를 바꾸면 같이 바꾼다. 첫 줄만 옮겨 적은 글은 사용자의 말로 남는다.

직접 입력하거나 음성으로 보낸 마지막 메시지가 화면을 벗어나면 대화 위에 **마지막 입력** 한 줄이 나타난다.
누르면 읽던 위치에서 전문을 확인할 수 있다. **대화에서 보기**를 누르면 원래 말풍선으로 이동하고,
**↓ 최신으로**를 누르면 최신 답변으로 돌아간다. 작업 보고, 위임, 자동 재개, 다른 세션과 앱이 보낸 메시지는 건너뛴다.
현재 페이지에 입력이 없으면 **마지막 입력 보기**를 눌렀을 때만 이전 페이지를 차례로 찾는다.
창을 닫으면 다음 페이지 조회를 멈춘다.

2026-11-15 Ralf에서는 3.08MiB 기록(압축 후 786KB)의 응답 처리가 요청 후 44.3초에 이뤄졌다.
매니저는 이미 전송 제한 30초, 서버는 조회 제한 40초를 넘겨 응답을 버렸고 사용자는 503을 봤다.
목록·정보·기록·열기 응답은 같은 request id의 **결과 전송만** 제한된 시간 안에 재시도한다(작업 재실행 없음).
기록 페이지는 전송 실패 시 64KiB, 16KiB로 줄이고 새 커서를 반환해 과거 기록을 잃지 않는다.
이미지와 미리보기 파일은 화면 근처에서 최대 3건씩 읽으며, 화면을 떠나면 진행·대기 중 요청을 취소한다.

#### 본문 상한은 AWB 서버만 두는 게 아니다 (RPC 응답 413)

6MiB 상한만으로는 부족했다. 원격 설치본에서 89MB(이미지 107장) 세션이 한 시간 동안 열리지 않았고, 매니저 로그에는
`rpc(...) POST failed: HTTP 413` 이 56번 남았다. 응답이 413 으로 버려지면 서버는 답을 받지 못해 화면은 매번
타임아웃(history 40초)만 본다. 본문 상한을 두는 곳은 둘이다:

- **AWB 서버** — 일반 JSON 상한은 10MB 인데, 매니저가 정상적으로 보내는 가장 큰 응답은 이미지 한 조각(8MiB →
  base64 10.7MiB)이라 그보다 컸다. RPC 응답 경로(`/api/agent/sessions/rpc`)만 16MB 로 받는다(`http-body-parsers.ts`).
- **서버 앞의 프록시** — nginx 기본 `client_max_body_size` 는 1MB 다. AWB 가 정할 수 없는 값이다.

그래서 매니저는:

- 64KiB 넘는 RPC 응답을 **gzip**(`Content-Encoding: gzip`)으로 보낸다. 서버의 json 파서가 풀어 읽고, 상한은 푼 크기로
  잰다. 기록은 글자라 실측 5.29MiB → 1.37MiB 로 준다. 압축 본문을 거절하는 중간 장비(415)에는 원문으로 다시 보낸다.
- 413 이면 history 는 이미 읽은 창을 **더 작게 다시 접어**(`refitHistory`, 2MiB → 512KiB → 128KiB) 보낸다. 최근 것을 지키고
  생략 수는 맨 앞 안내에 합산된다. 기록 파일을 다시 파싱하지 않는다.
- 끝내 못 보내는 응답(이미지 등)은 `too_large`(서버가 413 으로 옮긴다)로 바꿔 보내 화면이 바로 이유를 본다.
- 로그 라벨에 op 와 크기를 남긴다(`rpc(1a2b3c4d history 5.29MiB gzip)`) — 예전 로그로는 어느 요청이 거절됐는지 알 수 없었다.

### 거대한 메시지

어댑터가 tool 출력을 알림 **한 줄**로 보내는데, 큰 파일 읽기나 긴 명령 출력이면 기본 상한(4MiB)을 넘는다.
예전엔 그 줄 하나가 `acp_message_too_large` 로 스트림을 죽여 프로세스가 SIGTERM 으로 내려갔다(턴은 error 로 끝났다).
개행이 곧 재동기화 지점이므로 **그 줄만 버리면** 나머지는 멀쩡하다 — 세션 어댑터는 상한을 64MiB 로 올리고
`skipOversizedLines` 로 넘치는 줄을 건너뛴 뒤, 몇 MiB 를 버렸는지 `system` 행으로 알린다. 기본값은 예전대로
치명적 오류다(hermes 런타임의 엄격한 계약을 바꾸지 않는다). 청크로 쪼개져 오는 줄도 한 번만 보고한다.

일반 tool_call 도 초기 status 를 그대로 싣는다(`tool_call.payload.status`) — 기록(codex rollout)의 호출 행에도
자기 status 가 있으므로, 결과 행이 없는 호출(중단된 턴 등)이 "running" 으로 굳지 않는다.
- 매니저는 프로세스가 죽으면 턴 중이었어도 무조건 `status: idle` 을 보내고, 미결 permission 은
  `permission_decision{outcome:'cancelled', decided_by:'system'}` 로 닫는다(close 도 같다). `stopAll` 은 이미 죽은
  세션의 마지막 전송을 최대 3s 기다린다.
- 미결 permission 요청은 CLI 홈 파일에 없으므로(SSE 로만 흘렀다) `history` RPC 가 기록 끝에 **같은 id** 로 다시 실어 보낸다.
  화면은 "승인 대기" 인데 카드가 없으면 한 번 다시 읽고(`SessionView`), 매니저 답에 따라 카드가 생기거나 idle 이 된다.
- 새 세션 모달은 **열릴 때만** 기본 호스트/CLI/cwd 를 채운다. `hosts` 는 매니저 하트비트마다 새 배열로 내려오므로 그것을
  초기화 트리거로 쓰면 사용자가 고르던 호스트·cwd·제목이 30초 간격으로 되돌아간다(`new-session-modal-host-refresh.test.mjs`).

## 이미지 (`image` 이벤트 · `image` RPC)

에이전트가 내보낸 이미지를 전사에 그린다. ACP 는 이미 실어 보내고 있었고 AWB 가 버렸다 —
`acp-client.ts` 가 content block 에서 `.text` 만 읽었기 때문에 **이미지 블록은 조용히
사라졌다**(실측: "이미지를 보여달라" 고 해도 아무것도 안 나왔다). 어댑터가 실제로 보내는
모양은 `agent_message_chunk` 의 `content: {type:'image', data:<base64>, mimeType}` 이고,
tool 결과 이미지(PNG 를 Read 한 경우)도 같은 모양으로 변환된다. **MCP 를 따로 만들 필요가
없다** — 파이프라인을 고치면 어댑터가 이미지를 내보내는 모든 CLI 에 공통으로 적용되고,
에이전트가 "표시 툴을 부르기로 선택" 할 필요도 없다.

이미지는 **세 군데**에서 온다 — 셋 다 같은 `image` 이벤트로 접힌다:
- `agent_message_chunk` 의 `{type:'image'}` content (에이전트가 직접 내보낸 이미지)
- **tool 결과** — `tool_call_update.content[]` 의 `{type:'content', content:{type:'image', data, mimeType}}`.
  PNG 를 Read 한 경우가 이것이다. 예전에는 `rawOutput` 만 읽어 이미지가 사라지고 옆의 모델용 주석
  (`[Image: original 3437x674, displayed at 2000x392 …]`)만 보였다. 이미지는 그 tool 카드 **바로 뒤**에
  그리고(`tool_call_id` 를 싣는다), `rawOutput` 의 base64 는 걷어내 출력이 상한에 걸리지 않게 한다.
- **기록** — 세션을 다시 열면 매니저가 CLI 홈에 남은 이미지 바이트를 읽어 같은 세션의 이미지 참조를 복원한다.
  Claude는 사용자 메시지와 `tool_result`의 이미지 블록을 읽는다. Codex는 메시지와 도구 결과의
  `input_image`, 이미지 생성 결과를 읽고, 같은 그림이 도구 결과와 생성 완료 기록 양쪽에 있으면 한 번만 표시한다.

Codex의 `view_image`는 ACP에서 경로만 담긴 완료 카드로 끝날 수 있다. 매니저는 비동기 질문과
같은 방식으로 rollout에 새로 추가된 부분을 읽어 도구 결과의 `input_image`를 실시간으로 보낸다.
`exec` 안에서 실행한 호출은 `item_completed`의 `ImageView`로 카드를 복원한다. 한 번 읽고 한 장을
반환했다면 해당 카드에 이미지를 연결한다. 여러 결과의 대응이 불분명하면 바깥 호출 ID를 유지한다.
화면은 뒤늦게 온 그림도 같은 턴의 해당 도구 아래에 놓는다.

새 매니저는 `image_source: "rollout"`을 표시하고 화면은 당시의 그림을 쓴다. 이 표시와 이미지가
모두 없는 구버전의 완료된 `View Image` 읽기 카드에서는 제목과 입력의 로컬 이미지 절대 경로가
일치할 때만 `local_image`로 현재 파일을 미리 본다. 원본을 옮기거나 수정했다면 결과가 달라질 수 있다.

참조는 **내용 주소**(base64 의 sha256 앞 32자)다 — 라이브로 받은 것과 기록에서 다시 읽은 것이 같은
참조가 되어 두 번 저장하지 않고, 같은 tool 결과가 업데이트로 다시 와도 한 번만 그린다.

**바이트는 이벤트에 싣지 않는다.** base64 는 원본의 1.33배라 스크린샷 한 장이 payload
상한(`AGENT_SESSION_EVENT_PAYLOAD_MAX_CHARS`)을 넘기고, 넘기면 `{truncated:true}` 로 바뀌어
또 사라진다. 그래서 흐름은 이렇다:

1. 매니저가 바이트를 자기 scratch(`session-images/<cli>/<sessionId>/<ref>`)에 쓰고,
   이벤트는 `{image_ref, mime_type, size}` 만 싣는다. 어댑터가 URL 로 준 외부 이미지는
   `{uri}` 만 싣는다(가져올 바이트가 없다). 에이전트의 출력 이미지가 8MiB를 넘으면 system 줄로 알린다.
   사용자가 올린 이미지는 아래 프롬프트 첨부 한도를 따른다.
2. **이벤트는 동기로 찍는다.** 파일 쓰기를 await 한 뒤 enqueue 하면 seq 가 늦게 매겨져
   이미지가 전사 맨 뒤로 밀린다(문장 중간의 그림이 대화 끝에 붙는다 — 회귀 테스트가 고정).
   쓰기 완료 전에 화면이 요청할 수 있으므로 `readStoredImage` 가 그 약속을 기다린다.
3. 화면은 `GET /api/agent-sessions/hosts/:managerId/:cli/sessions/:sessionId/image/:ref` 로
   바이트를 받는다. 서버는 `image` RPC에 `offset`을 담아 최대 8MiB씩 읽고 하나의 응답으로 스트리밍한다.
   매니저의 `{base64, offset, size}`에서 위치와 총 크기를 검사한다. 구버전의 `{base64}`는 한 조각으로 처리한다.
   `image`·`local_image`·`local_video`·`local_model`·`report_media`를 포함한 모든 세션 RPC payload 에 검증된 Host 소유 `account_id` 를
   반드시 싣는다. SSE envelope 에만 소유권이 있으면 매니저는 빈 payload 소유권을 거절한다.
   재연결 재전송도 같은 계정을 유지한다(`test/agent-session-media-ownership.test.mjs`).
4. 클라이언트는 그 응답을 **Blob URL** 로 바꿔 `<img>` 에 쓴다. `<img src>` 는 Authorization
   헤더를 못 보내는데, 토큰을 주소에 싣는 두 번째 인증 경로는 만들지
   않았다(로그·referrer 로 샌다) — 엔드포인트는 기존 가드(`agent_sessions.use`)를 그대로
   통과하고, Blob URL 은 컴포넌트 unmount 때 revoke 한다.
5. 그림을 누르면 열리는 **큰 화면의 ← → 는 대화에 놓인 순서**다(`sessionGallery.tsx`). 화면 가까이 있는 것부터
   읽으므로 도착 순서는 대화 순서와 다르다 — 각 그림·영상이 자기 자리에 `data-session-media` 를 달고, 열 때와 넘길
   때마다 그 자리들로 순서를 정한다. 아직 읽지 않은 이웃은 큰 화면이 직접 읽고(보고 있는 것이 먼저), 양 끝에서 멈춘다.

### 호스트의 localhost 웹페이지 열기

다른 기기에서 같은 계정으로 AWB에 로그인하고 해당 세션을 연다. 세션 메뉴의 **로컬 웹 미리보기**를 누르거나 에이전트 답변의 `http://localhost:5173/demo` 같은 링크를 누른다. 새 탭에 표시된 호스트 주소를 확인하고 **미리보기 열기**를 누르면 그 페이지로 이동한다. 하위 경로, 쿼리, 해시로 시작하는 SPA 경로와 같은 출처의 CSS·JavaScript·이미지도 열린다. 다른 기기에서는 그 기기의 AWB 세션에서 다시 연다.

설치는 두 곳에서 한 번씩 설정한다.

1. AWB를 운영하는 쪽에서 **로그인 사이트와 등록 도메인이 다른** 미리보기 도메인을 준비한다. 예를 들어 로그인이 `awb.example.com`이면 `*.preview.example.net`의 DNS와 TLS 인증서를 구성한다. HTTPS 역방향 프록시에서 이 와일드카드의 **모든 경로**를 기존 AWB 서버(기본 7701)로 전달하고 원래 `Host` 헤더를 보존한다. AWB 서버에 `AWB_PREVIEW_DOMAIN=preview.example.net`을 설정하고 재시작한다. 이 값에는 스킴·포트·와일드카드를 넣지 않는다. 프록시는 이 도메인의 응답을 캐시하지 않도록 설정한다.
2. 에이전트 컴퓨터의 `$AWB_AGENT_MANAGER_HOME/config.json`(기본 `~/.config/awb-agent-manager/config.json`)에 기존 설정을 유지하면서 `"web_preview_ports": [5173, 3000]`처럼 **미리보기를 허용할 웹 서버의 포트만** 추가하고 Agent Manager를 재시작한다. 기본 허용 목록은 비어 있다. 포트를 허용하면 그 포트의 모든 경로를 조회할 수 있으므로 미리보기용 웹앱에는 전용 포트를 쓴다. 웹 서버는 `127.0.0.1` 또는 `::1`에 바인딩하면 된다. 매니저가 기존 AWB 연결로 응답하므로 에이전트 컴퓨터에 인바운드 방화벽 규칙을 추가할 필요가 없다.

각 미리보기는 임의의 HTTPS 호스트명과 15분짜리 전용 쿠키를 쓴다. AWB는 1회용 코드를 폼 본문으로 전달하며 이 코드는 1분 뒤 만료된다. 매 요청에서 로그인, `agent_sessions.use`, Account와 Runtime Host 소유권 및 포트 허용 여부를 확인한다. 로그아웃 또는 세션의 미리보기 화면에서 **이 세션의 미리보기 종료**를 누르면 이후 요청이 차단된다. 뷰어 URL만 복사해서는 다른 브라우저에서 열 수 없다.

매니저는 선택한 루프백 포트로 HTTP(S) GET·HEAD만 보낸다. 로컬 HTTPS 서버는 해당 호스트명과 일치하고 매니저가 신뢰하는 인증서가 필요하다. 브라우저의 인증 헤더·쿠키, 로컬 앱의 응답 쿠키를 전달하지 않는다. 상대 경로와 루트 기준 경로는 그대로 쓰고, 로컬 서버의 같은 출처 리디렉션은 미리보기 주소로 바꾼다. 리소스는 건당 최대 8 MiB이며 외부 출처의 리소스, 쓰기 API, WebSocket/HMR, 서비스 워커를 사용하는 기능은 지원하지 않는다. 변경된 페이지는 새로고침해서 확인한다.

#### 상호작용이 필요한 내부 웹앱

AWB 서버와 같은 장비에서 구동하는 앱은 운영자가 특정 네이티브 세션에 등록할 수 있다. 해당 세션의 **로컬 웹 미리보기**에서 앱 이름이 붙은 **열기** 버튼을 누른다. 외부 기기에서는 AWB의 기존 HTTPS 주소를 사용한다.

운영자는 서버의 `$AWB_DATA_DIR/session-web-apps.json`에 등록 내용을 저장한다. 다른 경로는 `AWB_SESSION_WEB_APPS_FILE`로 지정한다. `document`는 등록 파일 디렉터리 아래의 단일 HTML 파일이며 스크립트, 스타일, 그림과 글꼴을 포함한다. `origin`에는 AWB 서버 장비에 바인딩된 숫자 IP 주소와 서비스 포트를 적는다. 아래 ID는 해당 Account, Runtime Host, 네이티브 세션의 실제 값으로 채운다.

```json
{
  "apps": [{
    "id": "harbor", "name": "잔향항",
    "account_id": "<account-id>", "manager_id": "<host-id>", "cli": "codex", "session_id": "<session-id>",
    "origin": "http://127.0.0.1:7712", "document": "web-apps/harbor.html",
    "routes": ["/api/harbor/join", "/api/harbor/profile", "/api/harbor/pulse", "/api/harbor/command"],
    "cookie": "echo_harbor_crew"
  }]
}
```

앱은 독립된 브라우저 샌드박스에서 실행된다. 같은 앱 경로에 보내는 JSON `fetch` POST 중 `routes`에 등록한 경로만 서버로 전달한다. 선택 항목인 `cookie`는 앱이 발급한 쿠키 하나를 지정한다. AWB는 이를 사용자·세션·앱별로 암호화해 브라우저에 HttpOnly 쿠키로 보관하므로, 같은 브라우저로 다시 들어가면 기존 게임 주민으로 이어진다. 로그인과 세션 권한은 매 요청마다 확인한다. 앱을 닫거나 15분 동안 요청이 없으면 다시 열어야 한다. 등록에서 앱을 제거하면 이후 요청은 차단된다.

### 답에 경로로 적은 미리보기 파일 (`local_image` RPC)

위 세 출처와 달리 바이트가 **아예 오지 않는** 경우다. Codex 는 그림을 보여 줄 때 답 텍스트에
`![변경된 대장간 UI](E:/Repository/…/town_forge_weapons.png)` 처럼 **장비의 로컬 경로**를 적고,
Codex 데스크톱 앱은 그 경로를 자기 장비 파일로 읽어 그린다 — 앱이 곧 에이전트 장비라서다.
html/md 보고서(`[결과](./report.html)`, `![결과](./notes.md)` — `!` 유무와 무관)도 같은 모양으로
온다. AWB 화면은 다른 장비에 있으므로 경로만으로는 아무것도 못 그리고, 예전에는 문법 그대로 글자로 보였다.
이 갈래는 특정 CLI 분기가 아니라 assistant 텍스트 공통 처리라 codex·claude·opencode 모두에 적용된다.

1. 클라이언트 `sessions/markdownImages.ts` 가 assistant 답에서 미리보기 참조를 떼어 낸다
   (인증된 로컬 미리보기 경로를 유지하고, 나머지 텍스트는 `Markdown`으로 그린다).
   `![비교](./river.jpg)`와 로컬 이미지 파일 링크 `[역광 비교](./low-sun.png)`는 대화 안에서 그림으로 표시한다.
   `[![비교](./river.jpg)](./river.png)`는 JPG를 미리보기로 표시하고, 누르거나 갤러리에서 선택하면
   원본 PNG를 불러온다. 다운로드와 복사에는 열린 원본을 쓴다. html/md 로컬 경로는 `file` 세그먼트로 떼어 낸다.
   코드 펜스·인라인 코드·수식 안은 건너뛰고, 닫히지 않은(스트리밍 중) 문법은 아직 글이다.
   에이전트가 실제로 쓰는 모양을 다 받는다 — 드라이브 문자, `\`, 공백(그대로/`%20`/`<…>`),
   `"title"`, 괄호 든 파일명, `file://`, `/E:/`. http(s) 는 그대로 `<img>`, 그 밖의 스킴은 글로 둔다.
   원격 http(s) 의 html/md 는 떼지 않는다(브라우저 직접 fetch 의 CORS·프레이밍 문제로 세션 전사 범위 밖).
2. 로컬 경로는 `GET …/sessions/:sessionId/local-image?path=&cwd=` → 서버가 `local_image` RPC
   (`{image_path, cwd}`)로 매니저에 묻는다. 상대 경로의 기준은 살아 있는 세션의 cwd, 없으면 화면이 아는 cwd.
3. 매니저(`session-local-image.ts`)는 **미리보기 파일만** 읽는다 — 이미지(확장자 화이트리스트와 매직 바이트를
   둘 다 통과해야 하고, 이름만 `.png` 인 텍스트는 거절)와 html/md(확장자 + 텍스트 확인 — NUL 바이트가
   있으면 바이너리로 보고 거절). 8MB 상한은 이미지와 같다. SVG 는 받지 않는다: Blob URL 은
   AWB origin 을 물려받으므로 새 탭에서 연 SVG 의 스크립트가 AWB origin 으로 돈다. 임의 파일 읽기
   통로가 아니다. 실패는 코드로 답하고(`not_found` 404 · `not_image` 415 · `too_large` 413 ·
   `invalid_path` 400) 화면은 그 사유와 경로를 그 자리에 그대로 보인다 — 미리보기가 조용히 빠지면
   에이전트가 무엇을 보여 주려 했는지조차 사라진다. 이 op 을 모르는 구버전 매니저는 501 `manager_outdated`.
   같은 `local_image` op·같은 에러 코드를 쓰므로, 낡은 매니저는 html/md 를 `not_image` 로 거절할 뿐 깨지지 않는다.
4. 응답은 `Cache-Control: no-store` — `image/:ref` 와 달리 내용 주소가 아니다. 같은 경로의 파일은
   다시 그려질 수 있고, Codex 앱은 경로로 캐시해 덮어쓴 스크린샷을 옛 그림으로 보여 준 버그가 있었다.
5. 화면(`SessionTranscript`)은 정적 HTML을 `sandbox=""` iframe의 `srcDoc`으로 표시한다.
   인라인 스크립트, 이벤트 핸들러 또는 원본 이미지 링크가 있는 보고서는 아래의 격리된 프레임에서 실행한다. 다운로드는 원본 HTML만 저장한다.
   HTML·Markdown 링크의 쿼리와 프래그먼트는 호스트에 보낼 파일 경로에서 제외한다. Markdown은 텍스트로 받아
   카드에 그린다. 서버는 `text/html` 응답에도 `Content-Security-Policy: sandbox`를 적용한다.

#### HTML 보고서에 이미지와 영상 넣기

`[보고서](./out/report.html)`을 세션 답에 적었다면 아래 두 파일은 호스트의 `out/images/`와 `out/videos/`에 둔다.

```html
<img src="./images/chart.png" alt="월별 실적">
<video controls poster="images/chart.png" src="videos/demo.mp4"></video>
```

- HTML과 같은 폴더 또는 그 아래의 상대 경로를 권장한다. `picture`와 `srcset`, 영상의 `source`와 `poster`,
  `style` 속성 및 `<style>`의 배경 이미지도 지원한다. 탭, 보기 선택, 이미지 확대 등은 HTML 안에 JS와 CSS를 넣어 구현한다.
  원본 이미지로 연결하는 링크는 누른 지점을 중심으로 보고서 안에서 확대한다. 다시 누르거나 Esc를 누르면 닫힌다.
  별도 스크립트 파일, 외부 스타일시트, 네트워크로 불러오는 데이터는 사용할 수 없다.
- 보고서 폴더 자체는 `D:\work\.local\Scan1215`처럼 점 폴더에 있어도 된다. 보고서와 미디어가 모두 절대 경로이면
  같은 폴더 접두사를 제거한다. Windows 드라이브 문자와 역슬래시, `file:///D:/…`, Linux·macOS의 `/…`를 처리한다.
  Windows 접두사는 대소문자를 구별하지 않는다. 호스트로 보내는 미디어 경로는 항상 상대 경로다.
- 보고서당 최대 256개를 읽는다. 그림은 PNG·JPEG·GIF·WebP·BMP·AVIF로 8 MiB까지, 영상은 아래 확장자로
  200 MiB까지 지원한다. 재생 가능 여부는 브라우저 코덱에 따라 다르다. 폴더 밖 경로, 하위 숨김 파일·폴더,
  심볼릭 링크를 거치는 경로는 거부한다. `report_media`를 지원하는 Runtime Host 매니저가 세션의 실제 작업 폴더에서
  보고서를 찾고, 파일을 열기 전후의 실제 경로와 파일 식별자, 파일 헤더를 확인한다.

#### 대화형 HTML의 격리와 임시 주소

AWB의 CSP는 인라인 스크립트를 차단하며 페이지에 직접 붙인 `srcDoc`도 이 정책을 물려받는다.
그래서 `/api/agent-sessions/report-frame`은 별도의 CSP를 가진 빈 문서만 내려준다. 이 문서는 같은 사이트의
직접 부모가 한 번 보낸 보고서만 받고 미디어 출처를 해당 보고서의 임시 주소로 좁힌 뒤 안쪽 `srcDoc`을 만든다.
두 프레임 모두 `sandbox="allow-scripts"`만 부여한다. 각 문서는 독립된 opaque origin이므로 부모 DOM, AWB 쿠키와
저장소를 읽지 못한다. AWB로 요청을 전달하는 메시지 통로도 없다. 바깥 프레임의 `frame-src 'none'`은 보고서가
자신의 창을 다른 페이지로 이동시키는 것도 차단한다. 폼 제출, 팝업, 상위 창 이동, 워커와 `fetch`·WebSocket을
막고 인라인 JS와 CSS, 내장 데이터, 해당 폴더의 이미지·영상만 허용한다. 원본 HTML URL에는 계속 `sandbox`를 적용한다.

로그인한 화면이 세션의 `report-media`에 파일 목록을 보내면 정적 보고서는 파일마다 임의 키를 받는다.
대화형 보고서는 빈 목록을 보내고 `report-media/<임시 키>/assets/`를 기준 URL로 쓴다. 선택을 바꾼 뒤 JS가
만드는 이름까지 브라우저가 이 경로 아래에서 해석한다. 이 키는 **해당 보고서 폴더의 허용된 미디어**를 읽는 권한이므로
공유하지 않는다. URL에는 미디어 상대 이름이 들어갈 수 있고 로그인 토큰과 호스트 절대 경로는 넣지 않는다.
서버는 경로와 파일 형식, 로그인 유효성, 계정 소유권과 세션 사용 권한을 확인하고 영상 범위를 최대 2 MiB씩 읽는다.
미리보기가 사라지면 권한을 회수하고 요청이 15분간 없으면 만료한다. 만료된 경우 세션을 다시 연다.

### 답에 적은 영상 (`local_video` RPC · 원격 영상 링크)

에이전트가 렌더한 영상을 보여 주는 모양은 둘이다. 장비의 **경로**(`![데모](./out/demo.mp4)`,
`[녹화](E:/rec/play.webm)`)이거나, 자기 장비의 미리보기 사이트에 올린 **원격 링크** —
`- [#1 다나오 비치 · 0:35](https://…/preview/bohol-dive-1.mp4)` 목록, 맨 URL `▶ https://…/x.mp4`
(실제 쓰임: 다이빙 영상 편집 세션). 확장자는 mp4·m4v·mov·webm·mkv·ogv, 판정은 클라이언트 `markdownImages.ts`.

1. **이미지처럼 전사 안에 썸네일로 보이고, 누르면 그 자리에서 재생한다**(`VideoThumb`). 팝업이 아니다 —
   ⤢ 만 갤러리(`MediaLightbox`, ← → 로 다른 영상·이미지)를 연다. 썸네일은 영상 전체가 아니라 1초 장면 하나다
   (편집본은 페이드 인이라 첫 장면이 검다): 원격은 브라우저가 `#t=1` 을 위해 메타데이터와 그 장면만 범위 요청하고,
   로컬은 앞부분 4MiB 만 받는다(`Range: bytes=0-4194303`) — 색인(moov)이 앞에 있는 mp4(다이빙 렌더본이 그렇다)와
   webm 은 그것만으로 장면이 나온다. 못 그리는 파일(색인이 뒤에 있는 mp4)은 빈 카드다. 썸네일은 화면 가까이 온
   것만 받는다(IntersectionObserver) — 목록에 영상이 열세 편이어도 한꺼번에 받지 않는다. 영상 전체는 누를 때다:
   원격은 그 URL 을 그대로 스트리밍하고, 로컬은 조각을 끝까지 모아(진행률) 재생한다 — 앞부분이 곧 전부면
   다시 받지 않는다. 한 영상을 틀면 재생 중인 다른 영상은 멈춘다.
2. **원격 링크는 글 안에 남는다.** 목록 속 링크를 카드로 떼면 목록이 끊기므로 `Markdown` 의 `renderLink` 로
   그 링크 바로 아래(같은 목록 칸)에 썸네일을 붙인다. 링크 글자를 눌러도 새 탭 대신 그 썸네일이 재생되고,
   Ctrl/⌘/가운데 클릭은 브라우저의 새 탭 열기 그대로다. 원격 영상의 이미지 문법(`![…](https://…mp4)`)과
   로컬 경로는 그 자리의 썸네일 카드(경로 캡션 · 다운로드/새 탭)가 된다.
3. **원격 재생은 CSP `media-src https:` 덕이다**(`common/security-headers.ts`). 미디어 지시어에만 열었다 —
   영상은 코드를 실행하지 못하고, script/object/img 는 그대로다. 보이는 썸네일이 에이전트가 쓴 주소를 요청하는
   셈이지만, 에이전트는 이미 그 장비에서 네트워크로 직접 나갈 수 있어 새 통로가 아니다. 개발 서버에는 CSP 가
   없어 거기서만 되고 운영에서 조용히 막히는 종류라 값을 `security-headers.test.mjs` 가 고정한다.
4. **로컬 경로는 조각으로 온다.** 한 편이 RPC 응답 하나의 상한(16MB)을 넘기 쉬우므로 화면이
   `GET …/sessions/:sessionId/local-video?path=&cwd=` 에 `Range: bytes=START-` 를 보내 끝까지 이어 받는다.
   서버는 `local_video` RPC(`{image_path, cwd, offset, length?}`)로 매니저에 묻고, 응답은 늘 206 +
   `Content-Range` · `ETag`(파일 크기-mtime) · `no-store` 다. 매니저(`readLocalVideoChunk`)는 경로 규칙이
   `local_image` 와 같고, 조각마다 확장자와 매직 바이트(ISO BMFF `ftyp`·옛 QuickTime 상자·EBML·`OggS`,
   ftyp 를 쓰는 AVIF/HEIF 그림은 거절)를 다시 보며, 조각은 최대 8MiB · 한 편은 200MB 까지다. mime 은 컨테이너
   계열(`video/mp4`·`video/webm`·`video/ogg`)로 낸다 — Firefox 는 `video/quicktime` 이면 H.264 mov 도 거절한다.
   화면은 조각마다 크기·ETag 가 같은지 보고, 받는 사이 파일이 바뀌면(다시 렌더한 영상) 섞지 않고 실패로 보인다.
   Blob URL 로 재생하는 이유는 이미지와 같다(`<video src>` 는 Authorization 헤더를 못 보낸다).
5. 실패는 그 자리에 경로와 사유로 보인다 — `not_video` 415 · `too_large` 413 · `bad_range` 416 ·
   요청한 자리에서 시작하지 않거나 파일 크기를 넘는 조각은 422 `video_chunk_invalid`. 이 op 을 모르는 구버전
   매니저는 501 `manager_outdated`. 서버는 영상 계열이 아닌 mime 을 `application/octet-stream` 으로 낮춘다.

### 답에 적은 3D 모델 (`local_model` RPC)

에이전트가 답에 장비의 3D 파일을 적으면(`![연필꽂이](.awb/3d/pen-tray.step)`, `[부품](E:/cad/part.stl)`) 그 자리에 돌려 볼 수
있는 모델이 보인다. CLI를 가리지 않으며 [Claude 3D Builds](#claude-artifact-와-3d-builds)도 이 길로 보인다.
형식은 **STEP(.step · .stp) · STL · 3MF · GLB · OBJ**다. 다른 파일을 함께 읽어야 하는 `.gltf`와 원격 주소는 링크로 둔다.

1. **글을 읽는 데 방해되지 않는다**(`SessionModel` · `model3d/ModelView`). 끌거나 옆으로 쓸면 모델이 돌고, 위아래로 쓸기와 휠은
   평소처럼 대화를 넘긴다. 두 손가락이나 Ctrl+휠로 확대한다. 캡션에 가로 × 깊이 × 높이와 부품 수, 다운로드가 있다. STEP은
   mm로 읽고 3MF는 파일이 적은 단위를 쓴다. 단위를 적지 않은 STL · OBJ는 숫자만 보인다.
2. **누르면 크게 열린다**(`MediaLightbox` · `ModelStage`). 대화의 그림 · 영상과 같은 순서로 ← →로 넘긴다. 부품을 하나씩 끄고,
   분해하고(`waysOut.logic.ts`: 가장 큰 부품은 남고 나머지는 겹치지 않는 가장 짧은 길로, 볼트는 길이 방향으로 빠진다), 세 방향으로 잘라
   속을 본다.
3. **파일은 영상처럼 조각으로 온다.** `GET …/sessions/:sessionId/local-model?path=&cwd=`와 `local_model` RPC의 모양,
   경로 규칙, 조각 크기, ETag 확인은 `local-video`와 같다. 매니저(`readLocalModelChunk`)는 확장자와 첫머리 내용을 함께 보고
   하나에 100MB까지 읽는다. 8MB까지는 화면 가까이 오면 저절로 읽고, 더 크면 크기를 적은 단추를 누를 때 읽는다. 형식이 다르면
   415 `not_model`, 이 op을 모르는 매니저는 501 `manager_outdated`다. 화면은 이런 사유를 화면 언어로 바꾸어(`whyNot`) 경로, 다시
   시도와 함께 보인다.
4. **그리기는 `three`가 한다.** 첫 모델이 화면에 올 때 내려받는다(`modelStore.ts`). 브라우저가 WebGL을 몇 개만 허용하므로 그리는
   곳은 페이지에 하나(`stage.ts`)이고, 그린 그림을 각 자리의 캔버스에 옮긴다. 움직일 때만 다시 그린다. 최근 모델 넷(삼각형
   300만 개)까지 기억하고, 나머지는 그림을 남긴 채 다시 만질 때 파일을 읽는다. 파일 안에서 가리키는 외부 주소는 읽지 않는다.
5. **STEP은 `occt-import-js`(LGPL-2.1)가 워커에서 삼각형으로 바꾼다.** 원본은 함수를 글자로 만들어 실행하므로 CSP(`'unsafe-eval'`
   없음)에 막힌다. `scripts/copy-occt-assets.mjs`가 그 두 곳을 보통 함수로 바꾸어(`occt-without-eval.mjs`) 라이선스와 함께
   `public/occt/`에 둔다. 버전은 `package.json`에 고정했다. 올린 버전에서 그 자리를 찾지 못하면 빌드가 멈춘다. 개발 서버에는 CSP가
   없으므로 `session-model.e2e.mjs`가 운영 빌드와 운영 CSP로 확인한다.

### 스트리밍 응답 조각의 병합

`sessionTranscript.logic.ts`는 턴별로 진행 중인 본문·사고 블록을 추적한다. 답변 도중 추가 입력의
로컬 에코나 계획·사용량·상태 안내가 끼어도, 같은 턴의 뒷부분은 원래 응답에 공백·줄바꿈을
추가하지 않고 이어 붙인 뒤 Markdown을 다시 그린다. 표·코드·수식에도 같은 규칙을 적용한다.
도구 호출·이미지·승인/질문 요청·오류·턴 시작/종료·같은 턴의 새 프롬프트는 응답 구간을 나눈다.
다른 턴의 이벤트는 진행 중인 응답을 끊지 않는다. 턴 ID가 없는 기록은 인접 청크만 병합한다.
회귀: `agent-session-transcript.test.mjs`, `markdown-rendering.e2e.mjs`의 추가 입력 중 스트리밍 검사.

### 세션 답의 Markdown과 수식

`components/common/Markdown.tsx`가 세션 답·로컬 Markdown 미리보기·채팅·티켓 설명/댓글·미션 대화·메모리 미리보기를 함께 그린다.
모든 Markdown 표면은 이 컴포넌트 또는 같은 컴포넌트로 이어지는 `renderMarkdown`을 사용한다.
제목·중첩 목록·인용·표·체크리스트·취소선·이름 붙은 링크는 `react-markdown` + GFM으로 처리한다.
구조화된 멘션·티켓/아티팩트 참조는 기존 카드 렌더러를 재사용하고, 코드 블록은 원문 복사 버튼을 유지한다.

수식은 `\[...\]` / `$$...$$`(블록), `\(...\)` / `$...$`(인라인)를 받는다.
`utils/markdownMath.ts`가 Markdown 파싱 전에 구분자를 인식해 수식 내부의 밑줄·별표·줄바꿈을 보존하고,
`rehype-katex`가 한글 `\text{...}`를 포함한 HTML/MathML을 만든다. 폰트와 CSS는 앱 자산으로 배포한다.
긴 블록 수식과 표는 본문 폭 안에서 가로 스크롤한다. `$5 and $10` 같은 가격과 코드 예시는 수식으로 바꾸지 않는다.
명시적 구분자가 아직 닫히지 않은 스트리밍 수식은 원문으로 남기고, 잘못된 TeX도 메시지를 없애지 않고 표시한다.
원문 HTML은 실행하지 않으며 KaTeX의 `trust`는 끈다. 사용자 프롬프트와 도구 결과는 원문 표시를 유지한다.

회귀: `test/markdown-rendering.test.mjs`, `test/markdown-links.test.mjs`, `test/code-block-copy.test.mjs`.
실제 브라우저의 폰트·스크롤·스트리밍 검증은 `test/markdown-rendering.e2e.mjs`(세션·채팅·티켓 설명·티켓 상세, 각 360/768/1280px).

## 작업 폴더의 파일 업로드와 선택

세션 메시지 입력창의 **+** 메뉴에서 **Workspace files**를 고르면 해당 세션의 Runtime Host 작업 폴더가 열린다. 하위 폴더로 이동한 뒤 **기기에서 업로드**를 눌러 ZIP, 문서 등 파일 한 개를 올릴 수 있다. 파일당 최대 5 MiB이며, 같은 이름의 파일은 덮어쓰지 않는다. ZIP은 압축된 상태로 저장된다. 이미 호스트에 있는 파일은 목록에서 바로 선택한다.

업로드하거나 선택한 파일의 상대 경로가 메시지 초안에 추가된다. 예를 들어 `./자료/보고서.zip` 옆에 “이 파일의 목록을 확인해 줘”를 입력하고 전송한다. 세션 작업 폴더와 매니저에 설정된 탐색 범위 안에서만 사용할 수 있다. 같은 메뉴의 📎 **Attach images**는 모델에 이미지를 직접 보여줄 때 사용한다.

## 프롬프트에 이미지 첨부 (사용자 → 에이전트)

세션 컴포저의 **+** 메뉴(📎 Attach images)·붙여넣기로 그림을 함께 보내면 ACP Image 블록으로 에이전트에 간다.
opencode 가 `promptCapabilities.image` 를 광고하는(1.18.34 실측) 네이티브 경로라 MCP 같은
우회가 필요 없다 — 채팅의 Claude 전용 vision 블록과 달리 세션은 CLI 분기 없이 전 CLI 에
같은 모양으로 보낸다. vision 을 모르는 모델은 어댑터·모델이 직접 거절한다(실측: opencode
비-vision 모델이 "this model doesn't support image input" 으로 답하고 턴은 산다).

1. 화면(`SessionComposer`)이 파일·붙여넣기를 받아 썸네일로 보여 준다(png/jpeg/gif/webp/bmp/avif,
   SVG 제외, 프롬프트당 원본 합계 **100MiB** 이하, 최대 5장). 텍스트 없이 그림만 보내도 턴이 열린다.
   **+** 메뉴의 📷 **Take a photo**는 카메라로 찍은 사진을 같은 경로로 붙인다. 미리보기 → 셔터 → 다시 찍기/사용 순서이고,
   긴 변 2048px 이하 JPEG로 줄여 같은 합계에 포함한다. 카메라 창은 비밀번호 관리자의 QR 스캔과 같은
   `components/camera/CameraCapture` 다 — 기본은 후면 카메라, 여러 대면 전환 버튼, 닫거나 다 쓰면 트랙을 멈춘다.
   권한 거부·카메라 없음·HTTPS 가 아닌 주소(LAN `http://` 등 — 브라우저가 카메라를 아예 막는다)는 이유를 보여 주고
   이미지 선택(휴대폰은 `capture` 입력으로 카메라 앱)으로 안내한다. Android 앱의 WebView 는 카메라 권한을 주지 않아
   이 대안 경로를 쓴다.
2. `POST …/sessions/:sessionId/prompt`에 이미지가 있으면 브라우저와 Android WebView는 `multipart/form-data`로
   `text`와 원본 `images` 파일을 보낸다. 여러 번 선택하거나 붙여넣은 파일도 합산하고, 제거한 파일은 빼고 계산한다.
   서버는 본문 길이와 파일 수를 먼저 제한한 뒤 파일의 합계, MIME, 텍스트 길이를 검사한다.
   서버에 저장하지 않고 매니저로 전달할 때만 base64로 변환한다.
   기존 JSON `{text, images: [{base64, mime_type}]}`도 원본 합계에 같은 기준을 적용한다.
   이 경로의 JSON 파서는 합계 100MiB의 base64 확장과 각 파일의 패딩, 텍스트 이스케이프를 별도로 허용한다.
   프록시가 있으면 multipart 부가 정보나 JSON 확장을 포함한 요청 크기를 허용해야 한다.
3. 매니저(`#runPrompt`)가 `[{text}, {type:'image', data, mimeType}…]` 로 `session/prompt` 를
   부른다. 깨진 1장은 턴을 죽이지 않고 `prompt_image_skipped` 로 알린다.
4. Codex 세션을 다시 열면 첨부한 그림은 원래 사용자 턴에 표시된다. 그림만 보낸 경우도 포함한다.
   매니저는 Codex 기록의 내장 이미지와 구버전 `user_message.images`를 읽고 중복 기록을 합친다.
   OpenCode는 `file` 파트(data URL·`file://`·상대경로)에서 그림을 복원한다.

## 토큰 사용량 (`usage` 이벤트)

전사의 턴마다 붙는 작은 회색 줄이다. **출처가 두 개**이고, 둘 다 CLI 별 매핑을 거친 뒤
하나의 계약으로 정규화된다(`apps/agent-manager/src/lib/session-usage.ts`).

계약: **`input_tokens` 는 캐시 히트를 제외한 신규 입력이다.** 네이티브 값이 캐시를
포함하는 CLI 는 자기 매핑에서 빼고 넘긴다. `reasoning_tokens` 는 `output_tokens` 의
내역이라 합에 더하지 않는다. `total_tokens` 가 없으면 `input + output + cache_read +
cache_write` 로 계산한다.

| CLI | 네이티브 `input` | 매핑 위치 | 기록의 출처 |
| --- | --- | --- | --- |
| claude | 캐시 **제외**(보통 1~5) | `clis/claude/sessions.ts` `claudeUsageFromMessage` | `projects/**/<id>.jsonl` 의 `message.usage` |
| codex | 캐시 **포함**(`cached_input_tokens` 가 내역) | `clis/codex/sessions.ts` `codexUsageFromInfo` | rollout 의 `token_count` / `token_usage_record` |
| opencode | 캐시 제외 | `clis/opencode/sessions.ts` `opencodeUsageFromPart` | `part` 의 `step-finish`(`tokens`/`cost`) |
| hermes | — | 없음 | 기록 저장소 자체가 없다 — ACP 어댑터가 보고하면 그것만 쓴다 |

출처 두 개:

1. **라이브** — ACP 어댑터가 주는 값(prompt 응답의 `usage`, 또는 `session/update`
   `usage_update`). 어댑터가 **주지 않는 경우가 있다**(`claude-agent-acp` 가 그렇다).
   그래서 턴이 끝날 때 usage 가 하나도 안 왔으면 매니저가 CLI 자신의 기록 꼬리에서
   마지막 usage 를 읽어 메꾼다(`CliSessionStoreDriver.readLatestUsage`).
2. **기록(history)** — 세션을 다시 열었을 때. 각 CLI 의 파서가 턴 경계에서 한 줄씩
   낸다(한 턴의 여러 API 호출은 합쳐서 한 줄).

화면(`SessionTranscript`)은 합계를 먼저 쓰고 괄호로 내역을 붙인다 —
`36.1k tokens · (in 2 · out 346 · cache 35.8k) · ctx 15.6k/258k · $0.012`. **모르는 값은
찍지 않는다**: 예전 화면이 `total 0` 을 찍어 claude 가 "토큰을 안 쓴 것"처럼 보였고,
`in 2` 만 보여 실제로 쓴 3.6만 토큰이 화면에서 사라져 있었다(운영 보고 2026-09-26).

주의: 티켓/채팅 subagent 실행의 사용량 집계(`subagents` 테이블 → 관리자 워크플로
헬스)는 **다른 경로**다(`lib/cli-adapters/*.extractUsage`). 그쪽은 아직 이 정규화를
쓰지 않아 codex 의 `input_tokens` 가 캐시를 포함한 채 저장된다 — 필드를 각각 따로
보여 주므로 화면상 오류는 없지만, 두 경로를 합산하려면 먼저 통일해야 한다.

회귀: `apps/agent-manager/test/session-usage.test.mjs`(실측 레코드 모양으로 매핑·기록·
메꿈), `apps/client/test/agent-session-transcript.test.mjs`(표시 규칙).

## agent-manager contract 변경 규칙

`agent_session_request` payload(`AgentSessionRequestPayload`, `credential_id`·`force` 포함), `/api/agent/sessions/*` 바디·credential 응답, 하트비트 `acp_session_clis`·`agent_sessions[]`(`mcp_session_ref` 포함)
는 서버와 agent-manager 가 같은 contract 를 본다 — 변경은 **같은 PR**. 버전은 손으로 올리지 않는다.
`info` RPC 답의 `settings`(서버 `AgentSessionRecordSettings` ↔ 매니저 `CliSessionRecordSettings`)도 같은 계약이다.
`usage` 이벤트 payload 의 키도 같은 계약이다(서버 `common/types/agent-sessions.ts` 의 주석 ↔ 매니저
`session-usage.ts` 의 `usageEventPayload`) — 키를 늘리면 화면(`sessionTranscript.logic.ts`)까지 한 PR 로 묶는다.

## 운영 메모

- 세션에서 `/`를 입력하면 현재 CLI와 AWB에서 실행할 수 있는 명령을 본다. Claude의 `/clear`·`/new`·`/reset`은 같은 호스트와 작업 폴더에 빈 네이티브 세션을 열고 화면을 그 세션으로 옮긴다. 이전 세션을 다시 열면 그 대화를 이어간다. 이렇게 각 세션의 입력과 Working·Ready 상태가 해당 기록에 연결된다.
  그 밖의 명령은 어댑터가 제공하면 `session/prompt`에 이름·인자를 그대로 보낸다. Codex·OpenCode·Hermes에서도 어댑터가 제공하지 않는 `/clear`와 `/new`로 새 대화를 열 수 있다. Hermes는 `/reset`도 지원하며 Codex는 `/clear 이름` 또는 `/new 이름`으로 새 대화의 제목을 지정할 수 있다.
  기존 대화는 세션 목록에서 다시 열 수 있다. 새 대화는 원래 세션의 계정과 실행 설정(로그인·모델·권한·Git 작업 방식)을 이어받는다. 매니저는 `new_conversation` RPC에서 원래 폴더를 찾아 ACP `session/new`를 호출한다. 여러 세션이 같은 관리형 worktree를 쓸 때는 마지막 세션을 명시적으로 닫을 때 병합·정리 조건을 확인한다.
  어댑터가 해당 명령을 제공하지 않으면 `/help`는 명령 목록, `/resume`(OpenCode는 `/sessions`)은 호스트의 세션 목록을 연다.
  `session/load` 도중 오는 명령 목록도 제어 상태로 보존한다(과거 메시지 재생만 숨김). 이후 업데이트가 빈 목록이면 기존 목록을 지운다.
  입력창 `/` 버튼 또는 `/` 입력으로 목록을 열고, ↑/↓ 및 Tab/클릭으로 선택한다. 완성된 명령은 Enter로 전송하고 Shift+Enter는 줄바꿈한다.
  AWB에서 새 대화를 여는 명령은 진행 중인 턴을 마치거나 취소한 뒤 실행한다. 실행 중에 보낸 어댑터 명령은 매니저가 들고 있다가 현재 턴이 끝난 후 실행한다(일반 메시지는 그 턴에 들어간다 —
  [턴 중 입력](#턴-중-입력-steering)). `/steer` 같은 실행 중 전용 명령을 즉시 실행하는 경로는 제공하지 않는다.
- 프롬프트 실패는 원문과 함께 ACP 코드, 제공자가 알려 준 HTTP 상태·오류 코드·문제 파라미터 및 복구 안내를 표시한다.
  OpenCode는 해당 턴이 시작된 뒤의 최신 assistant 오류만 네이티브 DB에서 읽고, 같은 모델의 마지막 성공 요청 토큰 수(캐시 포함)를 덧붙인다.
  이 수치는 실패한 요청의 크기가 아니다. `invalid parameters`/HTTP 400만으로 컨텍스트 초과를 단정하지 않으며,
  긴 대화라면 `/compact` 또는 새 세션, 새 세션에서도 실패하면 모델 설정·첨부를 확인하도록 안내한다.
  제공자가 명시한 컨텍스트 초과·인증/권한·사용량 제한·서버 오류는 각각 다른 안내를 사용한다.
  기록을 못 읽으면 ACP 정보로 표시하며, 원문 응답 본문·헤더는 전송하지 않는다. 기존 error 이벤트의 message만 확장하므로 SSE 스키마 변경은 없다.
- `agent_sessions.use` 는 기본 admin 전용이다 — 장비 운영자의 개인 CLI 기록이 그대로 보이기 때문이다. 필요한 사용자에게만 부여한다.
- 세션이 "Authentication required" 로 실패하면 장비에서 `claude login` / `codex login` 을 하거나 CLI 설정에 credential 을 묶는다.
- Codex 세션이 "Model metadata for … not found" / "requires a newer version of Codex" 를 내면 어댑터가 옛 zed-industries 것이다 —
  `npm uninstall -g @zed-industries/codex-acp && npm i -g @agentclientprotocol/codex-acp` 로 바꾼다. 모델은 세션 헤더의 Model 셀렉트에서 고른다.
- 같은 세션을 터미널과 AWB 에서 동시에 쓰지 말 것 — 두 프로세스가 같은 JSONL 에 쓴다.
- Codex 는 어댑터가 `loadSession` 을 지원할 때만 기존 세션을 이어 쓸 수 있다(미지원이면 open 이 `resume_unsupported` 로 실패).
- 세션 프로세스에는 `AWB_API_KEY`(매니저 키)가 들어간다. 세션 홈의 `config.toml` 이 awb MCP 서버를
  `bearer_token_env_var = "AWB_API_KEY"` + `required = true` 로 적기 때문이다 — 없으면 codex 가 세션 초기화를 통째로
  중단한다. **재개는 그 대화에 기록된 MCP 설정을 다시 띄우므로**, 지금 config 를 고쳐도 옛 대화는 이 env 없이는 계속 막힌다
  (실측: ralf 의 실제 thread 가 env 없이는 실패, 넣으면 12.8s 만에 로드). 같은 키가 이미 ACP `mcpServers` 의 Authorization
  헤더로 넘어가므로 새로 노출되는 비밀은 없다.
- 재개가 `Internal error` 로 실패하면 어댑터의 `data.details` 를 그대로 보여 준다 — 대개 `no rollout found for thread id …`
  이고, 그건 **계정 문제가 아니라** 세션 홈의 기록 링크가 끊어진 것이다(위 "CLI 설정" 참조). 매니저를 올리면 다음 open 에서 스스로 고친다.
- 세션 프로세스는 매니저 self-update drain 카운트에 포함되고, 매니저 종료(SIGTERM)는 모든 세션 프로세스를 멈춘다(상태 idle).
- Windows: 어댑터 프로세스는 cross-spawn 으로 띄우므로 npm 배치 shim(`codex-acp.cmd`)과 `npx` 폴백이 모두 동작한다
  (예전엔 node 의 spawn() 이 `spawn npx ENOENT` / `spawn EINVAL` 로 죽어 ralf 에서 세션이 열리지 않았다). 다만 `npx --yes`
  폴백은 첫 실행에 패키지를 내려받느라 initialize 타임아웃(60s)을 넘길 수 있으니 장비에
  `npm i -g @zed-industries/codex-acp @agentclientprotocol/claude-agent-acp` 로 미리 설치해 두는 편이 낫다.
  특수한 레이아웃은 `AWB_ACP_COMMAND_CLAUDE` 등으로 절대 경로를 지정한다.
- 첨부/이미지, 여러 사용자 동시 관람은 범위 밖이다. 터미널(PTY)은 별도 표면으로 갈라져 나갔다 — `docs/terminals.md`.

## 테스트

- 서버: `apps/server/test/session-open.test.mjs` — MCP 생성·재연결·메시지 전송, 저장된 설정,
  Account·Host·소유자 권한, compact 프로필, 잠금 오류와 강제 인수 차단.
- 서버: `apps/server/test/session-directory.test.mjs` — MCP 세션 찾기: Host·폴더·세션 목록과 필터, 설정 출처(live·record·
  awb_launch), id 만으로 찾기·모호함·다른 Account·꺼진 Host·구버전 매니저, driver 를 잡지 않음, 키·권한 경계.
- 서버: `apps/server/test/agent-sessions.test.mjs` — hosts / RPC 왕복·소유권 / prompt·stream·permission / close / CLI 설정·credential 전달 /
  유령 상태 되돌림(list·history·인스턴스 제거·하트비트) / config option·elicitation op 과 awaiting_input / 첫 이벤트의 상태 추정.
- 서버: `agent-session-read-status-race.test.mjs` — 늦은 list/history 응답과 새 이벤트·하트비트의 경합,
  같은 밀리초 전환, 초기 상태 생성과 소유권 조회 중 도착한 이벤트, 기존 유령 상태 복구.
- agent-manager: `agent-session-heartbeat.test.mjs` — 하트비트 `agent_sessions` 필드와 `liveStates()`.
- agent-manager: `apps/agent-manager/test/agent-session-store.test.mjs`(합성 Claude·Codex 파일 파싱, `readSessionInfo` 의 기록 설정),
  `agent-session-runner.test.mjs`(fake ACP 로 list·history·open·prompt·permission·resume, credential 별 세션 cli-home 적용,
  미결 permission/질문 재전송·취소, config option·slash command·plan·elicitation 왕복).
- 클라이언트: `apps/client/test/agent-session-transcript.test.mjs`(접기 규칙·slash 매칭·schema 정규화), `sessions-navigation.test.mjs`,
  `new-session-modal-host-refresh.test.mjs`(호스트 목록 갱신이 열린 모달을 되돌리지 않는다),
  `session-interactive-ui.test.mjs`(컴포저 자동완성, 질문 폼 렌더·제출).
- 3D 모델: 매니저 `claude-artifacts.test.mjs`(실행 옵션·환경 변수·지침)와 `session-local-image.test.mjs`(형식 판정·조각),
  서버 `agent-session-media-ownership.test.mjs`, 클라이언트 `model3d.test.mjs`(형식별 읽기·시점·분해·모서리 선·STEP 리더),
  `session-model.test.mjs`(자리·대기·실패·큰 화면), `session-model.e2e.mjs`(운영 CSP·휴대폰 터치·세션 화면·WebGL 없는 브라우저).

## 세션 프로세스 재시작 (`restart`)

살아 있는 세션 프로세스는 **기동 시점의 CLI 상태**를 물고 있다. 그 사이에 CLI 를
업그레이드해도 그 프로세스가 아는 모델 목록·기능은 옛 바이너리의 것이고, 다시 띄우기
전에는 바뀌지 않는다 — 실측: claude 를 2.1.281 로 올린 뒤에도 돌고 있던 세션에는 새
모델(Fable 5.1)이 끝내 나타나지 않았고, 프로세스를 죽였다 다시 띄우자 나왔다.

`POST /api/agent-sessions/hosts/:managerId/:cli/sessions/:sessionId/restart` → 서버가
`agent_session_request` 를 op `restart` 로 보내고, 매니저는 살아 있는 프로세스를 닫은 뒤
**같은 세션 id 로** 곧바로 다시 연다.

- `close` 와 다른 점은 **다음 프롬프트를 기다리지 않는다**는 것이다. 운영자가 재시작을
  누르는 이유는 보통 "방금 CLI 를 올렸으니 새 바이너리로 다시 띄워라" 이고, 그때 원하는
  것은 지금 살아 있는 새 프로세스다.
- 기록은 CLI 홈에 있으므로 **대화는 이어진다**. 죽는 것은 프로세스뿐이다.
- 세션 메뉴에서 credential을 직접 고른 세션은 그 선택을 유지한다. 그 외 기존 세션은
  소유 계정의 **현재 CLI 설정 credential** 로 다시 묶인다. restart와 이후 prompt 모두 그 snapshot의 인증을 사용한다.
- 서버는 요청 즉시 상태를 `starting` 으로 옮긴다 — 그 사이 서버가 대신 보내는 프롬프트가 끼어들지 못하게
  하는 것이 `agentSessionAcceptsPrompt` 의 기존 계약이다. 화면의 입력은 매니저로 가고, 매니저가 재시작 전체를
  `#opening` 에 걸어 두므로 재시작된 프로세스를 기다렸다가 들어간다.
- 진행 중인 턴이 있으면 끊긴다. UI 는 `starting` 또는 재시작 확인·요청 중에 버튼을 잠근다: 턴 중이라도
  운영자가 일부러 죽이려는 것일 수 있고, 그걸 막으면 멈춘 세션을 되살릴 길이 없어진다.

### 다시 여는 op 은 개설 컨텍스트를 반드시 싣는다

`restart` 는 세션을 **다시 여는** 요청이므로 `open`/`prompt` 와 똑같이 `cwd`·`title`·
`credential_id`·`config_defaults`·`runtime_profile` 을 실어야 한다. 특히
`credential_id` 를 빠뜨리면 세션이 **운영자 로그인**으로 열리고, 바로 다음 op 가
바인딩된 credential 을 싣고 오는 순간 매니저의 `#ensureLive` 가 "binding changed" 로
판단해 또 한 번 다시 연다.

그 두 번의 열기는 **서로 다른 계정**이고, 계정이 다르면 어댑터가 광고하는 모델 목록도
다르다. 실측된 증상: restart 직후에는 Fable 5.1 이 목록에 보이는데(운영자 로그인 계정의
권한) 그것을 고르는 순간 세션이 credential 계정으로 다시 열리면서 그 모델이 사라지고
`set_config_option failed: Internal error` 로 떨어졌다. 화면에서는 "됐다가 안 되는"
것처럼 보이지만, 실제로는 **고르는 순간 계정이 바뀐 것**이다.

`close` 는 다시 열지 않으므로 이 컨텍스트가 필요 없다 — 다시 여는 op 인지가 기준이다.

`AGENT_SESSION_REQUEST_OPS` 는 서버·agent-manager 공동 contract 다. agent-manager 는
별도 패키지라 그 타입을 import 할 수 없어 유니온 사본을 두므로, op 추가는 **양쪽을 같은
PR 로** 고친다(`agent-session-runner.ts` 의 `AgentSessionRequest`).

## 모델 선택지의 출처

CLI 설정 패널과 새 세션 모달의 `model` 선택지는 호스트 목록(`HostModelsService`) **하나**다: 저장된 configOptions 의
model 설정 id·현재값은 두고, 선택지와 이름만 호스트 목록으로 바꾼다(서버 `withModelFallback`, 클라이언트
`withHostModelOption`). 호스트 목록은 매니저가 새 세션 경로로 물은 `session_options` 답이다. 갱신은 모든 모델 화면과 같은
`useHostModels()` 훅 / `POST /api/agent-manager/hosts/:id/models/refresh`(Refresh 버튼은 `{ "force": true }`) 경로다.
모델 선택기 아래에는 목록의 출처(어댑터·확인 시각)와 마지막 확인 실패 이유가 한 줄로 보인다. 자세한 규칙은
`docs/cli-modules.md` → "모델 목록".

## Effort 선택지

Effort 가 보이는 모든 화면(새 세션, Agent 템플릿, 채팅 참여자·설정, 티켓 생성·담당자, 팀·로스터, 보고서 작성자, 자동화, Action,
QA·보안 실행, 마케팅, 프로젝트, 스킬, 비즈니스 실행·메일)은 `EffortSelect`(`RuntimeSelectionFields` 안) **하나**로 그리고,
MCP `open_session`·`update_session_settings` 도 같은 값을 본다. 세션 헤더의 Effort 는 그 세션 어댑터의 선택지(`config_options`)다.

- **출처는 모델 목록과 같은 답이다**(`HostModelsView.efforts[cli]`, 서버 `host-effort-options.ts`). 모델마다 새 세션이 받는 단계:
  - claude · codex: 매니저의 새 세션 probe(`session_options`)가 어댑터에 **AIR 클라이언트로** 묻는다
    (`clientCapabilities._meta.jetbrains.air`). 그러면 claude-agent-acp · codex-acp 가 모델 선택지마다
    `_meta.jetbrains.air.reasoningEfforts.values` 를 싣고, 매니저가 그것을 선택지의 `efforts` 로 옮긴다. effort 단계가 없는 모델은
    `efforts` 가 없다(= 받지 않는다). capability `recommendedValue` 는 선언하지 않는다 — 선언하면 claude 의 `default` 행이 사라진다.
  - opencode: ACP 에 `session/options` 가 없어 매니저가 `opencode models --verbose` 의 모델별 `variants` 를 하트비트
    `available_model_efforts` 로 올린다(`default` 는 빼고). 설정 id 는 그 호스트의 세션 보고에서 안다.
  - 구버전 매니저: 답이 있던 모델 하나의 단계만 안다(`coverage: current_model`) — 다른 모델은 "매니저를 업데이트하세요".
  - 갱신 시점도 모델 목록과 같다: CLI·어댑터·로그인·backend 변경, 6시간, Refresh.
- 피커: 첫 줄은 언제나 "CLI 기본값"(어댑터 자신의 `default` 단계도 이것으로 보인다), 그 아래 고른 모델의 단계. 모델 "CLI 기본값" 은
  새 세션의 기본 모델 단계다. 모델을 바꾸면 목록이 그 모델의 것으로 바뀌고, 새 모델에도 있는 단계는 유지·없는 단계는 CLI 기본값으로
  돌아간다. 저장된 값이 목록에 없으면 "(이 모델 목록에 없음)" 으로 보이고 그대로 고를 수 있다.
- 고를 것이 없으면 이유를 한 줄로 보인다: 불러오는 중 / 이 CLI 실행은 Effort 를 받지 않음(세션이 아닌 실행에서 opencode 등) /
  CLI 에 Effort 없음 / 모델이 Effort 를 받지 않음 / 모델을 고르면 나옴 / 호스트 목록에 없는 모델 / 매니저가 구버전 /
  세션을 한 번 열어야 설정 id 를 안다.
- 실행: 세션은 `config_defaults[<config_id>]` → `session/set_config_option`(어댑터가 내놓지 않은 값은 매니저가 건너뛴다).
  세션이 아닌 실행(보고서·자동화·팀 …)은 RuntimeSpec `runtime_config.extra.effort` → claude `--effort`(CLI `--help` 가 나열한
  단계만 넘긴다. 예전처럼 `xhigh` 를 `max` 로 바꾸지 않는다), codex `-c model_reasoning_effort=…`.


### OpenCode history query size and failures

OpenCode history queries project only transcript fields inside SQLite before `opencode db` serializes them. Tool metadata and attachments that the transcript does not consume must not cross this boundary; tool input/output and text are bounded for display. Message rows contribute only their role. This preserves the native database, image-part handling, tool status, usage and conversation text while avoiding large irrelevant payloads (Ralf: 691 parts, about 80 MB, mostly tool metadata, exceeded the 10-second command limit).

A requested history query that times out, cannot launch OpenCode, or returns invalid JSON reports `history_read_failed` through the existing RPC error path. It must never return a successful empty transcript or a cached title with zero events after a query failure. Listing and optional usage/error diagnostics remain best-effort.

## 화면 공통 규칙 (세션 · 채팅 · 티켓 · 미션)

세션 화면에서 시작돼 다른 작업 표면까지 묶인 클라이언트 규칙 두 가지다. 세션만의 규칙이
아니라 네 표면 모두에 적용된다.

### 진행 표시 (session / chat / ticket / mission)

"이게 지금 돌고 있나, 내가 뭘 해야 하나, 끝났나?" 는 네 표면에서 같은 질문이고,
화면도 **같은 색·같은 단어·같은 애니메이션**으로 답해야 한다. 그 어휘의 단일 원천은
`apps/client/src/activity.ts` 이고, 그리는 것은 `components/common/ActivityIndicator.tsx`
의 두 프리미티브뿐이다.

| tone | 뜻 | 쓰는 곳 예 |
| --- | --- | --- |
| `idle` | 아무 일도 없음 — **점을 찍지 않는다** | 조용한 방, `pending` step, `todo` 티켓 |
| `queued` | 시작을 기다림 | `ready` step, `starting`/`ready` 세션 |
| `live` | 지금 돌고 있음 (숨쉬는 점) | `busy` 세션, `running` step/mission, `in_progress` 티켓, 작업 중인 방 |
| `attention` | **사람이 답해야** 진행됨 (링 펄스) | `awaiting_permission`, `awaiting_user`, `pending_user_action` |
| `stalled` | 멈춰 있음 | `blocked` step, `paused` mission |
| `done` / `failed` | 종료 | |

규칙:

- **상태 → tone 번역만** 각 표면이 한다. 색을 그 파일에서 고르지 말 것 — 사이드바 세션
  행에 자체 색 표가 있어 같은 `busy` 세션이 왼쪽에선 노란 점, 세션 화면에선 보라 pill 로
  보이던 것이 이 규칙이 생긴 이유다.
- 애니메이션 두 개는 뜻이 다르다: 숨쉬기(`awb-activity-live`)는 "스스로 진행 중",
  링(`awb-activity-attention`)은 "사람을 기다림". `attention` 에 숨쉬기를 주면 "곧 알아서
  될 것"으로 읽혀 정확히 반대 뜻이 된다. 새 `@keyframes` 를 컴포넌트에 인라인으로
  만들지 말 것(표면마다 다른 속도로 깜빡이던 원인).
- 좌측 프레임(사이드바 행, 목록 행, 티켓 카드)은 **점**(`ActivityDot`), 우측 프레임
  헤더는 **점 + 라벨**(`ActivityPill`).
- 회귀: `apps/client/test/activity-vocabulary.test.mjs` — 네 표면의 "작업 중"이 같은 색
  값인지, `attention` 이 `live` 가 아닌지, 사이드바가 실제로 점을 그리는지까지 단언한다.

### 대화창의 공유 범위 (chat / mission / session)

대화가 흐르는 표면은 네 개다 — chat 방, mission 대화, mission step 세션, Agent Session
전사. **무엇을 공유하고 무엇을 공유하지 않는지**를 명시해 둔다. 예전엔 경계가 없어
"비슷한데 각자"인 코드가 쌓였고, 실제로 증상이 갈렸다(mission 대화만 열 때마다 맨 위에
머물렀다 — 첫 진입 바닥 고정이 그 파일에만 없었다).

공유한다:

| 조각 | 단일 원천 | 쓰는 곳 |
| --- | --- | --- |
| 스크롤/추종 규칙 | `hooks/useConversationScroll.ts` | 네 곳 전부 |
| 메시지 렌더링(마크다운·첨부·ref 카드·멘션·발신자 그룹핑) | `components/chat/MessageList.tsx` | chat, mission 대화 |
| 작성기(첨부·멘션·전송) | `components/chat/ChatMessageInput.tsx` | chat, mission 대화 |
| 진행 상태 표시 | `activity.ts` + `ActivityDot`/`ActivityPill` | 네 곳 전부 |

공유하지 않는다(데이터 계약이 다르다 — 억지로 합치면 한쪽의 계약이 거짓이 된다):

- **읽는 대상**: chat 은 방 메시지, mission 은 메시지 + 실행 이벤트 두 트랙, step 세션은
  방 기록 + step 이벤트, Agent Session 은 장비 CLI 홈의 네이티브 전사 블록(권한 요청·
  도구 호출·추론)이다. 그래서 행 렌더러와 페이지네이션 커서는 각자다.
- **작성기**: Agent Session 은 슬래시 커맨드·모드 선택이 붙은 `SessionComposer` 를 쓴다.
  멘션·첨부가 없고 커맨드가 있는, 다른 물건이다.

스크롤 규칙을 고칠 일이 있으면 `useConversationScroll` 을 고친다 — 네 화면을 동시에
고치는 것이다. 회귀는 `apps/client/test/conversation-scroll.test.mjs` 가 규칙 단위로
(첫 진입 고정 · 근접 추종 · prepend 보정 · 대화 전환 · followPaused · 최신으로 버튼)
고정하고, 마지막 케이스가 실제 미션 패널로 보고된 증상 자체를 단언한다.

## 세션 사용 한도 게이지

헤더와 본문의 구분선을 가로 전체 폭의 얇은 **사용 한도** 게이지로 표시한다. 한 개면 3px,
두 개면 2px 막대 두 줄(간격 포함 5px)이며, 기존 구분선 위치에 겹쳐 그려 높이를 늘리지 않는다.
한도가 여러 개면 사용률이 높은 두 개까지 표시하고, 정보가 없으면 기본 구분선을 유지한다.
기간별 사용률·초기화 시각·마지막 보고 시각과 전체 한도는 햄버거 메뉴에서 확인한다. 사용 한도는 토큰 합계나 컨텍스트 창과 별개인 공급자 quota다.
현재 Codex rollout의 `event_msg.token_count.rate_limits`에서 `primary` / `secondary`의
실제 `used_percent`, `window_minutes`, `resets_at`을 읽는다. 따라서 5시간·7일 등
기간은 CLI가 보고한 값에 따라 달라지고, 같은 로그인으로 실행한 다른 세션과 한도를 공유할 수 있다.
한도 데이터를 기록하지 않는 CLI·로그인 방식에는 조회 불가 안내를 표시한다.

매니저는 세션별 네이티브 기록만 읽으며, 추가 CLI 실행이나 공급자 API 호출은 하지 않는다.
`CliSessionStoreDriver.readLatestUsageLimits`가 있는 CLI는 세션을 열 때, 30초마다,
턴 종료 시 `usage_limits` 이벤트를 보낸다. payload는
`{ limit_id, limit_name?, observed_at, windows: [{ id, used_percent, window_minutes, resets_at }] }`이며
비밀·계정 신원을 포함하지 않는다. 서버도 같은 이벤트 타입을 허용한다.
기록을 다시 열 때는 최근 snapshot을 복원하며, 대화가 길어 생략돼도 한도는 남긴다.
화면은 보고 시각으로 최신 값을 고르고 합산하지 않는다. 초기화 시각이 지난 값은
0%로 추정하지 않고 **갱신 대기**로 표시한다. 마지막 보고 시각도 햄버거 메뉴에서 확인한다.


세션 진입·브라우저 창 포커스 복귀·탭이 다시 보일 때에는 한도만 다시 읽는다.
`GET /api/agent-sessions/hosts/:managerId/:cli/sessions/:sessionId/usage-limits` →
`agent_session_request.op = usage_limits` RPC는 네이티브 기록 꼬리의 quota만 읽으며,
CLI 프로세스를 열거나 대화 기록·driver·실행 상태를 바꾸지 않는다.
포커스·visibility 이벤트는 100ms로 묶고, 이미 조회 중이면 중복 요청하지 않는다.
화면을 떠난 뒤 온 응답은 무시하고, 실패하면 마지막 보고 값을 유지해 다음 포커스에서 재시도한다.
대화·작성 중 입력·스크롤은 그대로 유지한다. 이 갱신 역시 공급자 API 호출 없이
CLI가 마지막으로 기록한 값을 다시 읽는 것이므로, 기록이 갱신되지 않았으면 보고 시각도 그대로다.

## 이벤트 구독과 후속 작업

세션·채팅의 MCP `subscribe_to_event`로 다른 Host의 세션 완료·실패, 티켓 변경, 채팅 메시지를 기다렸다가 같은 작업 문맥에서 후속 작업을 실행할 수 있다. 구독 조회·취소, 반복·만료, 권한과 전달 보장은 [이벤트 구독](event-subscriptions.md)을 참조한다.
