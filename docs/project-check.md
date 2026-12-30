# Project check

Project check 는 Runtime Host 의 프로젝트 저장소에 **끝나지 않은 채 남은 git 상태**를 찾는다. 세션에 맡긴 작업이 끝난 뒤에도 커밋만 하고 푸시하지 않았거나, stash·worktree 가 남았거나, 여러 호스트의 clone 이 뒤처진 것을 사람이 저장소마다 열어 보지 않고 알기 위한 기능이다.

네 곳에서 같은 검사를 쓴다.

| 쓰는 곳 | 방법 |
| --- | --- |
| 호스트에서 직접 | `awb-agent-manager project-check` |
| operator · MCP 클라이언트 | MCP 도구 `check_host_projects` |
| 정기 보고 | operator 설정의 **프로젝트 점검 전담** |
| 자동 개선 · 자동 QA | 켜진 프로젝트를 시작하기 전에 AWB 가 모든 호스트에 묻는다([auto-runs.md](auto-runs.md)). 원격에는 묻지 않는다 |

## 검사 대상

호스트마다 아래 두 가지를 합친다.

1. **AWB 에 등록된 프로젝트 폴더** — 그 Account 의 Project 가 이 호스트에 등록한 폴더(`project_host_folders`, `list_session_hosts` 의 `project_folders` 와 같은 목록).
2. **최근 30일 안에 쓴 세션의 작업 폴더** — 그 호스트의 CLI 세션 기록(claude · codex 등)에 남은 `cwd`. 지금 턴 중인 세션의 폴더는 기간과 상관없이 넣는다.

폴더는 그것이 속한 git 저장소로 바꿔서 센다(`git rev-parse --git-common-dir` 를 실제 경로로 푼 값). 저장소의 하위 폴더나 worktree, 심볼릭 링크나 Windows 짧은 이름(`RUNNER~1`)으로 들어온 세션도 그 저장소 하나로 합쳐지고, worktree 는 저장소와 함께 검사한다. 결과의 경로는 호스트의 표기를 따른다(Windows 는 git 이 내는 `D:/…` 가 아니라 `D:\…`). 등록된 프로젝트 폴더가 없거나 git 저장소가 아니면 결과의 `skipped` 에 까닭과 함께 남는다(`missing` · `not_git` · `bare`). 세션 폴더가 git 저장소가 아니면 조용히 뺀다.

디스크 전체를 뒤지지 않는다. 등록하지 않았고 최근 세션도 없던 저장소는 검사하지 않는다 — 그런 저장소를 보려면 Project 에 호스트 폴더로 등록한다.

호스트 한 곳에서 한 번에 보는 저장소는 60곳까지다. 등록된 프로젝트 폴더가 먼저, 그다음 최근에 쓴 순서다. 넘치거나 시간 한도(110초)에 걸린 저장소는 `skipped` 에 `repo_limit` · `time_budget` 으로 남고 결과에 `truncated` 가 붙는다.

## 저장소마다 보는 것

| 항목 | 내용 |
| --- | --- |
| 커밋 안 된 변경 | staged · 수정 · 충돌 · 추적 안 되는 파일의 수와 파일 이름 몇 개 |
| 앞섬·뒤처짐 | upstream 대비 커밋 수. 원격에 방금 물은 값인지(`remote_checked`) 함께 싣는다 |
| upstream 없는 브랜치 | 어느 원격에도 없는 커밋 수. upstream 이 사라진 경우(`upstream_gone`)도 구분한다 |
| 푸시 안 된 로컬 브랜치 | 체크아웃되지 않았지만 원격에 없는 커밋이 있는 브랜치(최대 8개, 나머지는 개수) |
| stash | 개수와 제목 몇 개 |
| worktree | `git worktree list` 의 각 worktree 를 같은 기준으로 검사(최대 12개). 폴더가 사라진 것(`prunable`), AWB 티켓 worktree(`managed`) 표시 |
| detached HEAD | 주 worktree 가 브랜치에 붙어 있지 않음. 어느 브랜치·원격·태그에도 없는 커밋 수 |
| 진행 중인 작업 | merge · rebase · cherry-pick · revert · bisect · am |
| LFS | 푸시 안 된 커밋이 건드린 LFS 추적 파일 수 |
| 마지막 커밋 시각 | `last_commit_at` — 체크아웃된 커밋(주 worktree 와 다른 worktree)과 푸시 안 된 로컬 브랜치의 끝. 푸시했는지와 상관없다 |

결과의 `leftovers` 가 저장소에 남은 것을 코드로 요약한다: `uncommitted` · `untracked` · `unpushed` · `behind` · `stash` · `worktree` · `detached` · `operation` · `branch` · `unreadable`.

저장소와 따로, 답에는 `disks` 가 있다: 등록된 프로젝트 폴더와 홈 폴더가 있는 디스크마다 폴더 하나(`path`), 그 디스크에 있는 프로젝트 폴더(`folders`), 홈 폴더가 있는지(`home`), 이 사용자가 쓸 수 있는 빈 공간과 전체 크기다. 자동 실행이 공간이 모자란 호스트에서 시작하지 않는 데 쓴다. `disks` 와 체크아웃된 커밋의 `last_commit_at` 은 예전 매니저의 답에는 없다.

판단 기준 몇 가지:

- **`behind` 만 있는 저장소는 끝나지 않은 작업으로 세지 않는다.** pull 만 하면 되는 clone 이다. 결과에는 남고, 정기 보고에는 호스트별 개수만 덧붙인다.
- **worktree 는 다른 곳에 없는 것을 갖고 있을 때만 센다.** 커밋 안 된 변경, 푸시 안 된 커밋, 진행 중인 작업이 있을 때다. 깨끗한 detached worktree(배포용 checkout 등)는 남은 것이 아니다.
- **원격이 없는 저장소는 "푸시 안 됨" 으로 세지 않는다.** 푸시할 곳이 없다.
- **LFS 수는 로컬 추정이다.** 푸시 안 된 커밋이 바꾼 파일 가운데 `.gitattributes` 가 `filter=lfs` 로 지정한 것을 센다. LFS 서버에 객체가 올라갔는지는 묻지 않는다.

## 읽기 전용

Agent Manager 는 저장소에 아무것도 쓰지 않는다.

- 모든 git 호출에 `--no-optional-locks` 를 붙인다. 붙이지 않은 `git status` 는 index 를 다시 쓴다.
- checkout · prune · gc · clean · stash 조작을 하지 않는다.
- **`git fetch` 를 하지 않는다.** 뒤처졌는지는 `git ls-remote --heads` 로 원격의 브랜치 끝만 물어서 안다. 이 호출은 저장소에 아무것도 쓰지 않는다.
  - 원격의 끝이 로컬 HEAD 와 같으면 0/0 이다.
  - 원격의 끝 커밋이 로컬에 있으면 `rev-list --left-right --count` 로 정확한 수를 센다.
  - 로컬에 없으면 `remote_unfetched: true`, `behind: null` 이다. 원격이 앞서 있지만 몇 커밋인지는 fetch 해야 안다.
  - 원격에 그 브랜치가 없으면 `upstream_gone` 이다.
- fetch 를 쓰지 않는 까닭: 처음에는 fetch 로 구현했다. 몇 달 뒤처진 1.5 GB clone 에서 30초 제한을 넘겼고, 중단될 때마다 `.git/objects/pack` 에 수백 MB 짜리 임시 pack 이 남았다(2026-12-13 Rolf 실측).
- 원격에 묻지 못하면(인증 · 네트워크 · 시간 초과 · 호스트 키) `remote_check.reason` 에 까닭을 남기고, 앞섬·뒤처짐은 마지막 fetch 기준 값을 쓴다. `remote: false`(CLI `--offline`)면 원격에 묻지 않는다.
- git 은 프롬프트를 띄우지 않는다(`GIT_TERMINAL_PROMPT=0`, askpass 끔). 자격 증명이 없으면 기다리지 않고 실패한다.

## 시간과 크기의 한도

큰 저장소(수십 GB LFS 가 있는 게임 저장소)에서도 오래 걸리지 않게 호출마다 한도를 둔다.

| 한도 | 값 |
| --- | --- |
| 전체 실행 | 110초 |
| `git status` 한 번 | 20초 |
| 원격에 묻기 한 번 | 15초 |
| 그 밖의 git 호출 | 8초 |
| 동시에 검사하는 저장소 | 3곳 |
| 저장소 | 60곳 |
| worktree · 브랜치 · 파일 예시 | 12 · 8 · 4개 |

LFS 객체는 읽지 않는다. `git status` 는 working tree 의 포인터 파일만 본다. 한도를 넘긴 호출은 그 항목만 `error` 로 남기고 나머지 검사는 계속한다.

Rolf 실측(2026-12-13, 저장소 16곳): 원격에 묻지 않으면 1초 안, 원격에 물으면 10~30초, JSON 26~37 KB.

## 비밀값

결과에 자격 증명을 싣지 않는다. 원격 주소의 `user:password@` · `token@` 은 `***@` 로 가리고 query 와 fragment 는 버린다. ssh 주소의 로그인 이름(`git@`)은 자격 증명이 아니라서 남긴다. 오류 문구에 섞인 토큰 모양(`ghp_…`, `github_pat_…`, `glpat-…`, `Bearer …` 등)도 가린다. 파일 내용은 읽지 않으며, 결과에는 경로만 실린다.

## CLI

```
awb-agent-manager project-check [--json] [--all] [--offline] [--folder PATH]... [--session-days N] [--no-sessions]
```

- 매니저 프로세스를 띄우지 않고 그 자리에서 검사한다. 돌고 있는 매니저에 영향을 주지 않는다.
- 프로젝트 폴더 목록은 서버가 마지막으로 보낸 것을 쓴다(`<매니저 홈>/project-check-folders.json`). 서버가 한 번도 묻지 않은 호스트라면 `--folder` 로 준다.
- `--all` 은 남은 것이 없는 저장소도 보여 준다. `--offline` 은 원격에 묻지 않는다.

## 서버와 MCP

서버는 세션 채널의 reverse RPC `project_check` 로 호스트에 묻는다(`AgentSessionsService.projectCheck`). 요청에는 그 호스트에 등록된 프로젝트 폴더 목록이 실린다. 답은 요청을 받은 호스트의 키로만 받는다. `ProjectCheckService` 가 Account 의 활성 호스트 전부에 동시에 묻고 결과를 모은다. 결과는 저장하지 않는다.

호스트의 `status`:

| status | 뜻 |
| --- | --- |
| `checked` | 검사했다 |
| `offline` | 연결돼 있지 않다 |
| `unsupported` | Agent Manager 가 project check 이전 판이다. 업데이트해야 한다 |
| `timeout` | 150초 안에 답하지 않았다 |
| `failed` | 그 밖의 오류. `error` 에 문구가 있다 |

`checked` 가 아닌 호스트는 "확인 못 함" 이다. 한 호스트가 답하지 못해도 나머지 결과는 돌아온다.

MCP 도구 `check_host_projects(manager_id?, remote?, include_clean?)` 는 같은 수집을 부른다. 권한 경계는 `list_session_hosts` 와 같다: full-scope Host 키, Account 소유자의 `agent_sessions.use`, 그 Account 의 호스트만. 답에서 0 인 수 · 빈 목록 · false 는 생략한다. 남은 것이 없는 저장소는 개수만 싣고, `include_clean: true` 면 목록에도 넣는다.

### 작업 중인 저장소 (`in_use`)

저장소(또는 그 하위 폴더, 또는 그 저장소의 worktree)를 작업 폴더로 쓰는 세션이 **지금 턴 중**이면 그 저장소는 `in_use` 다. 상태가 아직 움직이는 중이라는 뜻이다.

- 매니저가 자기 프로세스 안에서 턴이 도는 세션(승인·질문을 기다리는 턴 포함)과, 실행 중인 티켓 worktree(`.awb/wt/<ticket>`)를 `busy_sessions` 로 알린다.
- 서버가 아는 라이브 상태(`starting` · `busy` · `awaiting_permission` · `awaiting_input`)를 여기에 더한다. 어느 한쪽만 알아도 작업 중이다.
- 저장소의 **상위** 폴더에서 도는 세션은 세지 않는다. 그 세션이 어느 저장소를 만지는지 알 수 없다.

## operator 의 정기 점검

operator 설정 창에서 **프로젝트 점검 전담**을 켜고 주기를 고른다(6시간 · 12시간 · 매일 · 3일 · 매주, 기본 매일). 계정마다 한 명이다. 세션 점검 전담과 같은 operator 가 맡아도 된다. 저장 위치는 operator 항목의 `project_checker` 와 `project_check_interval_hours`(1~720)다.

`OperatorProjectCheckService` 가 1분마다 때가 됐는지 본다.

1. 처음 켜면 곧바로 한 번 돈다. 그 뒤로는 마지막으로 마친 때부터 주기가 지나야 돈다.
2. 때가 되면 계정의 모든 호스트에 project check 를 요청한다.
3. 결과에서 **보고할 저장소**를 고른다. 끝나지 않은 것이 있고(`behind` 뿐인 것 제외) `in_use` 가 아닌 저장소다.
4. 보고할 저장소가 없으면 아무것도 보내지 않는다. 매번 "이상 없음" 을 알리면 알림이 소음이 된다.
5. 있으면 작업 보고와 같은 길(`OperatorReportService`)로 프로젝트 점검 전담 operator 에게 보낸다. operator 가 요약하고, 사용자에게는 알림음과 토스트가 간다. 상세는 사용자가 operator 에게 물으면 듣는다.

보고에는 저장소마다 호스트 · 경로 · 프로젝트 이름 · 브랜치 · 남은 것 · 마지막으로 그 저장소를 쓴 세션의 주소가 실린다. 지난 점검과 견줘 `새로 발견` · `지난 점검 뒤 달라짐` · `지난 점검과 같음` 을 붙이고, 새로 생긴 것과 달라진 것을 먼저 싣는다. 한 번에 자세히 싣는 저장소는 15곳이고 나머지는 개수만 적는다. 끝에 확인 못 한 호스트, 작업 중이라 뺀 저장소 수, pull 만 하면 되는 저장소 수를 덧붙인다.

operator 는 알리기만 한다. 정리는 사용자가 시키면 그 저장소의 세션(보고의 "마지막 세션", 없으면 그 폴더에 새로 연 세션)에 맡긴다. 보고 턴에서는 operator 의 권한 모드와 상관없이 정리 작업을 스스로 보내거나 제안하지 않는다(operator 지침의 "작업 보고").

그 밖의 동작:

- **operator 에게 닿지 못하면** 다른 operator 에게 가고, 아무도 받지 못하거나 operator 가 답하지 못하면 한 줄 요약("프로젝트 점검: 정리 안 된 저장소 5곳 (Rolf 3곳, Ragnar 2곳)")이 `project_check` 알림으로 직접 나간다. 알림을 누르면 프로젝트 점검 전담 operator 의 세션이 열린다.
- **호스트를 하나도 확인하지 못하면** 마친 것으로 세지 않고 30분 뒤에 다시 해 본다.
- 기록은 SystemSettings `operator.project-check.<account_id>` 한 행이다: 마지막으로 마친 시각, 마지막 시도 시각, 지난 점검에서 남아 있던 저장소의 상태 지문. 점검을 시작하기 전에 시도 시각을 먼저 커밋하므로 두 sweep 이 같은 점검을 두 번 돌지 않는다.
- 음성 지원 스위치와 무관하게 보고한다. 사용자가 주기를 정해 켠 기능이다.

## 코드와 테스트

| 위치 | 내용 |
| --- | --- |
| `apps/agent-manager/src/lib/project-check.ts` | 검사, 결과 모양, 비밀값 가리기, 한도 |
| `apps/agent-manager/src/lib/project-check-cli.ts` | `project-check` 하위 명령 |
| `apps/agent-manager/src/lib/agent-session-runner.ts` | RPC `project_check` |
| `apps/server/src/modules/agent-sessions/project-check.ts` | 결과 정규화, `in_use`, MCP 답 모양 |
| `apps/server/src/modules/agent-sessions/project-check.service.ts` | 호스트별 수집 |
| `apps/server/src/modules/mcp/tools/host-project-check-tools.ts` | `check_host_projects` |
| `apps/server/src/modules/voice/operator-project-check.ts` | 주기, 제외 규칙, 지난 점검과의 차이, 보고 글 |
| `apps/server/src/modules/voice/operator-project-check.service.ts` | 정기 점검과 기록 |
| `apps/client/src/voice/OperatorDialog.tsx` | 프로젝트 점검 전담 옵션과 주기 |

회귀 테스트:

- `apps/agent-manager/test/project-check.test.mjs` — 실제 git 저장소로 status 해석, 앞섬·뒤처짐, worktree, stash, 진행 중인 작업, 토큰 가리기, 읽기 전용(검사 전후 index·refs 동일), 시간 한도.
- `apps/agent-manager/test/project-check-rpc.test.mjs` — RPC 응답과 소유자 확인.
- `apps/server/test/project-check-rules.test.mjs` — 정규화, `in_use`, 주기, 제외 규칙, 보고 글, operator 설정.
- `apps/server/test/project-check.test.mjs` — 호스트별 수집과 "확인 못 함", 다른 Account 격리, 호스트 키 확인, 정기 점검의 보고·침묵·재시도.
- `apps/client/test/voice-operator.test.mjs` — 설정 창의 옵션과 주기.
