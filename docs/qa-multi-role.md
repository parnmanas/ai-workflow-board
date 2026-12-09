# 연계 QA — 여러 프로젝트·호스트에 걸친 시나리오 (roles)

실제 서비스는 한 저장소·한 장비로 끝나지 않는다. API 서버, 웹, 모바일 앱, DB, 네이티브
클라이언트, 네이티브 서버가 저마다 다른 저장소에서 빌드되고 다른 장비에서 돈다. 기본 QA
시나리오는 **에이전트 하나가 호스트 하나에서** 모든 step 을 실행한다
([qa-scenarios.md](qa-scenarios.md)). 시나리오에 **역할(roles)** 을 선언하면 한 시나리오의
step 을 여러 호스트의 에이전트가 나눠 맡고, 서버가 그 사이의 순서와 값 전달을 조율한다.

- 서버: `apps/server/src/modules/qa/` — 규칙은 `qa-roles.ts`(순수 함수), 실행은
  `qa-run.service.ts` 의 "Coordinated multi-role runs" 절, 작업 지시문은
  `qa-prompt.ts` 의 `renderQaLanePrompt`
- MCP: `create/update_qa_scenario` 의 `roles`, `record_qa_step` 의 `outputs`,
  `wait_for_qa_steps`, `cancel_qa_run` (`modules/mcp/tools/qa-tools.ts`)
- REST: `/api/qa/scenarios`(같은 필드), `POST /api/qa/runs/:id/cancel`
- 화면: QA → 시나리오 편집의 "여러 프로젝트·호스트 연계 QA (역할)"
- 테스트: `apps/server/test/qa-roles.test.mjs`(규칙), `apps/server/test/qa-multi-role-run.test.mjs`(서비스 전 과정),
  `apps/server/test/qa-flows/qa-multi-role-mcp.test.mjs`(MCP 로 작성 → 호스트별 디스패치 → MCP 로 lane 진행),
  `apps/server/test/qa-multi-role-pg-race.test.mjs`(Postgres 동시 기록), `apps/client/test/qa-roles-logic.test.mjs`,
  `apps/client/test/qa-roles.e2e.mjs`(화면)

## 개념

| 개념 | 설명 |
| --- | --- |
| **역할 (role)** | 시스템의 한 부분. `key`(`api`, `web`, `app`, `db` …), 검증할 **project**(저장소), 그 역할을 검증하는 에이전트의 **runtime**(Runtime Host + CLI + 모델 + 기준 폴더), **driver** 와 설정, 선택적으로 배포 **environment**·브랜치·체크아웃·빌드 방식·지시문. |
| **step** | 기존 step 에 `role`(필수), `depends_on`, `always`, `outputs` 가 붙는다. |
| **scenario run** (parent) | 시나리오 실행 하나. 전체 step 결과, 역할 사이에 공개된 값(`context`), 최종 상태, 배치·실패 티켓·결과 전달을 가진다. 실행 이력에 보이는 것은 이것이다. |
| **lane run** | 역할 하나의 실행. 그 역할 호스트의 방(room) 하나, 체크아웃 하나, 에이전트 하나. `parent_run_id` + `role_key` 를 가진 QaRun 행이다. |

### step 의존 규칙

- `depends_on` 을 생략하면 **바로 앞 step**(배열 순서)에 의존한다 — 역할이 없는 시나리오처럼
  순서대로 진행한다. `[]` 이면 의존 없이 바로 시작할 수 있다. 다른 역할의 step 을 가리켜도 된다.
- 의존한 step 이 `failed` 거나 차단되면 그 step 은 **차단(blocked)** 된다: 서버가 `skipped` +
  `blocked_by` 로 기록하고 그 step 은 실행되지 않는다. 차단은 연쇄된다. 에이전트가 스스로
  `skipped`(해당 없음)로 기록한 step 은 차단하지 않는다.
- `always: true` step(정리·teardown)은 차단되지 않고, **자기가 뒤따르는 모든 step(전이적으로)**
  이 끝나면 결과와 상관없이 실행된다. 실패로 직접 의존 step 이 일찍 차단돼도, 다른 갈래가 아직
  그 서버를 쓰고 있으면 기다린다.
- `outputs: ["base_url"]` 을 선언한 step 은 그 값을 공개해야 한다. 값 없이 `passed` 로 기록하면
  서버가 `failed` 로 기록한다(값이 없는 채로 의존 step 이 돌지 않도록).

### 값 전달 — `{{role.name}}`

`record_qa_step` 의 `outputs`(`{ "base_url": "http://10.0.0.5:8080" }`)는 run 의 `context` 에
`api.base_url` 로 쌓인다. step 의 `action`/`expect`/`params` 와 역할의 driver 설정에 쓴
`{{api.base_url}}` 은 `wait_for_qa_steps` 가 그 step 을 내줄 때 채워진다. 선언된 역할 키로 시작하는
토큰만 바뀌고, 그 밖의 `{{…}}` 는 그대로 둔다. 역할에 `environment` 를 지정하면 그 환경의
`Deployment.base_url` 이 시작 시점부터 `{{<role>.base_url}}` 로 들어가 있다(그 역할이 다른 값을
공개하면 덮어쓴다).

역할들은 **서로 다른 장비**에서 돈다. 공개하는 주소는 다른 호스트에서 닿아야 한다(`localhost` 금지)
— 지시문이 그렇게 요구한다. 네트워크 경로(방화벽, VPN, 포트 공개)는 운영자가 갖춰야 한다.

## MCP 로 만들기

대부분의 시나리오는 에이전트가 MCP 로 만든다. 순서:

1. `list_projects` — 프로젝트마다 `host_folders: [{ host_id, host_name, path }]`(그 프로젝트의 main clone 이
   어느 호스트의 어느 폴더에 있는지)가 나온다.
2. `create_qa_scenario { account_id, name, roles, steps }` — 역할의 `runtime` 은 RuntimeSpec 이되
   **`working_dir` 를 비워도 된다**: `project_id` 와 `runtime.manager_agent_id`(host_id)가 있으면 서버가 그
   프로젝트의 그 호스트 폴더를 채운다(미션 slot 과 같은 규칙). 그 호스트에 폴더가 없으면 400 으로 등록
   방법을 알려 준다. `runtime_config` 는 단일 에이전트 시나리오의 `target_runtime` 처럼 지정한다.
   역할이 있으면 `target_runtime` 은 필요 없다.
3. `get_qa_scenario` / `list_qa_scenarios` 가 `roles`·`role_build_state` 를 돌려준다.
   `update_qa_scenario { roles }` 는 역할 목록 전체를 바꾸고, `roles: null` 은 단일 에이전트로 되돌린다
   (그때는 `target_runtime` 과, role 필드 없는 `steps` 를 함께 보낸다).
4. `start_qa_run` → `run_id`(시나리오 run) + `lanes: [{ role, run_id, room_id, agent_id, dispatched }]`.
   `get_qa_run` / `list_qa_runs` 는 시나리오 run 에 `lanes`·`plan`·`context` 를 싣는다.

```jsonc
// create_qa_scenario 의 roles — 폴더는 서버가 host_folders 에서 채운다
[
  { "key": "api", "project_id": "<api-project>", "qa_driver": "http-api",
    "runtime": { "manager_agent_id": "<rolf host_id>", "cli": "claude",
                 "runtime_config": { "strategy": "single", "permission_mode": "trusted" } } },
  { "key": "web", "project_id": "<web-project>", "qa_driver": "browser",
    "runtime": { "manager_agent_id": "<ralf host_id>", "cli": "claude",
                 "runtime_config": { "strategy": "single", "permission_mode": "trusted" } } }
]
```

## 실행 흐름

```
start_qa_run(scenario)                      ── 시나리오 run(parent) + 역할마다 lane run·방
  ├─ lane api  → rolf  의 에이전트 (run_provision: api 저장소 → .awb/qa/<scn8>-api)
  ├─ lane web  → ralf  의 에이전트 (run_provision: web 저장소 → .awb/qa/<scn8>-web)
  └─ lane db   → ragnar의 에이전트
각 lane 에이전트:
  준비(체크아웃·빌드)를 즉시 시작 — 다른 역할과 병렬
  step 마다: wait_for_qa_steps → ready → 실행 → save_resource → record_qa_step(outputs)
  자기 step 이 모두 기록/차단되면 complete_qa_run(lane)
서버:
  record 마다 DAG 판정(대기 중이면 409, 실패면 하위 차단), 값 저장, 대기 중인 lane 깨우기
  마지막 lane 이 끝나면 시나리오 run 을 한 번 종결 → 실패 티켓 · 결과 전달 · 배치 진행
```

- **디스패치는 lane 마다 한 번**이다. 시작하자마자 모든 역할에 작업 지시가 간다: 자기 step 전체
  (선행 step 표시 포함)와 다른 역할의 step(참고용), 역할 표(호스트·프로젝트·드라이버), 공개 값,
  역할 지시문. 에이전트는 기다리는 동안 토큰을 거의 쓰지 않고(`wait_for_qa_steps` 는 최대 50초
  long-poll), 빌드는 호스트마다 병렬로 진행된다.
- lane 이 진짜 QaRun 이기 때문에 agent-manager 의 기존 run 계약이 lane 단위로 그대로 적용된다:
  `run_provision` 이 lane id 를 싣고, 매니저의 턴 종료 sweep(`get_qa_run`)과 세션 종료 backstop
  (`complete_qa_run(error)`)이 그 lane 을 대상으로 한다. 그래서 agent-manager 변경이 없다
  (새 MCP 도구 두 개의 카드-캡처 분류만 추가).
- lane 별로 기존 기능이 그대로 동작한다: step/증거 gate(역할의 driver 기준 — `browser` 역할은
  스크린샷이 있어야 passed), heartbeat, phase, 빌드 레지스트리(`build_target`), warm build(역할별
  `role_build_state`, 역할이 같은 project 를 검증하는 동안만), 배포 환경의 `tested_commit`.
- lane 이 `passed` 가 되려면 자기 역할의 step 이 **모두** 기록돼 있어야 한다. 기록하지 않은 step 이
  남은 채 끝난 lane(완료·error·reaper·build 실패)은 그 step 을 서버가 `failed`(`lane_ended`)로
  기록하고 하위 step 을 차단한다 — 아무도 영원히 기다리지 않는다.

### 시나리오 run 의 결과

마지막 lane 이 끝날 때 한 번 정해진다(`aggregateCoordinatedStatus`):

1. 에이전트가 `failed` 로 기록한 step 이 있으면 `failed` — 다른 lane 이 죽었더라도 제품 결함이 먼저다.
2. 빌드가 죽은 lane(`report_build_failure`)이 있으면 `build_failed`.
3. error 로 끝난 lane, lane 종료로 실패한 step 이 있으면 `error`(인프라).
4. step 실패 없이 `failed` 로 끝난 lane(증거 gate 등)이 있으면 `failed`.
5. 그 밖은 `passed`.

요약(summary)은 역할마다 한 줄(결과, 통과 step 수, 호스트·프로젝트), 실패 step, 차단된 step,
실패한 lane 의 보고를 담는다.

### 실패 티켓 · 결과 전달 · 재실행

- 실패 티켓은 **시나리오 run 하나에 하나**(lane 은 티켓을 만들지 않는다). 프로젝트는
  `on_failure_ticket.project_id` → **처음 실패한 step 의 역할 project** → 시나리오 project 순이다.
  담당자는 `assignee_runtime` → 그 프로젝트의 기본 담당자 → 실패한 역할의 QA runtime 순.
  본문에 역할 표(호스트·프로젝트·드라이버·lane 결과·커밋·실패 step)와 차단된 step 이 실린다 —
  웹 step 이 API 500 때문에 실패한 경우처럼 원인이 다른 컴포넌트에 있어도 담당자가 볼 수 있다.
- 중복 방지(`per_open_ticket`)는 시나리오 표식으로만 찾는다(역할마다 프로젝트가 달라서).
- 결과 전달·수정 후 재실행·배치·스케줄은 시나리오 run 기준으로 기존과 같다.

## 취소

`POST /api/qa/runs/:id/cancel` 또는 MCP `cancel_qa_run`(화면: run 상세의 "실행 취소"). lane id 를
주면 그 run 전체가 취소된다. 상태는 `cancelled` — 실패 티켓·결과 전달을 만들지 않는다. lane
에이전트는 다음 QA 도구 호출(`wait_for_qa_steps`·`record_qa_step`)에서 "cancelled — stop" 응답을
받고 시작한 것을 정리한 뒤 턴을 끝낸다. 그 턴이 끝날 때 남은 백그라운드 프로세스는 agent-manager
의 sweep 이 정리한다(취소된 run 은 매니저가 "끝난 run" 으로 보지 않기 때문). 단일 에이전트 run
도 같은 방식으로 취소된다.

## 생존 판정 (reaper)

- lane 은 다른 역할을 기다리는 동안 step 을 하나도 기록하지 않을 수 있다. 그래서 lane 의
  zero-progress 퓨즈는 **실행 시작이 아니라 마지막 신호(`last_seen_at`)부터의 침묵**을 잰다.
  `wait_for_qa_steps`, `record_qa_step`, `qa_run_heartbeat` 가 신호다. 긴 빌드 중에는 몇 분마다
  `qa_run_heartbeat` 를 보내라고 지시문이 요구한다. 6시간 TTL 등 나머지 정책은 기존과 같다.
- 시나리오 run(parent)에는 에이전트가 없으므로 생존 판정을 하지 않는다. reaper 는 모든 lane 이
  끝났는데 종결이 유실된 run(서버가 그 사이 죽은 경우)을 닫고, lane 이 하나도 만들어지지 않은
  run 은 10분 뒤 error 로 닫는다(`healCoordinatedRun`).

## 동시성

시나리오 run 의 step 결과·공개 값·차단은 여러 장비의 lane 이 동시에 쓰는 read-modify-write 다.
모든 변경은 parent 행 잠금 아래에서 한다(Postgres/MySQL: `SELECT … FOR UPDATE`, sql.js: 단일
커넥션 트랜잭션 — `lockMissionEventWrites` 와 같은 구분). 한 번 다른 step 이 그 결과를 딛고
진행했으면 그 결과는 바꿀 수 없다(409).

## `complete_qa_run` 은 한 번만

종결은 `status IN (pending, running)` 가드 UPDATE 하나로 한 번만 일어나고, 늦게 온 호출은 run 을
그대로 돌려준다(security·action 과 같은 계약). 예전 QA 에는 이 가드가 없어서, 에이전트가 run 을
끝낸 뒤 세션이 idle 로 닫힐 때 agent-manager 의 exit backstop 이 보내는 `complete_qa_run(error)`
가 통과한 run 을 `error` 로 덮어쓰고 실패 티켓까지 만들 수 있었다. reaper 의 종결 쓰기도 같은
가드를 쓴다.

## 예시

```jsonc
// roles — 역할마다 다른 저장소·호스트
[
  { "key": "api", "label": "API 서버", "project_id": "<api-project>",
    "runtime": { "manager_agent_id": "<rolf>", "cli": "claude", "working_dir": "/srv/qa" },
    "qa_driver": "http-api", "environment": "staging",
    "instructions": "docker compose up -d 로 띄우고 마지막 step 에서 down 할 것" },
  { "key": "web", "label": "웹", "project_id": "<web-project>",
    "runtime": { "manager_agent_id": "<ralf>", "cli": "claude", "working_dir": "D:\\qa" },
    "qa_driver": "browser" },
  { "key": "app", "label": "Android 앱", "project_id": "<app-project>",
    "runtime": { "manager_agent_id": "<ragnar>", "cli": "codex", "working_dir": "/home/qa" },
    "qa_driver": "android", "build_target": "android/debug" },
  { "key": "db", "label": "DB", "runtime": { "manager_agent_id": "<rolf>", "cli": "claude", "working_dir": "/srv/qa" },
    "qa_driver": "sql" }
]
```

```jsonc
// steps — #1 과 #2 는 #0 뒤에 병렬로, #3 은 둘 다 끝난 뒤, #4 는 무슨 일이 있어도 마지막에
[
  { "idx": 0, "role": "api", "action": "API 서버를 빌드·기동하고 다른 호스트에서 닿는 주소를 공개",
    "expect": "GET /health 200", "outputs": ["base_url"] },
  { "idx": 1, "role": "web", "action": "{{api.base_url}} 을 API 로 쓰는 웹에서 QA 계정으로 로그인",
    "expect": "대시보드 진입", "depends_on": [0] },
  { "idx": 2, "role": "app", "action": "에뮬레이터에서 API {{api.base_url}} 로 로그인",
    "expect": "홈 화면", "depends_on": [0] },
  { "idx": 3, "role": "db", "action": "세션 테이블에 QA 계정 세션 2건(web, app) 확인",
    "depends_on": [1, 2] },
  { "idx": 4, "role": "api", "action": "API 서버를 내리고 테스트 데이터를 지운다",
    "depends_on": [3], "always": true }
]
```

`#1` 이 실패하면 `#3` 은 차단되고, `#4` 는 `#2`(앱)가 끝날 때까지 기다렸다가 실행된다. 시나리오
run 은 `failed`, 실패 티켓은 웹 프로젝트로 간다.

## 한계

- 한 lane 의 모든 step 이 **한 에이전트 턴** 안에서 진행된다(기다리는 동안 턴이 열려 있다). 서버는
  lane 에 작업 지시를 한 번만 보내고, 지시문이 "자기 step 이 모두 기록·차단될 때까지 턴을 끝내지
  말라" 고 요구한다. 턴이 끊기면(에이전트가 일찍 끝냄, 세션 종료, reaper) 그 lane 은 끝난 것이다 —
  남은 step 은 `lane_ended` 로 실패하고 시나리오 run 이 끝난다. 다시 돌리려면 시나리오를 재실행한다.
  서버가 lane 방에 메시지를 더 보내 깨우지 않는 이유: Claude 외 CLI(Codex 등)는 방 메시지마다 새
  프로세스를 띄우므로, 아직 일하는 lane 에 보내면 같은 lane 에서 에이전트가 둘 돈다.
- 같은 시나리오를 동시에 두 번 돌리면 lane 폴더(`.awb/qa/<scn8>-<role>`)가 같아 agent-manager 의
  폴더 잠금 때문에 두 번째 run 의 lane 이 첫 run 이 끝날 때까지 기다린다(그동안 무진행 퓨즈 대상).
- 같은 호스트에서 여러 역할이 동시에 돌면 그 매니저의 동시 세션 한도만큼 자리가 필요하다.
- 역할 사이의 네트워크 도달성은 AWB 가 만들지 않는다.
- 프로젝트 필터(목록·배치·스케줄)는 시나리오의 대표 `project_id` 기준이다. 역할의 프로젝트로는
  거르지 않는다.
