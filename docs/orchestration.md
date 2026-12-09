# Orchestration mode (팀 기반 자율 업무 오케스트레이션)

티켓 풀(Tickets)과 **같은 레벨**의 두 번째 작업 표면이다. 티켓이 "고정 status 위에서
담당 Agent 한 명이 티켓 하나를 처리하는" 모델이라면(`docs/tickets.md`), 오케스트레이션은
**"업무 하나를 팀에 통째로 맡기면, 오케스트레이터 Agent 가 런타임에 계획을 세우고
팀원에게 나눠 실행한다"** 는 모델이다.

- UI: `/missions` (Missions) · `/teams` (Teams; 예전
  `/missions/teams` 는 redirect)
- 서버: `apps/server/src/modules/orchestration/`
- MCP 툴: `apps/server/src/modules/mcp/tools/orchestration-tools.ts`
- 테스트: `test/orchestration-plan-dag.test.mjs`, `test/qa-flows/orchestration-lifecycle.test.mjs`

`/missions`는 접근 가능한 Account의 미션을 합쳐 보여주며 소유 계정 전환기가 없다.
Account는 membership·credential·정책·예산의 경계다. 계정 소유 Team을 선택하면
새 미션은 그 Team의 계정에 귀속되고, Project를 지정한 생성은 그 Project의 소유권을
따른다. Global Team을 사용한 독립 미션은 기본 접근 계정을 사용한다.
미션·Step 상세와 수정, artifact ref와 SSE는 실제 소유 계정으로 접근을 검사한다.
요청의 `account_id`는 실제 객체 소유권을 덮어쓰지 않는다([ownership.md](ownership.md)).

---

## 개념

| 개념 | 설명 |
| --- | --- |
| **Team** | 재사용하는 로스터. **오케스트레이터 1명 필수** + 멤버 N명. 폴더를 모른다. |
| **Slot** | 로스터의 한 자리(오케스트레이터 또는 멤버). **Runtime Host + CLI + model** (+ credential·backend·runtime_config) 으로 선언한다. 폴더가 없으므로 그 자체로는 실행 identity 가 아니다. Agent 행을 만들지 않는다. |
| **Member** | 팀원 slot. `capabilities` 문구가 오케스트레이터의 배정 판단에 그대로 쓰인다. |
| **Mission** | 팀에 맡기는 업무 한 건. objective / context / acceptance_criteria 로 기술하고, 작업할 **project 들**을 고른다. |
| **Runtime** | 미션 시작 때 정해지는 (slot, project) 한 쌍: slot 의 CLI 가 그 project 의 **slot Host 폴더**에서 도는 것. 실행 identity 는 여기서 계산한다. |
| **Step** | 오케스트레이터가 만든 계획의 노드. slot + project 로 배정되고, `depends_on` 으로 DAG 를 이룬다. |
| **Timeline** | Mission 안에서 일어난 모든 일의 append-only 기록 (UI 관찰 표면). |

---

## 로스터 — slot 과 runtime identity

팀을 만들 때 **Agent 를 미리 만들어 둘 필요가 없다.** slot 하나는 다음 튜플이다:

| 필드 | 의미 |
| --- | --- |
| `manager_agent_id` | 이 slot 이 도는 Runtime Host(페어링된 agent-manager 장비). |
| `cli` | 그 장비에 설치된 CLI (`claude`/`codex`/`hermes`/…). `custom` 은 매니저가 자동 spawn 하지 못하므로 제외. |
| `model` | 그 CLI 에 넘길 모델. 비우면 CLI 기본값. 후보는 `HostModelsService` → `useHostModels()` 한 경로로 읽는다(라이브 ACP → 영속 ACP → 하트비트 중 첫 비어 있지 않은 출처). |
| `credential_id` · `cli_runtime_profile` · `runtime_config` | 선택 — 공통 `RuntimeSelectionFields`에서 지정하는 credential, backend, 실행 전략/권한 설정. |

**slot 에는 폴더가 없다**(`TeamSlotSpec`, `common/orchestration-member-spec.ts`). 팀은 여러
미션에 재사용되고 미션마다 다루는 저장소가 다르므로, "어디서 일하는가" 는 미션이 고른
project 들이 정한다 — 아래 "미션 프로젝트". 예전처럼 slot 이 폴더를 들고 있으면 팀이
저장소 하나에 묶이고, step 의 project 폴더가 slot 폴더와 다를 때 work order 가 "main clone
은 지금 작업폴더가 아니다" 를 해명해야 했다. 이전 빌드가 저장한 slot 의 `working_dir` /
`folder_scope` 키는 읽을 때 무시되고 다음 저장 때 사라진다.

### runtime — slot 을 project 폴더에 놓는다

미션을 시작하면 엔진이 effective roster(팀 멤버 − 이번 미션 제외 + 임시 멤버)의 slot 마다,
미션 project 중 **그 slot Host 에 폴더가 등록된** project 각각에 대해 runtime 을 만든다:

- 실행 spec = slot + `working_dir`(그 project 의 그 Host 폴더) + `folder_scope`(미션 설정)
- 실행 identity = `runtimeIdentityKey(실행 spec)` — `lower(cli) + working_dir + credential_id`
  해시 `rt-<hex16>`. model·label·Host id는 해시 입력이 아니다(정확한 계약은 server·manager의
  `runtimeIdentityKey()`이며 양쪽을 함께 유지한다).
- 오케스트레이터는 자기 Host 에 폴더가 있는 **첫** project(목록 순서, 첫 항목이 primary)에서 돈다.

결과는 `OrchestrationMission.runtime_roster` 에 **고정**된다(`orchestration-roster.ts`).
브리핑의 로스터, 계획·재배정 검증, slot 별 동시성 상한, runtime 준비(credential), 디스패치,
매니저의 credential 조회(`slot-credential-resolver.ts`)가 전부 이 스냅샷을 읽는다 —
오케스트레이터가 브리핑받은 로스터와 서버가 허용하는 배정이 갈리지 않고, 실행 중 팀을
고쳐도 지금 돌고 있는 step 의 runtime 은 바뀌지 않는다. 팀 편집은 다음 미션, **다시 열기**(멤버와
오케스트레이터를 지금의 팀으로 다시 계산한다), 그리고 **다시 실행하는 step**(그 step 의 slot 만
다시 읽는다 — 아래 "step 재실행")이 반영한다. 그래서 slot 편집 자체는 어느 Host 에도 명령을
보내지 않는다.

팀 편집의 오케스트레이터·각 멤버에는 **별칭**을 설정할 수 있다(`spec.label`).
로스터와 표시명은 `Host/별칭`을 쓰고, 별칭은 실행 identity 에 포함하지 않는다.
미션 대화에서 `@별칭` 후보를 선택하면 `@[slot:<slot_id>|별칭]`으로 저장된다.
이는 오케스트레이터에게 해당 팀원을 지정하는 요청이며, 팀원 세션을 직접 호출하지 않는다.
별칭도 위 로스터 스냅샷 규칙을 따라 현재 실행의 배정과 이름이 어긋나지 않게 한다.

시작을 막는 경우(409 + 무엇을 고칠지):

- project 가 하나도 없다.
- 오케스트레이터나 참여 멤버의 Host 에 미션 project 중 어느 것의 폴더도 없다 — Projects →
  그 project → host folders 에 그 장비의 main clone 을 등록하거나, 그 멤버를 이번 미션에서 뺀다.
- `shared` 미션인데 다른 진행 중(planning/running/paused) `shared` 미션의 멤버가 같은 Host·같은
  폴더에서 일하고 있다 — 아래 folder_scope.

### step 배정은 slot + project 로

identity 는 폴더에서 나오므로, 모델만 다른 두 slot(예: 같은 장비의 Opus 리뷰어 + Sonnet
구현자)은 같은 project 폴더에서 **같은 identity** 다 — 같은 CLI 로그인이 같은 트리에서 도는
것이니 실행 면에서는 맞다(모델은 매 디스패치의 spec 이 싣는다). 그러나 로스터에서는 서로 다른
일꾼이라 오케스트레이터가 골라 쓸 수 있어야 한다. 그래서 step 은 identity 가 아니라
**slot**(`assignee`, 브리핑의 `slot:` 값 = 팀 멤버 행 id 또는 임시 멤버의 `slot_id`)과
**project**(`project`, id 또는 정확한 이름)로 배정한다:

- project 를 생략하면 그 slot 이 맡을 수 있는 project 가 하나일 때만 그것으로 정한다(project
  하나짜리 미션은 항상 그렇다). 여럿이면 400 으로 project 를 요구한다.
- slot Host 에 폴더가 없는 project 를 지정하면 400 — 그 slot 이 맡을 수 있는 project 를 함께 알린다.
- step 에는 `assignee_slot`, `project_id`, `assignee_agent_id`(실행 identity — 보고 MCP 인증, step
  방 참여자, `list_my_orchestration_steps`), `assignee_spec`(실행 spec — 디스패치가 이것으로 스폰한다)이
  남는다. 동시성 상한(`max_concurrent`)도 slot 단위다.
- 구 계약의 `assignee_agent_id` 는 별칭으로 받는다: slot id 이거나, 이 로스터의 slot 하나에만
  대응하는 실행 identity 일 때.
- `runtime_roster` 가 없는 옛 미션(이 기능 이전에 시작)은 새 배정을 할 수 없다(기존 step 의 retry 는
  그 step 의 스냅샷으로 돈다).

Agent 테이블과 Agent CRUD/목록 화면은 제거됐다. Runtime Host는 `/hosts`, 실행
선언은 팀 slot/티켓 assignee/채팅·자동화의 inline RuntimeSpec에서 관리한다.
Agent 템플릿은 선택한 설정을 복사하는 편의 기능이고 실행 identity가 아니다.
실행 이력의 `*_agent_id` 필드에는 계산된 runtime key가 남을 수 있지만 이를
Agent 행이나 템플릿 id로 조회하지 않는다. MCP 의 "내가 속한 팀"(`list_orchestration_teams`,
`create_orchestration_mission` 의 오케스트레이터 확인)은 호출자 identity 가 그 팀 slot 을 어떤
project 폴더에 놓았을 때의 identity 와 같은지로 계산한다(`orchestration-slot-identities.ts`).

### folder_scope — 폴더를 공유한다는 것

미션 단위 설정이다(`OrchestrationMission.folder_scope`, draft 에서만 편집 — 브리핑 계약).

| 값 | step 의 cwd | RunProvision | 쓰임새 |
| --- | --- | --- | --- |
| `shared`(기본) | step project 의 그 Host 폴더 **그 자체** | **보내지 않음** | 같은 Host 에서 같은 project 를 맡은 slot 끼리 한 트리를 공유한다. 파일로 일을 주고받고, 체크아웃/빌드 산출물을 함께 쓴다. |
| `isolated` | `<project 폴더>/.awb/orch/<mission>/<step_key>` | 보냄(+ 그 step 의 project 체크아웃) | 같은 repo 에 충돌하는 빌드를 부채살로 펼칠 때. |

`shared` 가 RunProvision 을 **아예 보내지 않는** 것이 핵심이다. provision 은
`checkout_mode:'fresh'` 에서 대상 폴더를 `rm -rf` 하므로, 그 대상이 운영자의 실제
체크아웃이 되는 순간 복구 불가능한 파괴가 된다. 따라서 `shared` 미션은 `checkout_mode` 를
**무시하며**(step 프롬프트가 이를 명시한다) project 폴더의 체크아웃 준비는 운영자의 몫이다 —
등록된 폴더에 실제 체크아웃이 있어야 한다(티켓 dispatch 와 달리 미션은 폴더를 clone 하지
않는다).

대가도 실재한다: 동시에 도는 두 step 이 한 working tree 를 공유하므로 서로의 파일을
덮어쓸 수 있다. 그래서 (1) 플래닝 브리핑의 로스터가 어느 멤버끼리 폴더를 공유하는지
명시하고 `depends_on` 으로 순서를 잡으라고 지시하며, (2) step work order 가 담당자에게
공유 사실과 금지 행위(트리 리셋·브랜치 전환·`git clean -fdx`)를 알린다. 파괴적 동시
편집을 하는 멤버는 `max_concurrent: 1` 로 두는 것이 안전하다.

팀이 재사용되면 같은 project 에 미션이 여럿 생길 수 있다. `shared` 미션 둘이 같은 Host 의
같은 폴더에서 동시에 일하면 서로의 작업을 덮어쓰고 브랜치를 두고 다투므로, 시작·다시 열기가
다른 진행 중 `shared` 미션과 **멤버** runtime 의 (Host, 폴더)가 겹치면 409 로 거부한다
(`sharedFolderConflict`). 오케스트레이터는 계획·검토만 하므로 겹침 판정에서 빠지고, `isolated`
미션은 겹치지 않는다(step 마다 자기 체크아웃).

Mission 은 **티켓이 아니다.** 티켓 수명주기는 고정 status 와 담당자 한 명이 구동하지만
Mission 은 런타임에 작성·수정되는 계획이 구동한다. 두 모델을 한 엔티티에 욱여넣으면
"step 이 티켓 status 의 어디에 있는가" 같은 답 없는 질문이 생기므로 별도 테이블로 둔다.

### 미션 프로젝트 — 호스트마다 다른 main clone 폴더

미션은 `projects`(`[{ project_id, branch? }]`, 첫 항목이 primary, 최대 10개)로 작업할
**Project** 들을 고른다. project 는 미션 계정 소유여야 한다(계정 소유 팀이면 그 팀의 계정,
글로벌 팀이면 primary project 의 계정에 미션이 귀속된다). branch 는 항목의 `branch` →
Project 의 `default_branch` → 원격 HEAD 순. 이전의 단일 `repo_ref` 는 `projects` 가 없는
옛 행을 읽거나 옛 호출자가 보낼 때 한 항목짜리 목록으로 해석되는 별칭일 뿐이다(project 없는
raw URL 은 400 — 폴더가 없으므로 일할 곳이 없다).

Project 는 Runtime Host 마다 자기 **main clone 폴더**(`ProjectHostFolder`)를 갖고, 그
경로는 장비마다 다르다. 그래서 프롬프트는 읽는 쪽이 실제로 도는 Host 기준으로 폴더를
적는다(`orchestration-project.ts` → `loadMissionProjects()` / `projectFolderForHost()`,
렌더는 `orchestration-prompt.ts`):

- **플래닝 브리핑**: 모든 project(id·저장소·branch·instructions)와 오케스트레이터 자신이 도는
  폴더를 적고, 로스터의 멤버마다 `can work on **<project>** (<id>) — its folder on this host`
  줄로 그 멤버가 맡을 수 있는 project 와 그 Host 폴더를 적는다. 여러 project 에 걸친 일은
  project 마다 step 을 나누고 `depends_on` 으로 순서를 잡으라고, step 지시문에는 다른 멤버 Host 의
  절대 경로 대신 project 루트 기준 상대 경로를 쓰라고 지시한다.
- **step work order**: `Project: <name>` 블록이 그 step 의 project 와 그 멤버 Host 의 폴더를
  "이 장비의 정식 체크아웃"으로 명시하고(shared 면 지금 작업폴더 그 자체), isolated step 이면
  자기 체크아웃에서 일하되 main clone 에서 reset/clean/브랜치 전환을 하지 말라고 적는다.
- **미션 폼**: project 를 고르면 멤버(·오케스트레이터·임시 멤버)마다 고른 project 의 폴더가 그
  Host 에 있는지(`✓ 경로` / `✗ no folder on this host`)를 보여 주고, 없으면 그 자리에서 폴더를
  등록한다(`Set folder…` → Host 디렉터리 선택 → `PUT /api/projects/:id/host-folders/:hostId`).
  어떤 project 도 맡을 수 없는 참여 멤버가 있으면 "생성 후 바로 시작" 을 막는다(서버의 시작
  거부와 같은 규칙 — `missionProjects.logic.ts`).

따라서 서로 다른 Host 의 멤버가 폴더를 추측할 일이 없다. 폴더 등록은 Projects 화면
(`PUT /api/projects/:id/host-folders/:hostId`)이나 미션 폼에서 한다.

---

## 미션별 로스터 조정 — 팀을 고른 뒤 멤버 제외·추가

usage limit 에 걸린 모델 슬롯이 있어도 새 팀을 만들지 않고 미션을 돌릴 수 있다.
미션 생성(또는 draft 편집) 화면에서 팀을 고르면 그 팀의 멤버 목록이 뜨고,
이번 미션에서만 쓸 구성을 정한다:

- **제외**: 체크를 해제하면 그 멤버는 이번 미션의 effective roster 에서 빠진다.
  팀 로스터 자체는 그대로이므로 다음 미션에는 다시 나온다.
- **임시 추가**: 팀에 없는 슬롯을 이번 미션에만 얹는다(팀 슬롯과 같은
  Runtime Host / CLI / model 선언 + 역할·역량, 폴더 없음 — 팀 멤버처럼 미션 project
  폴더에서 일한다). 저장 때 로스터 주소 `slot_id` 를 발급한다. 팀 로스터에 기록되지 않아
  다음 미션에 영향을 주지 않는다.

제외는 팀 멤버 **행 id** 로 지정한다(같은 spec 의 두 슬롯도 따로 뺄 수 있다). 서버는 팀
로스터가 아니라 effective roster 로 `runtime_roster` 를 만들고, 그것으로 브리핑·계획 검증·
재배정 검증·디스패치를 수행하므로, 오케스트레이터가 볼 수 있는 assignee 와 서버가 허용하는
assignee 가 갈리지 않는다. 조정은 **draft 에서만** 바꿀 수 있다 — 브리핑이 나간
뒤 바꾸면 오케스트레이터가 들은 로스터와 실제 검증 대상이 어긋나기 때문이다.
미션 상세의 Brief 탭에 이번 미션의 조정 내역(제외·임시)이 표시되고, 시작 이벤트에
그 수가 기록된다.

MCP `create_orchestration_mission` 에는 이 입력을 열지 않았다 — 임시 멤버 추가는
사람이 허가하는 로스터 권한이라 오케스트레이터가 스스로 슬롯을 늘릴 수 없게
막는다(제외는 어차피 step 을 안 주면 되는 것이라 열 필요가 없다).

## 자동화 루프

```
사람: Mission 생성 + Team 지정 + Start
  │
  ├─▶ 서버: Mission 룸 생성 → 오케스트레이터에게 브리핑 posting (status=planning)
  │
  ├─▶ 오케스트레이터(Agent): get_orchestration_mission → submit_orchestration_plan
  │
  ├─▶ 서버: 의존성이 충족된 step 을 max_parallel_steps 까지 즉시 디스패치
  │         (step 당 룸 1개 · 담당 멤버 1명)   ← 오케스트레이터가 직접 보내지 않음
  │
  ├─▶ 멤버(Agent): 작업 수행 → report_orchestration_step(done|failed|blocked)
  │
  ├─▶ 서버: 결과 기록 → 하위 step 차단 전파 → 새로 준비된 step 자동 디스패치
  │         → 필요할 때만 오케스트레이터 깨움
  │
  └─▶ 오케스트레이터: complete_orchestration_mission  ← 이 호출만이 Mission 을 끝낸다
```

### 오케스트레이터를 언제 깨우는가

깨우는 조건은 **엔진이 스스로 진행할 수 없을 때뿐**이다.

| 상황 | 깨움 | 이유 |
| --- | --- | --- |
| step 이 failed / blocked 로 보고됨 | ✅ 즉시 | 판단이 필요하다 (재시도·재배정·우회·실패). |
| 모든 step 이 종료 상태 | ✅ | 완료 판정은 오케스트레이터의 몫. |
| 진행 중 0건 + 디스패치 가능 0건 | ✅ (stalled) | 미배정 step 이 있거나 남은 step 이 영영 못 돈다. |
| step 완료 후에도 다른 작업이 진행 중 | ❌ | 병렬 계획이 오케스트레이터 턴 대기로 직렬화되는 것을 막는다. |
| 진행 보고(progress) | ❌ | 타임아웃 시계만 리셋한다. |

---

## 실행 그래프 (Graph mode, ticket 1ca9e49b)

기본 실행 모델은 `depends_on` 기반 DAG다 — 이미 fan-out/fan-in 과 병렬 실행을
표현한다. 없던 것은 **edge 라는 1급 개념**이었다: 무타입·무조건 의존성만으로는
조건 분기도, join policy 도, loop 재진입도 표현할 자리가 없다.

Graph mode 는 그 위에 버전된 `GraphSpec` 을 얹는다. **미션 단위 feature flag**
(`graph_enabled`, 기본 `false`)로 켜며, 꺼져 있는 미션의 동작은 이 기능 도입
전과 한 글자도 다르지 않다.

### GraphSpec v1

| 요소 | 값 | 의미 |
| --- | --- | --- |
| node `kind` | `task` / `evaluator` / `router` | `evaluator` 는 상류 작업을 판정해 verdict 를 낸다. `router` 는 분기만 고른다(나가는 edge 가 전부 조건부여야 하고 2개 이상). |
| node `join` | `all` / `any` | 들어오는 edge 를 어떻게 합칠지. `all`(기본) = fan-in, `any` = 조건 분기 합류점(한쪽 가지만 실행되므로 `all` 이면 영원히 대기한다). |
| node `max_visits` | 1..25 | 이 node 가 실행될 수 있는 최대 횟수. loop 밖은 1. |
| edge `kind` | `sequence` / `conditional` / `loop_back` | `sequence`(기본) = `depends_on` 과 같은 의미. `loop_back` 은 **순환을 만들 수 있는 유일한 edge** 다. |
| edge `when` | `{ status?, verdict? }` | 둘 다 주면 둘 다 맞아야 통과. `conditional`·`loop_back` 은 필수. |
| `max_total_visits` | 1..500 | 미션 전체 node 실행 횟수의 hard budget. loop 가 하나라도 있으면 필수. |

`entry` / `terminal` 은 입력받지 않고 계산된다(들어오는 forward edge 가 없는
node = entry, 나가는 edge 가 없는 node = terminal).

node 는 **step 과 1:1** 이다 — 별도 실행 단위를 만들지 않는다. 그래서 그래프에서
빠뜨린 step 은 자동으로 고립 node 로 채워지고, 존재하지 않는 step 을 가리키는
node/edge 는 거부된다.

### 실행 형태

```
     spec ──┬─→ api ──┐
            └─→ ui  ──┴─→ integrate ─→ review ─┬─(approve)→ ship
                          ▲                     ├─(reject) → abort
                          └────(revise, loop)───┘
```

| 형태 | 표현 |
| --- | --- |
| 선형 | `sequence` edge 하나 |
| 병렬 (fan-out) | 한 node 에서 나가는 `sequence` edge 여러 개 |
| fan-in | 한 node 로 들어오는 edge 여러 개 + `join: all` |
| 조건 분기 | 같은 node 에서 나가는 `conditional` edge 들 + evaluator 의 verdict |
| bounded loop | `loop_back` edge + 대상 node 의 `max_visits` + 미션의 `max_total_visits` |

조건 분기에서 **선택되지 않은 가지는 `blocked` 로 확정된다** — 영원히 `pending`
으로 남겨두면 미션이 조용히 멈춘다.

### loop 를 안전하게 만드는 규칙

`validateGraphSpec()` 이 실행 **전에** 강제한다:

1. `loop_back` 을 제거한 그래프는 반드시 DAG여야 한다 → 실수로 만든 순환은 여전히 거부된다.
2. `loop_back` edge 는 종료 조건(`when`)이 있어야 한다.
3. `loop_back` 대상 node 는 유한한 `max_visits >= 2` 를 **명시적으로** 선언해야 한다.
4. loop 가 하나라도 있으면 미션 단위 `max_total_visits` 가 필수다.
5. `loop_back` 은 실제로 순환을 닫아야 한다(`to` 에서 `from` 으로 가는 경로가 있어야 한다) — 일반 점프를 loop 로 위장할 수 없다.
6. 어느 entry 에서도 도달할 수 없는 node 는 거부된다(deadlock).

**재진입 범위**: `loop.to` 에서 도달 가능하면서 동시에 `loop.from` 에 도달할 수
있는 node 들(= loop 본문)만 리셋된다. loop 밖으로 갈라진 가지는 이미 확정된
결과이므로 다시 돌리면 중복 실행이 된다. 본문 node 는 저자가 개별 선언하지
않아도 loop 의 반복 상한을 물려받는다.

**상한 도달 시**: 재진입하지 않고 `loop_exhausted` 이벤트를 남긴다. evaluator 의
마지막 verdict 때문에 하류 분기는 이미 dead 이므로 `propagateBlocking` 이 하류를
`blocked` 로 확정하고 오케스트레이터가 깨어난다 — 조용히 도는 무한 loop 대신
명시적으로 멈춘 loop + 판단 요청으로 끝난다.

### 반복(visit)과 재시도(attempt)는 다른 축

| | 늘어나는 시점 | 초기화 |
| --- | --- | --- |
| `attempt` | 같은 pass 안에서 재디스패치될 때(재시도) | loop 재진입 시 0 |
| `visit` | `loop_back` 으로 재진입할 때 | 없음 (미션 내내 누적) |

`max_total_visits` 는 **재시도까지 포함해 node 실행 횟수**를 센다 — 위 GraphSpec 표의
정의(`미션 전체 node 실행 횟수의 hard budget`)와 같은 값이다. subagent 스폰 횟수가
아니다: 사람이 답하는 `confirm` 게이트는 subagent 를 띄우지 않지만 오픈할 때 예산을
1 소모한다(ticket 5dbe4aa2). node kind 모양의 구멍을 예산에 내면 "왜 이 미션은 예산이
안 깎이지"를 나중에 재구성할 수 없기 때문이고, 폭주 방지가 근거는 아니다 — loop 는
`node.max_visits` 로 이미 개별 상한이 걸려 있다. 소진되면 새 디스패치를 멈추고
`graph_budget_exhausted` 를 남긴다(step 을 `failed` 로 바꾸지는 않는다 — 운영자가
상한을 올리면 그대로 재개돼야 한다).

예산은 `pump()` 의 후보 루프 **안에서 매 반복마다** 다시 확인한다. 진입 시 한 번만
보면 fan-out 에서 상한을 넘긴다(남은 예산 1 + ready node 4개 + 병렬 슬롯 4개 →
네 개를 전부 띄움). `slots` 는 병렬 상한이지 예산이 아니다.

**디스패치 실패와 예산**: 예산은 work order 를 room 에 올리기 **직전**에 커밋된다.
따라서 그 지점 전에 던진 실패(assignee 가 사라졌거나 다른 account 로 옮겨진
경우)는 예산을 쓰지 않고, 그 뒤의 실패는 이미 쓴 것으로 남는다 — "subagent 가
떴을 수 있는가"를 기준으로 보수적으로 센다. 루프가 예산을 미리 깎지 않고 매
반복 실측을 다시 읽는 이유가 이 구분을 보존하기 위해서다.

### 끝난 노드를 다시 돌린다 — 재시도 예산(`max_attempts`)

step 은 생성 시 `max_attempts: 2` 를 받고, `attempt` 가 거기 닿으면 `retry` 가 409 로
거부된다. 예산이 **바닥난 뒤에도 그 일을 더 해야 하는** 경우가 실제로는 흔하다(요구가
바뀌었다 / 실패 원인을 이제 안다 / done 인데 한 군데만 고치면 된다). 그래서
`update_orchestration_step` 이 `max_attempts` 를 받는다:

| 호출 | 결과 |
| --- | --- |
| `action:'retry', max_attempts: 4` | 예산을 올리고 **같은 호출로** 재디스패치. `instructions` / `acceptance_criteria` / `assignee_agent_id` 도 같이 고칠 수 있다 |
| `action:'set_retry_budget', max_attempts: 4` | 예산만 바꾼다 — 지금 다시 돌리지는 않는다 |

규칙은 그래프 patch 의 `max_visits` 와 같은 근거를 쓴다 — **이미 일어난 실행을 소급
무효화하지 않는다**:

- 이미 쓴 `attempt` 아래로는 못 내린다. 정확히 쓴 만큼으로 내리는 것은 "이번이
  마지막"의 표현이라 허용된다.
- 상한은 `MAX_STEP_ATTEMPTS_CEILING`(20). 그보다 더 필요하면 예산이 아니라 그 일의
  정의가 잘못된 것이다 — 지시문 수정·재배정·분할이 답이다.
- 변경은 `step_retry_budget_changed` 로 타임라인에 남는다(`{before, after, attempt}`).

**`retry` 는 `done` 노드에도 쓴다.** 재작업을 새 step 으로 만들면(`audit` → `audit2` →
`audit3`) 한 작업의 이력(시도·결과·증거·타임라인·의존 배선)이 노드 수만큼 갈리고,
그래프는 같은 말을 하는 노드로 붐빈다. 노드를 재활용하면 `attempt` 가 이어 올라가고
`step_retried` 이벤트가 `was done` 처럼 직전 상태를 적어 "끝났던 것을 다시 돌렸다"가
타임라인에 남는다. 새 step 이 맞는 경우는 **일 자체가 다를 때**뿐이다 — 산출물이 다르고,
다른 사람이 맡고, 원래 노드의 결과를 입력으로 받는다면 그건 다음 step 이다.

회귀: `test/qa-flows/orchestration-step-retry-budget.test.mjs`.


### verdict 와 중복 실행 통제

evaluator/router node 의 step prompt 에는 그 node 에서 나가는 분기가 기대하는
verdict 목록이 실린다. 멤버는 `report_orchestration_step(verdict: "...")` 로
답하고, 그 값이 어느 edge 가 살아남는지를 결정한다.

loop 는 하나의 새로운 위험을 만든다: 같은 `step_id` 가 pass 2 로 다시 디스패치된
뒤, pass 1 의 subagent 가 뒤늦게 보고하면 status 가 terminal 이 아니라 기존
가드를 그냥 통과해 새 pass 의 결과를 덮어쓴다.

그래서 graph 모드 미션에서는 `report_orchestration_step` 의 **`visit` 이 필수**다.
graph 미션의 step prompt 는 어떤 node 든 항상 자기 `visit` 번호를 싣고 나가고,
보고에 실린 번호가 현재와 다르면 stale 로, **아예 빠져 있어도** 거부한다(409).
optional 로 두면 stale 한 pass 1 작업자가 `visit` 을 빼고 보내는 것만으로 가드를
우회할 수 있어 방어가 성립하지 않는다.

`graph_spec` 이 없는 기존 wave 미션은 그대로 optional 이다 — 재진입 자체가 없어
구분할 pass 가 없고, 기존 호출자를 깨뜨리지 않는다.

### lease fencing 과 heartbeat (ticket 4d065f82)

`visit` 은 **loop 재진입** 축만 막는다. 재시도는 `attempt` 만 올리고 `visit` 은 그대로
두므로, attempt 1 의 살아있는 subagent 가 뒤늦게 보고해 attempt 2 의 in-flight 상태를
덮어쓰는 경로는 wave·graph 미션 **양쪽 모두** 열려 있었다. 그 축을 `lease_token` 이 닫는다.

- `dispatchStep` 이 디스패치마다 새 토큰을 발급해 work order 에 싣는다. 재진입이든
  재시도든 **모든 재디스패치**에서 바뀌므로 두 축을 다 덮는다.
- step 이 토큰을 들고 있으면 보고에도 **반드시** 있어야 한다. `visit` 과 같은 이유로
  누락도 409 다 — optional 이면 stale 작업자가 빼는 것만으로 우회한다.
- 토큰이 빈 step(이 기능 배포 이전에 나간 work order)만 예외로 통과시킨다. 그렇지
  않으면 업그레이드 순간 진행 중이던 작업이 보고 자체를 못 하는 wedge 가 된다.
- 세션을 잃은 agent 는 `list_my_orchestration_steps` / `get_orchestration_step` 으로
  현재 토큰을 되찾는다. **이 두 경로가 토큰을 돌려주지 않으면 복구한 agent 가 영영
  보고할 수 없다** — 토큰을 요구하기로 한 이상 되찾을 길은 반드시 함께 있어야 한다.
- 거부는 `step_lease_rejected` 로 타임라인에 남는다. 이게 없으면 409 가 호출자에게만
  보이고 "왜 내 결과가 반영 안 됐나"를 사후에 설명할 근거가 사라진다.

heartbeat 는 `last_heartbeat_at` 을 **매 progress 호출마다** 갱신하고, 리퍼는
`last_heartbeat_at ?? started_at ?? dispatched_at` 을 기준선으로 쓴다. 예전에는
`started_at` 이 기준이었는데 그 값은 최초 progress 호출에서 한 번만 찍혀서, "heartbeat
가 inactivity timeout 을 리셋한다"는 문서상 계약이 두 번째 호출부터 거짓이었다.

### 카드가 보여주는 "지금 실제로 하는 일" (step activity)

`status` 만으로는 **일하고 있는 step** 과 **떠서 즉시 죽은 step** 이 구분되지 않는다.
2026-09-25 EmberDelve 에서 Windows 의 opencode 멤버는 디스패치마다 0초 만에 죽었는데도
화면은 100분 동안 다른 정상 step 과 똑같이 `dispatched` 였다 — 그 차이를 말해 주는 값이
페이로드에 아예 없었다. 그래서 미션 상세 응답의 step 마다 `activity` 한 줄이 실린다.

출처는 둘이고 **최신 것이 이긴다**:

- `cli` — 매니저가 step 방에 중계하는 CLI 툴 하트비트(`chat_room_messages.type='progress'`).
  에이전트가 한 번도 보고하지 않아도 찍히므로, "CLI 가 아예 못 떴는지"는 이것으로만 안다.
- `agent` — 에이전트 자신의 `report_orchestration_progress` 요약(`step_progress` /
  `step_checkpoint` 이벤트). 드물지만 사람이 읽기에 가장 정확하다.

비용 규칙:

- **진행 중(in-flight) step 만** 방을 조회한다. 동시 실행은 `max_parallel_steps` 로 묶여
  있고 `chat_room_messages` 에 `(room_id, type, created_at)` 인덱스가 있어 각 조회는 단일
  행 역방향 탐색이다. 종료된 step 의 기록은 그 step 을 **선택했을 때만**
  `GET /api/orchestration/steps/:id/session` 으로 읽는다 — 카드 목록은 30초마다 다시
  그려지므로 여기에 전사를 실으면 그 비용이 step 수에 비례해 늘어난다.
- agent 쪽 신호는 이미 로드된 이벤트 창에서 스캔해 추가 쿼리를 쓰지 않는다.
- 전 구간 best-effort 다. 이 값은 읽기 전용 장식이므로 채팅 테이블 쪽 문제가 미션 화면을
  깨뜨려서는 안 된다.

UI 가 **두 시계를 따로** 보여주는 이유: 리퍼의 기준선은 CLI 활동이 아니라 에이전트 자신의
heartbeat(`last_heartbeat_at ?? started_at ?? dispatched_at`)다. 그래서 CLI 활동이 방금
찍힌 step 도 무신호 시계는 허용치를 향해 계속 흐를 수 있고, 그 어긋남이 EmberDelve 에서
열심히 일한 step 이 100분 뒤 lease 만료로 실패한 이유였다. 카드는 활동 줄과 `quiet Nm /
Mm` 을 나란히 그려 운영자가 그 결말을 미리 볼 수 있게 한다. 침묵을 죽음으로 단정하지는
않는다 — 경고는 **디스패치 후 활동이 한 번도 없었던** 경우에만 띄운다.

### 미션 화면의 구조 (2단 + 선택이 내용을 가른다)

미션 화면은 한 페이지에 브리핑·계획·대화·타임라인을 전부 쌓아 두고 있었다. 그러면 스크롤
위치가 곧 맥락이라, 대화를 읽다가 step 상태를 보려면 화면을 잃어버린다. 지금은 2단이다:

- **왼쪽 레일** — "무엇을 볼지". 맨 위 한 줄이 미션 대화(orchestrator)이고 그 아래가
  단계(stage)로 묶인 step 목록이다. 진행 중인 행에만 활동 한 줄과 무신호 시계가 붙는다.
- **오른쪽 패널** — 고른 것의 내용. `Session` / `Plan graph` / `Brief` 세 탭이고, Session
  탭의 내용은 **선택 상태가 가른다**: step 을 고르면 그 step 의 작업 세션, 선택을 풀면
  (같은 행을 다시 누르거나 맨 위 Mission 행) 미션 대화.

그래서 탭이 네 개가 되지 않는다 — "미션 대화"와 "step 세션"은 같은 자리의 두 내용이고,
그 전환은 레일의 선택 하나로 표현된다. 위상 전체가 필요할 때만 Plan graph 탭이 넓은
그래프를 그리고(240px 열 여러 개는 레일 폭에 들어가지 않는다), 목표·완료 조건·계획 요약처럼
거의 변하지 않는 문서는 Brief 탭에 모았다.

**타임라인 섹션은 없앴다.** 실행 이벤트는 이미 미션 대화에 시간순으로 엮여 들어가고(사용자
지시 직후 무엇이 디스패치됐는지가 한 흐름에서 읽히는 것이 그 패널의 존재 이유다), step 을
선택하면 그 step 의 이벤트가 step 세션에 같은 방식으로 얹힌다. 같은 내용을 페이지 아래에 한
번 더 쌓아 두면 화면만 길어진다.

**step 세션은 읽기 전용이다.** step 방은 설계상 사람을 참여자로 넣지 않는다 — 입력창을
붙이면 존재하지 않는 능력을 약속하는 화면이 된다. 방향을 바꾸는 입구는 미션 대화 하나뿐이고,
그 이유를 패널 바닥에 한 줄로 적어 둔다. 읽기 경로는 `GET /api/orchestration/steps/:id/session`
(지시·CLI 하트비트·에이전트 보고 전사, 최신순 + `before_id` 복합 커서)이며, 채팅 API 의
참여자 게이트를 우회하지 않고 orchestration 권한으로 게이트한다.

### 검증 증거 — 스크린샷·녹화 (Evidence 탭)

"verified" 한 문장보다 결과를 **눈으로 볼 수 있는** 그림이 낫다. 미션 화면의 Evidence 탭은
모든 step 방과 미션 방에 올라온 **이미지·동영상**을 step 별로 모아 보여주고(썸네일 → 원본/
인라인 재생), step 세션은 각 메시지 아래에 첨부를 그대로 그린다.

**새 저장소를 만들지 않았다.** 담당 agent 가 자기 step 방에 파일을 올리는 경로가 이미 있다 —
`add_chat_message_attachment`(방 참여자만, 10MB, mime sniffing) → `send_chat_room_message`
(`attachment_ids`) — 그리고 사람은 미션 대화에 첨부할 수 있다. **그 두 방의 미디어가 곧
증거**다. 별도 "증거" 엔티티를 두면 agent 가 두 번 올리거나 하나를 빼먹는 경로가 생기고,
채팅에서 이미 보이는 것을 다른 이름으로 또 저장하게 된다. work order 는 `## Evidence` 절에서
이 절차와 **그 step 방의 id** 를 그대로 적어 준다("이 방"이라고만 쓰면 모델이 다른 방 id 를
집는 일이 있다). 동영상은 sniffer 가 모르는 형식이라 호출자의 mime 을 믿는다 — 10MB 한도
안에서 짧고 다운스케일한 WebM/MP4 를 올리라고 안내한다.

읽기 경로가 따로 필요한 이유는 세션 전사와 같다: 채팅의 `chat-rooms/:room/attachments/:id` 는
참여자 게이트이고 step 방에는 사람이 없다. 그래서
- `GET /api/orchestration/steps/:id/attachments/:attId` — 바이트. **첨부가 그 step 의 방에
  속하는지**를 앵커로 잡는다(다른 step 의 id 로는 404, 실제 소유 계정의 접근 경계는 step 조회가 강제).
- `GET /api/orchestration/missions/:id/evidence` — 갤러리 목록(메타만, 최신순, 상한 있음).
  `(room_id, created_at)` 인덱스를 타는 한 쿼리다. 미션 방 항목(`step_id: null`)의 바이트는
  채팅 경로로 읽는다 — 사람이 그 방의 참여자다.
- 미션 상세의 step 마다 `evidence_count`, 미션에 `mission_evidence_count` — GROUP BY 한 쿼리.
  레일 배지(📎 n)와 Evidence 탭 카운트가 여기서 나온다.

**업로드는 완결성까지 검사한다** (2026-09-26). evidence 로 올라온 스크린샷 4장 중 3장이
JPEG 종료 마커가 **아예 없는** 잘린 파일이었다 — base64 도 헤더도 진짜라서 mime sniffer 를
그대로 통과했고, 몇 시간 뒤 운영자가 "스크린샷이 다 깨져 보인다"로 발견했다. 원인은 올리는
쪽이다(아직 저장이 끝나지 않은 캡처 파일을 읽으면 정확히 이 모양이 된다). 그래도 받는 쪽에서
막는다: 깨진 증거가 기록되면 그 step 은 증거가 없는 것과 같고, agent 는 실패를 알 방법이 없어
다시 올리지도 않는다. `assertAttachmentNotTruncated()` 가 jpeg/png/gif 의 종료 마커(마지막
64바이트 안)와 webp 의 RIFF 길이를 대조해 거부하며, 거부 메시지가 원인과 조치를 말한다.
**검사는 `validateAttachmentMimetype()` 안에서 한다** — 업로드 경로(MCP 툴·REST 컨트롤러)가
둘 다 이미 그 함수를 지나므로 어느 경로도 빠뜨릴 수 없다. 동영상 컨테이너·텍스트·PDF·zip 은
꼬리 한 번으로 완결성을 판정할 수 없어 통과시킨다(확실할 때만 거부하는 것이 이 검사의 값어치다).
**이미 저장된 잘린 파일은 읽을 때 복구한다**(`repairTruncatedMediaForRead`). 그 바이트는
쓸모없지 않았다 — JPEG 은 종료 마커만 붙이면 디코더가 도착한 스캔라인까지 그린다(실측:
한 장은 98%, 나머지는 6~18% 복원). **저장된 행은 고치지 않는다**: 실제로 올라온 바이트가
기록이고, 덮어쓰면 무엇이 잘못 올라왔는지의 증거가 사라진다. 읽는 순간에만 스트림을 닫고
`truncated` 로 사실을 함께 알린다. 업로드 거부와 읽기 복구는 `mediaCompleteness()` 한 곳의
판정을 공유한다 — 갈리면 "업로드는 통과했는데 읽을 때 잘렸다고 표시" 같은 모순이 생긴다.

**가장 먼저 의심할 것은 CSP 다.** 증거가 "다 안 보인다/깨져 보인다" 면 잘린 파일보다
`Content-Security-Policy` 를 먼저 보라. 첨부는 base64 를 받아 `URL.createObjectURL` 로
그리는데, helmet 기본값 `img-src 'self' data:` 는 **blob: 을 뺀다** — 그러면 모든 첨부
이미지·동영상이 차단되고 서버 로그에는 아무 흔적도 남지 않는다(요청은 200, 위반은 브라우저
콘솔에만). 2026-09-26 에 이걸로 두 번 오진했다. 지시어는
`apps/server/src/common/security-headers.ts` 한 곳에 있고 `security-headers.test.mjs` 가
blob: 허용과 "실행 가능한 자원에는 안 준다"를 함께 고정한다.

썸네일은 `contain` 이다. 예전 `cover` 는 정사각 격자에 맞추려고 **가운데를 잘랐고**, 그래서
넓은 대조표는 아이콘 한두 개만, 잘린 스크린샷은 미디코드 영역인 회색 한가운데만 보였다 —
운영자 눈에는 빈 칸이었다(실측: 잘린 3장의 중앙 크롭이 회색 85~99%). 증거 썸네일에서
중요한 것은 격자의 균일함이 아니라 무엇이 찍혔는지다. 일부만 도착한 파일에는 "일부만"
배지를 붙인다 — 7% 만 남은 스크린샷을 온전한 증거로 읽으면 안 된다. 바이트는 왔는데
브라우저가 끝내 디코드하지 못하면 "깨진 파일"로 표시한다 — 예전에는 영원히 "…"
자리표시자여서 "AWB 가 못 보여준다"로 읽혔다.

세션 전사와 갤러리 목록은 **메타만** 싣는다. 10MB 짜리 동영상 여러 개가 base64 로 실리면
패널을 여는 것만으로 수십 MB 를 내려받는다. 썸네일이 화면에 놓일 때 바이트를 받아 Blob URL 로
바꾸고 언마운트 때 revoke 한다(채팅 MessageList 와 같은 규칙). 채팅 MessageList 도 이제
동영상을 인라인 플레이어로 그린다 — 미션 대화에 사람이 올린 녹화가 대개 그것이다.

> 매니저 쪽 짝: 하트비트는 spawn 당 30줄에서 끊겼는데, 그러면 90분짜리 step 의 카드가 초반
> 30줄에 얼어붙어 이 기능의 의미가 사라진다. action room(orchestration step / QA / Action
> run)에서는 cap 을 끊는 대신 간격을 늘린다(cap 이후 30초에 한 줄) — `shouldEmitProgressHeartbeat`.
> 사람이 대화하는 일반 채팅방은 도배 방지가 우선이라 기존 hard cap 을 유지한다.

### lease 만료 reconciliation — 유예 · 재연결 · 자동 재개

리퍼는 만료를 보자마자 step 을 죽이지 않는다. `reconcileStaleLease()` 하나가 두 단계로 처리한다:

1. **최초 관측** — `lease_stale_since` 를 찍고, 작업자의 online 상태를 조회해 trace 에 남기고,
   그 attempt 의 방에 재연결 요청을 포스트한다. 살아 있는 작업자가 heartbeat 하나만 보내도
   lease 가 되살아난다(`reportProgress` 가 `lease_stale_since` 를 지우고 `step_lease_recovered` 를 남긴다).
2. **유예 경과** — 그래도 답이 없으면 **새 attempt 로 자동 재디스패치**한다. `dispatchStep` 그대로라
   새 lease token 과 새 방을 받고, 이전 attempt 의 지각 결과는 fencing 이 이미 거부한다(= idempotent).
   `retry_policy='manual'` 이거나 재시도 예산이 없으면 재실행하지 않고 종결한다.

유예 길이는 `ORCHESTRATION_LEASE_GRACE_MS`(기본 5분). 이 경로는 **부팅 스윕과 주기 스윕이 같은
메서드**를 부르므로, 재시작 복구와 정상 운용 중 장애 감지가 구조적으로 하나의 경로다.

세 재시작 축(server / agent-manager / 작업자 세션)이 여기로 수렴한다 — orchestration 이 관측하는
것은 어느 축이든 "in-flight step 의 생존 신호가 끊긴다" 하나이기 때문이다. agent-manager 는
orchestration 상태를 들고 있지 않으므로 그 축의 효과도 "그 호스트의 작업자들이 동시에 조용해진다"로
나타날 뿐이다.

> **재시작 테스트 강도** (리뷰 라운드2 반영, 티켓 4d065f82): 서버 축은
> `qa-flows/orchestration-restart-recovery.test.mjs` 에서 **실제로** 앱을 종료(`app.close()` →
> onModuleDestroy 강제 flush)하고 같은 DB 파일 위에 새 NestFactory·새 DataSource 로 다시 부팅한 뒤,
> 새 프로세스의 `OnModuleInit` 부팅 스윕이 **테스트가 리퍼를 부르지 않아도** 만료된 lease 를 관측하는지
> 확인한다. orchestrator 세션 재시작(새 세션이 같은 미션 room 의 thread context 와 실행 상태를 되찾는지)도
> 같은 파일에 있다. `qa-flows/orchestration-recovery.test.mjs` 의 축1 은 같은 프로세스에서 판정 로직만
> 태우는 시뮬레이션이므로 그쪽을 재시작 근거로 인용하지 말 것.
>
> **테스트 강도에 대한 용어 구분** (reporter 확인, 티켓 4d065f82): agent-manager 축의 회귀 테스트는
> 실제 agent-manager 프로세스를 종료·재기동하는 통합 테스트가 **아니라**, 그 재시작이 orchestration
> 계층에 남기는 장애 상태를 재현하는 **시나리오 테스트**다. reporter 는 별도의 agent-manager 전용
> 복구 상태기계를 만드는 대신 이 관측값을 서버의 단일 `reconcileStaleLease()` 경로로 수렴시키는
> 설계를 수용했으나, 그 차이는 문서와 테스트 설명에 계속 명시적으로 남긴다.

### 재개 가능한 체크포인트

`report_orchestration_progress(checkpoint:)` 로 저장하는 구조화 상태다. timeline 의 progress 메시지와는
다른 축이다 — 그쪽은 사람이 읽는 서술이라 재시작한 작업자가 어디서부터 이어갈지 프로그램적으로
복원할 수 없다. 마지막 값만 step 에 보관하고(각 저장 시점은 `step_checkpoint` 이벤트로 append-only),
자동 재디스패치 때 **work order 에 그대로 실려 나간다**. 세션을 잃은 작업자는
`get_orchestration_step` / `list_my_orchestration_steps` 로 lease token 과 함께 되찾는다.

### 상류 복구와 하류 차단 해제

`propagateBlocking()` 은 원래 한 방향이었다 — pending → blocked 로만 가고 돌아오는 길이 없어서,
실패한 상류를 retry 로 되살려도 그때 딸려 막힌 하류가 영원히 blocked 로 남았다(`blocked` 는 두
판정기 모두에서 terminal 이라 다시 dispatchable 이 될 수도 없다). `unblockAutoBlockedDependents()` 가
그 역방향을 만든다.

**작업자가 스스로 보고한 blocked 는 절대 건드리지 않는다** — `auto_blocked` 플래그로 구분한다.
그건 "내가 할 수 없다"는 판정이라 상류 복구와 무관하다.

해제 여부는 직접 재계산하지 않고, 후보를 pending 으로 가정한 사본을 **같은 progress 판정기**에 다시
태워 묻는다. 그래야 wave 와 graph(조건 분기·join policy 포함)가 각자의 규칙으로 답하고 이 메서드가
세 번째 판정 분기가 되지 않는다.

### 복구 불가 작업 (needs_recovery)

`retry_policy: 'manual'` 로 선언된 step 은 lease 만료 시 `failed`(오케스트레이터가 정상
실패 처리로 다시 띄울 수 있는 상태)가 아니라 `needs_recovery` 로 가고 `recovery_reason`
에 사유가 남는다. 배포·결제·외부 게시처럼 "한 번 더 실행"이 그 자체로 피해인 작업용이다.

비멱등 여부는 step 의 instructions 안에만 있는 의미론이라 상태 머신이 사후에 알아낼 수
없다 — 그래서 계획 시점에 오케스트레이터가 선언하고, 선언이 없으면(`auto`, 기본값) 기존
동작 그대로다. 탈출구는 명시적 `update_orchestration_step(action:'retry')` 또는 재배정뿐이다.

**step 상태를 추가할 때는 판정기가 둘이라는 점을 반드시 볼 것.** wave 는
`computePlanProgress`, graph 는 `computeGraphProgress` 가 각자 판정하는데, 둘 다 예전에는
상태 목록을 **리터럴로 복제**해 갖고 있었다. 목록에 빠진 상태는 "pending / ready" 분기로 흘러
**dispatchable 로 집계**되므로, 자동 재실행을 금지하려고 만든 `needs_recovery` 가 오히려 즉시
재디스패치를 부르는 정반대 동작이 됐다 — wave 에서 한 번 겪고, 사본을 놓쳐 graph 에서 또 겪었다.
지금은 graph 쪽 `isTerminal`/분류가 `TERMINAL_STEP_STATUSES` 단일 출처를 참조한다.

새 상태를 추가하면 `TERMINAL_STEP_STATUSES` · `DEPENDENCY_POISONING_STATUSES` ·
`computePlanProgress` 의 terminal 분기 · 클라이언트 `STEP_STATUS_STYLES` 를 함께 확인하라
(마지막 것을 빠뜨리면 `stepStyle` fallback 이 걸려 가장 급한 상태가 muted "Waiting" 으로 조용히
오표시된다).

### wave adapter 와 하위 호환

`graphFromWavePlan()` 이 `depends_on` 을 forward edge 로 **전치**한다:

```
depends_on: { c: ['a','b'] }  ≡  edges: [a→c, b→c] (sequence) + node c 의 join='all'
```

조건도 loop 도 만들지 않으므로 `computeGraphProgress` 의 판정은
`computePlanProgress` 와 정확히 일치한다 — `orchestration-graph-spec.test.mjs`
가 324개 상태 조합으로 이 동치성을 직접 단언한다. 그래서 `graph_enabled` 를 켠
미션이 **최초** 계획을 `graph` 없이 제출하면 서버가 자동으로 승격하고, 실행 순서는
그대로다. 이미 그래프가 확정된 뒤의 재제출은 승격이 아니라 보존이다 —
"replan 과 그래프" 절 참고.

graph 모드가 **꺼진** 미션에 `graph` 를 보내면 조용히 무시하지 않고 **거부한다**
— 조용한 무시는 오케스트레이터가 분기/loop 가 실제로 걸린 줄 알고 계획을 세우게 만든다.

### 판정 분기는 한 곳에만

`computeMissionProgress(graph_spec, steps)` 가 graph/wave 분기를 담당하는 유일한
지점이다. `pump()` · `propagateBlocking()` · `decideWake()` · orchestrator 뷰가
서로 다른 판정을 보면 "디스패치는 됐는데 곧바로 blocked 로 뒤집히는" 모순이나
"오케스트레이터에게는 대기 중으로 보이는데 엔진은 죽은 것으로 아는" 상태가 생긴다.

### 실행 중 그래프 수정 (patch, ticket 2fc8f99a)

`submit_orchestration_plan` 의 `graph` 는 그래프를 **통째로** 교체한다. 실행 중인
미션에서 edge 하나를 고치려고 전체를 다시 쓰는 것은 위험하다 — 빠뜨린 node/edge 가
조용히 사라지고, `max_plan_versions` 예산까지 함께 탄다.

`patch_orchestration_graph` 는 **그래프만** 부분 수정한다. plan(step 집합)은 건드리지
않으므로 `plan_version` 을 소모하지 않고, 대신 `graph_revision` 이 1씩 오른다.

| 연산 | 의미 |
| --- | --- |
| `set_nodes` | **이미 존재하는** node 의 `kind` / `join` / `max_visits` 변경 |
| `add_edges` | edge 추가 (`submit` 과 동일한 규칙) |
| `remove_edges` | edge 제거. `kind` 를 생략하면 두 node 사이의 **모든** edge |
| `max_total_visits` | 미션 단위 실행 예산 변경 |

node 추가/삭제는 patch 에 **없다**. node 는 step 과 1:1 이므로 node 를 늘리려면 step 이
먼저 있어야 하고, 그건 `submit_orchestration_plan` 의 일이다.

**안전 규칙 — 이미 일어난 실행 이력을 소급해서 무효화할 수 없다**

1. node 의 `max_visits` 를 **이미 소진한 `visit` 아래로** 낮출 수 없다. 낮추면 "상한을
   넘긴 채 이미 실행된 node" 라는, 엔진이 표현할 수 없는 상태가 된다. 정확히 현재
   `visit` 으로 낮추는 것은 허용 — "이번 pass 가 마지막" 이라는 뜻이고, 폭주하는 loop 를
   세우는 정상적인 수단이다.
2. `max_total_visits` 를 **이미 소진한 `total_visits` 아래로** 낮출 수 없다(같은 이유).
   정확히 소진량으로 낮추면 추가 디스패치만 멈춘다.
3. **`loop_back` 제거는 진행 중이어도 항상 허용된다.** `loop_back` 은 의존성으로 세지
   않으므로(`computeGraphProgress` 가 건너뛴다) 제거해도 어떤 node 도 막지 않는다. 이미
   끝난 재진입은 그대로 남고 앞으로의 재진입만 사라진다 — 폭주 loop 의 탈출구다.
4. 이미 종료했거나 실행 중인 node 로 **들어가는** edge 추가는 허용하되, 그 edge 가 이번
   pass 에 효력이 없다는 사실을 응답의 `changes[].inert_reason` 으로 돌려준다(loop 로
   재진입하면 그때부터 적용된다). 조용히 받아들이면 걸지도 않은 게이트를 걸었다고
   착각하게 된다.

구조 불변식(순환·loop 규칙·고아 node·router/evaluator 규칙·예산 하한)은 patch 를 적용한
결과 **전체**를 `validateGraphSpec` 에 다시 통과시켜 재검증한다 — patch 전용 검증 경로를
따로 두지 않는다. 두 경로가 갈라지는 순간 "제출로는 거부되는데 patch 로는 통과하는"
그래프가 생긴다.

**patch 는 step 의 상태를 바꾸지 않는다.** 죽은 분기 때문에 이미 `blocked` 로 확정된
step 은 edge 를 고쳐도 스스로 되살아나지 않는다 — `update_orchestration_step
action:"retry"` 로 명시적으로 되살려야 한다. 상태 되돌리기를 patch 에 섞으면 "그래프를
고쳤더니 이미 실패 처리된 작업이 조용히 다시 뛰더라" 가 된다.

한 미션이 받을 수 있는 patch 총 횟수는 `MAX_GRAPH_PATCHES`(50)로 제한된다. 그래프가
`submit_orchestration_plan` 으로 **새로 확정되면**(`graph`/`graph_template`/`reset_graph`)
`graph_revision` 은 0 으로 되돌아간다 — 새 기준선이 이전 그래프의 patch 횟수를 물려받을
이유가 없다. 반대로 그래프를 **보존한** 재제출은 그 patch 들이 그대로 살아 있으므로
카운터도 이어간다.

> `GraphSpec.version` 은 **스키마** 버전이라 `validateGraphSpec` 이 상수와 엄격히
> 비교한다(`unsupported graph version N`). 그래서 수정 횟수를 거기에 실을 수 없고,
> `graph_revision` 을 별도 컬럼으로 둔다.

### replan 과 그래프 (ticket 301018c5)

`submit_orchestration_plan` 의 **step 병합은 additive** 다: 이번 입력에서 빠진
step_key 는 지워지지 않고 그대로 남는다. 그래프도 **같은 원칙을 따른다.**

| 재제출에 담긴 것 | 그래프 | `graph_revision` |
|---|---|---|
| `graph` | 보낸 그래프로 **교체** | 0 으로 리셋 |
| `graph_template` | 펼친 그래프로 **교체** | 0 으로 리셋 |
| `reset_graph: true` | `depends_on` 에서 **재유도**(평면 DAG) | 0 으로 리셋 |
| 셋 다 없음 (그래프 미확정) | `depends_on` 에서 유도 (wave adapter) | 0 |
| 셋 다 없음 (그래프 확정됨) | **보존** + 새 step 만 고립 node 로 편입 | 이어감 |

마지막 줄이 이 티켓이 고친 지점이다. 그전에는 `graph` 없는 재제출이 확정된 그래프를
`graphFromWavePlan` 으로 통째 재생성했다. `graphFromWavePlan` 은 `sequence` edge 만
만들므로 `conditional` 분기와 `loop_back` 이 **오류도 경고도 없이** 전부 사라졌고,
`patch_orchestration_graph` 로 그동안 쌓은 수정까지 함께 되돌아갔다. step 하나 추가하는
평범한 replan 이 실행 규칙을 조용히 날리는 셈이었다.

보존은 `carryGraphThroughReplan()` 이 한다. 별도 검증 경로를 만들지 않고 **기존 spec 을
입력 형태로 되돌려 `validateGraphSpec` 에 다시 통과시킨다** — patch 가 쓰는 것과 같은
방식이다. 새 step 을 고립 node 로 채우는 것은 검증기가 원래 하던 일이라(그래프에서 빠진
step 은 `entry` 이자 `terminal` 인 node 로 채워진다) 편입에 별도 코드가 필요 없다.

안전한 근거는 **plan 에서 step 이 사라지지 않는다**는 것이다. 재제출은 누락 키를
보존하고, `update_orchestration_step` 의 `cancel` 은 행을 지우지 않고 status 만 바꾸며,
`listSteps` 는 상태로 거르지 않는다. 그래서 확정된 그래프의 node 집합은 언제나 현재
step 집합의 부분집합이고, 보존이 고아 node 를 만들 수 없다. (step 을 실제로 **삭제**하는
경로가 생긴다면 사라진 key 를 참조하는 node/edge 를 걷어내는 처리가 함께 필요하다 —
지금은 `carryGraphThroughReplan` 이 그 경우를 조용히 넘기지 않고 거부한다.)

`max_total_visits` 는 **구조상 불가피할 때만** 새 node 수까지 최소로 올린다. loop 가
없는 그래프는 예산이 node 수로 자동 유도되는데(`maxTotalVisits = byKey.size`), 그
상태에서 step 이 하나만 늘어도 "예산이 node 수보다 작다" 로 재제출 자체가 거부되기
때문이다. 여유가 있으면 손대지 않는다 — 예산은 loop 폭주를 막는 안전 상한이므로 편의로
들어올리지 않는다.

**그래프를 정말 버리고 싶을 때**는 `reset_graph: true` 로 명시한다. `graph` ·
`graph_template` 과는 상호배타이고(어느 쪽이 이길지가 임의 규칙이 되므로 거부),
graph 모드가 꺼진 미션에서는 다른 그래프 입력과 마찬가지로 거부된다.

어느 재제출이 그래프를 갈았는지는 `plan_submitted` 이벤트의 `data.graph.carried` ·
`carried_nodes` · `graph_revision` 으로 추적한다.

> 분기 하나를 열거나 loop 상한만 고치려는 것이라면 재제출이 아니라
> `patch_orchestration_graph` 를 써라 — plan 버전을 태우지 않고, 실행 이력과의 정합성을
> 함께 검사한다.

### 그래프 템플릿 (ticket 2fc8f99a)

검토 루프 하나를 손으로 쓰려면 `loop_back` edge + 종료 조건 `when` + 대상 node 의
`max_visits >= 2` + 미션 단위 `max_total_visits` 를 **전부** 맞춰야 validation 을
통과한다. 그 조합이 곧 "검토 루프" 라는 하나의 형태다. 템플릿은 그 형태를 한 번만
정확히 적어두고 재사용한다.

`submit_orchestration_plan` 에 `graph` 대신 `graph_template: { name, params }` 를 준다
(둘을 함께 주면 거부된다 — 어느 쪽이 이기는지가 임의 규칙이 되기 때문).

| 템플릿 | 형태 | 주요 파라미터 |
| --- | --- | --- |
| `linear` | 순서대로 이어지는 사슬 | `steps[]` (2개 이상, 순서가 곧 실행 순서) |
| `review_loop` | 작업 → 검토 → (수정 필요 시) 작업 으로 되돌아가는 상한 있는 루프 | `work`, `review`, `max_passes`, `on_pass?`, `pass_verdict?`, `revise_verdict?` |
| `fan_out_aggregate` | 여러 갈래 병렬 실행 후 하나로 합류 | `branches[]` (2개 이상), `aggregate`, `source?` |

카탈로그는 `list_orchestration_graph_templates` 로 읽는다(용도·파라미터·예시 포함).

템플릿은 **저작 편의일 뿐 새로운 실행 개념이 아니다**: 펼친 결과도 손으로 쓴 그래프와
똑같이 `validateGraphSpec` 을 통과해야 하고, 실행 규칙도 완전히 동일하다. 템플릿은
이미 존재하는 `step_key` 만 엮으며 step 을 만들어내지 않는다 — 템플릿이 언급하지 않은
step 은 기존대로 고립 node 로 채워진다.

---

### 사용자 확인 노드 (Human Confirm, ticket 5dbe4aa2)

미션 도중 **사람에게 중간 결과물을 보여주고 명시적 판정을 받아** 다음 경로를 정한다.

```
build ──→ gate(confirm) ─(pass)────→ ship
   ▲            │
   └────────────┘  (fail, loop_back)
```

`kind: "confirm"` 은 **graph 모드 전용**이다. 새 분기 기계를 만들지 않고 기존
`evaluator` + `verdict` edge 를 그대로 쓴다 — 사람이 evaluator 자리에 앉는 것과 같다.
verdict 어휘는 `pass` / `fail` 고정.

**작성 규칙** (`validateGraphSpec` 이 실행 전에 강제):

- 나가는 edge 중 `when.verdict` 에 `pass` 를 포함한 것과 `fail` 을 포함한 것이 **각각
  최소 하나** 있어야 한다(`loop_back` 도 fail 경로로 인정된다 — 재작업 루프가 표준
  형태다). 한쪽만 라우팅하면 사용자가 그 답을 골랐을 때 나가는 edge 가 전부 dead 라
  미션이 조용히 선다 — 사람에게 물어놓고 답을 버리는 셈이다.
- 두 답이 **실행상 실제로 갈라져야** 한다. 다음 둘은 거부된다:
  - 한 edge 가 `{ verdict: ["pass","fail"] }` 로 둘을 함께 싣는 것 — 어느 답을 골라도
    같은 edge 를 타므로 분기가 존재하지 않는다. (`evaluator` 는 다르다: 거기서
    `["approve","ship-it"]` 은 동의어 묶음이라 정상이다. confirm 은 답이 정확히 둘뿐이고
    그 둘이 사람의 선택 그 자체라서 규칙이 다르다.)
  - pass 가 여는 node 와 fail 이 여는 node 가 겹치는 것 — 그 node 는 사람이 무엇을
    답하든 실행되므로 그 하류에 한해 확인이 아무 효과도 내지 않는데, 사용자는 그 사실을
    화면에서 알 방법이 없다. "어느 쪽이든 하는 일"은 분기 지점이 아니라 하류에서
    `join="any"` 로 표현한다.
  이 둘이 없으면 검증은 통과하는데 게이트가 분기가 아니라 단순 "확인 버튼"이 되어
  요구사항 5가 조용히 깨진다.
- assignee 가 **필요 없다**. 사람이 답하는 node 이므로 담당 에이전트가 없는 것이 정상이다.
- 미션의 `confirm_policy` 가 `none` 이면 노드의 존재 자체가 거부된다.

**실행**

| 단계 | 무슨 일이 일어나는가 |
| --- | --- |
| 열림 | step 이 `awaiting_user` 로 전이. 만족된 상류 edge 의 `artifacts`(스크린샷·동영상·URL·경로)를 **복사**해 판정 근거로 붙이고 `confirm_requested` 이벤트를 남긴다. subagent 는 뜨지 않지만 `total_visits` 를 1 소모한다 — 예산은 node 실행 횟수이지 스폰 횟수가 아니다 |
| 대기 | subagent 를 띄우지 않는다. **병렬 슬롯을 쓰지 않으므로** 다른 분기는 계속 진행된다. 타임아웃도 없다 |
| 판정 | `POST /api/orchestration/steps/:stepId/confirm` (사용자 세션 전용, body `{ account_id, verdict, visit, feedback? }`). verdict 를 `verdict` 컬럼에 실어 기존 edge 판정 기계를 그대로 태우고, `confirm_decided` 이벤트를 남긴 뒤 `reportStep` 과 **같은** 전이/차단/디스패치/wake 경로로 이어간다 |

`awaiting_user` 는 `IN_FLIGHT_STEP_STATUSES` 에도 `TERMINAL_STEP_STATUSES` 에도 **없다**.
in-flight 로 두면 병렬 슬롯을 먹고 `reapStuckSteps` 가 사람을 기다리는 노드를
타임아웃으로 죽이며, terminal 로 두면 판정 전에 하류 edge 가 열린다. 대신
`decideWake` 의 정지 판정과 리퍼의 `reapStalledRunning` 이 이 상태를 **명시적으로**
센다 — 그러지 않으면 게이트가 열릴 때마다 오케스트레이터가 "stalled" 로 깨어나고,
창이 지나면 리퍼가 답을 기다리던 미션을 `failed` 로 확정한다.

상태가 DB 컬럼에 있으므로 **서버 재시작을 견딘다**(durable pause). 재기동 후의 pump 는
위 명시 분기 때문에 게이트를 다시 열지 않는다.

**멱등성과 감사** — 중복 클릭·새로고침·재접속은 전부 같은 경로로 들어온다. 판정이 이미
있고 `(visit, verdict)` 가 같으면 재개하지 않고 기존 판정을 `already_decided: true` 로
돌려준다. 그 외의 불일치(다른 verdict, loop 재진입으로 stale 해진 `visit`)는 전부 409 다 —
조용히 덮어쓰면 사용자가 A 를 눌렀는데 B 로 진행되고 사후 재구성조차 되지 않는다.
`confirm_requested` / `confirm_decided` 두 이벤트가 감사 기록이다.

`visit` 은 **필수**이며 1 이상의 정수여야 한다(누락·`null`·`0`·소수·비수치는 400). optional
로 두면 loop 재진입으로 화면이 낡은 클라이언트가 값을 그냥 빼는 것만으로 위 stale 대조를
통째로 건너뛰고 새 pass 를 이전 pass 의 판단으로 확정한다 — 있으나 마나인 방어가 된다.
`reportStep` 이 graph 미션의 모든 보고에 `visit` 을 요구하는 것과 정확히 같은 이유다.
클라이언트 타입이 required 인 것은 서버 계약이 아니므로 검증은 서비스에 둔다(컨트롤러에
중복으로 두면 두 곳이 어긋난다).

**fail 피드백의 전달** — 사용자가 쓴 사유는 재실행되는 step 의 work order 에
`## User confirmation` 절로 실려 나간다. `depends_on` 으로는 도달할 수 없다는 점이
핵심이다: 표준 형태에서 `build` 의 `depends_on` 에는 `gate` 가 없다(있으면 순환이라
거부된다). 그래서 그래프에서 `loop_back` 을 포함해 "이 step 을 재실행시킬 수 있는
confirm 노드" 를 따라가 수집한다. 같은 이유로 loop 재진입 리셋은 `verdict` 만 지우고
`confirm_decision` 은 **보존**한다 — 지우면 피드백이 전달되기 직전에 사라진다. 다음
pass 의 답이 막히지 않는 것은 멱등 검사가 `prior.visit === step.visit` 일 때만 발동하고,
게이트가 실제로 다시 열릴 때 그 자리에서 초기화되기 때문이다.

**MCP 툴은 없다.** 에이전트가 사람 대신 confirm 에 답할 수 있으면 기능 자체가
무의미해지므로 판정 입구는 REST 하나뿐이다. 오케스트레이터가 게이트를 벗어나려면
`update_orchestration_step` 의 `skip` 을 쓸 수 있으나, verdict 가 없어 pass/fail edge 가
모두 dead 이므로 하류는 `blocked` 가 되고 오케스트레이터가 깨어난다(의도된 동작).

### 게이트 대기 알림 (ticket a78cb566)

게이트는 타임아웃 없이 멈추므로, **아무도 통보받지 않으면 미션은 며칠이고 선다.** 미션
목록·상세 헤더의 `n needs your decision` 배지는 이미 화면을 연 사람에게만 도달한다.
confirm 은 "가만히 두면 언젠가 진행된다" 가 성립하지 않는 유일한 상태라, 대기 사실을
화면 밖으로 밀어내는 것이 기능의 일부다.

| 언제 | 무엇이 나가는가 |
| --- | --- |
| 게이트가 열릴 때 | `(step, visit)` 당 **1회**. 제목에 미션명, 본문에 step 제목 + 질문(`instructions`), 링크는 판정 화면(`/missions/<id>`) |
| N시간 무응답 | 같은 pass 에 **1회** 리마인더(`ORCHESTRATION_CONFIRM_REMINDER_MS`, 기본 24시간, `0` = 끔) |
| 판정 이후 | 없음 — `awaiting_user` 가 아니면 리마인더 대상이 아니다 |

**경로는 기존 UserChannel 팬아웃을 그대로 쓴다**(`UserChannelDispatcherService`) — 새 알림
채널을 만들지 않는다. discord 바인딩의 `target` 은 DM 뿐 아니라 채널 id 도 될 수 있어
"푸시" 와 "Discord 채널" 이 같은 한 경로로 커버된다. 플래그는 `notify_mention` 이다:
`notify_ticket` 은 UI 라벨이 "Ticket activity" 이고 Mission 은 의도적으로 Ticket 이 아니며,
기본값이 `0` 이라 그 키를 쓰면 기능이 기본 침묵으로 출시되어 이 절이 고치려는 실패가
그대로 남는다. 게이트는 시스템이 **당신을 콕 집어** 답을 요구하는 자리라 미션 쪽 @-mention 에
해당한다.

**수신자** — 미션 소유자(`created_by_type='user'` 인 미션의 `created_by`)가 1순위다. 에이전트가
`create_orchestration_mission` 으로 만든 미션은 사람 소유자가 없으므로 소유 계정의
owner/member 로 넓힌다. 넓혀도 실제 소음은 작다 — 채널 바인딩이 없는 사용자는 팬아웃이
그 자리에서 no-op 이다. AWB 공개 주소를 아직 모르면(`publicBaseUrl()`) 링크 없이 나간다(무엇이 왜 멈췄는지는
여전히 전달된다).

**중복 방지는 DB 가 판정하는 선점(claim)이다.** 승패를 애플리케이션이 아니라 **단일
UPDATE 의 `WHERE` 절**이 정한다 — 이긴 호출만 보내고, 진 호출은 아무것도 하지 않는다.

```
UPDATE orchestration_steps SET confirm_notified_visit = :visit, confirm_notified_at = now()
 WHERE id = :id AND visit = :visit AND status = 'awaiting_user'
   AND (confirm_notified_visit IS NULL OR confirm_notified_visit <> :visit)
```

읽고-판단하고-쓰기로는 안 된다. `missionLocks` 는 **프로세스 메모리**라 한 서버 안에서만
유효하고, 운영(PostgreSQL)에서 서버가 둘이면 두 pump 가 같은 pass 를 동시에 열어 둘 다
"아직 안 보냈다"를 읽고 둘 다 보낸다 — 사람에게 같은 질문이 두 번 울린다.

세부 규칙 셋:

- **발송 전에 선점한다.** 발송 성공을 기다렸다 쓰면 그 사이가 통째로 창이다. 먼저 커밋하면
  최악이 "발송 실패했는데 선점만 남는다"인데, 그건 리마인더 스윕이 뒤에서 주워 간다 —
  중복 발송보다 언제나 낫다.
- **실패하면 진다(fail-closed).** `affected` 가 없거나 UPDATE 가 던지면 졌다고 본다. 낡은
  스냅샷으로 이겼다고 추측하면 두 경쟁자가 모두 승자가 되어 단일 승자 보장이 깨진다
  (`ActionsService.completeRun` 이 같은 이유로 같은 선택을 한다).
- **판정 후 침묵도 같은 한 방이 보장한다.** `status = 'awaiting_user'` 가 선점 조건이라,
  그 사이 사람이 답했으면 선점 자체가 실패한다(요구사항 4).

키가 pass 번호(`visit`)라서 같은 pass 는 pump 가 몇 번을 돌든(서버가 재기동하든) 한 번이고,
loop 재진입으로 pass 가 올라가면 값이 달라져 새 알림이 나간다. 리마인더는 별도 컬럼
(`confirm_reminded_visit`)이라 최초 알림과 서로를 막지 않는다.

**JSON 한 덩어리가 아니라 스칼라 컬럼 셋인 이유**가 여기 있다 — JSON blob 은 `WHERE` 에서
이식성 있게 비교할 수도, 색인해 후보를 고를 수도 없다.

**발송은 미션 락 밖에서 배경으로 돈다.** 알림 provider 는 요청 타임아웃이 없는 raw
`fetch` 라, 응답하지 않는 엔드포인트를 `openConfirmGate` 안에서 기다리면 그 미션의 락
체인이 통째로 멈춰 **사용자가 판정을 제출하는 것조차 막힌다** — 알림을 못 보내는 것보다
나쁜 결과다. 그래서 발송은 `scheduleGateNotice()` 로 던져두고(개별 발송에는 15초 상한),
공개 메서드는 `recordEvent` 와 같이 **절대 던지지 않는다**. 발송 결과는 `confirm_notified`
이벤트로 남는다(실패도 `sent: 0` 으로 남는다).

**리마인더는 알림이지 상태 전이가 아니다.** 리퍼의 `remindAwaitingConfirm` 스윕은 미션·step
상태를 한 글자도 바꾸지 않고 선점 마커(`confirm_reminded_visit`)만 쓴다. `reapStalledRunning`
의 `isAwaitingUser` 가드 — 리퍼는 confirm 대기 미션을 죽이지 않는다 — 는 그대로다.

**후보는 SQL 이 직접 고른다 — 기아가 없어야 하기 때문이다.** 미션을 무순서로 잘라 온 뒤
애플리케이션에서 게이트를 거르면, 실행 중 미션이 창 크기를 넘는 순간 그 밖의 게이트는 아무리
오래 기다려도 **한 번도 검사되지 않는다**. 그래서 미션이 아니라 **만료된 게이트 자체**를
후보로 세고, 세 조건(`step.status='awaiting_user'` + `mission.status='running'` + 이 pass 를
아직 아무도 선점하지 않음 + 대기 시간이 창 초과)을 전부 SQL 안에서 판정한다.

`CONFIRM_REMINDERS_PER_SWEEP`(25)은 **선택 기준이 아니라 처리량 상한**이다. 후보를 오래
기다린 순(`COALESCE(confirm_notified_at, dispatched_at)` 오름차순)으로 가져가고 내보낸 것은
선점 마커가 찍혀 후보 집합에서 영구히 빠지므로, 이번 창에 못 든 후보는 다음 스윕에서 더
오래된 축이 되어 앞으로 당겨진다 — **모든 후보가 결국 검사된다**. `COALESCE` 로 한 식에
묶는 것은 NULL 정렬 순서가 백엔드마다 다르기 때문이기도 하다(SQLite 는 ASC 에서 NULL 이
먼저, PostgreSQL 은 나중). 인덱스는 `idx_orch_steps_confirm_gate`.

### 사용자 확인 강도 (confirm_policy, ticket 5dbe4aa2)

미션 단위 옵션. **기본값 `auto`.**

| 값 | 의미 |
| --- | --- |
| `none` | confirm 노드 금지 — 그래프 제출 자체가 거부된다 |
| `auto` | 위험·불확실·시각 검증이 필요한 지점만 오케스트레이터가 판단해 배치 |
| `key_steps` | 주요 산출물 확정 직전, 외부로 나가는 작업 직전 |
| `every_step` | 결과물이 생기는 단계마다 |

기본값을 `auto` 로 둬도 **기존 미션의 동작은 한 글자도 바뀌지 않는다**: confirm 노드는
graph 모드에서만 만들 수 있고 `graph_enabled` 기본값이 `false` 이므로, 기존 미션은
정책값과 무관하게 게이트를 가질 수 없다. `none` 을 기본으로 두면 하위호환에 아무 이득
없이 새 기능만 기본 off 가 된다.

서버가 **강제하는 것은 `none` 뿐이다.** 나머지는 미션 브리핑에 지시로 실려 나간다 —
"몇 개면 `key_steps` 를 만족하는가" 를 서버가 셀 방법이 없어 정량 강제는 정상 계획까지
막는 브리틀한 게이트가 된다. 대신 `key_steps`/`every_step` 인데 확정 그래프에 게이트가
0개면 거부 대신 timeline `note` 를 남겨 운영자가 미반영을 볼 수 있게 한다.

정책은 **brief-lock 대상**이다(`graph_enabled` 와 같은 급) — 미션이 시작된 뒤 바꾸면
오케스트레이터가 들은 계약과 어긋난다. 읽을 때는 항상 `normalizeConfirmPolicy()` 를
거친다: DDL 마이그레이션 없이 엔티티 default 로 추가된 컬럼이라 기존 행이 `''`/NULL 로
남을 수 있고, 그 값이 그대로 흐르면 어느 분기에도 걸리지 않아 기능이 영구 no-op 이 된다.

### 미션 대화의 사용자 chat 옵션 (user_chat_mode, ticket 9cfd8161)

미션 단위 옵션. **기본값 `open`.**

| 값 | 의미 |
| --- | --- |
| `open` | 소유 계정에 접근할 수 있는 운영자면 참여자로 등록되지 않았어도 바로 발화 |
| `participants_only` | 참여자 명단에 있는 사람만 발화 |
| `off` | 사람은 아무도 발화 불가 — 읽기 전용(관전) |

**세 값 모두 읽기는 막지 않는다.** 관전 경로(`?observer=true`)는 참여자가 아니어도 읽을 수
있고 이 옵션을 보지 않는다 — 이 옵션이 닫는 것은 발화뿐이다.

**이 컬럼이 단일 기준이고 방의 `open_join` 은 그것의 파생 캐시다.** 발화 게이트도 자유 참여
완화도 방 플래그가 아니라 미션 값을 직접 읽는다(`resolveMissionChatPolicy`). 판정까지
캐시에 걸면 둘이 어긋난 순간(백필 이전 행, 수동 수정, 부분 실패) 사용자가 보는 옵션과 실제
동작이 갈린다. 방 플래그를 맞춰 두기는 한다 — 관전 없이 읽기를 허용하는 경로와 첫 발화 시
auto-join 이 그 플래그를 보기 때문이고, 방 생성·옵션 변경·백필 세 경로가 모두
`openJoinForUserChatMode()` 한 줄을 지난다.

기본값을 `open` 으로 둔 이유는 하위호환이다: 이 옵션 이전에도 새로 시작된 미션 방은 이미
`open_join: true` 로 만들어지고 있었다(ticket 995a9519). 기본을 좁히면 옵션을 추가했다는
이유만으로 이미 동작하던 방들의 계약이 바뀐다.

**brief-lock 대상이 아니다** — `confirm_policy`/`graph_enabled` 와 다른 점이다. 저 둘은
오케스트레이터가 브리핑에서 들은 실행 규칙이라 시작 뒤 바꾸면 계약과 어긋나지만, 이 옵션은
사람이 이 방에서 말할 수 있는지만 정할 뿐 오케스트레이터가 들은 내용을 바꾸지 않는다.
오히려 요구 자체가 실행 중 변경이므로 running 미션에서도 편집된다(종료 미션은
`updateMission` 이 409 — 그때는 모드와 무관하게 읽기 전용이라 바꿔도 의미가 없다).

읽을 때는 항상 `normalizeUserChatMode()` 를 거친다 — `confirm_policy` 와 같은 이유로 DDL
마이그레이션 없이 추가된 컬럼이라 기존 행이 `''`/NULL 로 남을 수 있고, 그 값이 그대로
흐르면 어느 분기에도 걸리지 않아 기존 미션의 대화가 영영 닫힌다.

**옵션 저장은 원자적이다** — `updateMission` 이 미션 행과 파생 캐시(방 `open_join`)를 한
트랜잭션으로 쓴다. 둘을 나눠 쓰면 두 번째가 실패했을 때 호출자는 실패 응답을 받는데 옵션만
바뀐 채 남아, 옵션과 방 플래그가 갈린 상태가 영속된다(리뷰 지적). SSE 는 커밋 뒤에 낸다.

**백필** — `1760000000084-BackfillMissionRoomUserChat` 이 기존 미션 방의 `open_join` 을 이
옵션에 맞추고, 미션 생성자(`created_by_type='user'`)를 참여자로 등록한다. 순회 대상이
`mission.room_id` 뿐이라 step 방에는 구조적으로 닿지 않는다. 재실행 안전 — 값이 같은 방은
쓰지 않고, 참여자는 (room, user) 행 **존재 여부**로 판정한다(활성 여부로 보면 의도적으로
나간 사람을 매 실행마다 되돌린다). 같은 순회에서 미션 chat 상태 전수 조사 결과를 한 줄
로그로 남긴다 — 계정 전체 미션을 열어 주는 표면이 에이전트 쪽에 없어 조사를 여기에
얹었다.

조사는 요구된 세 축을 **변경 전 값으로** 찍는다: 방 `open_join` 분포, 활성 **사람** 참여자
유무(의사 user `system` 은 사람으로 세지 않는다), 미션 상태. 생성자 행은 활성/탈퇴/없음으로
쪼개 센다 — 뭉뚱그리면 "이미 참여 중"과 "스스로 나감"이 한 수에 섞인다.
백필 대상 수는 `open_join_misaligned`(방향별 `to_on`/`to_off`)와 `owner(absent=…)` 다.
`before_open_join` 의 off 수는 **대상 수가 아니다** — 현재 상태의 분포일 뿐이고, 정렬 대상은
"현재값이 그 미션의 모드가 요구하는 값과 다른 방"이다. `participants_only`/`off` 미션의 방은
`open_join=false` 가 이미 정답이라 off 에 세어져도 고칠 것이 없다. 모드 분포와 on/off 분포는
각각 주변분포라 교차표가 아니어서 둘을 조합해도 불일치 수를 복원할 수 없고, 그래서 불일치를
쓰기 전에 직접 센다(리뷰 지적). `mode_column_unset` 은
**대상 수가 아니다** — `synchronize` 가 컬럼을 default 로 추가하며 기존 행까지 채우므로 보통
0 이다(그 값을 레거시 미션 수로 읽으려던 초안이 틀렸다, 리뷰 지적).

정책 검사는 `validateGraphSpec` 안에 있고, `applyGraphPatch` 와
`carryGraphThroughReplan` 이 결과 전체를 그 함수에 다시 통과시킨다 — 그래서 patch 로
node kind 를 `confirm` 으로 바꾸거나 replan 으로 그래프를 이어받아도 정책을 우회할 수 없다.

### 실행 승인 — 멤버의 도구 사용을 누가 허락하는가

slot 의 `runtime_config.permission_mode` 가 `approve` 인 runtime 은 권한이 필요한 도구(셸 명령,
파일 수정 …)를 쓰기 전에 묻는다. 예전에는 미션 방에서 이 등급을 띄우지 않았다 — 헤드리스 CLI 가
물을 곳이 없어 "사람이 승인한다" 가 조용히 "묻지 않고 거부" 로 바뀌기 때문이다(`docs/agent-manager.md`
→ Permission tier). 미션 방·step 방에는 이제 답할 사람이 있다:

| 누가 묻나 | 오케스트레이터 slot | 누가 답하나 |
| --- | --- | --- |
| 멤버 | `trusted` | **오케스트레이터** — 미션 방에 `Approval request` 메시지로 깨워지고 `decide_orchestration_approval` 로 답한다 |
| 멤버 | `trusted` 아님 | **사용자** — 미션 화면 · 알림 |
| 오케스트레이터 자신 | 무관 | **사용자** — 자기 요청을 스스로 승인하는 길은 없다 |

신뢰된 오케스트레이터만 대신 답하는 이유: 그 slot 은 이미 묻지 않고 계정 위에서 실행하므로, 멤버의 도구
호출을 허락해도 자기가 갖지 않은 권한을 내주는 일이 아니다. 신뢰되지 않은 오케스트레이터에게 맡기면
승인 권한이 슬쩍 위로 번진다. 서버는 결정할 때 그 등급을 **다시 읽는다**(MCP 툴은 403).

오케스트레이터의 답 — `allow`(이번만) · `allow_session`(CLI 가 제안한 규칙을 그 세션에서만 기억) ·
`deny`(사유가 멤버에게 간다) · `escalate`(사용자에게 넘김). 되돌릴 수 없는 일, 미션 범위 밖, 비밀·운영
환경에 닿는 일, 확신이 없는 일은 넘기라고 브리핑한다. 오케스트레이터가
`ORCHESTRATION_APPROVAL_ESCALATE_MS`(기본 10분) 안에 답하지 않거나 깨울 수 없으면 요청은 저절로 사용자에게
간다 — 멤버가 오케스트레이터 때문에 영원히 멈추지 않게. 사용자는 오케스트레이터 차례인 요청에도 먼저 답할
수 있다(먼저 정한 쪽이 이긴다 — 모든 전이가 `status = 'pending'` 조건의 단일 UPDATE 다).

**사용자에게 묻는 것은 세션의 승인 대기와 같게 다룬다**: 미션 화면 맨 위 승인 패널(확인 게이트처럼 접지
않는다), 사이드바 미션 행의 점이 `Needs your approval`(세션의 `awaiting_permission` 과 같은 attention
tone — 기다리는 동안 미션은 `running` 이라 상태만 보면 "돌고 있음" 이다), step 목록의 표시, UserChannel
알림(`notify_mention`, 요청당 1회 — `user_notified_at` 선점), 그리고 `approval_notified` 타임라인 행이
음성 알림(`mission_needs_approval`, 보고 있어도 울린다)으로 이어진다. 개수는 `counts.awaitingApproval`
이고 목록 · 상세 · `orchestration_update` 가 같은 값을 싣는다. 오케스트레이터가 판단 중인 요청은 세지 않는다.

**경로** — 서버가 미션 방·step 방의 `chat_room_message` 에만 `approval_route: 'orchestration'` 을 싣는다
(server·agent-manager 공동 contract). 그 방의 세션이 `approve` 등급이면 매니저가

- claude(stream-json 세션): `--permission-prompt-tool stdio` 로 띄워 CLI 의 `control_request`
  (`can_use_tool`)를 받고, `control_response` 로 답한다(Claude Agent SDK 의 `canUseTool` 과 같은 프로토콜).
  `AskUserQuestion` 처럼 터미널 앞 사람이 필요한 도구와 모르는 제어 요청은 그 자리에서 거절한다 — 답하지
  않으면 CLI 가 영원히 멈춘다.
- Hermes(ACP): `session/request_permission` 을 같은 길로 올리고 답에 맞는 option 을 고른다.

요청은 `POST /api/agent/orchestration/approvals` 로 올리고(CLI 의 request id 로 멱등),
`GET …/:id/wait` 를 long-poll(최대 25초)한다. 런타임 키는 자기 자신만, 매니저 키는 자기 Host 의 runtime 만
대신할 수 있다. 답을 얻지 못하면 **거부**다 — 승인으로 추측하지 않는다.

**기다리는 동안 죽이지 않는다** — 답을 기다리는 CLI 는 일부러 멈춰 있다. 매니저의 idle · maxTurns ·
unhealthy 리퍼는 미결 승인이 있는 세션을 건너뛰고, 서버는 long-poll 을 그 step 의 하트비트로 센다
(`last_heartbeat_at`, lease 유예 해제). 정지 리퍼(`reapStalledPlanning`/`reapStalledRunning`)도 미결 승인이
있는 미션을 정지로 보지 않는다. 반대로 기다리는 쪽이 사라진 요청(3분간 poll 없음), 끝났거나 새 attempt 로
밀려난 step 의 요청, 끝난 미션의 요청은 `cancelled` 로 거둔다 — 사용자가 아무도 기다리지 않는 요청을
승인하게 두지 않는다.

**지원하지 않는 CLI** — 어느 CLI 가 미션에서 `approve` 로 돌 수 있는지는 CLI 카탈로그의
`mission_approvals` 한 곳이 말한다(server `cli-catalog.ts` · client `cli/catalog.ts`, 지금은 claude ·
deepseek · hermes). codex·opencode·pi·antigravity 는 실행 중 권한 요청을 밖으로 낼 프로토콜이 없어 매니저가
`approve` 실행을 거부하므로, 팀 slot 저장 · 미션 시작/다시 열기 · step 디스패치가 그 조합을 사유와 함께 막는다
(`missionApprovalProblem`) — 예전에는 slot 이 저장된 뒤 step 이 lease 만료까지 소식 없이 멈췄다. 그 slot 은
`trusted` 또는 `strict` 로 정할 것. 카탈로그 값과 매니저 사실(`native_approvals` 또는 stdio 권한 요청을 지원하는
persistent 세션)의 일치는 agent-manager 의 `cli-catalog-contract` 테스트가 강제한다.

**옛 매니저** — CLI 가 되더라도 그 호스트에서 **지금 도는** 매니저가 이 중계를 모르는 빌드(1.6.331 이하)면
같은 식으로 멈춘다. 매니저는 하트비트 `manager_capabilities` 에 `mission_approvals` 를 싣고, 미션 시작·다시
열기와 step 디스패치가 approve slot 의 호스트에 그 플래그가 없으면 "그 호스트의 agent-manager 를
업데이트하라" 는 사유로 막는다(`approvalHostProblem`). 연결된 매니저가 없으면(오프라인) 판단 근거가 없으므로
막지 않는다.

기록은 `orchestration_approvals`(엔티티 `OrchestrationApproval`)와 타임라인 이벤트
`approval_requested` / `approval_escalated` / `approval_notified` / `approval_decided` / `approval_cancelled`
다. 구현: `orchestration-approval.ts`(규칙) · `orchestration-approval.service.ts` ·
`orchestration-approval-agent.controller.ts` · 매니저 `orchestration-approval-bridge.ts`.

---

## 디스패치가 채팅룸을 재사용하는 이유

QA 런·Action 런과 **동일한 파이프라인**을 쓴다: `ChatRoom` 생성 → 참여자 등록 →
`RoomMessagingService.sendMessage(..., sender_type:'user', sender_id:'system')` →
`chat_room_message` SSE → agent-manager 가 subagent 스폰.

결과적으로 **오케스트레이션 자체는 agent-manager 에 새 SSE contract 를 만들지
않았다** — 기존 `chat_room_message` / `run_provision` 필드를 QA/Action 이 이미
쓰는 그대로 재사용한다. 예외는 step 재실행이 보내는 `agent_manager_command`
`stop_chat_session` 하나다(아래 "step 재실행"). 구체적으로:

- 룸은 `chat_rooms.orchestration_mission_id` / `orchestration_step_id` 로 표시되고,
  일반 채팅 목록(`listRooms` / `listAllAccountRooms`)에서 제외된다 — Action 룸과 같은 처리.
  이 제외는 **사람이 참여자가 된 뒤에도 유지된다**: 미션 하나가 step 룸을 수십 개 열기
  때문에, 접근 경로는 사이드바가 아니라 미션 상세 화면이어야 한다.
- 같은 필드가 기존 `is_action_room` SSE 마커를 켠다. 오케스트레이션 룸은 대화가
  아니라 작업 실행이므로, subagent 는 "티켓을 만들어 미루지 말고 직접 하라" 지시를
  받아야 한다. 새 payload 필드를 만드는 대신 기존 플래그를 재사용해 contract 를 고정했다.
- Retry 는 **매 시도마다 새 룸**을 판다. 실패한 시도의 대화가 히스토리로 재생되면
  subagent 가 자기 막다른 길을 그대로 반복한다. 새 룸만으로는 이전 시도의 CLI 가 멈추지
  않으므로, 다시 보내기 전에 그 룸의 세션을 끝낸다(아래 "step 재실행").

> **사람 참여자 (ticket f6a0de0e):** 룸 참여자는 원래 orchestrator agent 와 의사 user
> `system` 둘뿐이었다. `sendMessage` 는 active participant 가 아니면 403 이므로, 사람은
> 대화 UI 가 붙어 있어도 항상 관전으로 떨어졌다. 이제 **mission 룸에 한해** 미션
> 생성자(`created_by_type='user'`)가 시작 시 함께 등록되고, 그 외의 사람은
> `POST /orchestration/missions/:id/join-conversation`(멱등, `MANAGE_ACTIONS`)으로 들어온다
> — 이 라우트 하나가 자동 등록이 없던 시절의 **과거 미션 백필**과 생성자가 아닌 운영자의
> **초대**를 겸한다. 참여는 `chat_room_participants` 행이라 재시작·복구 뒤에도 유지된다.
>
> **참여 대상은 진행 중인 미션뿐이다.** 종료(`completed`/`failed`/`cancelled`)된 미션의
> join 은 서버가 409 로 거부하고 화면도 참여 버튼을 숨긴다 — 참여에 성공해도 말을 걸
> orchestrator 세션이 없어 아무 일도 일어나지 않으므로, 한쪽만 막으면 REST 를 직접 부르는
> 경로로 규칙이 샌다. 종료된 미션의 기록은 observer 경로로 그대로 읽을 수 있다. 즉 "과거
> 미션도 백필 후 대화 가능"은 **이전에 만들어졌지만 아직 진행 중인** 미션을 뜻한다.
>
> 그 "규칙이 새는 경로"가 실제로 열려 있었다(ticket 9cfd8161): join 과 화면은 막았지만
> **발화 자체**는 종료 여부를 보지 않아, 이미 참여자인 사람이 REST 로 끝난 미션에 새 지시를
> 넣을 수 있었다. 이제 `requireMissionRoomSpeaker` 가 종료 미션의 사람 발화를 403 으로
> 거부한다 — join·화면·발화 세 표면이 같은 규칙을 말한다. 읽기는 변함없이 열려 있다.
>
> **권한은 join 순간이 아니라 매 발화에 걸린다.** participant 행은 한 번 생기면 남으므로,
> join 시점 검사만으로는 강등되거나 권한이 회수된 계정이 계속 orchestrator 를 깨울 수
> 있었다(리뷰 지적). `RoomMembershipService.requireMissionRoomSpeaker` 가 orchestration
> 룸으로 가는 모든 사람 발화에 대해 `users` 행에서 `MANAGE_ACTIONS` 를 다시 읽는다 —
> 세션 스냅샷이 아니라 DB 를 보므로 회수가 즉시 반영된다. 게이트를 컨트롤러가 아니라
> 서비스에 둔 것은 REST·MCP·agent-api 어느 진입점이든 같은 판정을 받게 하기 위해서다.
> agent 발화와 의사 user `system` 은 통과시킨다: 전자는 런너가 lease/orchestrator id 로
> 신원을 따로 검사하고, 후자를 막으면 엔진 자신의 브리핑·wake 가 죽어 미션이 통째로 멈춘다.
>
> ticket 9cfd8161 이후 이 게이트는 권한 앞에 **미션 단위 규칙 둘**을 먼저 본다 — 미션이
> 종료됐는가, 그리고 `user_chat_mode` 가 `off` 인가(위의 「미션 대화의 사용자 chat 옵션」
> 절). 셋은 서로 다른 사유이므로 서로 다른 메시지를 던지고, 대화 패널이 그 순서 그대로
> 사유를 표시한다. 순서를 미션 규칙 →
> 개인 권한으로 둔 이유는 앞의 둘이 관리자에게도 똑같이 걸리는 방 전체의 상태라서
> "당신에게 권한이 없다"보다 사용자가 할 수 있는 행동을 정확히 알려주기 때문이다.
>
> **이 게이트 전체가 참여자 검사보다 먼저 돈다.** 세 사유는 전부 "참여자가 되어도 풀리지
> 않는" 것이라, 뒤에 두면 비참여자에게는 도달하지 못하고 "참여자가 아님"이 대신 나간다 —
> 사용자는 참여 버튼을 눌러 성공한 뒤 같은 자리에서 다시 막히고, 화면이 선언한 순서와
> 서버가 내는 사유가 갈린다. 초안이 실제로 그 상태였다(리뷰 지적). 참여로 **풀리는** 사유
> (참여자 아님)를 마지막에 두는 것이 이 순서의 규칙이다. auto-join 보다 앞이라는 기존
> 제약(티켓 995a9519)도 그대로 만족한다 — auto-join 은 더 뒤, 메시지 저장 트랜잭션 안이다.
>
> **step 룸에는 사람을 넣지 않는다.** attempt 마다 룸이 새로 열려 수가 불어나고, 그 룸의
> 보고는 `lease_token` 을 쥔 assignee 만 할 수 있어 사람이 끼어들어도 step 상태를 바꿀 수
> 없다. 사람의 지시는 mission 룸에서 orchestrator 에게 가고 step 을 통제하는 것은
> orchestrator 다 — 창구를 하나로 모아야 "누가 이 step 에 지시했나"가 추적된다. step 룸
> 열람은 기존 observer 경로(`?observer=true`)로 그대로 열려 있다.
>
> 사용자 발화가 orchestrator 를 깨우는 경로는 엔진 자신의 wake 와 **같다** — 둘 다
> `sender_type:'user'` 로 룸에 글을 쓰고, 같은 `chat_room_message` 이벤트가 같은
> `agent_member_ids` 로 나간다. 다른 것은 `sender_id` 가 `system` 이냐 실제 사용자
> UUID 냐뿐이라, agent-manager 디스패치 계약은 손대지 않았다.

> **Agent 작업공간 (ticket 2dc3c62f):** `isolated` 미션의 step 디스패치는 QA/Action 런과
> 동일한 `run_provision` 힌트(`kind:'orchestration'`)를 실어 보낸다 — agent-manager 가
> subagent 스폰 전에 `<project 폴더>/.awb/orch/<mission-leaf>/<step_key>` 를
> 프로비저닝(clone/fetch+ff-pull 또는 폴더만 생성)하고 그 경로를 cwd 로 고정한다.
> `OrchestrationMission.workspace_folder`(루트, 기본값 `<mission id 8자>`) / 그 step 의
> project(위 "미션 프로젝트") / `checkout_mode` 로 제어한다. `shared` 미션은 보내지 않는다.
> `RunProvisionKind` 화이트리스트와 idle-sweep(`.awb/act`/`.awb/chat`와 동일한 정책)에 `'orchestration'` 이
> 추가됐다. Mission 은 `method`(수행 방식), 구조화된 `completion_criteria`
> 체크리스트(전원 met 이어야 `complete_orchestration_mission(status:"completed")`
> 통과 — `acceptance_criteria` prose 는 그대로 유지), `post_actions`(완료 후
> 조건부 Action 디스패치, on-ticket-done-action 과 동일하게 fire-and-forget)도
> 함께 갖는다. 진짜 `git worktree`(전용 브랜치)는 이번에도 범위 밖이다 — step
> 은 QA/Action 과 같은 clone 기반 "run" 이지, 자기 브랜치를 갖는 dev-loop 가
> 아니다.

---

## 실행 인증과 다시 열기

미션 시작은 `runtime_roster` 의 모든 runtime(오케스트레이터 + 멤버 × project)을 호스트에
준비시키고, 각 명령의 성공 ack를 받은 뒤 브리핑을 보낸다(최대 30초). 로스터는 준비 **전에**
저장된다 — 매니저가 준비 중에 받아 가는 credential 을 서버가 이 로스터로 찾기 때문이다. 호스트
오프라인, 크리덴셜 적용 실패, ack 시간 초과는 시작 요청의 오류로 반환되며 미션은 로스터 없이
draft에 남는다. Runtime identity의 MCP 키는 `runtime-keys/provision`에서 발급하고, 명시된 CLI
credential을 읽거나 적용하지 못하면 다른 로그인으로 대체하지 않는다.

사람이 종료된 미션을 다시 열면 멤버와 오케스트레이터를 **지금의 팀**으로 다시 계산해(종료 뒤
슬롯의 credential·모델을 고치고 다시 여는 것이 이 경로의 쓰임새다) 각 runtime 에 `restart_agent`를
보내 기존 chat/ticket/subagent 프로세스를 종료하고 크리덴셜을 다시 읽는다. 오케스트레이터의 대화는
미션 방에 있으므로 프로세스만 바뀐다: identity 가 같으면 방 참여자 행의 실행 spec 만 새 설정으로
바꾸고, credential·Host·CLI 가 바뀌어 identity 가 달라졌으면 새 identity 가 방에 들어오고 이전 것은
나간다(그 방의 이전 세션은 `stop_chat_session` 으로 끝낸다). 새 프로세스는 방의 기록과
`get_orchestration_mission` 으로 이어 간다 — 같은 identity 를 재시작했을 때와 같다. 재시작 성공을
확인한 뒤에만 미션을 running으로 바꾸고 오케스트레이터를 깨운다. 실패하면 이전 로스터와 기존 종료
상태·결과를 유지한다. 동일 identity를 공유하는 runtime 은 한 번만 재시작한다. 오케스트레이터가
MCP로 직접 다시 여는 경우에는 호출 중인 자기 프로세스를 보존하고(그 설정도 그대로) 멤버만
재시작한다. 다시 연 뒤 step 을 `retry` 하면 그 step 은 아래 "step 재실행"대로 돈다. project 를 모르는 옛 미션(이 기능 이전)은 그 미션이 쓰던 실행 스냅샷(오케스트레이터 +
step)만 다시 준비한다. 일시정지 후 Resume는 진행 중인 step을 유지하는 기존 동작이다.

### step 재실행 — 새 세션, 지금의 설정

이미 한 번 나간 step 이 다시 나갈 때(오케스트레이터의 `retry`·`reassign`, lease 만료 뒤 자동
재디스패치, loop 재진입) 디스패치 전에 세 가지를 한다(`prepareRerun`). 매 attempt 가 새 룸이라
CLI 대화는 원래도 새것이었지만, 그것만으로는 이전 시도가 남긴 것이 그대로 쓰였다:

1. **설정을 다시 읽는다.** 그 step 의 slot 을 지금의 팀에서 다시 읽어 미션 로스터의 그 slot 과
   step 배정(`assignee_agent_id`·`assignee_spec`)을 바꾼다(`replaceRosterSlot`) — 실행 중에 slot 의
   모델·credential·runtime 설정을 고쳤으면 다시 도는 step 이 그것을 쓴다. 로스터는 Host 준비보다
   **먼저** 저장된다(credential 경로가 로스터로 identity 를 찾는다). slot 이 팀에서 빠졌으면 마지막
   설정으로 돌고(오케스트레이터가 재배정할 수 있다), slot 의 Host 에 그 step 의 project 폴더가 없으면
   무엇을 고칠지와 함께 디스패치가 실패한다.
2. **이전 시도의 세션을 끝낸다.** 이전 Host 에 `stop_chat_session { agent_id, room_id, run_ids }`
   를 보내고 ack 를 기다린다(최대 15초). 매니저는 그 방에서 그 identity 가 돌리던 chat 세션 ·
   one-shot · Hermes run 만 끝낸다 — identity 는 (cli, 폴더, credential)이라 오케스트레이터 · 다른
   step · 같은 폴더의 티켓이 같은 identity 일 수 있으므로 `restart_agent` 를 쓰지 않는다. 끝난
   세션은 옛 방에 실패 안내를 남기지 않는다(`stopReason: 'superseded'`).
3. **runtime 을 다시 준비한다.** `spawn_agent`(`refresh` — heartbeat 가 준비됐다고 해도 건너뛰지
   않는다)로 credential 을 서버에서 다시 받아 적용하고 cli-home 을 다시 쓴 뒤 ack 를 기다린다
   (최대 30초). 같은 credential id 로 비밀만 다시 넣은 경우도 여기서 반영된다.

Host 가 준비를 **거절**하면(선택한 credential 을 못 불러옴) 아무것도 보내지 않고 그 사유로 디스패치가
실패한다 — attempt 는 쓰지 않는다. Host 가 오프라인이거나 ack 가 늦으면 막지 않는다: 티켓 디스패치와
같은 규칙으로, 매니저는 context 가 없는 runtime 을 work order 를 받을 때 스스로 준비하고, 내려간
Host 의 CLI 프로세스는 이미 없다. `stop_chat_session` 을 모르는 옛 매니저(오류 ack)도 막지 않는다.
무엇을 했는지는 타임라인의 `step_rerun_prepared` 가 남긴다(바뀐 설정, 이전 세션 종료 여부, 준비 결과).

`isolated` step 의 `run_provision.run_id` 는 `<step id>:<attempt>` 다. Hermes(ACP)는 run id 로 세션을
찾으므로, step id 하나를 쓰던 동안에는 재시도가 실패한 시도의 ACP 세션을 되살렸다. Hermes 프로세스
자체는 identity 마다 하나라 다른 run 이 쓰고 있을 수 있어 재시작하지 않는다.

회귀: `apps/server/test/orchestration-step-rerun-runtime.test.mjs`,
`apps/agent-manager/test/stop-chat-session.test.mjs`.

## 안전장치

계획 기반 자율 실행의 실패 모드는 대부분 **조용하다** — 아무 에러 없이 미션이
멈춰 있는다. 그래서 방어는 전부 "멈춤을 소리나게 만드는" 쪽에 있다.

| 장치 | 위치 | 막는 것 |
| --- | --- | --- |
| DAG 검증 (Kahn) | `validatePlan()` | 사이클·자기참조·미존재 의존 → 영원히 디스패치 불가한 계획 |
| 차단 전파 | `propagateBlocking()` | 상위 실패 후 하위가 `pending` 으로 영원히 대기 |
| Mission 단위 뮤텍스 | `withMissionLock()` | 동시 report 가 병렬 슬롯을 중복 소비 / 같은 step 이중 디스패치 |
| Step 타임아웃 | `OrchestrationReaperService` | 보고 없이 죽은 subagent (기본 90분, progress 가 시계 리셋) |
| Planning 타임아웃 | 동상 | 계획을 끝내 제출하지 않는 오케스트레이터 → 2회 재브리핑 후 failed |
| Running-stall 타임아웃 | 동상 | 전 step 종료 후 `complete_orchestration_mission` 을 안 부르는 오케스트레이터 → 2회 재브리핑 후 failed |
| 예산 상한 | `max_steps` / `max_plan_versions` / `max_attempts` | 계획 폭주·재계획 루프·무한 재시도 |
| 병렬 상한 | `max_parallel_steps` + 멤버별 `max_concurrent` | 한 번에 20개 subagent 스폰 |
| 그래프 검증 | `validateGraphSpec()` | 종료 조건·반복 상한·global budget 없는 loop, loop_back 아닌 순환, 도달 불가 node, 분기 없는 router |
| 반복 상한 | node 별 `max_visits` | evaluator→revision loop 가 영영 도는 것 (상한 도달 시 하류 blocked + 오케스트레이터 깨움) |
| 실행 예산 | `max_total_visits` vs `total_visits` | 재시도·재진입을 합친 총 subagent 스폰 횟수 폭주 |
| stale pass 거부 | `report_orchestration_step(visit:)` — graph 미션에서는 **필수** | 재진입으로 무효가 된 이전 pass 의 지각 보고가 새 pass 결과를 덮어쓰는 것 (누락도 409로 거부 — optional 이면 빼는 것만으로 우회된다) |
| stale attempt 거부 (lease fencing) | `lease_token` — 모든 보고에서 step 이 토큰을 들고 있으면 **필수** | 재시도로 밀려난 이전 attempt 의 지각 보고 (`visit` 은 재시도로 안 바뀌어 이 축을 못 막는다) |
| lease 유예 + 자동 재개 | `reconcileStaleLease()` (리퍼가 부르는 단일 진입점) | 세션이 죽은 step 이 orchestrator 의 수동 개입 전까지 멈춰 있는 것 |
| 하류 자동차단 해제 | `unblockAutoBlockedDependents()` | 상류를 복구해도 그때 자동 차단된 하류가 blocked 로 남아 미션이 영영 완료되지 않는 것 |
| heartbeat lease | `last_heartbeat_at` + 리퍼 기준선 | 살아있는 장기 작업이 timeout 으로 죽는 것 / 죽은 세션이 시계를 계속 되돌리는 것 |
| 비멱등 작업 자동 재실행 | `retry_policy='manual'` → `needs_recovery` | 배포·결제·게시처럼 "한 번 더"가 그 자체로 피해인 작업의 자동 재시도 |

### 권한

- REST(사람): `PERMISSIONS.MANAGE_ACTIONS` — Actions / QA / Security 와 같은
  "자동화 저작" 권한군. confirm 판정(`POST /steps/:stepId/confirm`)도 이 게이트를
  그대로 상속한다 — 아무도 가지지 않은 새 권한을 신설하면 기능이 기본 잠김으로 나간다.
- MCP(Agent): **스코프가 아니라 신원**으로 검사한다. 변경 툴은 호출 Agent 가
  `mission.orchestrator_agent_id` 인지, 또는 `step.assignee_agent_id` 인지를
  런너에서 확인한다. full-scope API 키를 가진 Agent 도 남의 step 을 보고할 수 없다.
  (그래서 `tool-authz-gate.ts` 의 `KNOWN_EXISTING_TOOLS` 에 등재만 하고 tier 는 두지 않았다.)
  이후 추가된 3종(아래 "미션 생성 주체" 참고)은 같은 논리를 `TOOL_AUTHZ_TABLE` 에
  `'caller'` 로 명시 등록해 표현한다 — `KNOWN_EXISTING_TOOLS` 는 게이트 작성 시점의
  동결 스냅샷이라 신규 도구의 자리가 아니다.

### 미션 생성 주체 (ticket b7127aae)

**"Team = 사람이 부여한 권한 grant, Mission = 그 권한의 행사"** 로 경계를 나눈다.

| 대상 | 생성 경로 | 비고 |
| --- | --- | --- |
| **Team**(로스터·오케스트레이터 지정) | **영구히 사람 전용** — UI/REST만 | 로스터는 "이 Agent 가 누구에게 일을 시켜도 되는가"라는 권한 범위 그 자체라, Agent 가 자기 지휘 범위를 스스로 넓히는 것은 어떤 가드로도 정당화하지 않는다. `create_orchestration_team` MCP 툴은 존재하지 않고, 앞으로도 추가하지 않는다. slot의 inline RuntimeSpec도 이 경계를 지킨다 — 로스터 쓰기는 장비에서 실행할 위치·credential·권한을 선언하는 행위다. |
| **Mission** | 사람(UI, `start:true` 로 즉시 브리핑) **또는** 그 Team 의 오케스트레이터 Agent 자신(`create_orchestration_mission` MCP 툴) | 사람이 이미 Team 을 만들며 권한을 승인해 둔 상태이므로, 오케스트레이터의 Mission 자기-생성은 새 자율성 표면이 아니라 **이미 승인된 권한의 반복 행사**다. |

`create_orchestration_mission` 입력은 `team_id` / `title` / `objective` / `context?` /
`acceptance_criteria?` / `projects?` / `folder_scope?` / `max_steps?` / `max_parallel_steps?` /
`step_timeout_minutes?` / `start?` 등이다. **`orchestrator_agent_id` · `members[]` · `team_name`
입력은 없다** — 오케스트레이터는 팀에서 파생되고(호출자 자신만 가능), 로스터는 여전히 사람의
것이다. 시작까지 하려면 `projects` 가 필요하다(없으면 생성은 되고 `start_error` 로 이유가 온다).
`list_orchestration_teams` / `list_orchestration_missions` 로 자기 소속 team_id·기존
미션을 먼저 조회한다.

에이전트 생성 경로는 사람(REST) 경로보다 좁은 가드 4종을 추가로 통과해야 한다 —
미션에는 티켓 단위 예산 가드가 걸리지 않으므로, 대신 다음이 팬아웃 상한 역할을 한다:

| 가드 | 내용 |
| --- | --- |
| 소유권 | 호출자가 그 팀의 오케스트레이터여야 함 — 호출자 identity 가 팀 오케스트레이터 slot 을 그 Host 의 어떤 project 폴더에 놓았을 때의 identity 와 같아야 한다(`orchestration-slot-identities.ts`). 생성된 draft 에는 호출자 identity 가 오케스트레이터로 찍혀 직접 닫을 수 있고, 시작하면 미션 project 폴더의 오케스트레이터 identity 로 바뀐다 |
| 비활성 팀 | `team.enabled === 0` 이면 거부 |
| 팀당 열린 미션 상한 | `OrchestrationTeam.max_open_missions`(기본 1) 초과 시 생성 대신 **409** — `existing_mission_id` / `existing_mission_status` / `open_step_count` 를 실어 반환한다. `status:"running"` 이면서 `open_step_count:0` 이면(전 step 종료 후 오케스트레이터가 `complete_orchestration_mission` 을 안 부른 상태) 409 메시지가 그 사실과 탈출 경로를 그대로 알려준다 — 이 상태는 `OrchestrationReaperService` 의 running-stall 분기가 최대 `ORCHESTRATION_RUNNING_STALL_TIMEOUT_MS`(기본 20분) 후 재브리핑, 2회 무응답 후 `failed` 로 자동 승격해 슬롯을 회수하므로 수동 개입은 그전에 쓸 수 있는 지름길일 뿐이다. |
| 재귀 차단 | 호출자가 어떤 미션에서든 `dispatched`/`running` step 을 보유 중이면 생성 거부(`listOpenStepsForAgent` 재사용) — orchestrator 가 자기 팀의 member 이기까지 한 것은 정상 패턴이라 막지 않는다(브리핑 재발행은 `startMission` 이 1회만 발행 + `updateMission` 이 `status≠draft` 이면 409 로 거부해 이미 구조적으로 불가능). |
| 낮은 기본값 | `max_steps` 기본/상한 20 (사람 경로 60/`MAX_STEPS_CEILING=200`), `max_parallel_steps` 기본/상한 `min(team.max_parallel_steps, 4)` — 명시 인자로도 이 상한을 못 넘는다. |

### 사람이 step 을 직접 못 만지는 이유

UI 에는 step 배정/완료 버튼이 없다. 계획은 오케스트레이터의 것이고, UI 가 계획을
직접 고치면 오케스트레이터가 가진 미션 모델과 DB 가 어긋나는데 이를 되맞출 채널이
없다. 사람의 개입 경로는 **Start / Pause / Resume / Cancel / Nudge** 다 — Nudge 는
미션 룸에 메모를 남기고 오케스트레이터를 깨우므로, 지시가 계획 소유자를 거쳐 반영된다.

**유일한 예외는 confirm 노드의 판정**이다(ticket 5dbe4aa2). 모순이 아닌 이유: 게이트를
세울지 말지는 여전히 오케스트레이터의 결정이고(정책은 그 결정의 상한일 뿐), 사람이
바꾸는 것은 계획이 아니라 **자기 자신에게 요청된 판정값**이다. 그 값도 그래프가 미리
선언한 `pass`/`fail` edge 로만 흐르므로 사람이 실행 경로를 즉흥적으로 만들어내지 못한다.

---

## MCP 툴

**오케스트레이터**

| 툴 | 용도 |
| --- | --- |
| `get_orchestration_mission` | 현재 계획·결과·타임라인·즉시 디스패치 가능 목록 + `projects` 와 `roster`(slot 마다 맡을 수 있는 project 와 그 Host 폴더 — 브리핑을 잃었을 때의 복구 경로) |
| `submit_orchestration_plan` | 계획 제출/수정 (**병합**: 기존 키는 미시작 시에만 갱신, 누락 키는 보존) · step 은 `assignee`(slot id) + `project` 로 배정한다(위 "step 배정은 slot + project 로") · graph 모드에서는 선택적 `graph`(node/edge/예산) 또는 `graph_template`(이름 있는 형태)을 함께 받는다. 셋 다 없으면 **확정된 그래프를 보존**하고 새 step 만 고립 node 로 편입한다 — 버리려면 `reset_graph: true` |
| `patch_orchestration_graph` | 실행 중인 그래프를 **부분** 수정 — 분기 열기/닫기, 의존 재배선, 반복 상한 조정, 폭주 loop 정지. plan 을 건드리지 않아 `plan_version` 을 소모하지 않는다 |
| `update_orchestration_step` | `retry` / `reassign` / `amend` / `skip` / `cancel` / `set_retry_budget` — `max_attempts` 를 함께 보내면 예산이 바닥난 노드도 **같은 노드로** 다시 돈다 · 재배정은 `assignee`(+ 생략하면 step 의 지금 project 를 유지하는 `project`) |
| `add_orchestration_note` | 타임라인에 판단 근거 기록 |
| `decide_orchestration_approval` | 멤버의 실행 승인 요청에 답한다 — `allow` / `allow_session` / `deny` / `escalate`. 오케스트레이터 slot 이 `trusted` 일 때만(위 "실행 승인") |
| `complete_orchestration_mission` | `completed` / `failed` — **미션을 끝내는 유일한 경로** |

**멤버**

| 툴 | 용도 |
| --- | --- |
| `get_orchestration_step` | 작업지시 + 의존 step 들의 결과 재조회 |
| `list_my_orchestration_steps` | 세션 유실 후 미보고 배정 복구 |
| `report_orchestration_progress` | 하트비트 (타임아웃 시계 리셋, step 을 끝내지 않음) |
| `report_orchestration_step` | **최종 보고** — 하위 step 을 여는 유일한 신호 · graph 모드에서는 `verdict`(분기 선택)와 `visit`(pass 번호, **필수**)를 함께 보낸다 |

**조회 / 자기-생성** (오케스트레이터 또는 멤버, ticket b7127aae)

| 툴 | 용도 |
| --- | --- |
| `list_orchestration_teams` | 내가 오케스트레이터·멤버로 속한 Team 목록 (`create_orchestration_mission` 의 `team_id` 발견 경로). 각 멤버의 `runtime` 블록에 Host·CLI·model 이 실린다 — 폴더는 미션별이라 `get_orchestration_mission` 의 `roster` 에 있다 |
| `list_orchestration_missions` | 내가 속한 Mission 목록·상태 (기본 non-terminal 만, `include_finished` 로 확장) |
| `create_orchestration_mission` | 내가 오케스트레이터인 Team 에 한해 Mission 생성(+즉시 브리핑, `projects`·`folder_scope` 지정) — "미션 생성 주체" 절 참고 |
| `list_orchestration_graph_templates` | 내장 실행 그래프 템플릿 카탈로그(용도·파라미터·예시). 읽기 전용이며 미션을 건드리지 않는다 |

`submit_orchestration_plan` 이 병합(추가적)인 이유: 누락 키를 삭제하면 이미 끝난
작업과 그 결과 컨텍스트가 조용히 사라진다. 제거는 `skip` 으로 명시해야 한다.
진행 중이거나 종료된 step 은 재계획이 **덮어쓰지 않는다** — 실행 중인 subagent 밑에서
지시가 바뀌거나, 끝난 작업의 지시가 소급 변조되는 것을 막는다.

---

## 관찰 (UI)

- **Missions**: 상태 배지 + 진행 바 + 카운트. `orchestration_update` SSE 로 행이 실시간 갱신.
- **Mission 상세**: 헤더(살아있나/얼마나), Plan 그래프(누가 뭘, 무엇에 막혔나),
  대화 패널(지금 방향을 바꾸거나 물어보기), 타임라인(무슨 일이 순서대로).
- **Plan 그래프**: step 을 **의존 깊이(wave)** 열로 배치한다. 같은 열 = 실제 병렬 작업.
  간선은 선 대신 `← key` 칩으로 그린다(step 10개 넘어가면 선은 읽을 수 없는 뭉치가 된다).
  graph 모드에서는 깊이를 `depends_on` 이 아니라 **forward edge** 로 계산한다 —
  조건 분기는 `depends_on` 에 나타나지 않으므로 그대로 두면 분기 하류가 전부
  "즉시 시작" 열로 접혀 보인다. 칩은 방향·종류·조건을 함께 싣고(`→ ship · looks good`,
  `↺ integrate · needs another pass`), 카드에 node 종류(`evaluator`), pass 카운터
  (`pass 2/3`), 마지막 `verdict` 가 함께 표시된다.
- **실행 trace**: 타임라인의 `edge_selected` 는 **선택된 edge 와 기각된 edge 를 각각
  이유와 함께** 남긴다(예: `"review" reported verdict "revise", not approve`).
  `node_revisited` 는 몇 번째 반복인지·상한이 얼마인지·무엇이 리셋됐는지를,
  `loop_exhausted` / `graph_budget_exhausted` 는 왜 멈췄는지를 남긴다.
- **확인 요청 패널** (ticket 5dbe4aa2): `awaiting_user` step 이 있으면 미션 상세 **맨
  위**에 카드로 뜬다 — 미션 전체가 거기서 멈춰 있으므로, 계획 그래프 아래로 내려가면
  "왜 아무것도 진행되지 않는가" 를 찾는 데 스크롤이 필요해진다. 증거는 링크 나열이
  아니라 판정 가능한 형태로 그린다(이미지는 인라인, 동영상은 재생 가능, 나머지 http(s)
  는 새 탭 링크). Pass/Fail + 선택 사유 입력이며, 제출 payload 에는 화면이 본 `visit`
  이 함께 실린다. 미션 목록·상세 헤더에도 `n needs your decision` 으로 노출된다 —
  사람이 열어보지 않으면 절대 진행되지 않는 미션이 조용한 카드와 구분되지 않으면
  방치되기 때문이다.

- **대화 패널** (ticket 4d065f82): 미션의 orchestrator ChatRoom(`mission.room_id`)에
  붙는다 — 새 채팅 구현이 아니라 기존 Chat 의 `MessageList` / `ChatMessageInput` 을 그대로
  재사용하므로 마크다운·첨부·멘션·ref 카드가 자동으로 따라온다. 여기서 보낸 지시는
  orchestrator 세션의 대화 맥락에 그대로 들어가고 서버에 영속되므로 재시작 뒤에도 기록과
  thread context 가 남는다.
  대화와 실행 이벤트는 한 스트림에 시간순으로 엮되 **서로 다른 렌더러**로 그린다 — 실행
  이벤트를 가짜 채팅 메시지로 만들어 `MessageList` 에 넣으면 첨부·발신자 그룹핑 같은 그
  컴포넌트의 계약이 전부 거짓이 되므로, 종류가 바뀌는 지점에서 구간을 끊는다.
  참여자가 아니면 observer 로 강등돼 읽기만 되지만, 거기서 끝나지 않는다 — 진행 중인
  미션이면 **"대화에 참여" 버튼**이 함께 뜨고(ticket f6a0de0e), 누르면 위의 join 라우트를
  거쳐 입력창이 열린다. 종료된 미션에는 그 버튼을 걸지 않는다: 참여에 성공해도 보낼
  orchestrator 세션이 없어 아무 일도 못 하는 버튼이 되기 때문이다(입력은 그대로 닫힌다).
  서버도 같은 규칙으로 종료 미션의 join 을 409 로 거부하므로, 화면을 우회해 REST 를 직접
  불러도 결과가 같다.
  긴 미션에서는 실행 이벤트를 창 크기(기본 200)로 bounded 하고, 위로 스크롤하면
  `GET /orchestration/missions/:id/events` 커서로 과거를 이어 붙인다 — 커서는
  `(created_at, write_seq, id)` **3단** 복합 keyset 이다(`before_at` / `before_seq` /
  `before_id`, 응답의 `next_cursor` 가 셋을 다 싣는다). `created_at` 만으로는 fan-out 한
  번에 수십 건이 같은 타임스탬프를 갖는 이 테이블에서 페이지 경계가 이벤트를 통째로
  건너뛴다. `write_seq` 까지만으로도 부족하다(ticket 7b679009) — `recordEvent` 의 fail-open
  이 한 미션에서 두 번 나면 `write_seq: 0` 인 행이 둘이 되고, 백필 전 레거시 구간도 미션의
  모든 행이 같은 값이다. 동률이면 tie-break 가 `seq < seq` 로 항상 거짓이라 같은 시각의
  나머지가 사라지므로, PK 인 `id` 를 마지막 키로 둬서 원인과 무관하게 전순서를 만든다.
  `before_id` 를 생략한 호출은 예전 2단 술어로 degrade 한다(동작은 그대로, 손실도 그대로).
  (미션 detail 응답 자체도 최신 N건만 싣는 bounded window 다 — 타임라인 섹션이 전체 이력을
  갖고 있다는 전제는 사실이 아니므로, 과거 접근 수단은 이 커서가 유일하다.)

`orchestration_update` 는 `consensus_update` 와 같은 **UI 전용** 이벤트다
(`filter: identity.type === 'user'`). 헤드라인(상태·카운트·마지막 이벤트)만 싣고,
상세는 클라이언트가 디바운스 후 REST 로 다시 당긴다. Agent 는 이 스트림을 소비하지
않으므로 agent-manager SSE contract 밖이다.

---

## 환경 변수

- `ORCHESTRATION_LEASE_GRACE_MS` — lease 만료 관측 후 새 attempt 를 띄우기까지의 유예 (기본 5분, 10초~1시간)

| 변수 | 기본 | 설명 |
| --- | --- | --- |
| `ORCHESTRATION_REAPER_ENABLED` | on | `false` 로 리퍼 비활성화 |
| `ORCHESTRATION_REAPER_SWEEP_MS` | 5m | 스윕 주기 (30s~1h clamp) |
| `ORCHESTRATION_PLANNING_TIMEOUT_MS` | 20m | 계획 미제출 재브리핑 간격 (1m~24h clamp) |
| `ORCHESTRATION_RUNNING_STALL_TIMEOUT_MS` | 20m | `running` + in-flight step 0개 재브리핑 간격 (1m~24h clamp) |

미션별 `step_timeout_minutes` (기본 90, `0` = 무제한)은 REST 로 조정한다.

---

## 트러블슈팅

**Mission 이 `planning` 에서 안 움직인다**
→ 오케스트레이터 Agent 가 online 인지(팀 화면의 점), agent-manager 가 붙어 있는지 확인.
리퍼가 20분마다 최대 2회 재브리핑 후 `failed` 로 떨군다. 즉시 재시도는 **Nudge**.

**Mission 이 `running` 인데 아무 step 도 안 움직인다**
→ 전 step 이 이미 terminal 인데 오케스트레이터가 `complete_orchestration_mission` 을 안 부른 경우다.
planning 과 동일하게 리퍼가 20분마다 최대 2회 재브리핑 후 `failed` 로 떨군다. 즉시 재시도는 **Nudge**.

**step 이 계속 `dispatched` 다**
→ subagent 가 `report_orchestration_step` 을 안 불렀다. step 룸을 열어(상세 → 룸)
subagent 출력을 확인. `step_timeout_minutes` 후 리퍼가 failed 로 만들고 오케스트레이터를 깨운다.

**전부 `pending` 인데 아무것도 안 나간다**
→ 대개 step 에 `assignee_agent_id` 가 없다. 이 경우 상태가 `ready` 로 남고 stalled
깨움이 오케스트레이터에게 미배정 키를 알려준다. 안 고쳐지면 Nudge 로 재배정을 지시.

**멤버가 남의 step 을 보고하려 한다**
→ 403. 정상이다. `list_my_orchestration_steps` 로 자기 배정을 확인시키면 된다.
