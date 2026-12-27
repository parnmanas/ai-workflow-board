# Agent Manager Release Procedure

**When:** Release procedure for changes under apps/agent-manager (SSE pipeline, subagent supervision, persistent sessions, CLI lifecycle). Use whenever apps/agent-manager/src is modified, and especially when SSE event types are added or changed — those must ship in the same PR as the server side.

`apps/agent-manager/` is a standalone Node binary (`awb-agent-manager`) that owns the SSE pipeline (`EventStream` → `EventDispatcher`), subagent supervision (`SubagentManager`), persistent ticket/chat sessions, fs-browser reverse-RPC, heartbeat, and the agent lockfile.

## Procedure (in order)

1. Modify `apps/agent-manager/src/`.
2. Verify `npm run build` passes **from the account root** (turbo builds the whole monorepo — a green agent-manager-only build is not enough).
3. Commit + push. **버전을 손으로 범프하지 마라** — publish 시점에 자동 계산된다(아래).

> **버전은 publish 시점에 자동 계산된다 (ticket 433f6cbd, source c17a8a40).**
> 변경이 `main` 에 랜딩하면 `.github/workflows/publish-agent-manager.yml` 이
> `apps/agent-manager/scripts/compute-publish-version.mjs` 로 **레지스트리 최신값 + patch** 를 계산해
> 그 버전으로 npm publish 하고 `awb-agent-manager-v<version>` 태그를 남긴다.
> `apps/agent-manager/package.json` 의 `version` 은 이제 **'최초 배포 seed floor'**
> 로만 쓰이고(이미 npm 에 올라간 뒤엔 참조 안 됨) 손으로 올릴 필요가 없다.
> 손 범프가 없으니 예전에 운영 교훈 #1 로 기록돼 있던 collapse 클래스(리베이스가
> 동시 티켓의 동일 범프를 충돌 없이 조용히 뭉개 npm 이 stale 해지던 침묵형 실패)도
> **구조적으로** 사라졌다 — 예전의 `check-version-bump.mjs` preflight/CI 잡은 그래서 제거됐다.

> **npm publish 는 자동이고, 릴리스 태그·버전을 손으로 밀지 마라.** 변경이 `main`
> 에 랜딩하고 **그 커밋의 CI 가 통과하는 것**이 릴리스 트리거다. 워크플로는 main 의
> 모든 push 에서 시작해, 마지막 발행 커밋 이후 발행 입력(agent-manager 산출물/publish
> 기계 — `compute-publish-version.mjs` 의 `PUBLISH_INPUT_PATHS`)이 바뀌었는지 본다.
> 안 바뀌었으면 아무것도 하지 않는다. 바뀌었으면 `scripts/ci-revision-gate.mjs` 로 그
> 커밋의 CI 를 기다리고, 성공했을 때만 빌드·발행한다. CI 가 실패하면 발행하지 않고
> 요약에 "NOT published" 로 적는다 — 그 변경은 CI 가 통과하는 다음 커밋이 발행한다
> (`paths` 필터를 없앤 이유다: 고친 커밋이 매니저 파일을 건드리지 않아도 발행이 따라온다).
> 그래서 **push 만으로 발행됐다고 보고하지 않는다** — 워크플로 요약이나
> `npm view awb-agent-manager version` 으로 확인한다. [검증과 출하](verify-and-ship.md).
> 계산된 버전은 main 에 **되커밋하지
> 않고** 태그/tarball 에만 담으므로 봇 push→재트리거 루프가 없다. 두 전제는
> Parn/infra 쪽: npm 인증이 구성돼 있어야 하고, 변경이 실제로 `main` 에 닿아야 한다
> (bc306b8d 의 1.0.0-stuck 은 트리거 자체가 없던 경우). 인증은 npmjs.com 패키지 설정의
> **Trusted Publisher** (`parnmanas/ai-workflow-board`, `publish-agent-manager.yml`, npm ≥ 11.5.1)
> 또는 GitHub 저장소 secret `NPM_TOKEN`으로 한다. 토큰 원본은 AWB의 **NPM.AWB** credential이며
> `agent_env`가 켜진 세션에는 `NPM_TOKEN`으로 주입된다. 갱신 시 GitHub secret도 함께 교체한다.
> 값은 출력하지 않고 `gh secret set NPM_TOKEN`의 stdin으로 전달하며, workflow는 publish 단계에만
> `NODE_AUTH_TOKEN`으로 노출한다. AWB와 GitHub 사이의 자동 동기화는 없다.
> 실제 발행 경로는 **Trusted Publisher** 다 — npm CLI 는 OIDC 교환을 먼저 시도하고 실패할 때만
> 토큰으로 내려간다. 2026-10-15 등록 이후(1.6.287~) 모든 버전이 OIDC 로 나갔다. 어느 경로였는지는
> `npm view awb-agent-manager@<version> _npmUser` 로 본다 — `GitHub Actions <npm-oidc-no-reply@github.com>`
> 이면 OIDC, npm 계정 이름이면 토큰이다.
> publish 가 `PUT … 404` 로 실패하면 패키지가 없는 게 아니라 **인증 실패**다 —
> Trusted Publisher 등록과 토큰의 유효성·패키지 쓰기 권한을 확인한다(2026-10-11, 만료된
> NPM_TOKEN도 같은 모양으로 실패했다). `EOTP` 는 OIDC 교환이 실패해 one-time password 를 요구하는
> 토큰으로 내려갔다는 뜻이다 — CI 는 OTP 를 줄 수 없으므로 토큰보다 **Trusted Publisher 등록을 먼저**
> 확인한다. 2026-10-11~15 장애가 이 순서였다: 만료 토큰 404 → 등록이 유효하지 않은 채 OIDC 전용으로
> 바꿔 404 가 이어짐 → 토큰 fallback 을 되살린 run 은 `EOTP` → 등록을 바로잡은 뒤 재실행으로 복구
> (ticket 95c267dc).
> 2FA 를 우회하는 토큰은 npm 이 직접 publish 를 제한하는 중이라
> (publish 로그의 `npm tokens that bypass 2FA are being restricted` 공지) 토큰은 fallback 으로만 둔다.
> 재실행은 **멱등**하다 — 이미 올라간 버전이면 태그만
> 보장하고, 부분 실패(publish 됐는데 태그만 실패)는 다음 run 이 npm 의 gitHead
> provenance(배포 당시 커밋 SHA)로 복구한다.

### Registry 반영 지연과 E409

이전 publish가 성공했어도 registry 조회가 잠시 이전 latest 또는 E404를 반환할 수 있다.
`Cannot publish over previously staged version` E409가 발생하면 이전 run의 발행 버전과
릴리스 태그를 확인한다. 신규 버전 계산은 `max(registry latest, 기록된 안정 릴리스 태그) + patch`로
이미 사용한 버전을 피한다. HEAD 태그와 정확한 버전의 gitHead를 통한 멱등 복구는 유지한다.
인증·네트워크 오류는 계속 실패로 처리하며, 태그가 있는데 패키지 조회가 E404이면 seed로 되돌리지 않는다.
실패한 run은 registry 상태를 확인한 후 재실행할 수 있다. 버전을 수동으로 범프하거나 기존 버전을 덮어쓰지 않는다.

## SSE contract rule

If you add or change an **SSE event type**, the server side (`apps/server/src/modules/agent-manager/`) must change **in the same PR**. The agent-manager and the AWB server consume the same contract; splitting the two halves across PRs ships a window where one side speaks a dialect the other doesn't understand.

The same rule covers payload fields of existing events — notably `agent_trigger`'s `status`, `project`, `base_repo.main_clone_dir`, the built-in work order in `column_prompt` and the account `harness_config`, and `board_update`'s `status` + status-derived `current_column_*` (a name kept for wire compatibility). The ticket-side contract is [docs/tickets.md](../tickets.md) → "SSE `agent_trigger`"; server payload types live in `apps/server/src/common/types/stream-events.ts` and are mapped field-by-field in `apps/server/src/modules/events/event-registry.ts` (see [field-wiring](field-wiring.md) → "Sibling class").

## Deployment reality check

- Runtime Host 관리 진입점은 개발 메뉴의 **호스트**(`/dev/hosts`)와 설정 › 관리 시스템의 **호스트 관리**(`/hosts`)다. 둘은 같은 화면이고 `admin.access`가 필요하다. 매니저 버전 업데이트·재시작, 설치된 CLI 버전·업데이트, ACP 어댑터, 모델 갱신과 페어링을 여기서 관리한다. 최신 버전이 아닌 매니저가 있으면 두 메뉴에 주황 점이 붙고 그 호스트가 목록에서 같은 색으로 보인다. 발행 뒤 호스트의 다음 확인(5분 간격)까지는 표시되지 않는다. 기존 `/admin/agent-manager` 주소도 HOSTS로 이동한다. Sessions는 CLI 세션 작업 표면이다.
- P4c-4 업그레이드에서 `runtime_host_identity_required` / `manager_identity_required`가 발생하면 매니저 버전뿐 아니라 **기존 키의 `host_id` 바인딩**도 확인한다. `preSyncAgentCleanup`와 현재 `AgentTemplates1760000000090` 마이그레이션은 Agent 테이블을 삭제하기 전에 legacy manager 행과 키를 Host로 보존한다(이전 0089 이관을 대체한 현행 경로). 이미 이전 코드로 이관이 끝나 Agent 행·키 연결이 사라진 인스턴스는 이 마이그레이션을 다시 실행해도 복원할 정보가 없다. 운영자가 해당 호스트의 `agent.json` 식별자와 `config.json` 키의 SHA-256 해시로 정확한 키를 대조해 기존 식별자의 Host 행과 키 바인딩을 복원하거나 HOSTS에서 재페어링해야 한다. 기존 식별자로 복원하면 저장된 RuntimeSpec 참조를 유지할 수 있다. 설정 파일을 백업하고 `config.json`과 `agent.json`의 `host_id`/`agent_id`를 Host 식별자로 맞춘 뒤 매니저를 재시작한다. 원문 키는 로그나 커밋에 남기지 않는다.

- The maintainer's deployment host updates its own checkout from `origin/main`, rebuilds and restarts. That host-specific automation is not a repository-wide deployment service: other installations must pull an image or update/build/restart their own deployment. See [README → Updates and backups](../../README.md#updates-and-backups).
- The **npm package** `awb-agent-manager` **auto-publishes** when source/publish-input changes reach `main` (workflow `paths` above); its version is computed at publish time. README/test-only changes do not publish. Users receive the release after the publish job succeeds.
- A running **host manager** applies updates through its self-update policy or the Hosts Update button in **npm-global** mode. It checks the configured npm channel, verifies provenance, installs the verified package, and restarts after draining. There is no Git-fetch/build fallback. `AWB_AGENT_MANAGER_UPDATE_CHANNEL` selects `latest`, a dist-tag, an exact version, or `off`; policy separately controls when installation is allowed. For unpublished local builds use `npm pack` + local tarball installation and channel `off`. See [manager updates](../../apps/agent-manager/README.md#updates) and [self-update policy](../agent-manager.md#self-update-policy).
- When debugging "the fix didn't take effect": grep the *running* agent-manager `dist/` on the host before blaming the new code.

## Field mapping reference (AWB SSE → handlers)

`agent_manager_command`(admin control-surface — host/runtime update·restart 등) payload는 아래 명시적 필드를 그대로 쓴다. `action`/`field_changed`/`actor_name` 별칭 매핑은 **쓰지 않는다** — 그건 다른 이벤트 계열(바로 아래 참조)이다.

| Payload field | Meaning |
|---|---|
| `command_id` | ack 상관관계 id (`POST /api/agent-manager/command/ack`로 echo) |
| `instance_id` | 대상 manager 프로세스 (heartbeat의 `instance_id`와 매치) |
| `agent_id` | 대상 Runtime Host identity를 담은 호환 필드(SSE 필터링용 — runtime 제어 대상은 command별 `args`에서 해소) |
| `command` | verb (`CommandKind`) |
| `args` | command별 파라미터 |
| `issued_by` | 발급한 admin의 user_id |
| `issued_at` | ISO-8601 |

정의: `AgentManagerCommandPayload` — `apps/agent-manager/src/lib/agent-manager-commands.ts` (handler 측), `apps/server/src/common/types/stream-events.ts` (server 측, 동일 이름). verb 목록은 하드코딩 나열 대신 그 파일의 `CommandKind`/`KNOWN_COMMANDS`를 근거로 볼 것 — 개수를 여기 적어뒀다가 stale해진 전례가 있다(구 버전 "5 verbs" 표기).

`action`→role / `field_changed`→trigger_id / `actor_name`→agent_id 매핑은 `agent_manager_command`가 아니라 **`agent_trigger`(티켓 dispatch) SSE 계열** 전용이다 — `apps/agent-manager/src/lib/event-dispatcher.ts`의 트리거 처리부(`dispatchTrigger`/`#ackDispatch`) 참조.

Internals: `docs/agent-manager.md`. Quickstart: `apps/agent-manager/README.md`.
