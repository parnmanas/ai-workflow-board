# 변경 검증과 출하: preflight · 커밋별 CI 판정 · 배포와 발행

**When:** 변경을 끝내고 push 하기 전, push 뒤에 "배포됐다 / 발행됐다"고 보고하기 전, CI 잡·배포 스크립트·발행 워크플로를 고칠 때.

```
편집 → npm run preflight → push(훅이 가드를 다시 돌리고 기록을 확인)
     → npm run preflight -- ci (그 커밋의 CI 판정을 기다림)
     → CI 가 성공한 커밋만 운영에 배포되고 npm · Android 로 발행된다
```

한 커밋에 대한 판정은 그 커밋의 것만 쓴다. 이웃 커밋이 통과했다는 사실은 아무것도 말해 주지 않는다.

## 1. preflight — push 전에 돌리는 한 가지 명령

| 명령 | 하는 일 |
| --- | --- |
| `npm run preflight` | origin/main 에 없는 변경(커밋·스테이징·미커밋·미추적 파일)을 보고, CI 가 돌릴 검사 중 이 변경이 닿는 것을 골라 실행한다. |
| `npm run preflight -- --list` | 계획과 이유만 보여 주고 실행하지 않는다. |
| `npm run preflight -- --committed` | 아직 push 하지 않은 **커밋**만 본다. 여러 세션이 함께 쓰는 체크아웃에서 남의 미커밋 파일을 계획에서 빼고 싶을 때. |
| `npm run preflight -- --only a,b` / `--skip a,b` | 일부만 실행. 건너뛴 검사는 통과로 기록되지 않는다. |
| `npm run preflight -- --all` | 전부 실행(기록은 남기지 않는다). |
| `npm run preflight -- ci [sha]` | push 뒤에 그 커밋의 CI 판정을 기다린다. 종료 코드는 2장과 같다. |

검사는 `.github/workflows/ci.yml` 의 잡이 실행하는 명령 그대로다. `scripts/preflight.mjs` 의 `CI_JOBS` 가 잡과 검사를 잇고, `apps/server/test/preflight.test.mjs` 가 둘이 어긋나면 실패한다 — **ci.yml 에 잡을 추가하거나 잡의 명령을 바꾸면 `CI_JOBS` 도 같은 커밋에서 맞춘다.**

### 무엇이 선택되는가

| 바뀐 것 | 실행되는 검사 |
| --- | --- |
| `apps/client/` 소스 | `client-guards`(테스트 등록, jsdom 노드 assert 같은 정적 가드 — `pretest` 의 `*-guard.test.mjs`) · `client-tests`(전체) · `client-browser` · `server-browser` |
| `apps/server/` 소스 | `server-guards` · `server-tests`(전체) · `server-browser` · `server-postgres` |
| `apps/agent-manager/` 소스 | `manager-tests`(전체) · `manager-other-os` |
| 워크플로 · `scripts/` · `package*.json` 등 | `repo-guards` · `release-scripts` · `server-guards`, 의존성 파일이면 `advisories` |
| `package-lock.json` 에서 **설치되는 패키지 버전** | 그 패키지를 (몇 단계를 거치든) 설치하는 워크스페이스의 전체 스위트와 브라우저 검사. 서버만 쓰는 패키지를 올렸다면 서버 쪽만 돈다. |
| 어느 워크스페이스의 **테스트 파일만** | 그 파일들만(전체 스위트 대신) |
| 다른 영역 | 각 워크스페이스에서 **바뀐 영역을 읽는 테스트 파일** — 예: 클라이언트 로케일을 읽는 서버 가드, `scripts/` 를 읽는 서버 테스트, 바뀐 문서를 읽는 테스트 |

마지막 줄이 "내 워크스페이스 테스트는 다 돌렸는데 CI 가 다른 워크스페이스에서 깨졌다"를 막는다. 테스트 파일의 본문에서 바뀐 영역의 경로를 찾으므로, 새 가드 테스트는 읽는 대상을 경로로 적어 두면 자동으로 걸린다.

### 여기서 못 돌리는 검사

Windows 축(`manager-other-os`), 스크래치 PostgreSQL 이 없을 때의 `server-postgres`, Chromium 이 없을 때의 브라우저 검사는 계획에 **CI only** 로 이름과 이유가 찍힌다. 통과로 취급되지 않으며 CI 가 판정한다 — push 뒤에 `npm run preflight -- ci` 로 확인한다.

- PostgreSQL: 테스트가 덮어써도 되는 DB 의 주소를 `PREFLIGHT_PG_URL` 로 준다(예: `postgres://user:pass@db.example.test:5432/awb_scratch`). 운영 DB 를 주지 않는다.
- 브라우저: `npx playwright install chromium`.
- `server-browser` 의 Ontology Graph 테스트는 이 저장소를 GitHub 에서 받아 그래프를 만든다. push 전의 HEAD 는 GitHub 에 없으므로, preflight 가 이 브랜치에서 **원격에 이미 있는 가장 최신 커밋**을 `GITHUB_REF_NAME` 으로 넘긴다(CI 는 스스로 정한다). 그래서 이 검사는 네트워크가 필요하다.

**Node 버전도 조건이다.** CI 는 `ci.yml` 의 `node-version`(지금은 22)으로 돈다. 이 호스트의 Node 가 다르면 preflight 가 계획과 결과에 그 사실을 적는다. 여기서 통과해도 CI 의 Node 에서만 깨지는 일이 있었다(브라우저 잡에서 두 번, 둘 다 모듈 로딩). 의존성이나 모듈 로딩을 건드렸다면 CI 버전의 Node 를 `PATH` 맨 앞에 두고 한 번 더 돌린다.

```bash
PATH=/opt/node-22/bin:$PATH npm run preflight   # 경로는 예시
```

### 실행 환경

각 검사는 CI 와 같은 조건으로 돈다: 에이전트 세션이 내보내는 `AWB_*` 식별 변수를 지우고, 실행마다 임시 디렉터리를 따로 주고 끝나면 지운다. 무거운 스위트는 저장소당 한 번에 하나만 돈다(다른 preflight 가 돌고 있으면 기다린다). 실패하면 실패한 테스트 줄과 전체 로그 경로(`<git 공용 디렉터리>/awb-preflight/logs/`)를 보여 준다.

### pre-push 훅

`npm install` 이 `core.hooksPath` 를 `.githooks` 로 맞춘다(`scripts/install-git-hooks.mjs`; CI, git 밖, 다른 훅 경로를 이미 고른 저장소는 건드리지 않는다). 훅은 push 때마다:

1. **가드 등급 검사를 직접 실행한다**(수 초) — 테스트 등록 누락, jsdom 노드 assert, 워크플로·공급망 가드.
2. 스위트 등급 검사는 **push 되는 내용 그대로에 대한 통과 기록**이 있어야 통과시킨다. 기록은 preflight 가 통과할 때 파일 내용(blob id)과 함께 남으므로, 통과 뒤에 파일을 고치면 다시 돌려야 한다. 없으면 실행할 명령을 알려 주고 push 를 멈춘다.
3. CI only 검사는 이름을 알려 준다.

`git push --no-verify` 는 훅만 건너뛴다. CI 는 건너뛰지 못하고, CI 가 통과하지 않은 커밋은 배포·발행되지 않는다. 훅 자체가 고장 나면 push 를 막지 않고 그 사실을 출력한다.

## 2. 커밋별 CI 판정 — `scripts/ci-revision-gate.mjs`

"이 커밋의 필수 CI 가 통과했는가"에 답하는 곳은 여기 하나다. 배포, 두 발행 워크플로, `preflight ci` 가 모두 이것을 쓴다.

- `ci.yml` 의 run 이고, `head_sha` 가 **정확히 그 커밋**이며, `push` 또는 `workflow_dispatch` 로 시작된 것만 센다. 정기 감사(`schedule`)가 부른 run 은 무거운 잡을 건너뛰므로 세지 않는다.
- 판정과 종료 코드: `success` 0 · `failure` 1 · `pending` 2 · `missing`(run 없음) 3 · 알 수 없음(네트워크·rate limit) 4. **0 이 아니면 내보내지 않는다.** 실패했던 run 을 다시 돌려 통과하면 그때부터 `success` 다.

```
node scripts/ci-revision-gate.mjs status --sha <commit>
node scripts/ci-revision-gate.mjs wait   --sha <commit> --timeout 45
```

## 3. 운영 배포 — `scripts/deploy-newest-green.sh`

배포 호스트는 이 스크립트를 타이머로 자주 실행한다. 스크립트는 배포된 커밋과 배포 브랜치 끝 사이에서 **자기 CI 가 통과한 가장 최신 커밋**을 골라 체크아웃·빌드·재시작하고, 서비스가 응답한 뒤에만 `deployed <sha>` 를 기록한다.

| 상황 | 결과 |
| --- | --- |
| 끝 커밋의 CI 가 진행 중 | 아무것도 하지 않는다. 다음 실행이 다시 본다. |
| 끝 커밋의 CI 가 실패 | 운영은 그대로. 그 아래에 통과한 더 새 커밋이 있으면 그것까지만 배포한다. |
| 실패한 run 을 재실행해 통과 | 다음 실행이 배포한다. |
| 빌드 중에 새 push 가 도착 | 배포를 마친 뒤 같은 실행이 다시 본다. |
| 동시에 두 번 시작 | 잠금으로 하나만 빌드한다. 타이머 실행은 바로 물러나고, 사람이 시작한 실행은 기다린다. |
| 설치·빌드 실패 | 이전 커밋을 다시 체크아웃·빌드해 디스크를 되돌린다. 서비스는 재시작하지 않는다. 타이머는 같은 커밋을 다시 시도하지 않는다. |
| 재시작 뒤 응답 없음 | 배포로 기록하지 않는다. 되돌리는 방법을 로그에 남긴다(자동으로 되돌리지 않는다 — 부팅 때 스키마가 동기화되므로 사람이 판단한다). |
| 판정을 읽지 못함 | 배포하지 않는다. |
| 히스토리가 다시 쓰여 배포된 커밋이 브랜치에 없음 | 배포하지 않는다. |

호스트 구성은 전부 환경 변수로 받는다 — 이 저장소에는 호스트 경로나 이름을 적지 않는다. 필수: `DEPLOY_TREE`, `DEPLOY_DATA_DIR`, `DEPLOY_RESTART_CMD`, `DEPLOY_ACTIVE_CMD`, `DEPLOY_HEALTH_CMD`. 선택 항목과 기본값은 스크립트 머리말에 있다. 호스트에는 변수를 채우고 스크립트를 부르는 래퍼와, 그것을 `--auto` 로 부르는 타이머를 둔다:

```ini
# example-deploy-poll.service
[Service]
Type=oneshot
ExecStart=/srv/example/bin/deploy.sh --auto

# example-deploy-poll.timer
[Timer]
OnUnitInactiveSec=2min
```

호스트에 설치한 스크립트 사본은 스스로 갱신되지 않는다. 배포 방식의 변경은 그 호스트에서 검토하고 설치한다.

**보고 규칙.** "배포됐다"는 `DEPLOY_DATA_DIR/deploy-status.json` 의 `deployed.sha` 또는 `deploy.log` 의 `deployed <sha>` 줄로만 말한다. push 했다는 것, CI 가 통과했다는 것은 배포가 아니다. `deploy-status.json` 의 `tip` 은 브랜치 끝이 왜 아직 배포되지 않았는지(`pending`, `failure`, `missing`, `unhealthy`, `diverged`)를 담는다.

**멈추기와 긴급 배포.**

- `DEPLOY_DATA_DIR/deploy-paused` 파일을 만들면 모든 배포가 멈춘다(내용은 사유). 지우면 재개된다. DB 이관처럼 서버를 내려 두는 작업 전에 만든다.
- `deploy-newest-green.sh --override-ci "<사유>"` 는 CI 판정 없이 브랜치 끝을 배포한다. 장애 대응 전용이며, 로그와 상태 파일에 사유와 함께 **CI 미검증**으로 남는다.

동작은 `apps/server/test/deploy-newest-green.test.mjs` 가 임시 저장소와 가짜 CI 응답으로 위 표의 경우를 하나씩 확인한다.

## 4. 발행

- **awb-agent-manager (npm)** — `publish-agent-manager.yml` 은 main 의 모든 push 에서 시작하지만, 마지막 발행 커밋 이후 발행 입력(`apps/agent-manager/src` 등)이 바뀌지 않았으면 아무것도 하지 않는다. 바뀌었으면 그 커밋의 CI 를 최대 60분 기다리고, 성공했을 때만 빌드·발행한다. CI 가 실패하면 발행하지 않고 그 사실을 요약에 적는다 — 그 변경은 CI 가 통과하는 다음 커밋(또는 워크플로 재실행)에서 발행된다. 자세한 절차는 [매니저 릴리스](agent-manager-release.md).
- **Android APK** — `publish-android.yml` 도 빌드 전에 대상 커밋의 CI 성공을 확인한다.

## 5. 정기 보안 감사는 커밋의 실패가 아니다

`scheduled-security-audit.yml`("Scheduled security audit (existing dependencies)")이 매일 `ci.yml` 을 불러 dependency-audit 만 돌린다. 이 run 이 실패했다면 **이미 main 에 있던 의존성 버전에 advisory 가 새로 공개됐다**는 뜻이지, 그 시각의 최신 커밋이 무언가를 깨뜨렸다는 뜻이 아니다. 워크플로 이름이 다르므로 알림에서도 "CI" 실패와 구분된다.

- push · PR 의 감사는 **그 변경이 lockfile 에 들인 버전**만 실패시킨다. 기존 버전의 advisory 는 경고로 지나가는데, **경고로 지나간 것은 해결된 것이 아니다.**
- 감사 결과의 첫 줄 `audit-result: mode=… introduced=N existing_unresolved=M` 로 둘을 구분한다. `introduced` 는 이 변경의 회귀, `existing_unresolved` 는 따로 고쳐야 하는 기존 문제다.
- 구조(cron 은 호출 워크플로에, `ci.yml` 은 `workflow_call`, 무거운 잡은 스킵)는 `scripts/audit-cron-coverage.mjs` 가 가드한다.

### 이미 있던 advisory 를 고칠 때

- `npm audit fix` 와 `npm update` 는 쓰지 않는다. 루트 `overrides` 의 `file:` 항목을 지워 버린다. 버전을 정해서 올리고, lockfile 에서 바뀐 항목이 의도한 것뿐인지 diff 로 확인한다.
- 고친 뒤에는 **전체** 감사로 증명한다: `node scripts/audit-lockfile-advisories.mjs --audit-level=moderate` (`--base` 없이). push CI 의 감사는 그 변경이 들인 버전만 보므로, 그것이 녹색이라는 사실은 기존 advisory 가 없어졌다는 증거가 아니다.
- 상위 패키지가 아직 요구하지 않는 버전으로 올려야 하면 루트 `overrides` 를 쓴다. **npm 11 은 lockfile 이 있는 워크스페이스 저장소에서, 워크스페이스를 거쳐서만 닿는 패키지에는 루트 override 를 적용하지 않는다**(오류도 경고도 없다). 루트에서도 닿는 패키지에는 적용하므로, override 가 걸린 패키지를 루트 `dependencies` 에 같은 범위로 적어 닿게 만든다. `htmlparser2` 가 그 예다: `overrides.htmlparser2.domutils` 가 버전을 정하고 루트의 `dependencies.htmlparser2` 가 그것을 적용되게 한다. 상위 패키지가 그 버전을 직접 요구하게 되면 둘을 함께 지운다. `apps/server/test/mail-html-body.test.mjs` 가 둘이 어긋나거나 lockfile 에 옛 버전이 돌아오면 실패한다.
- override 가 실제로 먹었는지는 lockfile 로 확인한다. `npm query ':overridden'` 은 먹은 경우에도 비어 있다.
- 메이저 버전을 올리면 모듈 형식이 바뀌었는지 본다. CommonJS 가 `require()` 하던 패키지가 ES 모듈 전용이 되면, Node 22 에서는 Playwright 의 모듈 로더 아래에서 로드에 실패한다(평범한 Node 22 와 Node 24 는 괜찮다). 서버를 Playwright 프로세스 안에서 띄우는 브라우저 테스트는 그래서 `PW_DISABLE_TS_ESM=1` 로 로더 없이 돌고(`test:e2e:ontology`), 그런 테스트는 TypeScript 를 import 하지 않는다. `apps/client/test/e2e-server-boot-guard.test.mjs` 가 이 구분을 지킨다.
