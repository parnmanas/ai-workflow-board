# 의존성 패키지 보안 감사 (2026-08-05, 재검증 2026-08-06)

`ai-workflow-board` 모노레포(`apps/server`, `apps/client`, `apps/agent-manager`)가
사용하는 npm 패키지와 그 버전에 대한 취약점 전수 감사 기록이다.

> 최신 재검증 결과는 문서 끝의 **"재검증 로그"** 절을 볼 것.

- 기준 커밋: `main` @ `995b7f26`
- 도구: `npm audit` (npm 11.11.0 / Node 24.14.1), GitHub Advisory DB
- 검사 범위: `main` 브랜치 + 배포 브랜치 `production.private`
  (`production.private`의 lockfile은 `main`과 동일 — 이번에는 drift 없음)

## 결과 요약

| 구분 | 감사 전 | 조치 후 |
| --- | --- | --- |
| 전체 (dev 포함) | 8건 (high 7, moderate 1) | 2건 (high 2 — 동일 advisory 1건) |
| 런타임 의존성만 (`--omit=dev`) | 6건 (high 5, moderate 1) | 2건 (동일 advisory 1건) |

조치 후 남은 2건은 `react-router` / `react-router-dom` 한 쌍이며,
아래 "미조치 항목"에서 설명하듯 **본 애플리케이션에는 해당되지 않는다**.

## 조치한 취약점

모두 `package-lock.json` 재해결(semver 범위 내 상향)으로 해결했다. 직접
의존성의 선언 범위(`apps/*/package.json`)는 변경하지 않았다.

| 패키지 | 이전 → 이후 | 심각도 | Advisory |
| --- | --- | --- | --- |
| `ip-address` | 10.2.0 → 10.4.0 | high | GHSA-mwp4-54f8-5fhr, GHSA-4xrf-jv44-h6hh, GHSA-22jq-vg5j-6vgg (SSRF / 신뢰 경계 우회) |
| `brace-expansion` | 1.1.16 → 1.1.18, 2.1.2 → 2.1.4, 5.0.7 → 5.0.9 | high | CVE-2026-14257 계열 (unbounded expansion DoS) |
| `fast-uri` | 3.1.4 → 3.1.5 | high | backslash authority introducer host confusion |
| `postcss` | 8.5.16 → 8.5.25 | high | GHSA-r28c-9q8g-f849, GHSA-fxqj-rqcc-2cmp (sourceMappingURL path traversal) |
| `undici` | 7.28.0 → 7.29.0 | high | GHSA-8xcm-r25x-g524 외 4건 (response desync / CRLF injection / cache 정보 노출) |
| `hono` | 4.12.29 → 4.13.0 | moderate | CORS 미들웨어 ReDoS |
| `@hono/node-server` | 2.0.11 → 2.1.0 | (override 유지) | GHSA-frvp-7c67-39w9 회귀 방지 |

### `js-yaml` override 갱신 (선제 조치)

`@nestjs/swagger`가 11.4.5 → 11.4.6으로 올라가면서 `js-yaml`을 **정확히
5.2.1**로 고정하는데, 5.2.1은 GHSA-pm4m-ph32-ghv5 (flow collection 파싱
지수 시간 → DoS)에 취약하다. 기존 root override `"@nestjs/swagger": {"js-yaml":
"^4.2.0"}`는 4.x 계열로 강제하던 것인데, swagger가 의도한 메이저(5.x)에서
벗어나 있어 유지보수 부담이 컸다.

→ override를 `"^5.2.3"`(패치된 최신 5.x)로 변경했다. `cosmiconfig`가 쓰는
`js-yaml`은 override 범위 밖이라 4.3.1로 그대로 남는다(취약 범위 아님).

이것이 이번 감사에서 `package.json`에 가한 **유일한** 변경이다.

## 미조치 항목 (해당 없음 — 의도적 유지)

### `react-router` / `react-router-dom` — GHSA-qwww-vcr4-c8h2 (high)

> **[2026-08-08 해소됨 — 아래 절은 이력으로만 읽을 것]**
> GitHub 이 2026-08-07T18:16Z advisory 를 개정해 7.x 취약 범위를
> `< 8.3.0` → `< 7.18.2` 로 좁히고 7.x first patched version 을 **7.18.2** 로
> 지정했다. 저장소는 이미 7.18.2 였으므로 **버전 변경 없이 취약 상태에서
> 벗어났고**, `npm audit` 은 0건이 됐다. `react-router-dom` 은 advisory 대상에서
> 제외됐다. 따라서 아래의 "해당 없음 승인"과 "재검토 트리거"는 더 이상
> 유효한 운영 지침이 아니다 — 현재 방어선은 **7.18.2 버전 바닥**이며
> `apps/client/test/react-router-rsc-guard.test.mjs` 가 이를 강제한다.
> 상세는 맨 아래 2026-08-08 재검증 로그 참조.

- 내용: "RSC Mode CSRF Bypass Allows Action Execution Before 400 Response"
- 취약 범위: `>= 7.12.0, < 8.3.0` / 패치 버전: **8.3.0 뿐 (7.x 패치 릴리스 없음)**
- 현재 버전: `react-router-dom@7.18.2` → `react-router@7.18.2`

**해당 없음으로 판단한 근거:**

1. Advisory 본문이 "This only affects your application if you are using the
   unstable RSC APIs"라고 명시한다. 취약 경로는 서버측 RSC 핸들러
   (`react-router/rsc`, `matchRSCServerRequest`)다.
2. `apps/client`는 Vite SPA이며 RSC를 전혀 쓰지 않는다. 소스 전체에서
   `react-router/rsc`, `matchRSCServerRequest`, `unstable_*` import이 0건이고,
   실제 사용 심볼은 `BrowserRouter, Link, Navigate, Outlet, Route, Routes,
   useLocation, useNavigate, useParams, useSearchParams` 10개뿐이다.
   라우팅은 전부 클라이언트에서만 돌고 서버는 NestJS다.

**업그레이드하지 않은 이유:**

- `react-router@8.3.0`의 peer는 `react >= 19.2.7`, `react-dom >= 19.2.7`,
  engines `node >= 22.22.0`이다. 현재 클라이언트는 React 18.3이므로 8.x로
  가려면 **React 18 → 19 메이저 업그레이드**가 선행되어야 한다. 도달 불가능한
  위협을 막기 위한 대가로는 위험이 훨씬 크다.
- `npm audit fix --force`가 제안하는 대안은 `react-router-dom@7.11.0`으로의
  **다운그레이드**다. 7.12~7.18 7개 마이너에 담긴 버그 픽스를 되돌리는 것이라
  역시 순손실이다.

**재검토 트리거:** 아래 중 하나라도 참이 되면 즉시 재평가한다.

- 클라이언트가 React 19로 올라간 경우 → `react-router@^8.3.0`으로 상향
- `react-router` 7.x 패치 릴리스(7.18.3+)가 나온 경우 → 해당 버전으로 상향
- 애플리케이션이 RSC / SSR 라우팅을 도입하는 경우 → **즉시 차단 이슈로 승격**

## 참고 (취약점 아님)

- `npm ci` 시 `glob@10.5.0` deprecation 경고가 나온다. Advisory에 등록된
  취약점은 아니며(전이 의존성), 상위 패키지가 범위를 올려야 사라진다.
- `apps/server`의 `test/tickets-leak.test.mjs` 2개 assert가 실패하는데,
  의존성 변경 전(`main` @ `995b7f26` 원본 lockfile)에서도 동일하게 실패한다.
  **본 감사와 무관한 기존 실패**이므로 여기서 손대지 않았다.

## 검증

- `npm ci` — 성공 (520 packages)
- `npm run build` — server / client / agent-manager 3/3 성공
- `npm test -w client` — 230/230 pass
- `npm test -w awb-agent-manager` — 809 pass / 0 fail / 2 skip
- `npm test -w server` — 118/119 step pass (실패 1건은 위의 기존 실패)
- `npm audit` — 8건 → 2건 (남은 2건 = 위 react-router 1개 advisory)

## 배포 브랜치

`production.private`의 `package.json` / `package-lock.json`은 감사 시점에
`main`과 완전히 동일했다(직전 merge `f5adb453`). 따라서 `main`에 이 수정을
반영한 뒤 `production.private`로 merge하면 배포 경로도 동일하게 해소된다.
라이브 반영에는 운영자의 수동 rebuild + restart가 여전히 필요하다.

---

## 재검증 로그

### 2026-08-06 — 재검증 결과: 신규 취약점 0건, 조치 필요 없음

- 기준 커밋: `main` @ `276c3aa5` / 도구: `npm audit` (npm 11.11.0), GitHub Advisory DB
- `npm audit` (root, 워크스페이스 3개 전체, 580 packages): **high 2 / 그 외 0**
  — 위에서 "해당 없음"으로 승인한 `react-router` + `react-router-dom` 한 쌍
  (동일 advisory 1건)이 전부다. 2026-08-05 이후 **새로 뜬 advisory 없음.**
- 배포 브랜치 `production.private`: `git diff origin/main origin/production.private`
  결과가 `.github/workflows/deploy.yml` 1개 파일뿐 —
  `package.json` / `package-lock.json` / `apps/**` 는 `main`과 **바이트 단위로 동일**.
  즉 **lockfile drift 없음**, 배포 경로의 취약점 노출도 `main`과 같다.
- npm 배포 산출물 `awb-agent-manager`(v1.6.80)를 lockfile 없이 독립 해결해
  단독 감사: **0 vulnerabilities.** (소비자가 `npm i -g` 로 설치할 때의 트리)
- 재검토 트리거 재확인 — **셋 다 미충족, 예외 유지가 여전히 타당**:
  - `react-router` 7.x 패치 릴리스: 없음 (7.x 최신 = **7.18.2**, advisory 범위 `< 8.3.0`에 그대로 포함)
  - React 19 상향: 미실시 (client는 `react@18.3.1`, `react-router@8.3.0`의 peer는 `react >= 19.2.7`)
  - RSC / SSR 라우팅 도입: 없음 (아래 회귀 가드가 강제)
- 직접 의존성 40개의 lockfile 버전 대비 registry 최신 비교 — semver 범위 내에서
  뒤처진 것은 `tsx` 4.23.6 → 4.23.8 (devDependency, advisory 없음) 하나뿐.
  나머지 격차는 전부 메이저 업(React 19, TypeScript 7, typeorm 1.x 등)이라
  보안 사유로는 당기지 않는다.

**공급망 위생 점검(추가 실시, lockfile 580 엔트리 전수):**

| 항목 | 결과 |
| --- | --- |
| registry.npmjs.org 이외에서 resolve되는 패키지 (git/http/tarball URL) | 0건 |
| `integrity` 해시 누락 엔트리 | 0건 |
| install script 보유 패키지 | 5건 — `esbuild`, `fsevents`×3(macOS 전용 optional), `@scarf/scarf`(typeorm 전이 telemetry). 모두 알려진 정상 패키지 |
| deprecated 경고 | 1건 — `typeorm > glob@10.5.0`. 등록된 advisory 없음(메인테이너의 일괄 deprecate 문구), 상위 패키지가 범위를 올려야 사라짐 |
| override 고정값이 여전히 유효한가 | `multer@2.2.0`, `@hono/node-server@2.1.0`, `js-yaml@5.2.3`, `picomatch@4.0.5` — **전부 registry 최신과 일치**, 취약 버전으로 되돌아간 흔적 없음 |

**GitHub Actions:** `.github/workflows/` 의 `uses:` 는 전부 1st-party
`actions/checkout@v4` · `actions/setup-node@v4` (가변 태그 참조). commit SHA
고정이 더 엄격하긴 하나 GitHub 공식 액션에 한정되므로 이번엔 변경하지 않았다.

### 이번 재검증에서 추가한 것 — 승인된 예외의 회귀 가드

`react-router` 2건을 "해당 없음"으로 남겨둔 근거는 **"client가 unstable RSC API를
쓰지 않는다"** 는 사실 하나뿐인데, 그 사실을 지키는 장치가 없었다. 위 "재검토
트리거"는 산문이라 누군가 RSC/SSR 라우팅을 도입해도 아무도 모른 채 승인된
예외가 실재하는 high 취약점으로 바뀐다.

→ `apps/client/test/react-router-rsc-guard.test.mjs` 추가 (`npm test -w client`에 등록).
정적 스캔 5건으로 다음을 강제한다:

1. 스캔 대상이 실제로 존재하는지 자체 검증 (가드가 죽은 채 초록불만 내는 것 방지)
2. `react-router/rsc` 등 RSC 진입점 import 0건
3. `matchRSCServerRequest` / `RSCHydratedRouter` 등 RSC 서버 심볼 참조 0건
   (`unstable_` 접두사 형태 포함)
4. `react-router*` 에서 `unstable_*` 심볼 및 서브패스 import 0건
5. `apps/server`(NestJS)에 `react-router` 의존성·참조 0건

각 단언은 위반 코드를 임시로 심어 **실제로 실패하는 것까지 확인**했다.
이 테스트가 깨지면 완화하지 말고 "재검토 트리거" 절차(React 19 상향 후
`react-router@^8.3.0`, 또는 RSC 도입 철회)를 밟을 것.

### 2026-08-07 — 재검증 결과: 신규 advisory 0건 / **배포 트리 무결성 결함 1건 조치**

- 기준 커밋: `main` @ `5b257202` / 도구: `npm audit` (npm 11.11.0 / Node 24.14.1)
- `npm audit` (root, 워크스페이스 3개 전체, 580 packages): **high 2 / 그 외 0**
  — 전부 위에서 "해당 없음"으로 승인한 `react-router` + `react-router-dom`
  한 쌍(동일 advisory 1건). **신규 advisory 없음.**
- 배포 브랜치 `production.private`: `package-lock.json` blob 해시가 `main` 과
  **동일**(`5302708c`) — lockfile drift 없음. `package.json` 차이는
  `apps/server` 의 `test` / `test:qa` 스크립트 목록뿐(의존성 무관).
- 재검토 트리거 3종 재확인 — **여전히 셋 다 미충족**:
  - `react-router` 7.x 패치: 없음 (7.x 최신 = **7.18.2**, `dist-tags.version-7`
    도 7.18.2. advisory 범위 `>= 7.12.0, < 8.3.0` 에 그대로 포함)
  - React 19 상향: 미실시 (client `react@18.3.1`)
  - RSC / SSR 도입: 없음 (`react-router-rsc-guard` 가 강제)
- override 고정값 재확인: `multer@2.2.0` · `@hono/node-server@2.1.0` ·
  `js-yaml@5.2.3` · `picomatch@4.0.5` — **전부 registry 최신과 일치.**
- 직접 의존성 40개 대비 registry 최신 비교: semver 범위 내 지연은
  `tsx` 4.23.6→4.23.9, `vite` 8.2.0→8.2.1 둘뿐이고 **advisory 없음**.
  나머지 격차는 전부 의도적 메이저 보류(React 19 / TypeScript 7 / typeorm 1.x /
  jsdom 30 / @types/node 26). 보안 사유가 없으므로 lockfile 은 건드리지 않았다
  (근거 없는 재해결은 780라인급 churn 만 만들고 회귀 위험만 늘린다).
- 공급망 위생 재점검(lockfile 580 엔트리 전수): registry 외부 resolve 0건,
  `http://` resolve 0건, `integrity` 누락 0건, install script 5건
  (`esbuild`, `fsevents`×3, `@scarf/scarf`) — 2026-08-06 과 동일.

#### 조치 1 (핵심) — 배포 이미지가 감사한 lockfile 트리가 아니었다

`Dockerfile` 의 runner 스테이지가 런타임 의존성을 이렇게 설치하고 있었다:

```dockerfile
RUN npm install --omit=dev --workspace=server
```

`npm install` 은 lockfile 을 **강제하지 않고 제안으로만** 취급한다. 즉:

1. 같은 커밋을 다시 빌드해도 선언 범위(`^`) 안에서 다른 버전이 잡힐 수 있다.
   → `npm audit` 으로 감사한 트리와 실제로 배포된 트리가 같다는 보장이 없다.
   감사 결과가 배포본에 대해 아무것도 말해주지 못하는 상태였다.
2. `integrity` 해시 불일치 시에도 실패하지 않는다 — lockfile 이 갖고 있는
   tarball 변조 탐지가 배포 경로에서만 무력화돼 있었다.

**재현 검증:** runner 스테이지의 파일 레이아웃(루트 `package.json` +
`package-lock.json` + `apps/server/package.json` 만)을 그대로 만들어 실행한 결과,
`npm install` 은 컨테이너 안의 `package-lock.json` 을 **1743 라인 덮어썼다**
(워크스페이스가 `extraneous` 로 표시되고 dev 엔트리가 제거됨). `npm ci` 는
같은 레이아웃에서 exit 0, **lockfile 바이트 단위 무변경**.

→ `RUN npm ci --omit=dev --workspace=server` 로 변경.

**동작 변화 없음까지 확인:** 두 방식의 설치 결과 `node_modules` 트리를 전수
비교(패키지명@버전)한 결과 **양쪽 200개 패키지 완전 일치** — 한쪽에만 있는
패키지 0건, 버전 불일치 0건. 즉 이 변경은 배포되는 코드를 바꾸지 않고
"감사 대상 == 배포 대상" 보장만 추가한다.

(`npm ci --workspace=server` 가 이 축소된 레이아웃에서 lockfile out-of-sync
오류를 낼 것 같지만, 실제로는 나지 않는다는 것을 위 재현으로 확인했다.
이것이 원래 `npm install` 이 쓰였을 법한 이유다.)

#### 조치 2 — `@scarf/scarf` 설치 시점 telemetry 차단

`swagger-ui-dist` → `@scarf/scarf@1.4.0` 이 **런타임 프로덕션 트리에 포함**되며
`postinstall: node ./report.js` 로 설치할 때마다 scarf.sh 에 비콘을 쏜다
(패키지명/버전/OS/arch/CI 여부). 취약점은 아니지만 CI 와 Docker 빌드
컨테이너에서 나가는 불필요한 아웃바운드다.

→ 루트 `package.json` 에 `"scarfSettings": { "enabled": false }` 추가.
`report.js:57` 의 공식 opt-out 경로(`rootPackage.scarfSettings.enabled === false`)를
직접 확인했고, 이 필드가 `npm ci` 의 lockfile 동기화를 깨지 않는 것도
실제 `npm ci` 실행으로 검증했다(lockfile 무변경, exit 0).

#### 이번 재검증에서 추가한 것 — 공급망 무결성 회귀 가드

`apps/server/test/supply-chain-integrity-guard.test.mjs` (`npm test -w server` 에 등록).
위 두 조치와 위생 점검 결과를 산문이 아니라 기계 검사로 고정한다:

1. 스캔 대상이 실제로 존재하는지 자체 검증 (가드가 죽은 채 초록불 방지)
2. `Dockerfile` 에 의존성 설치용 `npm install` 0건 + `npm ci` 최소 2회
3. lockfile 외부 패키지 엔트리가 `https://registry.npmjs.org/` 에서 resolve
4. lockfile 외부 패키지 엔트리가 `integrity` 해시 보유
5. install script 보유 패키지가 허용 목록(`esbuild`/`fsevents`/`@scarf/scarf`) 밖으로 안 늘어남
6. 루트 `package.json` 의 scarf opt-out 유지

단언 6개 각각에 위반을 임시로 심어 **실제로 실패하는 것까지 확인**했다
(Dockerfile 되돌리기 / scarfSettings 제거 / `resolved` 를 `git+ssh://` 로 변경 /
`integrity` 제거 / `hasInstallScript` 추가 / lockfile 엔트리 절단).

2026-11-02 보완: `tools/minimatch-compat`는 취약 minimatch를 패치 버전으로
교체하면서 webpack consumer의 함수형 API를 유지하는 저장소 소스다.
워크스페이스 소스와 마찬가지로 외부 tarball이 아니므로 registry URL과
tarball 해시가 없다. 이 정확한 경로만 외부 패키지 검사에서 제외하고,
private manifest 및 lockfile 메타데이터(패치 minimatch 의존성 하나, 설치
스크립트 없음)를 별도로 고정한다. `tools/` 전체를 제외하지 않으며 그 아래
외부 minimatch는 기존 URL·integrity·install-script 검사를 모두 받는다.
어댑터 자체의 무결성 경계는 앱 소스와 같은 Git 커밋과 코드 리뷰다.

#### 미조치 — 운영자 승인이 필요한 항목 (배포 브랜치)

`production.private` 전용 `.github/workflows/deploy.yml` 의 마지막 스텝:

```yaml
- name: Deploy to NAS
  uses: appleboy/ssh-action@v1        # ← 가변 태그
  with:
    key: ${{ secrets.NAS_SSH_KEY }}
    password: ${{ secrets.NAS_PASSWORD }}
```

`appleboy/ssh-action` 은 **개인 계정 소유의 서드파티 액션**이고 `@v1` 은
가변 태그다. 소유자 계정이 탈취되거나 태그가 재지정되면, 그 시점부터
`NAS_SSH_KEY` / `NAS_PASSWORD` / `NAS_HOST` 가 공격자 코드에 그대로 넘어간다.
`docker/setup-buildx-action@v4` · `docker/login-action@v4` ·
`docker/build-push-action@v7` 도 같은 성격(가변 태그)이며 `GHCR_TOKEN` 을 본다.
표준 완화는 **full commit SHA 고정**이다.

`main` 쪽 워크플로(`ci.yml`, `publish-agent-manager.yml`)는 GitHub 1st-party
`actions/checkout@v4` · `actions/setup-node@v4` 뿐이라 위험도가 다르다.

**이번에 고치지 않은 이유:** `deploy.yml` 은 `production.private` 에만 있고,
이 브랜치로의 push 자체가 NAS 실배포를 트리거한다. 보안 위생 목적의 커밋
하나로 프로덕션 배포를 발생시키는 것은 운영자 승인 사항이라 판단해
조치를 보류하고 여기에 기록만 남긴다. 승인 시 각 `uses:` 를 해당 태그가
가리키는 commit SHA 로 치환(`uses: appleboy/ssh-action@<sha>  # v1.2.3`)하면 된다.

#### 검증

- `npm run build` (turbo, 3 tasks) — 통과
- `npm test -w server` — 통과 (실패 1건은 `tickets-leak.test.mjs` 의 기존 실패,
  손대지 않은 lockfile 로도 재현되는 사전 결함)
- `npm ci --omit=dev --workspace=server` 를 runner 레이아웃에서 실제 실행 — exit 0,
  lockfile 무변경, 설치 트리 200개 패키지 기존과 동일

### 2026-08-08 — 재검증 결과: **취약점 0건** / react-router 건 해소 / 전일 조치 랜딩

- 기준 커밋: `main` @ `b89b39b0` / 도구: `npm audit` (npm 11.11.0 / Node 24.14.1)
- `npm audit` (root, 워크스페이스 3개 전체, 579 packages):
  **critical 0 / high 0 / moderate 0 / low 0 — 총 0건.**
- `apps/agent-manager` 독립 트리: **0건.**

#### 0건이 "감사 실패"가 아님을 먼저 증명했다

전일까지 high 2건이던 것이 0건으로 떨어졌으므로, 이게 진짜 해소인지
아니면 audit 엔드포인트가 조용히 실패해 빈 결과를 준 것인지부터 갈랐다.
별도 임시 디렉터리에 **알려진 취약 패키지**(`lodash@4.17.4`)만 있는 트리를
만들어 `npm audit` 을 돌린 결과 `1 critical severity vulnerability` 를
정상 보고 — 레지스트리 advisory 조회 경로는 살아 있다. 따라서 0건은 실제 값이다.
(이 저장소의 `react-router` 버전은 어제와 동일한 7.18.2 로 **변한 게 없다** —
바뀐 건 advisory 쪽이다. 이 대조 검증 없이는 구분이 불가능했다.)

#### react-router GHSA-qwww-vcr4-c8h2 — 승인된 예외 → **해소**

GitHub advisory API 직접 조회 결과, advisory 가 `2026-08-07T18:16:54Z` 에
개정되면서 영향 범위가 다음과 같이 바뀌었다:

| | 개정 전 | 개정 후 |
|---|---|---|
| `react-router` | `>= 7.12.0, < 8.3.0` | `>= 7.12.0, < 7.18.2` / `>= 8.0.0, < 8.3.0` |
| 7.x first patched | (없음) | **7.18.2** |
| `react-router-dom` | 대상 | **대상에서 제외** |

즉 7.x 계열에도 패치 버전이 지정됐고 그게 이 저장소가 이미 쓰던 7.18.2 다.
**의존성 변경 없이 해소**됐다 — React 19 상향도, 8.3.0 상향도, 7.11.0
다운그레이드도 필요 없었다. 전일까지 문서가 "패치 릴리스는 8.3.0 뿐"이라고
적은 것은 그 시점 advisory 메타데이터 기준으로는 옳았다.

**방어선 이동에 따른 가드 갱신** — 예전 근거는 "RSC 를 안 쓰니 해당 없음"
이었지만 이제 실제 보호막은 **7.18.2 이상이라는 버전 사실**이다. 7.18.1 이하로
되돌아가면(롤백 / lockfile 수동 편집 / resolution 고정) RSC 사용 여부와 무관하게
다시 취약 범위다. `apps/client/test/react-router-rsc-guard.test.mjs` 에 단언
`react-router stays at or above the patched 7.18.2` 를 추가해 이 바닥을 강제한다
(8.x 로 올라갈 경우의 바닥 8.3.0 도 같이 검사). lockfile 의 `react-router` 를
7.18.1 로 임시 변조해 **실제로 실패하는 것까지 확인**했고, 변조는 되돌렸다
(lockfile diff 0라인). 기존 RSC 스캔 단언 4종은 심층 방어로 그대로 유지한다.

#### 전일(2026-08-07) 조치가 랜딩되지 않은 상태였다 — 이번에 랜딩

2026-08-07 감사가 만든 변경(`npm ci` 전환 · scarf opt-out · 공급망 가드
테스트 · 문서)은 워크트리에 **커밋되지 않은 채 남아 있었고** `main` 에는
반영돼 있지 않았다(당시 `main` @ `5b257202` → 현재 `b89b39b0`, 45 커밋 진행).
즉 배포 이미지는 여전히 `RUN npm install --omit=dev --workspace=server` 였다.
해당 변경을 현재 `main` 위에 재적용해 이번 커밋으로 함께 랜딩한다.
그 사이 45 커밋에서 `package.json` / `package-lock.json` 은 건드려지지 않아
(유일한 변경은 `apps/server/package.json` 의 테스트 목록) 전일 분석은 그대로 유효하다.

#### 공급망 위생 — 전일과 동일, 회귀 없음

- lockfile 573 엔트리 전수: registry 외부 resolve **0건**, `integrity` 누락 **0건**,
  install script **3종**(`esbuild`, `fsevents`, `@scarf/scarf`)으로 허용 목록과 일치.
- override 고정값 전부 유지·정상 해결: `multer@2.2.0` · `@hono/node-server@2.1.0` ·
  `js-yaml@5.2.3` · `picomatch@4.0.5`.

#### 배포 브랜치 `production.private`

`package.json` / `package-lock.json` 이 `main` 과 **blob 해시까지 동일**
(`485b9705` / `5302708c`) — **의존성 drift 없음**. 소스 기준 45 커밋 뒤처져
있으나 의존성 관련 차이는 0이므로 이번 감사 목적의 머지는 불필요하다.

#### 미조치 — 이월 (운영자 승인 필요)

`production.private` 의 `deploy.yml` 서드파티 액션 가변 태그(`appleboy/ssh-action@v1`
등) SHA 고정 건은 전일과 동일한 이유(해당 브랜치 push = NAS 실배포 트리거)로
이월한다. 위 2026-08-07 절의 "미조치" 항목 참조.

#### 검증

- `node --test apps/client/test/react-router-rsc-guard.test.mjs` — 6/6 통과
- `node --test apps/server/test/supply-chain-integrity-guard.test.mjs` — 6/6 통과
- 신규 단언 mutation 검증(7.18.1 강등 → 실패 재현 → 원복) 완료
- `npm run build` / `npm test -w server` — 아래 커밋 검증 절차대로 실행

---

### 2026-08-09 재검증 — `main` 0건 유지, **배포 브랜치 공급망 하드닝 누락 발견·조치**

- 기준 커밋: `main` @ `120fb6ad`, `production.private` @ `8599097a`
- 결과: **`main` 0건, `production.private` lockfile 0건** (dev 포함, 579 패키지)

#### 감사 경로 생존 확인 (0건을 믿기 전에)

`npm audit` 이 조용히 실패해도 "0 vulnerabilities" 를 반환하므로, 임시 트리에
`lodash@4.17.4` 를 심어 별도 감사를 돌렸다 → **critical 1건 정상 검출**.
따라서 이번 0건은 실제 결과이지 감사 경로 장애가 아니다.

#### 이번 감사의 실제 발견 — 감사 대상 트리 ≠ 배포 트리

전일(2026-08-08) 감사는 `package.json` / `package-lock.json` 이 blob 단위로
동일하다는 이유로 "의존성 drift 없음 → 머지 불필요" 로 결론냈다. 그러나 **lockfile
동일성만으로는 배포 트리의 동일성이 보장되지 않는다.** `production.private` 의
`Dockerfile` 런타임 스테이지는 여전히

    RUN npm install --omit=dev --workspace=server

였다. `npm install` 은 lockfile 을 "제안" 으로만 취급해 semver 범위 안에서 다시
해결하고 컨테이너 안의 lockfile 을 덮어쓴다. 즉 **`main` 에서 0건으로 감사한 트리와
실제 배포 이미지의 트리가 같다는 보장이 없었다.** 2026-08-07 에 이 문제를 고친
`npm ci` 전환은 `main` 에만 랜딩되어 있었고, 배포 브랜치에는 이틀째 반영되지 않은
상태였다.

같은 이유로 다음 하드닝도 배포 브랜치에 누락되어 있었다.

| 항목 | `main` | 조치 전 `production.private` |
| --- | --- | --- |
| `Dockerfile` 런타임 설치 | `npm ci --omit=dev` | `npm install --omit=dev` |
| `@scarf/scarf` 설치 시점 텔레메트리 옵트아웃 (`scarfSettings`) | 있음 | **없음** |
| `supply-chain-integrity-guard.test.mjs` | 있음 | **없음** |

**조치:** `origin/main` 을 `production.private` 로 머지해 배포 브랜치를 동기화했다
(`f0d30185`). 충돌 없음, `deploy.yml` 보존, 머지 후 `git diff origin/main
origin/production.private` 는 `deploy.yml` 197줄 추가 단독.

교훈: 배포 브랜치 점검은 lockfile 비교만으로 끝내지 말고 **의존성을 설치하는 경로
(`Dockerfile` / CI)** 까지 함께 볼 것. 이 항목은 위 가드 테스트가 상시 강제한다.

#### 공급망 위생 — 회귀 없음

- lockfile 580 엔트리 전수: registry 외부 resolve **0건**(워크스페이스 링크 3건 제외),
  `integrity` 누락 **0건**, git/tarball 의존성 **0건**.
- install script: `esbuild` · `fsevents` · `@scarf/scarf` 3종으로 허용 목록과 일치
  (`@scarf/scarf` 는 `scarfSettings.enabled=false` 로 무력화됨).
- override 고정값 전부 레지스트리 최신과 일치하며 정상 해결:
  `multer@2.2.0` · `@hono/node-server@2.1.0` · `js-yaml@5.2.3` · `picomatch@4.0.5`.
- deprecated: `typeorm` 하위 전이 의존성 `glob@10.5.0` 1건 — advisory 없음, 직접
  제어 불가(상위 릴리스 대기). 감시만 한다.
- 범위 내 지연(in-range lag): `turbo` 2.10.7 → 2.10.9 (dev 전용, advisory 없음).
  lockfile 재생성은 배포 브랜치 재동기화를 유발하므로 advisory 없는 dev 도구 지연은
  이번에도 조치하지 않는다.

#### 미조치 — 이월 (운영자 승인 필요)

`production.private` `deploy.yml` 의 서드파티 액션 가변 태그 SHA 고정:
`docker/setup-buildx-action@v4`, `docker/login-action@v4`,
`docker/build-push-action@v7`, `appleboy/ssh-action@v1`. 태그는 재배치 가능하므로
공급망 관점에서는 SHA 고정이 옳지만, 잘못된 SHA 고정은 NAS 실배포 파이프라인을
망가뜨린다. `main` 의 워크플로는 1st-party `actions/*` 만 사용한다.

#### 검증

- 캐너리 감사(`lodash@4.17.4`) → critical 1건 검출, 감사 경로 정상
- `npm audit` — `main` 0건 / `production.private` 0건 (머지 후 재감사도 0건)
- `node --test apps/server/test/supply-chain-integrity-guard.test.mjs
  apps/client/test/react-router-rsc-guard.test.mjs` — 머지된 배포 브랜치에서 **12/12 통과**
  (머지 전이라면 `Dockerfile installs dependencies only through npm ci` 가 실패했을 것)
- `npm run build` — 3/3 성공

---

### 2026-08-10 재감사 — `npm audit` 0건, 발행 측 공급망 구멍 1건 조치

`main` 은 `68035c51` 기준. **`npm audit` 은 0건이고 lockfile 도 직전 감사 이후
바뀌지 않았다** — 그래서 이번 발견은 audit 바깥에 있다.

#### 발견 — `awb-agent-manager` 가 provenance 없이 발행되고 있었다

이 저장소의 기존 공급망 가드는 전부 **받는 쪽** 방어다(레지스트리 고정, integrity
해시, install script 허용목록, `npm ci`). 그런데 이 저장소는 npm 에
`awb-agent-manager` 를 **발행**하고, live host 들이 그것을 `npm i -g` 로 설치해
fleet 전체를 돌린다. 즉 우리 패키지가 남의 신뢰 루트다. 그쪽은 무방비였다.

레지스트리 조회 결과 (`npm view awb-agent-manager`, 당시 latest `1.6.95`):

    dist.signatures    : 있음   ← 레지스트리가 서명한 것 (npm 이 자동으로 함)
    dist.attestations  : 없음   ← provenance. 우리가 발행해야 하는 것

`dist.signatures` 는 "레지스트리가 이 바이트를 갖고 있다"만 증명한다. 발행 주체가
정말 이 저장소인지는 말해주지 않는다. `NPM_TOKEN`(Automation 토큰, 2FA 우회) 이
유출되면 공격자가 동일한 이름으로 임의 tarball 을 올려도 소비자가 구분할 수단이
없고, self-update 경로상 fleet 전체가 그것을 자동으로 집어간다.

원인은 워크플로 2줄이었다.

    permissions:
      contents: write            # id-token: write 없음
    ...
    run: npm publish -w awb-agent-manager --access public   # --provenance 없음

#### 조치

`.github/workflows/publish-agent-manager.yml`:

- `permissions` 에 `id-token: write` 추가 (Sigstore 증명 발급용 OIDC 토큰)
- publish 명령에 `--provenance` 추가

이제 소비자가 `npm audit signatures` 로 "레지스트리의 이 버전이 정말
`parnmanas/ai-workflow-board` 의 이 커밋에서 이 워크플로로 빌드됐는지" 검증할 수 있다.

**전제조건 사전 확인 (하나라도 어긋나면 publish 가 실패하므로 코드 수정 전에 확인함):**

| 전제 | 확인 결과 |
| --- | --- |
| 저장소가 public (provenance 는 Sigstore 공개 투명성 로그에 기록됨) | ✅ `visibility: PUBLIC` |
| `package.json.repository` 가 실제 빌드 저장소를 가리킴 | ✅ `git+https://github.com/parnmanas/ai-workflow-board.git` |
| GitHub Actions 에서 발행 | ✅ |
| npm ≥ 9.5 | ✅ node 22 (npm 10.x) |

저장소가 private 였다면 `--provenance` 는 발행을 **깨뜨린다**. 이 확인 없이 넣지 말 것.

#### 회귀 가드

`apps/server/test/supply-chain-integrity-guard.test.mjs` 에 3건 추가 (6 → 9 asserts):

1. 워크플로의 모든 `npm publish` 실행 줄이 `--provenance` 를 넘긴다
2. `permissions.id-token: write` 가 있다 (없으면 provenance publish 가 실패)
3. agent-manager `package.json.repository` 가 이 저장소를 가리킨다

YAML 주석은 파싱 전에 제거한다 — 주석 안의 `--provenance` 가 가드를 통과시키면
안 된다. job 표시 이름(`name: compute version + npm publish`) 오탐도 있어서
실행 줄(`run:` 또는 `run: |` 블록 내부)만 검사한다.

**가드가 실제로 무는지 확인함:** 워크플로 변경을 되돌리고 돌리면 새 assert 2건이
정확히 실패하고, 복원하면 9/9 통과한다.

#### 그 외 — 회귀 없음

- **캐너리 먼저:** `lodash@4.17.4` 임시 트리 → critical 1건. advisory 경로가 살아
  있음을 확인한 뒤에야 `main` 의 0건을 신뢰했다.
- `npm audit`: `main` 0건 (prod 270 / dev 308 / optional 63, 총 579).
- `awb-agent-manager` 독립 트리(발행되는 그 패키지) 단독 감사: 135 의존성, **0건**.
- lockfile 580 엔트리 전수: registry 외부 resolve 0건, `integrity` 누락 0건,
  미해결 엔트리 0건. install script 는 허용목록(`esbuild`/`fsevents`/`@scarf/scarf`)과 일치.
- override 4종 전부 유효: `multer` · `@hono/node-server` · `js-yaml` · `picomatch`.
- 직접 의존성 버전 지연 중 advisory 있는 것 **없음**. 범위 밖 major 지연은 전부 기존
  판단 유지 — `react`/`react-dom` 18.3.1(→19.x), `typeorm` 0.3.31(→1.1.0),
  `@hello-pangea/dnd` 17(→18). `turbo` 2.10.7→2.10.9 in-range dev 지연도 종전대로 미조치.
- `main` 워크플로의 액션은 여전히 1st-party `actions/*` 만 사용.

#### 배포 브랜치 (`production.private`)

- `package.json` · `package-lock.json` · `apps/client/package.json` — `main` 과 **바이트 동일**.
- `apps/server/package.json` 차이는 테스트 등록 목록뿐 — **의존성 변경 없음**.
- `Dockerfile` 은 차이 없음 (양쪽 스테이지 모두 `npm ci`). 2026-08-09 에 지적한
  설치 경로 드리프트는 재발하지 않았다.
- **이번 변경은 배포 브랜치에 머지하지 않았다.** 바뀐 것은 발행 워크플로와 테스트뿐이고
  발행 워크플로는 `main` push 에만 트리거된다 — 런타임 영향이 0인 변경 때문에
  `production.private` 를 push 해 NAS 실배포를 유발할 이유가 없다. 다음 기능 머지 때
  자연히 따라간다.

#### 이월 (변동 없음, 운영자 승인 필요)

`production.private` `deploy.yml` 서드파티 액션(`docker/*`, `appleboy/ssh-action`)
SHA 고정 — 잘못된 SHA 는 실배포 파이프라인을 깨므로 여전히 승인 대기.

#### 검증

- 캐너리(`lodash@4.17.4`) → critical 1건 — 감사 경로 정상 확인
- `npm audit` — `main` 0건 / agent-manager 독립 트리 0건
- `node --test apps/server/test/supply-chain-integrity-guard.test.mjs` — **9/9 통과**
  (변경 되돌리면 새 assert 2건이 실패하는 것까지 확인)
- `node --test apps/client/test/react-router-rsc-guard.test.mjs` — 6/6 통과
- 워크플로 YAML 파싱 확인: `permissions={contents:write,id-token:write}`,
  publish 명령 = `npm publish -w awb-agent-manager --access public --provenance`

> **참고:** 이 커밋은 `publish-agent-manager.yml` 을 건드리므로 워크플로의 `paths`
> 필터에 걸려 `main` 랜딩 시 publish 가 1회 트리거된다(버전 자동 계산). 이는 이
> 저장소의 정상 동작이며, 그 run 이 곧 provenance 변경의 실검증이 된다.

---

## 2026-08-12 재감사 — CI 워크플로 GITHUB_TOKEN 최소권한 누락

### 결론

`npm audit` 기준 취약점은 **`main` · 배포 브랜치 · 발행 패키지 모두 0건**이고, 종전 조치
(`npm ci` 설치 경로, lockfile 무결성, scarf opt-out, npm provenance)는 전부 유지되고 있다.
이번 조치 대상은 **패키지 버전이 아니라 그 패키지들을 설치·실행하는 CI 잡의 권한**이다.

### 발견 — `ci.yml` 에 `permissions:` 블록이 없었다

`permissions:` 를 선언하지 않은 워크플로의 `GITHUB_TOKEN` 은 **저장소 기본 설정**을
물려받는다. 기본값이 "read and write" 인 저장소에서는 `ci.yml` 의 5개 잡 전부가
contents/packages 등에 쓰기 가능한 토큰을 들고 돌게 된다.

이 워크플로가 무엇을 실행하는지가 문제다:

- `npm ci` — 서드파티 의존성의 install script 실행(`esbuild`/`fsevents`/`@scarf/scarf`)
- `apps/server` 전체 스위트 · agent-manager 전체 스위트 · client 스위트 — **PR 브랜치의 코드**
- 트리거에 `pull_request` 포함

즉 **신뢰할 수 없는 코드가 쓰기 토큰과 같은 프로세스 트리 안에 있었다.** 의존성 하나가
탈취되면 그 install script 가 `$GITHUB_TOKEN` 으로 `main` 을 밀거나 릴리스를 조작할 수 있고,
`main` push 는 `publish-agent-manager.yml` 을 트리거해 npm 으로, 다시 live host 의
`npm i -g` self-update 를 통해 fleet 전체로 번진다. 지금까지의 감사가 공들여 막아온
공급망 경로(provenance·lockfile 무결성)를 **우회하는** 경로였다.

이 저장소의 발행 워크플로는 이미 최소권한을 지키고 있었다(`contents: write` +
`id-token: write`, 태그 push 와 provenance 때문에 실제로 필요). 소비 측 `ci.yml` 만
빠져 있었다.

### 조치

1. `.github/workflows/ci.yml` 에 top-level `permissions: contents: read` 선언.
   명시하지 않은 나머지 스코프는 전부 `none` 으로 떨어진다. `ci.yml` 의 어떤 잡도
   쓰기를 하지 않고 secrets 도 참조하지 않으므로 동작 변화는 없다. 저장소 기본값이
   나중에 바뀌어도 이 선언이 이겨서 blast radius 가 파일 안에 고정된다 — 저장소 설정은
   코드 리뷰에 잡히지 않으므로 방어는 워크플로 파일에 있어야 한다.
2. `apps/server/test/supply-chain-integrity-guard.test.mjs` 에 assert 3건 추가(9 → 12):
   - 모든 워크플로가 `permissions:` 를 명시할 것 (주석 안의 `permissions:` 는 불인정)
   - `ci.yml` 은 top-level `contents: read` 로 고정 + write 스코프 0건
   - `ci.yml` 이 secrets 를 참조하기 시작하면 실패 — `pull_request` 워크플로가 secrets 를
     다루기 시작하면 이 read-only 판단 자체를 재검토해야 하기 때문

### 감사 범위 및 결과

- **캐너리** (`lodash@4.17.4` → critical 1건): advisory 경로 정상 동작 확인 후에만 0건을 신뢰.
- **`npm audit` (`main`)**: 0건 (prod 270 / dev 308 / optional 63, 총 579).
- **`awb-agent-manager` 독립 트리**(실제 발행되는 그 패키지): 135 의존성, **0건**.
- **lockfile 580 엔트리 전수**: registry 외부 resolve 0건, `integrity` 누락 0건,
  install script 는 허용목록과 정확히 일치.
- **발행 provenance 유지 확인**: `awb-agent-manager@1.6.97` 이
  `attestations.provenance` (SLSA v1) 보유 — 2026-08-10 조치가 계속 살아 있다.
- **`npm audit signatures`**: 검증 실패 0건 (단 이 명령은 트리 전체가 아니라 서명이
  게시된 일부만 감사한다 — "전수 검증" 으로 읽지 말 것).
- **배포 브랜치 (`production.private`)**: `package.json` · `package-lock.json` ·
  `Dockerfile` 모두 `main` 과 **바이트 동일**(양 스테이지 `npm ci` 유지).
  `apps/server/package.json` 차이는 테스트 등록 목록뿐 — 의존성 변경 없음.
  나머지 차이는 미머지 기능(CI red 감시)과 `deploy.yml` 로 보안 무관.
- **이번 변경은 배포 브랜치에 머지하지 않았다.** 바뀐 것은 `main` 전용 CI 워크플로와
  테스트뿐이고 런타임 산출물 영향이 0이다 — NAS 실배포를 유발할 이유가 없다.

### 이월 (변동 없음, 운영자 승인 필요)

`production.private` `deploy.yml` 서드파티 액션(`docker/*`, `appleboy/ssh-action`)
SHA 고정. 잘못된 SHA 는 실배포 파이프라인을 깨고, 그 브랜치 push 자체가 실배포를
트리거하므로 여전히 승인 대기.

### 검증

- `node --test apps/server/test/supply-chain-integrity-guard.test.mjs` — **12/12 통과**.
  `ci.yml` 수정을 되돌리면 **새 assert 정확히 2건만** 실패하는 것까지 확인(가드가 실제로 문다).
- `node --test apps/client/test/react-router-rsc-guard.test.mjs` — 6/6 통과.
- 워크플로 YAML 파싱 확인: `ci.yml` → `{contents: read}`, 잡 5개 그대로.
  `publish-agent-manager.yml` → `{contents: write, id-token: write}` 변동 없음.
- 이 커밋은 `publish-agent-manager.yml` 을 건드리지 않으므로 publish 를 트리거하지 않는다.

---

## 2026-08-13 재감사 — 의존성은 깨끗, 발견은 **GitHub API path injection**

`npm audit` 은 `main` · `production.private` · 발행 패키지 모두 **0건**이었고, 이전
감사가 세운 가드도 전부 살아 있었다. 이번 발견은 의존성이 아니라 **우리 코드가
호출자 입력을 REST 경로에 그대로 보간하던 자리**에서 나왔다.

### 취약점 (수정됨)

`apps/server/src/services/github-connector.service.ts` 는 GitHub REST 경로를 전부
템플릿 문자열로 조립하면서, `branch` · `workflowId` · `runId` · `base` · `head` 는
`encodeURIComponent` 로 감쌌지만 **`owner` 와 `repo` 는 18개 호출 지점 어디에서도
검증하거나 인코딩하지 않았다.**

진입점인 `fetch_github_info` MCP 도구는 `owner` / `repo` 를 자유 문자열
(`z.string()`)로 받는다. WHATWG URL 정규화가 `..` 세그먼트를 조용히 접기 때문에:

```
owner = "x"
repo  = "../../user/repos?visibility=private&"
  → https://api.github.com/repos/x/../../user/repos?visibility=private&
  → https://api.github.com/user/repos?visibility=private&    (실측 확인)
```

요청은 `/repos/...` 밖의 **임의 GitHub 엔드포인트로 재조준**되며, 그대로 서버가
보관한 GitHub 토큰(또는 호출자가 지정한 `credential_id` 의 자격증명)을 달고 나간다.
즉 **MCP 키를 가진 호출자가 직접 쥘 수 없는 토큰의 권한으로 비공개 저장소 목록 등을
읽어낼 수 있었다.** `createIssue` / `closeIssue` 같은 POST·PATCH 경로도 같은 방식으로
재조준 가능했다. `parseGitHubUrl` 의 `owner` 패턴(`[^/]+`)도 `..` 를 허용해 URL
경로로 들어오는 값에 같은 구멍이 있었다.

### 조치 — 2겹 방어

1. **진입점 charset 검증** — `assertRepoRef()` / `isValidRepoRef()` 를 추가하고
   `owner`(`^[A-Za-z0-9][A-Za-z0-9-]{0,38}$`) · `repo`(`^[A-Za-z0-9_.-]{1,100}$`,
   `.`·`..` 제외)를 GitHub 자체 명명 규칙에 맞춰 고정했다. 모듈 함수 6개
   (`listOpenIssuesSince` · `listIssueCommentsSince` · `compareCommits` ·
   `createIssueComment` · `createIssue` · `closeIssue`)는 throw 하고,
   기존에 `''`/`[]` 로 degrade 하던 서비스 메서드 4개는 **degrade 계약을 유지한 채**
   기존 인자 가드 옆에 검증을 붙였다(동작 호환). MCP 도구가 직접 타는
   `fetchRepoInfo` 는 throw — "not found" 가 아니라 잘못된 입력으로 보고된다.
   이 층이 반드시 필요한 이유: 중앙 가드는 `?` 이후를 보지 않으므로
   `repo="y?foo=bar"` 같은 **질의 주입은 진입점에서만 막힌다.**
2. **송신 직전 최종 가드** — `assertGitHubApiUrl()` 이 정규화 후 origin 과
   traversal 세그먼트(`.` · `..` · `%2e` · `%2e%2e`)를 재검사하고 절대 URL 을
   반환한다. `githubApiCall`, `githubFetch`, 그리고 유일하게 남아 있던 raw
   `fetch`(README 조회)까지 **모든 송신 경로가 이 함수를 통과**하므로 앞으로 추가될
   호출 지점도 자동으로 덮인다. traversal 만 명시적으로 거부하고 정규화 결과를
   원문과 문자열 비교하지는 않는다 — 그러면 `encodeURIComponent` 로 이미 인코딩된
   세그먼트(`release%2F1.0`)에서 오탐이 난다.

`parseGitHubUrl` 도 같은 charset 을 적용해, 파싱은 되지만 규칙을 벗어나는 값은
REST 경로로 넘기지 않고 `null` 로 거부한다.

### 검증

- 새 회귀 테스트 `apps/server/test/github-repo-ref-injection.test.mjs` (6 테스트) —
  `npm test -w server` 의 `posttest` 목록에 등록(`ssrf-guard` · `auth-login-throttle` 옆).
- **가드가 실제로 무는지 확인**: traversal 검사와 `repo` charset 을 일부러 무력화해
  재빌드 → **정확히 주입 관련 3건만** 실패, 나머지 3건은 통과. 원복 후 6/6 통과.
- 익스플로잇 자체를 실측: 수정 전 URL 이 `https://api.github.com/user/repos?visibility=private&`
  로 정규화되는 것을 확인한 뒤, 수정 후 같은 입력이 거부되는 것을 테스트로 고정했다.
- 회귀 없음: `ssrf-guard` · `supply-chain-integrity-guard` · `outreach-github-connector` ·
  `github-sync-credential` · `ci-health-monitor`(+presence) · `outreach-ingest` ·
  `outreach-publish-behavior` · `outreach-release-consistency` ·
  `test-registration-completeness` — 합계 **128 테스트 전건 통과**.

### 의존성 감사 결과 (변동 없음)

- `main` · `production.private` 추출 트리 · `awb-agent-manager` 단독 트리 — 모두 **0건**.
- **카나리 확인**: 임시 트리 `lodash@4.17.4` → critical 1건 정상 보고 —
  "0건" 이 감사 경로 무응답이 아님을 증명.
- 락파일 위생: 581 항목, 전부 `registry.npmjs.org` + integrity 보유
  (워크스페이스 심링크 3건 제외). 설치 스크립트는 허용 목록
  (`@scarf/scarf` · `esbuild` · `fsevents`) 그대로. deprecated 는 typeorm 하위
  `glob@10.5.0` 뿐 — 어드바이저리 없음, 직접 통제 불가.
- 발행 provenance 유지: `awb-agent-manager@1.6.115` 가 `attestations.provenance`
  (SLSA v1) 보유.
- `main` 워크플로는 여전히 1st-party `actions/*` 만 사용.

### 배포 브랜치 드리프트 — **운영자 판단 필요 (미조치)**

이번에는 `production.private` 이 `main` 과 **바이트 동일하지 않다.** 락파일이
15줄 벌어져 있고, 그 정체는 배포 브랜치에 **보안 통제 3종이 통째로 빠져 있다**는 것:

| 통제 | `main` | `production.private` |
|---|---|---|
| helmet 보안 응답 헤더 (nosniff/frameguard/HSTS/CSP) | 있음 (`main.ts`) | **없음** (의존성조차 없음) |
| SSRF 가드 (`common/ssrf-guard.ts`) | 있음 | **없음** |
| 로그인 무차별 대입 잠금 (5회/15분, email+IP) | 있음 (`auth.service.ts`) | **없음** |

회귀 테스트 `ssrf-guard` · `auth-login-throttle` · `mcp-tool-authz` ·
`mcp-standalone-http-auth` · `supply-chain-integrity-guard` 도 배포 브랜치에 없다.
두 브랜치의 `package.json` / 락파일은 각자 일관되므로 `npm ci` 는 정상 동작한다 —
**깨진 상태가 아니라 "뒤처진" 상태**다.

조치(= `main` → `production.private` 머지)는 **하지 않았다.** 이 머지는 보안 통제
3종만이 아니라 진행 중인 기능 커밋 79개 파일을 함께 실 NAS 로 내보내며, 브랜치
push 자체가 실배포를 트리거한다. 보안 감사가 단독으로 결정할 범위가 아니라고 판단해
운영자 승인 대기로 남긴다.

### 이월 (변동 없음, 운영자 승인 필요)

`production.private` `deploy.yml` 서드파티 액션(`docker/*`, `appleboy/ssh-action`)
SHA 고정 — 브랜치 push 가 실배포를 유발하므로 여전히 승인 대기.

---

## 재검증 로그 — 2026-08-15 (`main` @ `d5f2e31c`)

**결론: `npm audit` 은 전 트리 0건. 이번 지적은 "우리가 발행한 증명을 아무도
읽지 않고 있었다" — 발행 측 provenance 방어의 소비 측 배선 누락이다.**

### 1. 의존성 감사 결과 (변동 없음)

- `main` — **0건** (dep 580: prod 272 / dev 307 / optional 63).
- `production.private` — `main` 과의 차이가 `.github/workflows/deploy.yml`(197줄
  추가) **하나뿐**. 2026-08-13 에 남겨뒀던 보안 통제 3종 드리프트는 그 뒤
  머지(`4577d0f7`)로 해소됐다. `package.json` · 락파일 · `Dockerfile` 전부 동일하므로
  별도 추출 감사 불필요 — 이번 감사 결과가 그대로 배포 브랜치에 적용된다.
- `awb-agent-manager` 단독 트리 (135 deps) — **0건**.
- **카나리 확인**: 임시 트리 `lodash@4.17.4` → critical 1건 정상 보고. "0건" 이
  감사 경로 무응답이 아님을 증명.
- 락파일 위생: 581 항목 전부 `registry.npmjs.org` https + integrity 보유,
  비-레지스트리 resolve 0건. 설치 스크립트는 허용 목록(`@scarf/scarf` · `esbuild` ·
  `fsevents`) 그대로. deprecated 는 typeorm 하위 `glob` 뿐 — 어드바이저리 없음.
- 발행 provenance 유지: `awb-agent-manager@1.6.115` 가 `attestations.provenance`
  (SLSA v1) 보유.
- 버전 지연 중 조치 대상 없음: `turbo` 2.10.9→2.10.10 (dev 전용, 어드바이저리
  없음 — 락파일 재생성이 실 NAS 재배포를 유발하므로 계속 미조치),
  `react` 18.3 / `typeorm` 0.3 메이저 지연은 기존 판단 유지.
- 컨테이너 베이스 이미지: `node:22-slim`, `postgres:16-alpine` — 플로팅 태그라
  재빌드 때마다 배포판 보안 패치를 받는다. 의도된 상태로 유지.

### 2. 이번 조치 — npm-global self-update 의 SLSA provenance 게이트 (fail-closed)

2026-08-10 감사가 발행 측에 `--provenance` 를 붙여 tarball 마다 Sigstore SLSA
증명을 남기게 했다. 그런데 **소비 측이 그 증명을 한 번도 읽지 않았다.**
`apps/agent-manager/src/lib/self-update.ts` 의 npm-global 경로는
`npm install -g awb-agent-manager@latest` 를 그대로 실행하고 매니저를 재시작한다 —
받은 tarball 이 우리 CI 에서 나온 것인지 묻지 않는다.

공격 경로: publish 워크플로의 `NPM_TOKEN`(Automation, 2FA bypass)이 유출되면
공격자가 같은 이름으로 임의 tarball 을 올릴 수 있고, 그것이 self-update 를 타고
매니저 호스트 전체에서 실행된다. 즉 **증명은 만들어졌지만 방어로 쓰이지 않았다.**

게이트가 실효를 갖는 근거: provenance 증명은 GitHub Actions 의 OIDC 토큰으로
Sigstore 에 서명해야만 생성된다. 유출된 npm 토큰만 쥔 공격자는 tarball 은 올려도
증명은 위조할 수 없다. 따라서 "증명 없는 버전은 설치하지 않는다" 한 줄이 그
시나리오를 통째로 막는다.

구현:

1. `npm view awb-agent-manager@latest version dist.attestations --json` 으로 최신
   버전과 그 버전의 증명을 함께 읽고, `parseProvenanceView()` 가 판정한다
   (`predicateType` 이 `https://slsa.dev/provenance/` 로 시작 + 증명 번들이 https).
2. **fail-closed**: 조회 실패 · 파싱 실패 · 증명 없음 · 위조된 predicate — 전부
   설치 거부. 애매한 오류에 강행하는 fail-open 은 publish 워크플로의
   `probe-exists` 단계에서 이미 한 번 막은 실수라 반복하지 않는다. 거부의 결과는
   "업데이트가 안 된다"일 뿐 매니저는 계속 돌아가므로 안전한 실패 방향이다.
3. **TOCTOU 차단**: `@latest` 를 검증한 뒤 다시 `@latest` 로 설치하면 그 사이 태그가
   옮겨간 tarball 이 들어온다. 검증된 **정확한 버전**으로 설치 spec 을 고정했고
   (`awb-agent-manager@1.6.115` 형태), POSIX 즉시 설치 경로와 Windows 분리 헬퍼
   경로 **양쪽 모두**에 같은 pinned spec 을 넘긴다.
4. 복구용 탈출구는 `AWB_SELF_UPDATE_ALLOW_UNVERIFIED=1` 명시적 opt-in 하나뿐.
5. dry-run(`noReExec`)도 게이트 뒤에 두었다 — 거부될 업데이트를 "would run" 이라고
   보고하면 거짓 보고가 된다.

### 3. 부수 조치 — 발행 표면 최소화

루트 `package.json` 은 `private: true` 지만 `apps/server`(`server`) ·
`apps/client`(`client`) 워크스페이스에는 아무 표시가 없었다. `npm publish
--workspaces` 한 번, 혹은 워크스페이스 안에서 무심코 친 `npm publish` 한 번이면
발행 의도가 없는 두 패키지가 공개 레지스트리로 나간다 — 둘 다 `files` 필드도
없어 tarball 은 디렉터리 전체가 된다. 두 곳에 `"private": true` 를 추가해 npm 이
publish 를 하드 거부하게 했다. 락파일은 워크스페이스의 `private` 를 기록하지
않으므로 lockfile 드리프트 없음(`npm ci` 정상).

### 4. 가드 (기계 강제)

- **신규** `apps/agent-manager/test/self-update-provenance-gate.test.mjs` (10 테스트).
  공격자가 만들 수 있는 응답 모양을 직접 먹인다 — 증명 없음 / provenance 없음 /
  위조된 `predicateType` / 비-https 번들 / JSON 아님 / 버전 위조. 배선 확인
  (검증 호출 · fail-closed · pinned spec · Windows 헬퍼) 포함. agent-manager 의
  `test` 스크립트는 `test/*.test.mjs` 글롭이라 CI(양 OS)가 자동으로 집는다.
- `apps/server/test/supply-chain-integrity-guard.test.mjs` **12 → 15**: 발행 가능한
  워크스페이스가 정확히 하나일 것, 그 tarball 이 `files: ["dist"]` 로 좁혀질 것,
  self-update 가 provenance 를 검증할 것.
- **가드가 실제로 무는지 확인**: 설치 spec 을 `@latest` 로 되돌려 재빌드 →
  배선 테스트 1건만 실패(나머지 9건 통과), 원복 후 10/10 통과.
- 회귀 없음: agent-manager 전체 스위트 **950 테스트 (948 pass / 0 fail / 2 skip)**,
  `supply-chain-integrity-guard` 15/15, `react-router-rsc-guard` 6/6, `tsc` 0 에러.

### 5. 이월 (변동 없음, 운영자 승인 필요)

`production.private` `deploy.yml` 서드파티 액션(`docker/*`, `appleboy/ssh-action`)
SHA 고정 — 브랜치 push 가 실배포를 유발하므로 여전히 승인 대기.

---

## 재검증 로그 — 2026-08-16 (`main` @ `40a131be`)

### 결론

`npm audit` 은 `main` / 발행 패키지 / 매니저 트리 전부 **0건**. 이번 발견은
advisory 가 아니라 **설치 경로**에 있었다 — git 체크아웃으로 도는 에이전트
매니저의 self-update 가 저장소 루트에서 bare `npm install` 을 돌려,
**감사한 lockfile 트리 == 매니저가 실제로 실행하는 트리** 가 성립하지 않았다.
`npm ci` 로 교체 + fail-closed + 회귀 가드로 조치 완료.

### 1. 의존성 감사 결과 (변동 없음)

| 대상 | 결과 |
| --- | --- |
| `main` (`npm audit`) | **0 vulnerabilities** (prod 272 / dev 307 / opt 63, total 580) |
| advisory 경로 카나리 (`lodash@4.17.4`) | **1 critical** — 레지스트리 advisory 조회 정상 (0건이 침묵 실패가 아님을 증명) |
| 발행 패키지 격리 트리 (`awb-agent-manager@latest`) | **0 vulnerabilities** |
| lockfile 위생 | 581 엔트리 — 비-npmjs resolve 0, integrity 누락 0, install script 5개 전부 허용목록(`@scarf/scarf`/`esbuild`/`fsevents`×3) 내 |
| provenance | `awb-agent-manager@1.6.116` 에 SLSA v1 `dist.attestations` 생존 |
| `production.private` | `package.json` / `package-lock.json` **완전 동일** (`git diff` 에 lockfile 없음). 차이는 `deploy.yml`(prod 전용) + 2026-08-15 조치(self-update provenance 게이트 · 워크스페이스 `private` · 문서)뿐 — 런타임 아티팩트 영향 없음 |
| 버전 지연 | 유일한 in-range 지연은 `turbo` 2.10.9→2.10.10 (dev 전용, advisory 없음). 락파일 재생성은 prod 재동기화(=실배포)를 강제하므로 기존 판단대로 **미조치** |

`react-router` 는 7.18.2 유지(버전 바닥 가드 통과), `overrides` 핀(`multer`
2.2.0 / `picomatch` ^4.0.4 / `js-yaml` ^5.2.3 / `@hono/node-server` ^2.0.10) 전부
advisory 없는 범위.

### 2. 발견 — git-checkout self-update 가 lockfile 을 우회했다

`apps/agent-manager/src/lib/self-update.ts` 의 git 모드 경로:

```
git fetch → origin/<branch> detached checkout → npm install → npm run build → 재실행
```

`npm install` 은 lockfile 을 **제안**으로만 취급한다. 모든 `^`/`~` 범위를 그 시점
레지스트리에 대고 다시 해결하고, 체크아웃의 `package-lock.json` 자체를 덮어쓴다.
따라서:

- CI 가 `npm ci` 로 검증하고 `npm audit` 이 0으로 승인한 트리가, self-update 후
  매니저가 올라탈 트리와 같다는 보장이 **없었다**.
- 방금 발행된 in-range 악성 패치 버전(전이 의존성 포함, 580개 중 아무거나)이
  조용히 들어온다. 그 트리는 **운영자 자격증명으로 에이전트 CLI 를 띄우는
  호스트**에서 돌고, install script 도 같이 실행된다.
- npm-global 경로는 2026-08-15 provenance 게이트가 막았지만 **git 경로는 그 게이트를
  타지 않는다** — 이쪽의 유일한 방어가 lockfile 강제였고, 그게 없었다.

이건 2026-08-09 감사가 Dockerfile runner 스테이지에서 고친 것과 **같은 결함**이다
(`RUN npm install --omit=dev` → `npm ci`). 그때 배포 이미지는 굳혔지만, 플릿의
git-checkout 매니저를 갱신하는 이 경로만 남아 있었다. 패턴 재확인: **어떤 방어를
세웠으면, 같은 명제를 깨는 다른 설치 경로가 남아 있는지 전부 훑을 것.**

### 3. 조치

`['install']` → `['ci']` (저장소 루트에서 실행하는 이유는 그대로 — monorepo 에서
`-w apps/agent-manager` 는 hoist 된 devDeps 를 항상 다시 깔지 않는다).

- **fail-closed**: `npm ci` 실패 시 예전 버전으로 계속 도는 쪽을 택한다. 검증되지
  않은 트리로 빌드/재실행까지 진행하지 않는다.
- **전제 성립**: `npm ci` 는 lockfile↔`package.json` 불일치에서 실패하는데, 바로
  앞 `adoptRemoteBranch()` 가 `origin/<branch>` 를 통째로 detached 체크아웃하므로
  둘은 같은 커밋에서 나온 짝이다. 더티 트리는 그 앞 단계가 auto-stash 한다.
- **알려진 부작용**: `npm ci` 는 `node_modules` 를 지우고 새로 깐다 — 설치 중에는
  이 체크아웃의 `node_modules` 를 symlink 로 공유하는 워크트리도 잠시 비어 보인다.
  self-update 는 어차피 매니저 재실행으로 끝나므로 그 중단 구간은 이미 전제되어 있다.
- 관리자 UI 문구(`AgentManagerPage.tsx`)의 "git pull + npm install + build" 도
  실제 동작에 맞춰 `npm ci` 로 정정.

### 4. 가드 (기계 강제)

`apps/server/test/supply-chain-integrity-guard.test.mjs` **15 → 16**: git-checkout
self-update 가 `npm ci` 로만 설치하고(로컬 설치용 `['install']` spawn 금지 — 주석
속 언급이나 provenance 게이트가 붙은 `npm install -g` 는 별개), 설치 자체는 여전히
존재하며(가드가 죽은 채 초록불 내는 것 방지), 실패 시 fail-closed 인지 확인.

- **가드가 실제로 무는지 확인**: `['ci']` 를 `['install']` 로 되돌리면 새 테스트
  1건만 정확히 실패, 원복 후 16/16 통과.
- 회귀 없음: agent-manager 전체 스위트 **950 테스트 (948 pass / 0 fail / 2 skip)**,
  `supply-chain-integrity-guard` 16/16, `react-router-rsc-guard` 6/6,
  agent-manager `tsc` 빌드 통과, client `tsc` 0 에러.

### 5. 이월 (변동 없음, 운영자 승인 필요)

`production.private` `deploy.yml` 서드파티 액션(`docker/*`, `appleboy/ssh-action`)
SHA 고정 — 브랜치 push 가 실배포를 유발하므로 여전히 승인 대기.

---

## 재검증 로그 — 2026-08-17 (`main` @ `df4c5961`)

의존성은 여전히 깨끗했고, 발견은 **fs-browser 스코프의 fail-open** 이었다.

### 1. 정기 점검 (모두 통과, 변동 없음)

| 항목 | 결과 |
| --- | --- |
| `npm audit` (main) | **0 vulnerabilities** (prod 272 / dev 307 / opt 63, total 580) |
| 카나리아 (`lodash@4.17.4`) | 1 critical 검출 — 어드바이저리 경로 살아있음 확인 |
| lockfile 위생 | 581 엔트리, 비-npmjs 0 (워크스페이스 link 3건 제외), integrity 누락 0, install script 5건 전부 allowlist |
| publish provenance | `awb-agent-manager@1.6.117` SLSA v1 증명 유지 |
| `production.private` | `package.json`/`package-lock.json`/`Dockerfile` **바이트 동일** — 런타임 드리프트 없음 |
| 기존 가드 | supply-chain 16/16, react-router 6/6 |

`main` 이 전날 감사 커밋(`df4c5961`)에서 전진하지 않았으므로 새 의존성 발견은
기대할 수 없었다. 그래서 **이전 감사들이 건드리지 않은 표면**을 골라 들어갔다 —
AWB 서버가 SSE `fs_request` 로 구동하는 reverse-RPC, 즉 매니저 호스트의 파일시스템.

### 2. 발견 — 운영자가 지정한 스코프가 조용히 증발하는 두 경로

`fs_browser.roots` 미설정 시 호스트 전체 브라우징은 ST-7 의 **의도된 기본값**이라
그대로 둔다. 문제는 운영자가 roots 를 **명시했는데도** 그 정책이 사라지던 두 지점이다.

1. **`fs-browser.ts` `resolveRootsSync()` — 설정한 roots 가 하나도 realpath 되지
   않으면 "falling back to unrestricted browsing".** 마운트 해제, 디렉터리 개명,
   아직 생성 전인 경로 같은 *일시적* 사유로 confinement 가 통째로 풀린다. 스코프
   판정이 `this.roots.length > 0 && !inScope(...)` 라서 "해결된 root 0개" 가
   "스코프 설정 없음 = 전부 허용" 으로 읽혔다. 이 상태에서 열리는 것:
   `~/.ssh/id_*`, `~/.npmrc`(NPM_TOKEN), `~/.config/awb-agent-manager/config.json`
   (매니저의 AWB 자격증명) — 즉 이전 감사들이 쌓아온 공급망 방어의 **열쇠**들이다.
2. **`event-dispatcher.ts` lazy-construct 폴백이 `new FsBrowser(this.#config, null)`.**
   main.ts 배선이 빠진 순간 설정된 roots 를 통째로 버리고 무제한으로 뜬다.
   `fs_browser` 가 `AwbConfig` 에 타입으로 없고 `(config as any)` 로만 읽히는 탓에
   이 `null` 이 타입 검사에 걸리지 않았다.

### 3. 조치 — fail-closed + 자동 복구

- 스코프 판정을 `roots.length` 가 아니라 **`hasExplicitRoots`** 기준으로 변경.
  운영자가 좁히겠다고 선언했으면, 좁히지 못할 때는 **아무것도 내주지 않는다.**
- 거부는 `realpath` **이전**에 수행 — 스코프 불능 상태에서 ENOENT/성공 차이로
  스코프 밖 경로의 존재 여부가 새는 것까지 막는다.
- fail-closed 의 대가(일시 장애 시 picker 영구 정지)는 **요청마다 재해결**
  (`ensureRootsResolved()`)로 상쇄 — 마운트가 돌아오면 스스로 복구된다.
- `roots` op 이 스코프 불능일 때 `$HOME`/cwd 를 광고하던 것도 제거 (빈 목록 반환).
  운영자가 일부러 배제한 지점을 picker 시작점으로 건네주면 안 된다.
- dispatcher 폴백이 `(this.#config as any)?.fs_browser` 를 넘기도록 수정.

### 4. 가드 (기계 강제)

신규 `apps/agent-manager/test/fs-browser-scope.test.mjs` **10건** — 이 표면은
그동안 테스트가 **0건**이었다. 동작 8건(in/out-of-scope, 미해결 스코프 전면 거부,
빈 roots 광고, 자동 복구, symlink 탈출, mkdir name traversal, 기본값 무제한 유지,
상대경로 거부) + 소스 가드 2건(무제한 폴백 부활 금지, dispatcher 폴백의 roots 보존).

- **가드가 실제로 무는지 확인**: 수정 원복 시 정확히 **5건 실패**(그중
  "미해결 스코프 전면 거부" 는 스코프 밖 비밀 파일 읽기가 `ok:true` 로 성공 —
  취약점이 실재했음을 증명), 복원 후 10/10 통과.
- 회귀 없음: agent-manager 전체 스위트 **960 테스트 (958 pass / 0 fail / 2 skip)**,
  supply-chain 16/16, react-router 6/6.

### 5. 이월 (변동 없음, 운영자 승인 필요)

`production.private` `deploy.yml` 서드파티 액션 SHA 고정 — 브랜치 push 가 실배포를
유발하므로 여전히 승인 대기. 이번 변경은 agent-manager 전용이라 webapp 런타임
영향이 없어 `production.private` 병합은 하지 않았다.

---

## 재검증 로그 — 2026-08-21 (`main` @ `baa7a156`)

의존성 자체는 깨끗했다. 이번 발견은 **감사의 시간축** 이다 — 지금까지 쌓아온
게이트가 전부 *이벤트 구동* 이라, 우리가 코드를 건드리지 않는 기간은 아무도
보지 않는 구간이었다.

### 1. 정기 점검 (모두 통과, 변동 없음)

| 항목 | 결과 |
| --- | --- |
| `npm audit` (main) | **0 vulnerabilities** (prod 272 / dev 307 / opt 63, total 580) |
| `npm audit --omit=dev` | **0 vulnerabilities** |
| 카나리아 (`lodash@4.17.15` + `minimist@1.2.0`) | 1 critical + 1 high 검출 — 어드바이저리 경로 살아있음 확인 |
| lockfile 위생 | 581 엔트리, 비-registry resolved **0**, 평문 http **0**, integrity 누락 **0** |
| install script | 3건 (`esbuild`/`fsevents`/`@scarf/scarf`) 전부 allowlist 내 |
| 액션 SHA 고정 | `uses:` 14건 전부 커밋 SHA |
| 메이저 뒤처짐 | `npm outdated` 24건 중 **메이저 뒤처짐 0건** (react 18→19, typeorm 0.3→1.1 은 기능 업그레이드로 보안 무관) |
| `production.private` | `package.json`/`package-lock.json`/`Dockerfile` **바이트 동일** — 런타임 드리프트 없음 |
| 기존 가드 | supply-chain 16/16, react-router 6/6, ci-branch-coverage 6/6 |

**배포 아티팩트 관점 추가 점검** — 호스트는 `npm i -g awb-agent-manager` 로
설치하므로, 실제 깔리는 트리는 **우리 lockfile 이 아니라** `^` 범위의 최신 재해결
결과다. 그 트리를 따로 감사했다: `awb-agent-manager@1.6.127` (97 패키지) **0건**.
다만 둘은 실제로 갈린다 — `smol-toml` 은 lockfile 1.7.1 / 신규 설치 1.8.0. 오늘은
양쪽 다 깨끗하지만, 이 차이는 "CI 초록 ≠ 호스트 안전" 이 될 수 있는 지점이므로
기록해 둔다.

### 2. 이월 항목 해소 확인 — `deploy.yml` 액션 SHA 고정

2026-08-16 이후 "운영자 승인 대기" 로 이월돼 있던 항목이다. `origin/production.private`
의 `deploy.yml` 을 직접 확인한 결과 서드파티 액션 5건(`actions/checkout`,
`docker/setup-buildx-action`, `docker/login-action`, `docker/build-push-action`,
`appleboy/ssh-action`)이 **전부 커밋 SHA 로 고정돼 있다** — 해소됐다.

회귀 방어도 이미 붙어 있다: `deploy.yml` 은 `production.private` 에만 있는 파일이고,
2026-08-20 감사가 그 브랜치를 `ci.yml` push 트리거에 넣었으므로, 그 브랜치에서 도는
`audit-action-pins.mjs` 가 `.github/workflows/` 전체를 훑으며 `deploy.yml` 도 함께
검사한다.

### 3. 발견 — 의존성 감사에 시간축이 없었다

`ci.yml` 의 트리거는 `pull_request` / `push(main, production.private)` /
`workflow_dispatch` — **전부 이벤트 구동**이다. 그런데 `npm audit` 이 판정하는 건
"우리 lockfile 이 바뀌었는가" 가 아니라 **"이 버전에 대해 advisory 가 새로 나왔는가"**
이고, 그 둘은 완전히 독립적이다. 의존성을 한 줄도 건드리지 않아도 어제까지 깨끗하던
버전에 오늘 CVE 가 붙는다.

즉 이벤트 구동만으로는 **"누군가 의존성을 건드리는 다음 push"** 까지 새 advisory 를
아무도 평가하지 않는다. 이 저장소에서 lockfile 이 몇 주씩 그대로인 구간이 실제로
있었고, 그 사이에도 배포는 계속 나갔다. 지금까지 그 공백을 메운 것은 사람/에이전트가
생각날 때 돌리는 수동 감사뿐이었다 — 즉 이 문서 자체가 그 우회로였다.

두 번째 층: GitHub 의 `schedule` 트리거는 **기본 브랜치에서만** 돈다. cron 을 그냥
달면 `main` 의 lockfile 만 매일 보게 되는데, 정작 NAS 에서 돌고 있는 트리는
`production.private` 이고 그쪽은 여전히 push 때만 감사된다.

### 4. 조치

- **`ci.yml` 에 `schedule: - cron: '17 4 * * *'`**(13:17 KST) 추가 — 매일
  `dependency-audit` 만 돈다.
- **무거운 잡 5개**(`chat-join-grep-guard`, `agent-manager-tests`, `client-tests`,
  `server-tests`, `postgres-dialect-matrix`)에 `github.event_name != 'schedule'`
  추가 — 같은 커밋이 이미 push 에서 전체 매트릭스를 통과했으므로 매일 다시 태우지
  않는다. cron 이 태우는 건 `npm ci` 조차 하지 않는 수 초짜리 감사 잡 하나뿐이다.
- **`scripts/audit-deploy-branch-deps.mjs` 신규** (schedule 전용 스텝) — 배포 브랜치의
  `package.json`/`package-lock.json` 만 꺼내 격리된 임시 디렉터리에서 `npm audit`.
  `npm ci` 를 하지 않아 "취약점을 찾는 잡이 그 취약점의 install script 를 먼저
  실행하는" 순서 문제가 없다. lockfile 이 현재 브랜치와 바이트 동일하면 '동일함을
  증명하고 스킵'. fetch 실패·lockfile 판독 실패는 **fail-closed** — "확인 못 했다"
  를 "문제 없다" 로 바꿔 읽는 게 이 계열 가드의 가장 위험한 실패 모드다.
- `audit-ci-branch-coverage.mjs` 에서 `deployBranches()` / `KNOWN_DEPLOY_BRANCHES`
  를 export — 두 가드가 **같은 배포 브랜치 목록**을 보게 해 불변식이 갈라지지 않게 했다.

### 5. 가드 (기계 강제)

**`scripts/audit-cron-coverage.mjs` 신규** — `dependency-audit` 스텝으로 편입.
두 가지를 강제한다: (1) `schedule:` 트리거가 살아 있는가, (2) `dependency-audit`
을 뺀 모든 잡이 `github.event_name != 'schedule'` 로 스킵되는가.

(2)를 굳이 가드하는 이유: 조건이 잡마다 반복되는 형태라 새 잡을 추가하는 사람이
빠뜨리기 쉽고, **빠뜨려도 CI 는 초록이라 아무도 모른다** — 비용/노이즈로만 새는
침묵형 회귀다. 여기서 FAIL 시켜 "이 잡을 cron 에서 돌릴 것인가" 를 명시적 결정으로
만든다(의도된 경우 `CRON_ONLY_JOBS` 에 추가).

**`apps/server/test/cron-coverage-guard.test.mjs` 신규 6건** — 가드 자신의 파서를
단언한다. `jobConditions()` 가 잡을 하나도 못 읽으면 검사 대상이 없어 **조용히
통과**하기 때문이다(그래서 main() 에도 "잡 0개면 FAIL" 을 뒀다).

**가드가 실제로 무는지 확인**:
- `schedule:` 블록 제거 + 잡 하나의 스킵 조건 제거 → `audit-cron-coverage.mjs`
  가 정확히 그 2건을 짚고 `exit 1`. 원복 후 통과.
- `audit-deploy-branch-deps.mjs` 의 **실제 감사 경로 실행 확인**: 로컬 lockfile 을
  1바이트 바꿔 '동일 스킵' 을 무력화 → `production.private` lockfile 을 꺼내
  진짜 `npm audit` 실행, 통과 보고. (`npm audit --audit-level=moderate` 는
  취약 트리에서 exit 1 이며 카나리아로 확인 → `execFileSync` 가 throw 하는 FAIL
  경로가 실배선돼 있다.)
- 워크플로 YAML 파싱 검증: `ci.yml` / `publish-agent-manager.yml` 둘 다
  `js-yaml` 로 로드 성공, 트리거 4종(`pull_request`/`push`/`schedule`/
  `workflow_dispatch`)·잡 6개·조건 5개 확인.
- 로컬 회귀 확인: supply-chain 16/16, ci-branch-coverage 6/6, cron-coverage 6/6,
  react-router 6/6, 기존 가드 스크립트 5개 전부 PASS.
- **CI 전체 확인(그리고 로컬만으로는 못 잡은 것 하나)**: 첫 푸시(`4ee954c7`)에서
  `apps/server full test suite` 가 red 였다 — `test-registration-completeness`
  가드가 신규 `cron-coverage-guard.test.mjs` 를 "package.json `test` 스크립트에
  없어 `npm test` 가 조용히 건너뛰는 고아 테스트"(ticket 0b4f089d 버그 계열)로
  잡았다. 관련 가드만 골라 돌린 로컬 실행으로는 드러나지 않는 종류다. `686ccd56`
  에서 등록해 해소했고, 그 커밋의 CI 는 **7개 잡 전부 success**.
- `dependency-audit` 잡 스텝 실측(`686ccd56`): npm audit / install-script /
  액션 SHA / 배포 브랜치 커버리지 / **정기 감사 커버리지** 전부 success,
  **배포 브랜치 lockfile 재감사는 skipped** — push 이벤트에서 의도대로 건너뛴다.

### 6. 이월

없음 — 2026-08-16 부터 이월돼 온 `deploy.yml` SHA 고정 건이 위 2절에서 해소됐다.

## 재검증 로그 — 2026-08-22 (`main` @ `e0235425`)

### 결론

의존성 자체는 또 깨끗했다 — `main`, 배포 브랜치, 발행 트리 전부 0건. 이번 발견은
**감사 대상의 정체성**이다: 지금까지 모든 게이트가 `package-lock.json` 을 봐 왔는데,
라이브 호스트가 실제로 돌리는 트리는 그 lockfile 이 아니다. 2026-08-21 감사가
`smol-toml` 1건으로 관측하고 "기록해 둔다"로 넘긴 항목인데, 오늘 측정해 보니
**10개 패키지**였고 그중 하나는 메이저까지 갈려 있었다.

### 1. 정기 점검 (모두 통과, 변동 없음)

| 항목 | 결과 |
| --- | --- |
| `npm audit` (main) | **0 vulnerabilities** (prod 272 / dev 307 / opt 63, total 580) |
| `npm audit --omit=dev` | **0 vulnerabilities** |
| 카나리아 (`lodash@4.17.15` + `minimist@1.2.0`) | 1 critical + 1 high 검출 — 어드바이저리 경로 살아있음 확인 |
| lockfile 위생 | 581 엔트리, 비-registry resolved **0**, 평문 http **0**, integrity 누락 **0** |
| install script | 3건 (`esbuild`/`fsevents`/`@scarf/scarf`) 전부 allowlist 내 |
| 액션 SHA 고정 | `uses:` 14건 전부 커밋 SHA |
| `production.private` | `package.json`/`package-lock.json`/`Dockerfile`/`turbo.json` **바이트 동일** — 의존성 드리프트 없음 |
| 기존 가드 | supply-chain 16/16, ci-branch-coverage 6/6, cron-coverage 6/6 (총 28/28) |

**배포 브랜치 드리프트 실측** — `origin/main` ↔ `origin/production.private` 는 61개
파일이 갈려 있지만, 의존성 축은 전부 동일하다. 갈린 것 중 매니페스트는
`apps/server/package.json` / `apps/client/package.json` 2개뿐이고, 그 diff 는 **전부
`test` / `posttest` 스크립트의 테스트 목록** — prod 가 main 보다 뒤처져 있어 신규
테스트가 아직 안 들어간 것이다. `dependencies` 블록은 양쪽 동일. 즉 이번에도 런타임
드리프트는 없다.

**메이저 뒤처짐** — `undici` 가 7.29.0 인데 상류 최신은 8.10.0 이다(8.0.0 은 2026-04-02).
다만 7.29.0 은 **7.x 최신이고 2026-07-24 에 나왔다**(8.9.0 과 같은 날) — 7 계열이
아직 유지보수 중이라는 뜻이라 보안 사유의 강제 업그레이드 대상은 아니다. 기존
이월(react 18→19, typeorm 0.3→1.1)과 같은 성격으로 둔다.

### 2. 발견 — 우리는 호스트가 돌리지 않는 트리를 감사해 왔다

`agent-manager` 는 라이브 호스트에 `npm i -g awb-agent-manager` 로 설치된다.
**그 경로는 우리 `package-lock.json` 을 읽지 않는다** — npm 이 발행 패키지의
`^` 범위를 그 시점 레지스트리에서 새로 해석한다. 그래서 CI 가 판정한 트리와
호스트가 돌리는 트리는 애초에 다른 객체다.

실패 모드가 조용하다:

> `^` 로만 닿는 버전에 advisory 가 붙는다 → lockfile 은 그 버전을 가리키지 않으므로
> `npm audit` 은 계속 0건 → **CI 는 영원히 초록인데 모든 라이브 호스트는 취약하다.**

기존 게이트 중 어느 것도 이 축을 보지 않는다. lockfile 감사(main)·배포 브랜치
lockfile 재감사·install-script 허용목록·액션 SHA 고정은 전부 lockfile 축이거나
워크플로 축이다. 발행 워크플로(`publish-agent-manager.yml`)도 `npm ci`(=lockfile)로
빌드할 뿐, **소비자가 무엇을 해석하게 될지는 보지 않는다.**

2026-08-21 감사가 이 지점을 `smol-toml` 1건(lockfile 1.7.1 / 신규 설치 1.8.0)으로
관측하고 "CI 초록 ≠ 호스트 안전이 될 수 있는 지점" 이라 적어 뒀지만 가드는 붙이지
않았다. 오늘 실제로 해석해서 세어 보니 **10건**이다:

| 패키지 | lockfile | 호스트가 받는 버전 |
| --- | --- | --- |
| `type-is` | 1.6.18 | **2.1.0** (메이저 차이) |
| `ip-address` | 10.4.0 | 10.5.0 |
| `jose` | 6.2.8 | 6.2.10 |
| `hono` | 4.13.0 | 4.13.3 |
| `@hono/node-server` | 2.1.0 | 2.1.1 |
| `ajv` | 8.18.0 | 8.20.0 |
| `smol-toml` | 1.7.1 | 1.8.0 |
| `content-type` | 2.0.0 | 2.1.0 |
| `eventsource-parser` | 3.1.0 | 3.1.1 |
| `negotiator` | 1.0.0 | 1.1.0 |

목록의 성격이 문제다 — `ip-address`(과거 SSRF advisory 3건으로 이 문서 첫 절에서
올린 바로 그 패키지), `jose`(JWT 검증), `hono`/`@hono/node-server`(과거
GHSA-frvp-7c67-39w9 로 root override 를 건 패키지), `ajv`. 하필 이 저장소가
지금까지 취약점을 실제로 맞았던 패키지들이 그대로 드리프트 목록에 있다.
**오늘 기준 이 10개 버전은 전부 깨끗하지만, 어떤 게이트도 그걸 확인한 적이 없었다** —
오늘 이 감사가 처음이다.

### 3. 조치 — `scripts/audit-published-deps.mjs` 신규

lockfile 이 아니라 **해석 결과**를 감사한다. 두 질문을 분리해서 각각 답한다:

- **live** — 지금 `npm i -g awb-agent-manager` 하면 뭐가 깔리는가. 레지스트리
  `latest` 를 그대로 해석 → **지금 이 순간 호스트에 떠 있는 트리**(93 패키지).
- **next** — 워크스페이스 매니페스트의 선언 범위는 뭘로 해석되는가 →
  **다음 publish 가 호스트에 넘길 트리**(92 패키지).

둘은 갈릴 수 있다. `latest` 는 과거 커밋에서 발행됐으므로 그때의 범위를 들고 있고
워크스페이스는 지금의 범위를 들고 있다 — "오늘 호스트가 안전한가" 와 "다음 배포가
안전한가" 는 다른 질문이라 둘 다 답해야 한다. (오늘은 양쪽 범위가 동일했다.)

설계는 기존 감사 스크립트 규약을 따랐다:

- **설치하지 않는다.** `npm install --package-lock-only --ignore-scripts` 로 해석만
  하고 그 lockfile 에 `npm audit`. "취약점을 찾는 잡이 그 취약점의 install script 를
  먼저 실행하는" 순서 문제가 원천적으로 사라진다.
- **fail-closed.** 네트워크·해석·audit 어느 단계가 실패해도 통과시키지 않는다.
- **드리프트를 침묵시키지 않는다.** 통과하더라도 위 표를 매 실행 로그에 남긴다.
  "오늘은 둘 다 깨끗" 이 조용히 지나가면 다음 사람이 이 구멍의 존재를 모른다 —
  실제로 2026-08-21 에 그렇게 지나갔다.

### 4. 배선 — 싼 층은 항상, 비싼 층은 cron

전체 모드는 레지스트리를 때리므로 매 PR 마다 돌리면 CI 가 비-hermetic 해지고
레지스트리 blip 이 곧 red 다. 그래서 `schedule` 전용으로 뒀다(배포 브랜치 lockfile
재감사와 같은 층). 그런데 그렇게만 두면 **범위를 넓히는 PR**(`^1.7.0` → `*`)이 최대
24시간 방치된다 — 범위 확장은 이 구멍의 폭을 직접 키우는 변경이라 PR 시점에 막아야
하고, 그 판정은 순수 문자열이라 오프라인으로 가능하다.

그래서 두 스텝으로 나눴다:

| 스텝 | 트리거 | 하는 일 |
| --- | --- | --- |
| `발행 패키지 선언 범위 가드` (`--offline`) | **항상** | 선언 범위에 상한이 있는가. `*`/`x`/`""`/`latest`/`>=` 단독/비-레지스트리 스펙(`git:`/`file:`/`https:`) 거부 |
| `발행 트리 재감사` | `schedule` | live·next 양쪽 실제 해석 + `npm audit` + 드리프트 리포트 |

상한이 없으면 업스트림의 임의 메이저가 우리 승인 없이 호스트에 들어올 수 있고,
그 트리는 **어떤 lockfile 게이트에도 잡히지 않는다** — 이 감사의 발견 그 자체다.

### 5. 가드 (기계 강제)

**`apps/server/test/published-deps-audit-guard.test.mjs` 신규 10건.**

가드 스크립트 자신의 **판정 로직**을 단언한다. 실패 모드가 비대칭이기 때문이다:

- 네트워크 층(`resolveAndAudit`)이 깨지면 → throw 하고 fail-closed 로 죽는다. 시끄럽다.
- **범위 판정 층(`rangeProblem`)이 느슨해지면 → 조용히 전부 통과한다.** `*` 를
  "상한 있음" 으로 잘못 읽어도 CI 는 초록이고, 그 순간 이 가드는 존재하지만
  아무것도 막지 않는 상태가 된다.

같은 이유로 `main()` 에 **"런타임 의존성 0개면 FAIL"** 을 뒀다 — 매니페스트 구조가
바뀌어 파서가 아무것도 못 읽어도 "검사 대상 0개" 는 통과처럼 보인다(2026-08-21
`jobConditions()` 건과 같은 계열).

마지막 테스트는 **ci.yml 배선 자체**를 단언한다. 스크립트만 있고 호출부가 없으면
가드 전체가 장식이 되는데 그 상태도 CI 는 초록이다.

**가드가 실제로 무는지 확인** (전부 실측):

- 범위 판정 22 케이스 표 검증 — `^1.2.3`/`~1.2.3`/`1.2.3`/`=1.2.3`/`1.x`/`1`/`1.2`/
  `>=1.0.0 <2.0.0`/`1.0.0 - 2.0.0`/`^1.0.0 || ^2.0.0` 통과, `*`/`x`/`X`/`""`/`latest`/
  `>=1.0.0`/`>1.0.0`/`^1.0.0 || >=3`/`github:`/`git+https:`/`file:`/`link:`/`https:` 거부.
- 실제 매니페스트의 `smol-toml` 을 `^1.7.0` → `>=1.7.0` 으로 넓힘 → `--offline` 이
  정확히 그 1건을 짚고 `exit 1`. 원복 후 통과.
- `dependencies` 를 `{}` 로 비움 → "검사 대상 0개" 를 통과로 읽지 않고 `exit 1`.
- 취약 트리 실행 경로 확인 — `resolveAndAudit` 에 `lodash@4.17.15` 를 물림 →
  실제 해석 후 `npm audit` 이 high 검출, throw 하는 FAIL 경로가 실배선돼 있음.
- ci.yml 에서 `--offline` 스텝 제거 → 배선 테스트가 정확히 그 1건으로 red. 원복 후 10/10.
- YAML 파싱 검증: `ci.yml`/`publish-agent-manager.yml` 둘 다 `js-yaml` 로드 성공,
  트리거 4종·잡 6개, `dependency-audit` 스텝 10개(신규 2개 포함, schedule 조건 2건).
- 로컬 회귀: supply-chain / ci-branch-coverage / cron-coverage / react-router
  **28/28 pass**, 감사 스크립트 5개 전부 PASS.
- **`test-registration-completeness` 4/4 pass** — 2026-08-21 에 CI 를 red 로 만든
  "package.json `test` 스크립트에 없는 고아 테스트"(ticket 0b4f089d 계열)를 이번엔
  로컬에서 미리 확인했다. 신규 테스트는 `test` 스크립트의 `cron-coverage-guard`
  바로 뒤에 등록돼 있다(같은 감사 계열 가드끼리 인접).

### 6. 이월 (변동 없음, 운영자 판단 필요)

- `react` 18→19, `typeorm` 0.3→1.1, `@hello-pangea/dnd` 17→18, `undici` 7→8 —
  전부 기능 메이저이고 보안 사유 없음. 현 버전은 각 계열의 최신이며 advisory 0건.

## 재검증 로그 — 2026-08-23 (`main` @ `857d10f4`)

### 결론

의존성 자체는 또 깨끗했다 — `main`, 배포 브랜치, 발행 트리(live/next) 전부 0건.

이번 발견은 **어제 넓힌 감사 대상에서 한 축이 빠져 있었다**는 것이다. 2026-08-22
감사가 "lockfile 이 아니라 호스트가 받는 트리를 봐야 한다" 를 세우고 그 트리에
`npm audit` 을 붙였는데, 그 트리에 대해 물어야 할 질문은 두 개였다. advisory 는
붙였고 **install script 는 빠뜨렸다** — 그런데 둘 중 더 빠르고 더 직접적인 쪽은
후자다. CVE 가 하나도 없어도 서드파티 `postinstall` 하나면 모든 라이브 호스트에서
매니저 권한으로 임의 코드가 돈다.

### 1. 정기 점검 (모두 통과, 변동 없음)

| 항목 | 결과 |
| --- | --- |
| `npm audit` (main) | **0 vulnerabilities** (prod 276 / dev 307 / opt 85, total 606) |
| `npm audit --omit=dev` | **0 vulnerabilities** |
| 카나리아 (`lodash@4.17.15` + `minimist@1.2.0`) | 1 critical + 1 high 검출 — 어드바이저리 경로 살아있음 확인 |
| lockfile 위생 | 606 엔트리, 비-registry resolved **0**, 평문 http **0**, integrity 누락 **0** |
| install script (lockfile 축) | 3건 (`esbuild`/`fsevents`/`@scarf/scarf`) 전부 allowlist 내 |
| 액션 SHA 고정 | `uses:` 14건 전부 커밋 SHA |
| 발행 트리 감사 (live/next) | 96 / 92 패키지, moderate 이상 **0건** |
| `production.private` | `package.json`/`package-lock.json`/`Dockerfile`/`turbo.json`/워크스페이스 매니페스트 3종 **전부 바이트 동일** — 의존성 드리프트 없음 |
| 기존 가드 | supply-chain 16/16, ci-branch-coverage 6/6, cron-coverage 6/6, published-deps 10/10 |

**배포 브랜치 드리프트 실측** — `origin/main` ↔ `origin/production.private` 는 6개
파일만 갈려 있고(`deploy.yml` + CLI 런타임 프로파일 관련 5개) **의존성 축은 전혀
갈리지 않는다**. 어제 갈려 있던 `apps/server/package.json` / `apps/client/package.json`
(테스트 목록 차이)도 그 사이 동기화돼 지금은 바이트 동일이다.

**발행 트리 드리프트** — 어제 10건이었고 오늘 **11건**이다(`fast-uri` 3.1.5 → 3.1.6
추가). 여전히 lockfile 이 가리키지 않는 버전들이고, 여전히 전부 깨끗하다. 이 표를
매 실행 로그에 남기는 이유는 2026-08-22 절에 적은 그대로다.

**메이저 뒤처짐** — 변동 없음. `undici` 7.29.0 은 7.x 최신이고 7 계열이 유지보수
중이므로 보안 사유의 강제 업그레이드 대상이 아니다(2026-08-22 판단 유지).

### 2. 발견 — 해석된 트리를 advisory 로만 봤고, install script 로는 보지 않았다

어제 세운 사실: **`npm i -g awb-agent-manager` 는 우리 lockfile 을 읽지 않는다.**
호스트가 받는 트리는 그 시점 레지스트리에서 `^` 범위를 새로 해석한 별개의 객체다.

그 트리에 대해 물어야 할 질문은 두 개인데 하나만 물었다:

| 축 | 무엇을 묻는가 | lockfile 트리 | **해석된(호스트) 트리** |
| --- | --- | --- | --- |
| advisory | 알려진 취약점이 있는가 | `npm audit` (오래전부터) | `audit-published-deps.mjs` (2026-08-22) |
| **install script** | **설치할 때 무엇이 실행되는가** | `audit-install-scripts.mjs` | **아무것도 없었다** |

`scripts/audit-install-scripts.mjs` 는 정확히 이 축을 허용목록으로 강제한다 —
그런데 첫 줄이 `readFileSync(resolve(root, 'package-lock.json'))` 이다. 즉
**어제 "다른 객체" 라고 확인한 바로 그 파일**을 읽는다. 그래서 CI 러너의 트리는
지켜지고 라이브 호스트의 트리는 지켜지지 않았다.

이 축의 실패 모드가 advisory 보다 나쁜 이유:

> advisory 는 취약점이 **발견되고 공시된 뒤에야** 붙는다. install script 는 그런
> 지연이 없다 — 탈취된 패키지가 퍼지는 데 필요한 건 publish 한 번이고, 그 순간부터
> `npm i -g` 하는 모든 호스트에서 코드가 돈다. CVE 번호는 한참 뒤에 붙거나 안 붙는다.

그리고 실행 경로가 실제로 열려 있었다. `self-update.ts` 의 전역 설치 두 곳
(POSIX 경로 / Windows detached 헬퍼) 모두 `npm install -g <spec>` 을 플래그 없이
실행한다 — npm 기본값은 **lifecycle script 실행**이다. 2026-08-15 에 붙인 SLSA
provenance 게이트는 **우리 tarball 의 출처**를 보증할 뿐, 그 아래 95개 전이
의존성이 설치 시 무엇을 실행하는지에 대해서는 아무 말도 하지 않는다.

**실측** — 오늘 기준 발행 트리(96 패키지)의 install-script 패키지는 **0개**다.
즉 지금 뚫려 있는 건 아니다. 뚫려 있는 것은 **그 0 을 아무도 확인하지 않는다**는
사실이고, 0 이 1 이 되는 데 우리 커밋은 한 줄도 필요 없다.

### 3. 조치 — 탐지(cron)와 차단(실행 시점) 2겹

**(a) 탐지 — `scripts/audit-published-deps.mjs` 에 install-script 축 추가**

이미 해석된 lockfile 을 들고 있으므로 추가 네트워크 비용이 0이다. `npm install
--package-lock-only` 는 설치하지 않지만 packument 에서 `hasInstallScript` 를
lockfile 에 채워 넣는다 — 스크립트를 **실행하지 않고** "진짜로 깔면 무엇이
실행되는가" 를 읽어낼 수 있다(실측 확인: `esbuild@0.25.0` 을 그 모드로 해석하면
`hasInstallScript: true` 가 그대로 들어온다). live/next 양쪽에 대해 판정하고,
통과하더라도 `install script 0개` 를 로그에 남긴다.

허용목록(`PUBLISHED_TREE_INSTALL_SCRIPTS_ALLOWED`)은 **의도적으로 비어 있고,
lockfile 축의 ALLOWED 와 별개 집합이다.** 빌드 체인이 `esbuild` 의 postinstall 을
정당하게 필요로 한다는 사실은 라이브 호스트에서 임의 코드가 도는 것을 정당화하지
않는다. 실측 0개이므로 빈 집합이 희망이 아니라 현재 상태다.

**(b) 차단 — self-update 전역 설치에 `--ignore-scripts`**

탐지만 두면 cron 층이라 최대 24시간 방치된다. 실행 시점에서 막는 층이 따로 필요하다.
`self-update.ts` 의 두 호출부(POSIX / Windows 헬퍼) 모두에 `--ignore-scripts` 를 붙였다.

깨지는 것이 없음을 실측으로 확인했다:

- 격리된 prefix 에 `npm install -g --prefix /tmp/... --ignore-scripts awb-agent-manager@latest`
  → 96 패키지 설치, `bin/awb-agent-manager` 심링크 정상 생성, `--version` 이
  `1.6.148` 출력. **bin 링크는 lifecycle script 가 아니라 npm 코어 동작**이라
  이 플래그의 영향을 받지 않는다.
- 발행 tarball 의 `package.json` 확인 — `preinstall`/`install`/`postinstall` 없음.
  `prepublishOnly` 는 publish 시점에 소스 트리에서만 돌고 소비자 설치와 무관하다.

**(c) 운영자가 손으로 치는 경로도 같이 맞췄다**

부트스트랩(`npm i -g awb-agent-manager`)은 우리가 플래그를 넣을 수 없는 경로다 —
문서에 있는 명령이 곧 그 경로다. `apps/agent-manager/README.md`, `docs/agent-manager.md`,
그리고 Admin UI 가 "수동 업그레이드" 안내로 띄우는 문자열
(`AgentManagerPage.tsx` 3곳)을 `npm i -g --ignore-scripts …` 로 통일했다.
UI 문자열 2개는 자동 업데이트가 **실제로 실행하는 명령**을 설명하는 자리라,
그대로 뒀으면 오늘부로 사실과 다른 안내가 된다.

### 4. 가드 (기계 강제)

`apps/server/test/published-deps-audit-guard.test.mjs` 에 **6건 추가** (10 → 16).
새 파일을 만들지 않았으므로 `package.json` `test` 등록은 이미 돼 있다(2026-08-21
고아 테스트 계열 회귀 없음 — `test-registration-completeness` 4/4 확인).

- `installScriptPackages()` 파싱 — 중첩 경로/스코프 이름 추출, `link` 엔트리 제외.
- `hasInstallScript` 없는 트리를 **0개로 읽는가** (거짓 양성 없음).
- `disallowedInstallScripts()` 가 허용목록을 **이름 정확 매칭**으로만 빼는가.
- 허용목록이 **지금 비어 있는가** — 항목이 생기면 여기서 멈춰 세운다.
- **self-update 의 전역 설치 호출부가 전부 `--ignore-scripts` 를 쓰는가.**
  호출부를 하나도 못 찾으면 "검사 대상 0개" 로 조용히 통과하므로 `>= 2` 를 함께 단언한다.
- **결합 강제** — 허용목록이 비어 있지 않은데 `--ignore-scripts` 가 남아 있으면 FAIL.
  두 결정은 반대 방향으로 묶여 있다: 허용목록에 이름을 넣는다는 건 "이 패키지는
  install script 가 필요하다" 는 뜻인데 `--ignore-scripts` 는 그걸 건너뛴다.
  그대로 두면 호스트에 **조용히 깨진 트리**가 깔린다. 사람 기억 대신 여기서 막는다.

**기존 가드 1건 수정** — `supply-chain-integrity-guard.test.mjs` 의 liveness 단언이
전역 설치 argv 를 `['install', '-g', installSpec]` 로 **정확히** 고정하고 있어
`--ignore-scripts` 삽입에 깨졌다. 플래그는 사이에 낄 수 있게 풀되 **검증된
`installSpec` 으로 고정된다**는 원래 성질(2026-08-15 TOCTOU 방어)은 그대로 유지하도록
정규식을 좁혔다. 이건 가드 완화가 아니다 — 플래그 존재 자체는 위 신규 가드가 별도로
강제하므로 두 성질이 각각 자기 자리에서 지켜진다.

**가드가 실제로 무는지 확인** (전부 실측):

- **FAIL 경로 실배선 확인** — `apps/agent-manager/package.json` 에 `esbuild@^0.25.0`
  을 임시로 넣고 전체 감사 실행 → `next` 트리에서 정확히 그 1건을 짚고 `exit 1`,
  `live` 는 0개로 통과(발행된 latest 에는 없으므로 정확한 동작). 원복 후 통과.
- **해석 층 실측** — `resolveAndAudit()` 에 `esbuild@0.25.0` 을 물려 실제 레지스트리
  해석 → 26 패키지 중 `hasInstallScript` 1건을 검출. 탐지가 mock 이 아니라 실제
  packument 경로로 동작함을 확인.
- `--ignore-scripts` 제거 → 신규 가드가 정확히 그 1건으로 red(`전역 설치가 서드파티
  install script 를 실행한다: ['install', '-g', installSpec],`). 원복 후 16/16.
- 허용목록에 `esbuild` 추가 → **2건** red(빈 집합 단언 + 결합 강제). 원복 후 16/16.
- 수정한 liveness 단언이 여전히 무는지 확인 — `installSpec` 을 `channelSpec` 으로
  바꾸니 정확히 그 테스트가 red. 즉 TOCTOU 고정 성질은 살아 있다.
- 전체 감사 스크립트 5개 + `audit-deploy-branch-deps.mjs` 전부 PASS.
- 가드 4파일 합산 **48/48 pass** (supply-chain 16 / ci-branch-coverage 6 /
  cron-coverage 6 / published-deps 16 + test-registration 4).
- `apps/agent-manager` — `npm run build` 통과, 전체 테스트 **1190 pass / 0 fail**.
- `apps/client` — build 통과, 전체 테스트 **328 pass / 0 fail**.

**로컬 한계 (CI 에서 확인 필요)** — 이 워크트리의 `node_modules` 는 공유 base
체크아웃 심링크인데 그 설치본이 `main` 보다 오래돼 `web-tree-sitter` /
`@node-rs/xxhash` 가 없다. 그래서 `apps/server` 의 `npm test` 는 앞단 `nest build`
에서 TS2307 로 죽는다 — **이번 변경과 무관한 환경 문제**다(두 패키지는
`apps/server/package.json` 과 lockfile 에 정상 선언돼 있어 `npm ci` 하는 CI 에는
존재하고, 이번 diff 는 `ontology` 쪽 파일을 하나도 건드리지 않는다). 서버 테스트는
빌드를 우회해 관련 가드 파일을 직접 실행하는 방식으로 검증했다.

### 5. 이월 (변동 없음, 운영자 판단 필요)

- `react` 18→19, `typeorm` 0.3→1.1, `@hello-pangea/dnd` 17→18, `undici` 7→8 —
  전부 기능 메이저이고 보안 사유 없음. 현 버전은 각 계열의 최신이며 advisory 0건.
- **`node:22-slim` 태그 고정 (신규 이월, 미조치)** — `Dockerfile` 세 스테이지가
  전부 부동(floating) 태그를 쓴다. 액션은 SHA 로 고정돼 있는데 베이스 이미지는
  아니라 일관성이 없다. 다만 다이제스트로 고정하면 **OS 패키지 보안 패치가 멈추는**
  반대 방향 위험이 생기므로, 자동 범프 수단(Dependabot 등) 없이 단독으로 고정하는
  건 순 손해다. 둘을 같이 도입할지는 운영자 판단 사항이라 조치하지 않고 기록만 한다.

---

## 재검증 로그 — 2026-08-24 (`main` @ `0b675988`)

### 결론

의존성 자체는 또 깨끗했다 — `main`, 배포 브랜치, 발행 트리(live/next) 전부 0건.

이번 발견은 **어제의 판단을 다른 라이브 호스트에 적용하지 않았다**는 것이다.
2026-08-23 감사는 "`npm i -g` 는 서드파티 install script 를 실행한다 → 매니저
호스트에서 임의 코드가 돈다" 를 세우고 self-update 경로에 `--ignore-scripts` 를
붙였다. 그런데 이 시스템에는 라이브 호스트가 **둘**이다:

| 라이브 호스트 | 설치 경로 | install script 실행 | 2026-08-23 이전 | 2026-08-24 이전 |
| --- | --- | --- | --- | --- |
| agent-manager 호스트 | `npm i -g awb-agent-manager` | 매니저 권한 | 열려 있었음 | **닫힘** |
| **NAS 서버 이미지** | `Dockerfile` 의 `npm ci` | **root, 배포 레이어 안** | 열려 있었음 | **열려 있었음** |

즉 어제 닫은 것은 두 구멍 중 하나였고, 남은 쪽이 권한 면에서는 더 나빴다.

### 1. 정기 점검 (모두 통과, 변동 없음)

| 항목 | 결과 |
| --- | --- |
| `npm audit` (main) | **0 vulnerabilities** (prod 276 / dev 307 / opt 85, total 606) |
| `npm audit --omit=dev` | **0 vulnerabilities** |
| 카나리아 (`lodash@4.17.15` + `minimist@1.2.0`) | 1 critical + 1 high 검출 — 어드바이저리 경로 살아있음 확인 |
| lockfile 위생 | 606 엔트리(root 제외), 비-registry resolved **0**, 평문 http **0**, integrity 누락 **0** (누락으로 잡힌 3건은 `apps/*` 워크스페이스 자신) |
| root `overrides` 실효성 | 4건 전부 실제로 적용됨 — `multer@2.2.0`, `@hono/node-server@2.1.0`, `js-yaml@5.2.3`, `picomatch@4.0.5` |
| install script (lockfile 축) | 3건 (`esbuild`/`fsevents`/`@scarf/scarf`) 전부 allowlist 내 |
| 액션 SHA 고정 | `uses:` 14건 전부 커밋 SHA |
| 발행 트리 감사 (live/next) | 93 / 92 패키지, moderate 이상 **0건**, install script **0개** |
| `production.private` | `package.json`/`package-lock.json`/`Dockerfile`/`turbo.json`/워크스페이스 매니페스트 3종 **전부 바이트 동일** — 의존성 드리프트 없음 |
| 기존 가드 | supply-chain 16/16(조치 후 19/19), ci-branch-coverage 6/6, cron-coverage 6/6, published-deps 16/16 |

**배포 브랜치 드리프트 실측** — `origin/main` ↔ `origin/production.private` 는 13개
파일이 갈려 있는데(`deploy.yml` + 아직 머지되지 않은 agent-manager 소스 12개)
**의존성 축은 전혀 갈리지 않는다**. 위 7개 파일 전부 `git diff --quiet` 통과.

**발행 트리 드리프트** — 어제 11건, 오늘도 **11건**으로 같다(`@hono/node-server`
2.1.0→2.1.1, `ajv` 8.18.0→8.20.0, `content-type` 2.0.0→2.1.0, `eventsource-parser`
3.1.0→3.1.1, `fast-uri` 3.1.5→3.1.6, `hono` 4.13.0→4.13.3, `ip-address`
10.4.0→10.5.0, `jose` 6.2.8→6.2.10, `negotiator` 1.0.0→1.1.0, `smol-toml`
1.7.1→1.8.0, `type-is` 1.6.18→2.1.0). 여전히 lockfile 이 가리키지 않는 버전들이고,
여전히 전부 깨끗하다.

**메이저 뒤처짐** — 변동 없음(아래 이월 참조). 직접 의존성 46개 중 19개가 registry
최신과 정확히 일치하고, 나머지는 전부 semver 범위 안의 마이너/패치 뒤처짐이거나
이월된 기능 메이저다. advisory 가 붙은 것은 없다.

### 2. 발견 — 배포 이미지가 서드파티 install script 를 root 로 실행하고 있었다

`Dockerfile` 의 설치 두 곳 모두 플래그 없이 `npm ci` 를 돌린다 — npm 기본값은
**lifecycle script 실행**이다.

```
Stage 1 (deps)   : RUN npm ci                                  ← builder 로 복사돼 산출물을 만든다
Stage 3 (runner) : RUN npm ci --omit=dev --workspace=server    ← 실제로 배포되는 레이어
```

두 스테이지 모두 `USER node` 이전이라 **root** 로 돈다. 특히 stage 3 은 NAS 에
pull 돼 계속 떠 있는 바로 그 레이어이므로, 여기서 도는 postinstall 은 최종
이미지에 무엇이든 영구히 남길 수 있다.

**실측 — 이건 이론이 아니라 지금 실제로 돌고 있었다.** stage 3 의 트리(247 패키지)를
로컬에서 그대로 재현해 lockfile 의 `hasInstallScript` 집합과 교차시키면:

| 스테이지 | 패키지 수 | install script 를 도는 패키지 |
| --- | --- | --- |
| stage 1 (전체 dev 포함) | 527 | `esbuild`, `@scarf/scarf` (`fsevents` 는 macOS 전용이라 리눅스 미설치) |
| **stage 3 (배포 레이어)** | 247 | **`@scarf/scarf`** |

`@scarf/scarf@1.4.0` 은 `swagger-ui-dist` 의 **비-optional** 의존성이라
(`@nestjs/swagger` 경유) `--omit=dev` 로도 빠지지 않고 prod 트리에 남는다. 그
`postinstall` 은 `node ./report.js` 이고, 내용은 `child_process.exec` + `scarf.sh`
로의 HTTPS 전송이다.

루트 `package.json` 의 `scarfSettings: { enabled: false }` 가 이미 있지만 이것은
**그 스크립트 자신이 읽는 옵트아웃**이다 — 실행을 넘겨준 뒤에 상대의 선의에 기대는
방어이고, 패키지가 탈취되면 제일 먼저 무시될 값이다.

**기존 가드가 왜 이걸 못 봤는가.** `scripts/audit-install-scripts.mjs` 의 허용목록은
"어떤 패키지가 install script 를 갖는가" 만 판정한다. 그런데 같은 스크립트라도 도는
자리에 따라 결과가 다르다:

| 도는 자리 | 권한 | 지속성 | 시크릿 |
| --- | --- | --- | --- |
| CI 러너 | 러너 사용자 | 잡 끝나면 소멸 | 없음 (`contents: read`) |
| **배포 이미지 빌드** | **root** | **최종 레이어에 영구** | 이미지가 곧 배포물 |

허용목록은 전자를 위한 승인이다. `esbuild` 의 postinstall 이 빌드 체인에 필요하다는
사실은 배포 이미지 안에서 서드파티 코드가 root 로 도는 것을 승인한 적이 없다.
그래서 허용목록은 초록인데 배포 레이어는 열려 있었다.

### 3. 조치 — `Dockerfile` 두 설치에 `--ignore-scripts`

```
RUN npm ci --ignore-scripts
RUN npm ci --omit=dev --workspace=server --ignore-scripts
```

**잃는 것이 없음을 전수로 확인했다.** lockfile 축 가드가 install-script 집합이 정확히
3개(`esbuild`/`fsevents`/`@scarf/scarf`)임을 이미 강제하고 있으므로 열거가 완전하다:

- **`esbuild`** — 바이너리는 postinstall 다운로드가 아니라 플랫폼
  optionalDependency(`@esbuild/linux-x64`, lockfile 에 26개 플랫폼 전부 존재)로 온다.
  격리 디렉터리에 `--ignore-scripts` 로 설치해 `esbuild.transform()` / CLI `--bundle`
  양쪽 정상 동작 확인.
- **`fsevents`** — macOS 전용 optional. 리눅스 이미지엔 애초에 설치되지 않는다.
- **`@scarf/scarf`** — 순수 텔레메트리. 실행할 이유가 없다(이번 조치의 대상 그 자체).

**엔드투엔드 실측** (Docker 데몬을 쓸 수 없는 환경이라 동일 명령을 로컬에서 그대로 재현):

- `git archive HEAD` 로 뽑은 깨끗한 트리에 `npm ci --ignore-scripts` → 527 패키지 설치,
  `npx turbo run build` **3/3 스테이지 성공** (server `nest build` / client `vite build` /
  agent-manager `tsc`). 즉 stage 1+2 경로가 그대로 동작한다.
- stage 3 레이아웃(루트 `package.json` + lockfile + `apps/server/package.json` 만 존재)을
  재현해 `npm ci --omit=dev --workspace=server --ignore-scripts` → 247 패키지 설치,
  네이티브 모듈 `@ast-grep/napi` · `@node-rs/xxhash` · `sql.js` 전부 정상 로드.
- 그 트리에 위에서 빌드한 `apps/server/dist` 를 얹어 **실제로 서버를 부팅** →
  전 마이그레이션 통과 후 `Nest application successfully started`, HTTP 리스닝 확인.

**CI 의 `npm ci` 는 의도적으로 건드리지 않았다.** ci.yml 의 `npm ci` 8곳은
2026-08-12 감사가 "신뢰할 수 없는 코드가 러너에서 돈다" 를 인지한 상태에서
`contents: read` + 시크릿 미참조 + 허용목록이라는 보상 통제를 붙여 **명시적으로
받아들인** 결정이다. 이번 발견은 그 결정이 배포 레이어까지 자동으로 확장된 적이
없다는 것이고, 조치 범위도 거기까지다. (CI 도 같은 열거로 안전하다는 것은 위 실측이
보여주지만, 허용목록이 실제로 행사되는 자리를 한 곳은 남겨 두는 편이 그 허용목록을
죽은 설정으로 만들지 않는다.)

### 4. 가드 (기계 강제)

**(a) `scripts/audit-install-scripts.mjs` 에 두 번째 축 추가** — 기존 lockfile 축은
그대로 두고, `Dockerfile` 의 모든 **로컬** npm 설치가 `--ignore-scripts` 를 쓰는지
판정한다(`npm install -g <tool>` 같은 전역 설치는 lockfile 트리와 무관하므로 제외 —
그쪽 방어는 self-update + supply-chain 가드 담당). 이 스크립트는 ci.yml 의
`dependency-audit` 잡에서 push/PR/cron 전부에 대해 이미 돌고 있고,
`production.private` push 에서도 그 브랜치 체크아웃 기준으로 돈다.

**fail-closed** — 설치 줄을 한 줄도 못 찾으면 "검사 대상 0개" 로 조용히 통과하는 대신
실패시킨다. 파서가 깨졌든 설치 방식이 바뀌었든, 어느 쪽도 침묵할 이유가 없다.

리팩터 하나를 같이 했다: lockfile 축 검사가 모듈 최상위에서 돌고 있어 테스트가 파서를
`import` 하기만 해도 검사가 돌고 실패 시 `process.exit(1)` 이 러너 전체를 죽인다.
`auditLockfile()` 로 감싸고 `audit-ci-branch-coverage.mjs` 와 같은 `isMain` 규약을 적용했다.

**(b) `apps/server/test/supply-chain-integrity-guard.test.mjs` 에 3건 추가 (16 → 19).**
새 파일을 만들지 않았으므로 `package.json` `test` 등록은 이미 돼 있다
(`test-registration-completeness` 4/4 확인).

- `Dockerfile` 의 로컬 설치가 전부 `--ignore-scripts` 를 쓰는가.
- **검사 대상이 실제로 존재하는가** (`>= 2`) — 파서가 조용히 0건을 반환하면 위
  단언은 "빈 배열 == 빈 배열" 로 영원히 초록이 된다.
- 파서 자체의 성질 — 주석 줄을 세지 않고, `npm install -g` / `npm i -g` 를 제외하고,
  `--ignore-scripts` 없는 줄만 위반으로 잡는가.

**가드가 실제로 무는지 확인** (전부 실측):

- runner 스테이지에서 `--ignore-scripts` 제거 → 스크립트가 정확히 그 1건을 짚고 `exit 1`.
  원복 후 통과.
- 두 `npm ci` 를 전부 다른 명령으로 치환(설치 줄 0개) → fail-closed 경로가 `exit 1`.
- deps 스테이지에서 `--ignore-scripts` 제거 → 가드 테스트가 **정확히 1건만** red
  (`Dockerfile 의 로컬 npm 설치는 전부 --ignore-scripts 를 쓴다`). 원복 후 19/19.
- 가드 5파일 합산 **51/51 pass** (supply-chain 19 / ci-branch-coverage 6 /
  cron-coverage 6 / published-deps 16 + test-registration 4).
- 감사 스크립트 6개(`audit-action-pins` / `audit-ci-branch-coverage` /
  `audit-cron-coverage` / `audit-install-scripts` / `audit-published-deps` /
  `audit-deploy-branch-deps`) 전부 PASS.

**로컬 한계** — 이 호스트에는 Docker 데몬이 없어 `docker build` 자체는 돌리지 못했다.
대신 세 스테이지의 npm 명령과 파일 레이아웃을 그대로 재현해 위 3번의 엔드투엔드
실측을 수행했다. 변경된 것은 `RUN` 줄의 플래그 하나뿐이고 COPY/베이스 이미지 구조는
건드리지 않았으므로 이 재현이 커버하지 못하는 축은 없다.

### 5. 배포 반영 — 운영자 조치 필요

지금까지의 감사 조치는 대부분 CI/가드 전용이라 배포 브랜치에 머지하지 않았다.
**이번은 다르다** — `Dockerfile` 은 배포 산출물을 만드는 파일이므로, 이 수정이 실제
NAS 이미지에 반영되려면 `main` → `production.private` 머지가 필요하다. 그리고 그
브랜치 push 자체가 곧 실배포(`deploy.yml`)를 트리거하므로 **운영자 판단으로 남긴다.**
머지 전까지 배포된 이미지는 계속 `@scarf/scarf` 의 postinstall 을 실행한 트리다.

### 6. 이월 (변동 없음, 운영자 판단 필요)

- `react` 18→19, `typeorm` 0.3→1.1, `@hello-pangea/dnd` 17→18, `undici` 7→8 —
  전부 기능 메이저이고 보안 사유 없음. 현 버전은 각 계열의 최신이며 advisory 0건.
- **`node:22-slim` 태그 고정** — `Dockerfile` 세 스테이지가 전부 부동 태그를 쓴다.
  다이제스트 고정은 OS 보안 패치를 멈추는 반대 방향 위험이 있어 자동 범프 수단
  없이 단독 도입하면 순 손해. `deploy.yml` 이 NAS 에서 직접 띄우는
  `postgres:16-alpine` 도 같은 성질이다. 판단 보류, 기록만 유지.
- **베이스 이미지의 OS 패키지 축은 여전히 감사되지 않는다** (신규 이월). `npm audit`
  계열은 npm 트리만 본다 — `node:22-slim` 이 들고 오는 glibc/openssl/zlib 등과
  `apt-get install` 하는 `git`/`wget`/`ca-certificates` 는 어느 가드도 보지 않는다.
  닫으려면 이미지 스캐너(Trivy/Grype)를 배포 워크플로에 새로 들여야 하므로 도구
  도입 판단이 선행 사항이다.

## 재검증 로그 — 2026-08-26 (`main` @ `5c6b95e2`)

의존성 변경 없이 새 advisory 와 배포 브랜치 lockfile 드리프트를 다시 점검했다.
`npm audit fix` 는 사용하지 않았으며 루트 `overrides` 도 그대로 유지했다.

| 항목 | 결과 |
| --- | --- |
| `npm audit` (`main`) | **0 vulnerabilities** (prod 276 / dev 307 / optional 85, total 606) |
| `npm audit --omit=dev` | **0 vulnerabilities** |
| `production.private` (`df1cfe47`) | **0 vulnerabilities**, root/workspace manifest와 lockfile이 `main`과 동일 |
| 레지스트리 서명 | 105개 서명 및 13개 attestation 검증, 실패 0건 |
| lockfile install script | 3개 (`@scarf/scarf`/`esbuild`/`fsevents`), 전부 허용목록 내 |
| 발행 트리 (live/next) | 93 / 92 패키지, moderate 이상 0건, install script 0개 |
| 공급망·감사·테스트 등록 가드 | **48/48 pass** |

발행 트리에는 lockfile 대비 11개 버전 드리프트가 있었지만 live/next 양쪽 모두
advisory 0건이고 install script도 없었다. `production.private`의 의존성 파일은
`main`과 바이트 동일하므로 별도 수정이나 lockfile 재생성은 필요하지 않았다.
새 `apps/server` 테스트 파일을 추가하지 않았고, 등록 완전성 가드로 기존 테스트가
모두 `package.json`의 `test` 스크립트에 포함된 것도 확인했다.

## 재검증 로그 — 2026-08-27 (`main` @ `0815a7a5`)

최신 원격 refs를 다시 fetch한 뒤 `main`과 실제 배포 브랜치
`production.private`(`70ff4066`)를 함께 감사했다. `npm audit fix`는 사용하지
않았으며 루트 `overrides`도 그대로 유지했다.

| 항목 | 결과 |
| --- | --- |
| `npm audit` (`main`) | **0 vulnerabilities** (prod 280 / dev 306 / optional 85 / peer 1, total 610) |
| `npm audit --omit=dev` | **0 vulnerabilities** |
| `production.private` | **0 vulnerabilities**, lockfile과 세 workspace manifest가 `main`과 바이트 동일 |
| 레지스트리 서명 | 105개 서명 및 13개 attestation 검증, 실패 0건 |
| lockfile install script | 3개 (`@scarf/scarf`/`esbuild`/`fsevents`), 전부 허용목록 내 |
| 발행 트리 (live/next) | 93 / 92 패키지, moderate 이상 0건, install script 0개 |
| 공급망·감사·테스트 등록 가드 | **48/48 pass** |

발행 트리의 lockfile 대비 11개 버전 드리프트도 live/next 양쪽 모두 advisory
0건이었다. 배포 브랜치의 루트 `package.json`은 배포와 무관한 agent instruction
동기화 스크립트 두 개만 없고 의존성 선언과 lockfile은 동일하다. 따라서 패키지
업데이트나 lockfile 재생성은 필요하지 않았다. 새 `apps/server` 테스트 파일을
추가하지 않았으며, 등록 완전성 가드로 기존 테스트 전부가 각 `package.json`의
`test` 스크립트에 포함된 것도 재확인했다.

## 재검증 로그 — 2026-08-28 (`main` @ `d45c701a`)

최신 `main`과 배포 브랜치 `production.private`(`344d415a`)를 fetch해 함께 감사했다.
두 브랜치의 root/workspace manifest, lockfile, Dockerfile, `turbo.json`은 모두 동일했다.
`npm audit`과 `npm audit --omit=dev`는 각각 0건이었고, 발행 패키지 live/next 트리도
moderate 이상 0건 및 install script 0개였다. 발행 트리의 lockfile 대비 11개 버전
드리프트는 모두 advisory 0건이었다.

액션 SHA 고정, install-script 허용목록, CI 배포 브랜치·cron 커버리지, 발행 의존성
범위 가드와 테스트 등록 완전성을 포함한 보안 가드 48건도 모두 통과했다. 취약점이나
의존성 드리프트가 없어 패키지 변경과 lockfile 재생성은 하지 않았다. `npm audit fix`는
사용하지 않았고 root `overrides`도 유지했다. 새 `apps/server` 테스트는 추가하지 않았다.

## 재검증 로그 — 2026-08-29 (`main` @ `d0b0986f`)

최신 원격 refs를 fetch한 뒤 `main`과 배포 브랜치 `production.private`(`344d415a`)를
함께 감사했다. 두 브랜치의 root/workspace manifest와 lockfile은 바이트 단위로
동일했다. `npm audit`과 `npm audit --omit=dev`는 각각 0건(총 610 packages)이었고,
레지스트리 서명 105개와 attestation 13개도 모두 검증됐다.

실제 발행 패키지의 live/next 트리는 각각 93/92 packages, moderate 이상 0건,
install script 0개였다. lockfile 대비 13개 버전 드리프트도 모두 advisory 0건이었다.
install-script 허용목록, 액션 SHA 고정, CI 배포 브랜치·cron 커버리지, 발행 의존성
범위 및 테스트 등록 가드 48건이 모두 통과했고, agent-manager build와 전체 테스트도
통과했다. 취약점이나 lockfile drift가 없어 의존성 변경이나 lockfile 재생성은 하지
않았다. `npm audit fix`는 사용하지 않았고 root `overrides`도 유지했다. 새
`apps/server` 테스트는 추가하지 않았다.

## 재검증 로그 — 2026-08-30 (`main` @ `e62ce2e5`)

최신 원격 refs를 fetch한 뒤 `main`과 배포 브랜치
`production.private`(`344d415a`)를 함께 감사했다. root 및 세 workspace의
manifest와 lockfile blob은 두 브랜치에서 모두 동일해 lockfile drift가 없었다.
`npm audit`과 `npm audit --omit=dev`는 각각 **0 vulnerabilities**(총 610
packages)였으며, 레지스트리 서명 105개와 attestation 13개도 모두 검증됐다.

실제 발행 패키지의 live/next 트리는 각각 93/92 packages, moderate 이상 0건,
install script 0개였다. lockfile 대비 14개 버전 드리프트도 모두 advisory
0건이었다. install-script 허용목록, 액션 SHA 고정, CI 배포 브랜치·cron
커버리지, 발행 의존성 범위 및 테스트 등록 가드 **48/48**도 통과했다.
취약점이나 의존성 drift가 없어 패키지 변경과 lockfile 재생성은 하지 않았다.
`npm audit fix`는 사용하지 않았고 root `overrides`도 유지했다. 새
`apps/server` 테스트는 추가하지 않았다.

## 재검증 로그 — 2026-08-31 (`main` @ `e62ce2e5`)

최신 원격 refs를 fetch한 뒤 `main`과 배포 브랜치
`production.private`(`c1625315`)를 함께 감사했다. root 및 세 workspace의
manifest와 lockfile blob은 두 브랜치에서 모두 동일해 lockfile drift가 없었다.
`npm audit`과 `npm audit --omit=dev`는 각각 **0 vulnerabilities**(총 610
packages)였으며, 레지스트리 서명 105개와 attestation 13개도 모두 검증됐다.

실제 발행 패키지의 live/next 트리는 각각 93/92 packages, moderate 이상 0건,
install script 0개였다. lockfile 대비 14개 버전 드리프트도 모두 advisory
0건이었다. install-script 허용목록, 액션 SHA 고정, CI 배포 브랜치·cron
커버리지, 발행 의존성 범위 및 테스트 등록 가드 **48/48**도 통과했다.
취약점이나 의존성 drift가 없어 패키지 변경과 lockfile 재생성은 하지 않았다.
`npm audit fix`는 사용하지 않았고 root `overrides`도 유지했다. 새
`apps/server` 테스트는 추가하지 않았다.

## 재검증 로그 — 2026-09-01 (`main` @ `875cf3e7`)

최신 원격 refs를 fetch한 뒤 `main`과 배포 브랜치
`production.private`(`2f332c93`)를 함께 감사했다. root 및 세 workspace의
manifest와 lockfile blob은 두 브랜치에서 모두 동일해 lockfile drift가 없었다.
`npm audit`과 `npm audit --omit=dev`는 각각 **0 vulnerabilities**였으며,
레지스트리 서명 105개와 attestation 13개도 모두 검증됐다.

실제 발행 패키지의 live/next 트리는 각각 93/92 packages, moderate 이상 0건,
install script 0개였다. lockfile 대비 14개 버전 드리프트도 모두 advisory
0건이었다. install-script 허용목록, 액션 SHA 고정, CI 배포 브랜치·cron
커버리지, 공급망 무결성, 발행 의존성 범위 및 테스트 등록 가드 **48/48**도
통과했다. 취약점이나 의존성 drift가 없어 패키지 변경과 lockfile 재생성은 하지
않았다. `npm audit fix`는 사용하지 않았고 root `overrides`도 유지했다. 새
`apps/server` 테스트는 추가하지 않았다.

## 재검증 로그 — 2026-09-02 (`main` @ `26541422`)

최신 원격 refs를 fetch한 뒤 `main`과 배포 브랜치
`production.private`(`cdb6d75f`)를 함께 감사했다. `production.private`가 해당
`main` 커밋을 포함하고 있으며 root 및 세 workspace의 manifest와 lockfile은
바이트 단위로 동일해 lockfile drift가 없었다. `npm audit`과
`npm audit --omit=dev`는 각각 **0 vulnerabilities**(총 610 packages)였고,
레지스트리 서명 105개와 attestation 13개도 모두 검증됐다.

실제 발행 패키지의 live/next 트리는 각각 93/92 packages, moderate 이상 0건,
install script 0개였다. lockfile 대비 14개 버전 드리프트도 모두 advisory
0건이었다. install-script 허용목록, 액션 SHA 고정, CI 배포 브랜치·cron
커버리지, 공급망 무결성, 발행 의존성 범위 및 테스트 등록 가드 **48/48**도
통과했다. 취약점이나 의존성 drift가 없어 패키지 변경과 lockfile 재생성은 하지
않았다. `npm audit fix`는 사용하지 않았고 root `overrides`도 유지했다. 새
`apps/server` 테스트는 추가하지 않았다.

로컬 공유 `node_modules`가 최신 `main`보다 오래돼 `@ast-grep/napi`,
`web-tree-sitter`, `@node-rs/xxhash`가 없어 전체 server test의 선행 build는
실행할 수 없었다. 세 패키지는 manifest와 lockfile에 정상 등록돼 있으며, 이번
감사의 독립 보안 가드 48건은 build 없이 직접 실행해 모두 통과했다.

## 재검증 로그 — 2026-09-03 (`main` @ `fe593f61`)

최신 원격 refs를 fetch한 뒤 `main`과 실제 배포 브랜치
`production.private`(`1b34451a`)를 함께 감사했다. 두 브랜치의 lockfile과 의존성
선언은 동일했다. 배포 브랜치의 workspace manifest 차이는 이후 추가된 테스트의
스크립트 등록뿐이며, 의존성이나 해석 트리 drift는 없다.

`npm audit`과 `npm audit --omit=dev`는 각각 **0 vulnerabilities**였고,
`production.private`에 대한 별도 `npm audit`도 moderate 이상 0건이었다. 레지스트리
서명 105개와 attestation 13개를 모두 검증했다. lockfile install script 3개는 전부
허용목록 내였고, 실제 발행 패키지의 live/next 트리는 각각 93/92 packages,
moderate 이상 0건 및 install script 0개였다. 발행 트리의 lockfile 대비 12개 버전
drift도 모두 advisory 0건이었다.

액션 SHA 고정, CI 배포 브랜치·cron 커버리지, 공급망 무결성, 발행 의존성 범위와
테스트 등록 완전성을 포함한 보안 가드 **48/48**도 통과했다. 취약점이나 의존성
lockfile drift가 없어 패키지 변경과 lockfile 재생성은 하지 않았다. `npm audit fix`는
사용하지 않았고 root `overrides`도 유지했다. 새 `apps/server` 테스트는 추가하지
않았으며, 기존 테스트가 `package.json` 스크립트에 전부 등록된 상태를 확인했다.

## 재검증 로그 — 2026-09-04 (`main` @ `7998ff8d`)

최신 원격 refs를 fetch한 뒤 `main`과 실제 배포 브랜치
`production.private`(`930670d3`)를 함께 감사했다. 두 브랜치의 `package-lock.json`,
루트 `package.json`, client·agent-manager manifest는 **blob 단위로 동일**했다.
`apps/server/package.json`만 다르지만 `dependencies`/`devDependencies`/
`peerDependencies`/`optionalDependencies`/`overrides`가 전부 동일하고 스크립트 키
집합도 같아, 차이는 이후 추가된 테스트의 등록 목록뿐이다 — **의존성 drift 없음**.

취약점은 **moderate 이상 0건**(패키지 537개 / 버전 580개)이었다. 이번엔 판정을
`npm audit`이 아니라 `scripts/audit-lockfile-advisories.mjs`로 냈고(ticket
1019e57d), npm bulk 축과 GitHub Advisory 축에서 **각각 한 번씩 성공해 양쪽 출처가
같은 결론**을 냈다. lockfile 커버리지도 직접 재계산해 확인했다 — 엔트리 611개 =
루트 1 + workspace 심링크 3 + workspace 디렉터리 3 + 레지스트리 604개이고, 그 604개가
이름 537개 / 이름@버전 580개로 접힌다. 즉 npm이 세던 610과의 차이는 **중복 제거일
뿐 커버리지 공백이 아니다.**

루트 `overrides`가 실제로 먹었는지도 lockfile에서 직접 확인했다 — multer 2.2.0,
@hono/node-server 2.1.0, js-yaml 5.2.3(+4.3.1), picomatch 4.0.5로 **취약 버전이 되살아난
흔적 없음**. 레지스트리 서명 105개와 attestation 13개도 검증됐다. 발행 트리는
live/next 각각 93/92 packages, moderate 이상 0건 및 install script 0개였고, lockfile
대비 12건의 버전 drift도 전부 advisory 0건이었다. 액션 참조 19개는 전부 커밋 SHA
고정, install-script 3개는 전부 허용목록 내였다. 가드 **87/87** 통과.

### 조치 — 배포 브랜치의 의존성 감사 게이트가 죽어 있었다

이번 감사의 유일한 실제 문제다. `production.private`는 push 시 `dependency-audit`
**하나만** 도는데(나머지는 의도적 skip), 그 잡의 **첫 스텝**이 `npm audit
--audit-level=moderate`였다. npm bulk advisory 엔드포인트가 불안정해 이 스텝이
exit 1로 죽고 — 감사 중 조회 타임아웃으로 실제 재현됐다 — 첫 스텝이라 **뒤따르는
오프라인 공급망 가드 5종이 전부 skipped** 된다. 취약점 게이트 하나가 아니라
install-script 허용목록·액션 SHA 고정까지 통째로 침묵하고, 배포된 트리에 대한 CI
신호가 전부 사라진다.

`main`은 오늘 ticket 1019e57d로 이미 조치했으나 `production.private`가 그 커밋을
아직 받지 않은 상태였다. `main`을 통째로 병합하면 관련 없는 기능 커밋까지 배포
브랜치로 넘어가므로, **해당 수정만 범위를 좁혀 cherry-pick**해 PR #8
(`fix/prod-dependency-audit-gate` → `production.private`)로 올렸다: 이중 출처 감사
스크립트, 오프라인 가드를 네트워크 감사보다 먼저 두는 스텝 재정렬, 순서 회귀 가드와
그 `test` 스크립트 등록. 해당 브랜치에서 잡의 모든 스텝을 로컬 실행해 오프라인 가드
5종 PASS, 취약점 0건, 가드 87/87 PASS를 확인했다.

취약점이나 lockfile drift는 없어 패키지 변경과 lockfile 재생성은 하지 않았다.
`npm audit fix`는 사용하지 않았고 루트 `overrides`도 유지했다. `apps/server`에 새
테스트를 추가한 것은 배포 브랜치 쪽 PR뿐이며, 그 테스트는 `package.json`의 `test`
스크립트에 등록했다.

**남은 조건:** 이 감사는 `production.private`의 게이트 복구를 PR로 올렸을 뿐 병합하지
않았다. 병합 전까지 배포 브랜치의 `dependency-audit`은 레지스트리가 흔들릴 때마다
계속 죽는다.

### 관찰 — 이중 출처 폴백이 CI 에서는 rate limit 에 걸린다 (후속 과제)

PR #8 의 CI 에서 `취약점 감사` 스텝이 한 번 실패했고, 그 로그가 오늘 조치의 남은
구멍을 그대로 보여준다:

```
[npm]    bulk advisory 엔드포인트: 2회 모두 실패 — timeout
[github] GitHub advisory 조회:    2회 모두 실패 — HTTP 403 rate limit exceeded
```

판정 자체는 **의도대로 fail-closed** 였다 — "확인 못 했다" 를 통과로 바꾸지 않고
exit 1 로 죽었다. 문제는 폴백이 **정작 필요한 순간에 못 받쳐준다**는 것이다. npm 축이
죽어야 GitHub 축을 쓰는데, 그 축은 의도적으로 비인증(unauthenticated)이라
GitHub Actions 러너의 공유 IP 풀에서 403 을 맞는다. 요청량 문제가 아니다 — 우리
lockfile 기준 stage-1 요청은 **4건**뿐으로, 비인증 한도(시간당 60회)에 한참 못 미친다.
러너 IP 가 공유라 예산을 우리가 통제하지 못하는 것이다.

재실행하니 같은 커밋에서 통과했으므로(출처 하나가 살아나면 됨) 상시 장애는 아니고,
"npm 이 흔들리는 동안 CI 가 간헐적으로 red" 가 된다. `main` 도 같은 조건이다
(2026-09-04 `main` 런: 03:10 green, 02:43 red).

비인증을 택한 건 실수가 아니라 **의도된 트레이드오프**다 — `ci.yml` 은
`pull_request` 에서 PR 이 저작한 코드를 그대로 실행하므로 여기에 토큰을 두면
supply-chain-integrity-guard 의 "ci.yml now references a secret" 단언이 지키는 선을
넘는다. `${{ github.token }}` 은 그 정규식(`secrets\.`)을 우회할 뿐 노출 표면은
동일하므로 우회로 삼아선 안 된다. 즉 이건 **버그가 아니라 미해결 설계 과제**이며,
이번 감사에서는 관찰만 기록하고 문서화된 결정을 임의로 뒤집지 않았다.

가능한 방향(택일은 소유자 판단): advisory 조회를 `pull_request` 가 아닌 별도
워크플로(`schedule`/`push` 전용, PR 코드 미실행)로 분리해 거기서만 토큰을 쓰거나,
GitHub 축 실패를 npm 축 재시도 예산 확대로 흡수하거나, 폴백 실패 시 merge 를 막지
않는 별도 신호로 강등하는 것. 어느 쪽도 fail-closed 규약을 무르지 않는 선에서
설계돼야 한다.

## 재검증 로그 — 2026-09-05 (`main` @ `d4b3fa5f`)

최신 원격 refs를 fetch한 뒤 `main`과 실제 배포 브랜치
`production.private`(`930670d3`)를 함께 감사했다. `package-lock.json`, 루트
`package.json`, client·agent-manager manifest는 **blob 단위로 동일**했다.
`apps/server/package.json`만 다르고, 그 차이는 `main`에 이후 랜딩한 테스트
4건(`chat-open-join`, `chat-open-join-sse-fanout`,
`orchestration-mission-room-open-join`, `lockfile-advisory-audit-guard`)의 등록
목록뿐이다 — 의존성 필드는 전부 동일하므로 **의존성 drift 없음**.

취약점은 **moderate 이상 0건**(패키지 537개 / 버전 580개, 출처 npm)이었다. 판정은
`scripts/audit-lockfile-advisories.mjs --audit-level=moderate`로 냈다.
`audit-deploy-branch-deps`는 배포 브랜치 lockfile이 현재 트리와 동일함을 확인해
같은 결론을 승계했다. 발행 트리는 live/next 모두 moderate 이상 0건 + install script
0개였고, lockfile 대비 12건의 버전 drift도 전부 advisory 0건이었다. 액션 참조 19개는
전부 커밋 SHA 고정, install-script 3개(`@scarf/scarf`, `esbuild`, `fsevents`)는 전부
허용목록 내였다. 루트 `overrides`도 lockfile에서 직접 확인했다 — multer 2.2.0,
@hono/node-server 2.1.0, js-yaml 5.2.3(+cosmiconfig 하위 4.3.1), picomatch 4.0.5로
**취약 버전이 되살아난 흔적 없음**. 가드 **87/87** 통과.

패키지 변경과 lockfile 재생성은 하지 않았다. `npm audit fix`는 사용하지 않았고 root
`overrides`도 유지했다. 새 `apps/server` 테스트는 추가하지 않았으며, 기존 테스트의
`package.json` 등록 완전성은 `test-registration-completeness`로 확인했다.

### 정정 — "배포 브랜치의 게이트가 죽어 있었다"는 과장이었다

어제 항목은 `production.private`의 `dependency-audit`이 **죽어 있다(dead)**고 적었고,
운영 메모에는 "CI의 npm 10이 retired `quick` 엔드포인트로 폴백해 400을 뱉으므로 이
monorepo에서 `npm audit`은 **결코 성공할 수 없다**"고 남아 있었다. 오늘 실제 CI 실행
이력을 세어 보니 **둘 다 사실이 아니다.**

- `production.private`의 최근 CI 런 **27건이 전부 success**다. 최신 런(`33817872378`)의
  스텝별 결론을 봐도 `npm audit (moderate 이상 실패)` = **success**이고, 뒤따르는
  오프라인 가드 5종도 전부 success다. 이 브랜치에서 가드가 실제로 skip된 적은 없다.
- `main`에서도 수정 전 18개 런 중 **16건이 success**였다. 즉 `npm audit`은
  *간헐적으로* 실패할 뿐 상시 실패가 아니다.

동시에, **스텝 순서 결함 자체는 실재하며 실제로 재현됐다.** 수정 전 `main`의 실패
런 2건(`33823224505` @ 00:47Z, `33830569471` @ 02:43Z)은 첫 스텝 `npm audit`이 failure로
죽었고, 같은 잡의 `배포 브랜치 감사 커버리지 가드`·`정기 감사 커버리지 가드` 등
**뒤따르는 오프라인 가드가 전부 skipped**로 남았다. 수정이 랜딩한 뒤의 런
(`33832257372` 이후)은 취약점 감사가 success이면서 오프라인 가드도 모두 success다.

정리하면 어제의 **조치 방향은 옳았고 근거도 재현됐지만, 심각도 서술이 틀렸다**:
배포 브랜치의 게이트는 "죽어 있는" 것이 아니라 **간헐적 네트워크 실패에 오프라인
가드까지 함께 침묵당하는 잠재 결함**이다. 발생 빈도는 `main` 기준 하루 18런 중 2회
수준이고 `production.private`에서는 아직 0회다. 상시 장애가 아니므로 **긴급하지
않다** — 이 정정의 실질적 의미는 아래 이월 항목의 처리 시급성을 낮춘다는 것이다.

### 이월 — PR #8 병합은 운영자 결정 사항 (프로덕션 배포를 유발)

배포 브랜치의 위 순서 결함을 고치는 PR #8(`fix/prod-dependency-audit-gate` →
`production.private`)은 여전히 **OPEN**이다. 상태는 `MERGEABLE`/`mergeStateStatus:
CLEAN`이고 체크 8종 전부 SUCCESS로, 기술적으로는 지금 병합 가능하다. 변경 범위도
`.github/workflows/ci.yml`, `scripts/audit-lockfile-advisories.mjs`,
`apps/server/test/lockfile-advisory-audit-guard.test.mjs`,
`apps/server/package.json`(테스트 등록) 4개 파일뿐으로 **런타임 코드는 건드리지
않는다.**

그럼에도 이번 감사에서 **병합하지 않았다.** `production.private`에는 `main`에 없는
`deploy.yml`이 있고, 이 브랜치로의 push는 곧바로 **Docker 이미지 빌드 + GHCR push +
NAS SSH 배포**를 실행한다. 즉 병합은 CI 설정 변경으로 끝나지 않고 **실제 운영
서비스의 재배포**를 유발한다. 애플리케이션 소스가 동일하므로 기능적 변화는 없을
것으로 보이나, 컨테이너 교체를 수반하는 되돌리기 어려운 외부 영향이고, 위 정정대로
긴급성도 없다. 따라서 자동 감사 루프가 단독으로 실행할 일이 아니라고 판단해
**운영자 승인 대기 상태로 남긴다.**

승인 시 조치는 PR #8 병합 한 번으로 끝난다(배포 창을 고려해 시점만 택하면 된다).

### 이월 (변동 없음) — 이중 출처 폴백의 CI rate limit

2026-09-04 항목의 "이중 출처 폴백이 CI에서는 rate limit에 걸린다"는 미해결 설계
과제 그대로다. 오늘 `main`의 취약점 감사 런은 모두 success였고 로컬 실행도 npm 축
단독으로 통과해 새로 관찰된 사실은 없다. 문서화된 트레이드오프(=`ci.yml`은
`pull_request`에서 PR 코드를 실행하므로 토큰을 두지 않는다)를 임의로 뒤집지 않았다.

## 재검증 로그 — 2026-09-06 (`main` @ `4d5298b6`)

최신 원격 refs를 fetch한 뒤 `main`(`4d5298b6`)과 실제 배포 브랜치
`production.private`(`0ddec72f`)를 함께 감사했다. 두 브랜치 모두 어제 이후 움직였다.

**의존성 드리프트 없음.** `package-lock.json`, 루트 `package.json`,
agent-manager manifest는 두 브랜치 간 **blob 단위로 동일**했다. 차이가 나는 것은
`apps/server/package.json`과 `apps/client/package.json` 둘뿐이고, 그 차이는 전부
테스트 등록 목록(`test`/`pretest` 스크립트)이다 — 의존성 필드는 완전히 동일하다.
`package-lock.json`은 어제 기준점(`d4b3fa5f`)과도 blob이 같아, 이번 주기에 새로
편입된 의존성 표면 자체가 없다.

취약점은 **moderate 이상 0건**(패키지 537개 / 버전 580개, 출처 npm)이었다. 판정은
`scripts/audit-lockfile-advisories.mjs --audit-level=moderate`로 냈다.
`audit-deploy-branch-deps`는 배포 브랜치 lockfile이 현재 트리와 동일함을 확인해 같은
결론을 승계했다. 발행 트리는 live/next 모두 moderate 이상 0건 + install script 0개였고,
lockfile 대비 12건의 버전 drift도 전부 advisory 0건이었다. 액션 참조 19개는 전부 커밋
SHA 고정, install-script 3개(`@scarf/scarf`, `esbuild`, `fsevents`)는 전부 허용목록
내였다. 루트 `overrides`도 lockfile에서 직접 확인했다 — multer 2.2.0,
@hono/node-server 2.1.0, js-yaml 5.2.3(+cosmiconfig 하위 4.3.1), picomatch 4.0.5로
**취약 버전이 되살아난 흔적 없음**. 가드 **87/87** 통과.

패키지 변경과 lockfile 재생성은 하지 않았다. `npm audit fix`는 사용하지 않았고 root
`overrides`도 유지했다. 새 `apps/server` 테스트는 추가하지 않았으며, 기존 테스트의
`package.json` 등록 완전성은 `test-registration-completeness`로 확인했다.

### 해소 — 배포 브랜치의 스텝 순서 결함은 PR #8 없이 닫혔다

어제 "운영자 승인 대기"로 남겨둔 이월 항목(PR #8 병합)은 **더 이상 필요하지 않다.**
`production.private`가 그 사이 `main`을 정상 병합했고(`0ddec72f`, "Merge
remote-tracking branch 'origin/main' into production.private"), `main`에는 이미 고친
`ci.yml`·감사 스크립트·가드 테스트가 들어 있었다. 그래서 PR #8이 하려던 변경이
**일반 병합 경로로 이미 배포 브랜치에 도달했다.**

blob 단위로 확인한 결과:

- `.github/workflows/ci.yml` — `main`과 `production.private`가 **완전히 동일**
  (`79070ad3`). 배포 브랜치의 `dependency-audit`도 이제 오프라인 가드 5종을 먼저
  돌리고 네트워크 의존 스텝을 뒤에 둔다.
- `scripts/audit-lockfile-advisories.mjs`(`563eefef`),
  `apps/server/test/lockfile-advisory-audit-guard.test.mjs`(`a7b1d203`) — 양쪽 동일.
- `apps/server/package.json`에 `lockfile-advisory-audit-guard` 등록도 존재.

즉 PR #8의 파일 4개가 전부 배포 브랜치에 반영돼 있다. 실제 실행으로도 확인했다 —
병합 push가 띄운 CI 런 `33963883801`의 `dependency audit` 잡은 스텝 순서가 고쳐진
형태(install-script → 액션 SHA → 배포 브랜치 커버리지 → 정기 감사 커버리지 → 발행
범위 → 취약점 감사)로 **전 스텝 success**였고, `schedule` 전용 두 스텝만 의도대로
skipped였다. 같은 커밋의 `Deploy AI Workflow Board`도 success다. CI 이력은
`main` 최근 10런 전부 success, `production.private` 최근 10런 전부 success다.

**PR #8은 이제 중복이라 `CONFLICTING`/`DIRTY` 상태다** — 같은 파일이 두 경로로
추가돼 충돌한다. 어제 이 PR을 병합하지 않은 판단(= 배포 브랜치 push가 곧 운영
재배포이므로 감사 루프가 단독 실행할 일이 아니다)은 결과적으로 옳았다: 정규 릴리스
흐름이 같은 내용을 실어 날랐고, 감사 루프가 별도의 배포를 유발하지 않았다.
**남은 조치는 PR #8을 닫는 것뿐이며, 이는 코드 영향이 없다.** 다만 PR 상태 변경도
외부에 보이는 조작이라 이번 감사에서는 실행하지 않고 운영자 판단으로 남긴다.

### 이월 (변동 없음) — 이중 출처 폴백의 CI rate limit

2026-09-04 항목의 "이중 출처 폴백이 CI에서는 rate limit에 걸린다"는 미해결 설계
과제 그대로다. 오늘 `main`·`production.private` 양쪽의 취약점 감사 런이 모두
success였고 로컬 실행도 npm 축 단독으로 통과해, 새로 관찰된 사실은 없다.
문서화된 트레이드오프(=`ci.yml`은 `pull_request`에서 PR 코드를 실행하므로 토큰을
두지 않는다)를 임의로 뒤집지 않았다.

## 재검증 로그 — 2026-09-08 (`main` @ `4d5298b6`)

최신 원격 refs를 fetch한 뒤 `main`(`4d5298b6`)과 실제 배포 브랜치
`production.private`(`0ddec72f`)를 함께 감사했다. **두 브랜치 모두 어제 이후 움직이지
않았다** — 어제 기록한 sha 그대로다.

**의존성 드리프트 없음.** `package-lock.json`, 루트 `package.json`,
agent-manager manifest는 두 브랜치 간 **blob 단위로 동일**했고(`37538a2e` /
`a3cc6b2c` / `0161cfdf`), 어제 기준점과도 같다. 차이가 나는 것은
`apps/server/package.json`과 `apps/client/package.json` 둘뿐인데, 이번에는 눈으로
보지 않고 **manifest를 파싱해 의존성 필드만 비교**했다 — `dependencies` /
`devDependencies` / `peerDependencies` / `optionalDependencies` / `overrides` /
`resolutions` / `engines` 7개 필드가 두 브랜치에서 전부 동일했고, 스크립트 키 집합도
동일하며 본문이 다른 것은 `server`의 `test`와 `client`의 `pretest` 둘뿐이다. 즉
드리프트의 정체는 테스트 등록 목록이며 **의존성 표면 차이는 0**이다.

취약점은 **moderate 이상 0건**(패키지 537개 / 버전 580개, 출처 npm)이었다. 이번에는
한 단계 더 내려 `--audit-level=low`로도 돌렸고 **low 이상도 0건**이었다 — 평소 게이트가
가리고 있을 수 있는 저심각도 잔여물조차 없다는 뜻이다. `audit-deploy-branch-deps`는
배포 브랜치 lockfile이 현재 트리와 동일함을 확인해 같은 결론을 승계했다. 발행 트리는
live/next 모두 moderate 이상 0건 + install script 0개였고, lockfile 대비 12건의 버전
drift도 전부 advisory 0건이었다. 액션 참조 19개는 전부 커밋 SHA 고정, install-script
3개(`@scarf/scarf`, `esbuild`, `fsevents`)는 전부 허용목록 내였다. 가드 **87/87** 통과.

패키지 변경과 lockfile 재생성은 하지 않았다. `npm audit fix`는 사용하지 않았고 root
`overrides`도 유지했다. 새 `apps/server` 테스트는 추가하지 않았으며(아래 "확인 —
가드 공백 없음" 참조), 기존 테스트의 `package.json` 등록 완전성은
`test-registration-completeness`로 확인했다.

### 확인 — root `overrides` 4개가 각각 아직 일을 하고 있는지 역추적했다

여태 재검증은 "override가 의도한 버전으로 해석됐는가"만 봤다(multer 2.2.0,
@hono/node-server 2.1.0, js-yaml 5.2.3, picomatch 4.0.5 — 오늘도 동일). 이번엔 반대
방향으로, **lockfile에서 그 4개를 요구하는 쪽을 전부 뽑아** override가 실제로 범위를
다시 쓰고 있는지 봤다:

- `js-yaml` — `@nestjs/swagger`가 **정확히 `5.2.1`을 핀**한다. override가 없으면
  5.2.1이 그대로 들어온다. **여전히 load-bearing.**
- `picomatch` — `@angular-devkit/core`(및 `@nestjs/schematics` 하위 사본)가 **정확히
  `4.0.4`를 핀**한다. `vite`는 이제 스스로 `^4.0.5`를 요구한다. **여전히 load-bearing.**
- `@hono/node-server` — `@modelcontextprotocol/sdk`가 `^1.19.9 || ^2.0.5`를 받는다.
  override(`^2.0.10`)가 1.x 갈래를 막고 2.1.0으로 고정한다. **여전히 load-bearing.**
- `multer` — `@nestjs/platform-express`가 이제 **정확히 `2.2.0`을 요구**한다. 즉 상류가
  스스로 안전 버전으로 올라와, 이 override는 **현재로선 중복**이다.

`multer` override는 **그대로 둔다.** 중복이라는 것은 "지금 이 상류 버전 기준으로"만
참이고, `@nestjs/platform-express`가 다음 릴리스에서 범위를 넓히면 즉시 다시
load-bearing이 된다. 제거해서 얻는 것은 없고(해석 결과가 동일하다) 잃는 것은 회귀
차단선이다. 이 항목은 "지워도 되는 것"이 아니라 **defense-in-depth로 유지 중**임을
기록해 두는 것이 목적이다.

### 확인 — ontology 추출용 네이티브 의존성도 감사 집합 안에 있다

`@node-rs/xxhash`와 tree-sitter 계열은 lockfile에 있으나 공유 `node_modules`에는 없어
"감사에서 새는 것 아니냐"를 확인했다. `lockfilePackages()`를 직접 호출해 감사 집합을
열어 본 결과 전부 포함돼 있다 — `@node-rs/xxhash@1.7.7`과 **플랫폼 바이너리 13개**
(android/darwin/freebsd/linux/win32 전 조합), `web-tree-sitter@0.25.10`,
`tree-sitter-wasms@0.1.13`. 감사 스크립트는 `resolved`가 레지스트리 URL인 엔트리를
dev/optional 구분 없이 전부 담기 때문이며, 이들 모두 advisory 0건이다. 덧붙여 이
네이티브 패키지들은 **prebuilt 바이너리라 install script가 없어** 허용목록이 3개로
유지된다 — 네이티브 의존성이 늘었는데 install-script 표면은 늘지 않았다.

### 진단 — 로컬 빌드 실패는 저장소 결함이 아니라 공유 `node_modules` 노후화다

`npm test -w server`가 `nest build` 단계에서 5건의 TS 에러로 죽는다
(`Cannot find module '@node-rs/xxhash'` 외). **저장소 문제가 아니다.** 감사 워크트리의
`node_modules`는 공유 체크아웃(`/mnt/data/awb-agents/awb/repo/node_modules`)으로 가는
심링크인데, 그 트리가 현재 lockfile보다 낡았다. 근거 두 가지: (1) lockfile에 있는
`@node-rs/xxhash`·`tree-sitter`·`web-tree-sitter`가 설치 트리에 아예 없고, (2) 설치된
`picomatch`가 **4.0.4**인데 lockfile은 **4.0.5**다. 실제 CI는 양쪽 브랜치 최근 런이
전부 success이므로 빌드는 정상이다. 워크폴더 정책상 새 install을 돌리지 않았고, 감사
판정은 어차피 `node_modules`가 아니라 **lockfile을 직접 읽어** 내므로 결론에 영향이
없다. 가드 테스트들은 빌드를 우회해 직접 실행해 87/87을 확인했다. **다음 감사에서
같은 증상을 저장소 회귀로 오인하지 말 것.**

### 확인 — 가드 공백 없음 (레지스트리 호스트 / integrity)

lockfile의 `resolved` 호스트와 integrity 해시를 손으로 훑어 **604개 엔트리 전부가
`registry.npmjs.org`로 https resolve되고 integrity 해시를 갖는다**를 확인했다(대체
레지스트리 주입·dependency confusion 흔적 0건, `lockfileVersion: 3`). 이걸 새 가드로
추가하려다 확인해 보니 **이미 `supply-chain-integrity-guard.test.mjs`가 강제하고
있었다**(전제 2번). 중복 가드를 만들지 않았다 — 새 테스트를 추가하지 않은 이유가
이것이고, 따라서 `package.json` 등록 대상도 없다.

### 정기 감사 런 확인

`main`의 최신 cron 런(`34105558246`, 2026-09-07)은 `dependency audit` 잡 **11개 스텝
전부 success**였고, 순서도 고쳐진 형태(install-script → 액션 SHA → 배포 브랜치 커버리지
→ 정기 감사 커버리지 → 발행 범위 → 취약점 감사) 그대로였다. `schedule` 전용 두 스텝
(배포 브랜치 lockfile 재감사, 발행 트리 재감사)도 이번엔 cron이라 실제로 **실행되어
success**였다. 나머지 잡은 설계대로 skipped.

### 이월 (변동 없음) — PR #8 정리와 이중 출처 폴백의 CI rate limit

PR #8은 여전히 열려 있고 `CONFLICTING`이다. 어제 확인한 대로 그 내용은 이미 정규 병합
경로로 배포 브랜치에 도달했으므로 **남은 조치는 닫는 것뿐이고, 코드 영향은 없다.** PR
상태 변경은 외부에 보이는 조작이라 이번에도 실행하지 않고 운영자 판단으로 남긴다.
이중 출처 폴백의 CI rate limit 설계 과제도 그대로다 — 오늘 로컬 실행이 npm 축 단독으로
통과했고 CI 런도 success라 새로 관찰된 사실이 없다.

## 재검증 로그 — 2026-09-09 (`main` @ `4d5298b6`)

최신 원격 refs를 fetch한 뒤 `main`(`4d5298b6`)과 실제 배포 브랜치
`production.private`(`0ddec72f`)를 함께 감사했다. **두 브랜치 모두 이틀째 움직이지
않았다** — 09-08에 기록한 sha 그대로다.

**의존성 드리프트 없음.** `package-lock.json`, 루트 `package.json`, agent-manager
manifest는 두 브랜치 간 **blob 단위로 동일**했고(`37538a2e` / `a3cc6b2c` /
`0161cfdf`), 어제 기준점과도 같다. 차이가 나는 manifest는 여전히
`apps/server/package.json`과 `apps/client/package.json` 둘뿐이며, 본문 차이는
`server`의 `test`와 `client`의 `pretest` **한 줄씩**뿐이다 — 배포 브랜치가 아직
병합하지 않은 신규 테스트 등록분이라 **의존성 표면 차이는 0**이다.

취약점은 **moderate 이상 0건**(패키지 537개 / 버전 580개, 출처 npm)이었고, 어제와
같이 `--audit-level=low`로도 내려 돌려 **low 이상도 0건**을 확인했다.
`audit-deploy-branch-deps`는 배포 브랜치 lockfile이 현재 트리와 동일함을 확인해 같은
결론을 승계했다. 액션 참조 19개는 전부 커밋 SHA 고정, install-script
3개(`@scarf/scarf`, `esbuild`, `fsevents`)는 전부 허용목록 내였다. root `overrides`
4종도 의도한 버전으로 그대로 해석됐다(multer 2.2.0, @hono/node-server 2.1.0,
js-yaml 5.2.3, picomatch 4.0.5). 가드 **87/87** 통과
(16 + 16 + 39 + 6 + 6 + 4).

패키지 변경과 lockfile 재생성은 하지 않았다. `npm audit fix`는 사용하지 않았고 root
`overrides`도 유지했다. **새 `apps/server` 테스트를 추가하지 않았으므로
`package.json`의 `test` 스크립트에 등록할 대상도 없다** — 기존 등록의 완전성은
`test-registration-completeness` 4건으로 확인했다.

### 신규 확인 — 배포 전용 `deploy.yml`은 `main` 쪽 감사가 구조적으로 볼 수 없다

`audit-action-pins.mjs`는 `readdirSync(.github/workflows)`로 **체크아웃된 트리에
존재하는** 워크플로만 훑는다(스크립트 45행). 그런데 `deploy.yml`은
`production.private`에만 있는 파일이므로, `main`에서 돌린 오늘의 "액션 참조 19개
전부 고정"이라는 결과는 **`deploy.yml`을 한 번도 보지 않은 숫자**다. 여태 재검증이
이 숫자를 배포 표면까지 포괄하는 것처럼 읽어 온 여지가 있어 명시해 둔다.

빈 구멍은 아니다. `audit-ci-branch-coverage`가 보장하듯 `production.private` push는
같은 `ci.yml`의 dependency-audit 잡을 태우고, 그 체크아웃에는 `deploy.yml`이 있으므로
거기서는 실제로 스캔된다. 다만 그건 CI가 대신 봐 준다는 뜻이지 이쪽 런이 봤다는
뜻은 아니라서, 오늘은 `git show origin/production.private:.github/workflows/deploy.yml`로
**직접 꺼내 손으로 검증**했다:

- `uses:` 5개 — `actions/checkout`, `docker/setup-buildx-action`,
  `docker/login-action`, `docker/build-push-action`, `appleboy/ssh-action` —
  **전부 40자 커밋 SHA 고정**(각 줄에 `# vX.Y.Z` 주석 병기). 태그/브랜치 참조 0건.
- `permissions:`는 `contents: read` 단 하나. GHCR push가 있는데도 `packages: write`가
  없다 — 레지스트리 로그인을 `GITHUB_TOKEN`이 아니라 별도 시크릿으로 하기 때문이며,
  결과적으로 워크플로 토큰 권한은 **최소 상태**다.

즉 배포 브랜치를 `main`과 나란히 놓고 보면 공급망 표면은 `deploy.yml` 208줄이
전부이고, 그 208줄이 오늘 기준 고정·최소권한을 만족한다. `ci.yml`,
`publish-agent-manager.yml`, `scripts/audit-*.mjs`는 두 브랜치 간 blob 동일이라
추가로 볼 것이 없었다.

### 이월 (변동 없음) — PR #8 정리

PR #8은 여전히 열려 있고 `CONFLICTING`이다. 내용이 이미 정규 병합 경로로 배포
브랜치에 도달했다는 판단은 그대로이므로 **남은 조치는 닫는 것뿐이고 코드 영향은
없다.** PR 상태 변경은 외부에 보이는 조작이라 이번에도 운영자 판단으로 남긴다.
감사 기록 PR #9는 열려 있고 `MERGEABLE`이다.

## 재검증 로그 — 2026-09-10 (`main` @ `4d5298b6`)

**이번 주기는 조용하지 않았다 — moderate 이상 7건이 새로 떴고, 실제로 고쳤다.**
09-08·09-09 두 번의 재검증이 "0건"이었는데 lockfile은 그때와 blob 단위로 동일하다.
즉 **우리 트리가 움직인 게 아니라 advisory DB가 움직였다** — 어제까지 존재하지
않던 advisory 7건이 그 사이 공개돼 기존 버전에 소급 적용된 것이다. 재검증 루프를
"어제 0건이었으니 오늘도 0건"으로 건너뛰면 안 되는 이유가 이 주기에 실증됐다.

### 탐지된 7건과 유입 경로

| 패키지 | 설치됨 | 취약 범위 | 심각도 | 유입 경로 |
| --- | --- | --- | --- | --- |
| `multer` | 2.2.0 | `<2.3.0` / `=2.2.0` / `<2.3.0` (3건) | high | `@nestjs/platform-express` 가 `2.2.0` 을 **정확 고정** |
| `hono` | 4.13.0 | `<4.13.5` (3건) | moderate | `@modelcontextprotocol/sdk` → `hono@^4.11.4` |
| `js-yaml` | 4.3.1 | `>=4.0.0 <4.3.2` | high | `@nestjs/cli` → `fork-ts-checker-webpack-plugin` → `cosmiconfig` → `js-yaml@^4.1.0` |

`js-yaml` 항목의 출력에 `설치됨: 4.3.1, 5.2.3` 으로 두 버전이 찍히는데, 취약 범위
`>=4.0.0 <4.3.2` 에 걸리는 건 **`cosmiconfig` 밑의 4.3.1 하나뿐**이다. 루트의 5.2.3
(`@nestjs/swagger` override 로 올려둔 것)은 무관하며, 스크립트가 패키지명 단위로
설치 버전을 모아 찍기 때문에 같이 보이는 것이다.

`multer` 3건은 전부 DoS 이고 이 앱은 실제로 `@nestjs/platform-express` 의 파일
업로드 경로를 쓰므로 **런타임 노출이 있는 실 취약점**이다. `hono` 3건은
MCP SDK 가 끌고 오는 것으로, 이 저장소는 Hono 서버를 직접 띄우지 않아 `toSSG()` /
`parseBody()` 경로는 닿지 않지만 트리에 있는 이상 올린다.

### 조치 — root `overrides` 3곳 + lockfile 전체 재생성

`npm audit fix` 는 이번에도 쓰지 않았다(루트 `overrides` 를 파괴한다). 대신
`package.json` 의 `overrides` 를 고쳐 하한을 올리고 lockfile 을 통째로 재생성했다.

```
  "multer": "^2.2.0"  →  "^2.3.0"
  (신규)              →  "hono": "^4.13.5"
  (신규)              →  "cosmiconfig": { "js-yaml": "^4.3.2" }
```

`multer` 는 `@nestjs/platform-express` 가 `2.2.0` 을 정확 고정하므로 override 없이는
절대 올라가지 않는다. `hono` 는 `@hono/node-server` 만 override 돼 있었고 `hono`
본체는 비어 있어 새로 추가했다 — MCP SDK 의 선언 범위 `^4.11.4` 와 충돌하지 않는다.
`js-yaml` 은 `cosmiconfig` 의 선언 범위가 `^4.1.0` 이라 5.x 로 올리면 API 가정이
깨질 수 있어, **같은 4.x 안의 수정판 4.3.2** 로만 올리는 중첩 override 를 썼다.
기존 `@nestjs/swagger` → `js-yaml` override 와 같은 형태다.

결과 해결 버전: `multer` 2.2.0 → **2.3.0**, `hono` 4.13.0 → **4.13.7**,
`cosmiconfig/js-yaml` 4.3.1 → **4.3.2**.

### 재생성의 파급 범위 (숨기지 않고 적어 둔다)

lockfile 전체 재생성이라 **120개 패키지가 함께 움직였다** (추가 2 / 제거 4,
총 610 → 608 항목). 전부 기존 선언 범위 안의 patch·minor 상향이고 major 이동은
0건이지만, 취약점 3종만 고친 최소 변경이 아니라는 점은 분명히 해 둔다. 눈에 띄는
동반 상향은 `@nestjs/common`·`core`·`platform-express` 11.1.28 → 11.2.3(minor),
`vite` 8.2.0 → 8.2.2, `pg` 8.22.0 → 8.23.0, `zod` 4.4.3 → 4.5.4,
`playwright` 1.62.1 → 1.63.0, `esbuild` 0.28.1 → 0.28.2 등이다. 선언 범위를 손대지
않았으므로 CI 의 `npm ci` 가 어차피 다음 재해결에서 집었을 버전들이다.

### 함정 — 액션 워크트리에서 lockfile 을 재생성하면 조용히 오염된다

처음 `npm install --package-lock-only` 를 그대로 돌렸더니 재생성된 lockfile 의
경로가 전부 `../../../repo/node_modules/...` 로 나왔다. 이 워크트리의
`node_modules` 는 공유 체크아웃(`/mnt/data/awb-agents/awb/repo/node_modules`)을
가리키는 **심링크**라서, npm 이 그걸 따라가 **프로젝트 루트 밖을 가리키는 트리**를
lockfile 로 받아쓴 것이다. 게다가 그 공유 트리는 브랜치 lockfile보다 오래돼
(`hono` 가 4.13.1 로 찍히는 등) 내용마저 틀렸다.

증상이 "에러" 가 아니라 "그럴듯한 lockfile" 이라 그대로 커밋될 수 있었다.
조치는 재생성 동안만 심링크를 옆으로 치우는 것:

```
mv node_modules node_modules.awbtmp
rm -f package-lock.json && npm install --package-lock-only --ignore-scripts
mv node_modules.awbtmp node_modules      # trap 으로 실패 시에도 복원
```

이렇게 하면 npm 이 레지스트리에서 새로 해결하고, 경로도 정상 `node_modules/...`
로 나온다. 공유 트리는 건드리지 않으며 실제 `node_modules` 설치도 발생하지 않는다
(`--package-lock-only`). 재생성 후 `../../../repo` 문자열이 lockfile 에 0건인지
확인하는 것을 검증 절차로 삼을 것.

### 게이트 결과

- `audit-lockfile-advisories --audit-level=moderate` — **0건** (패키지 538 / 버전 579, 출처 npm)
- 같은 스크립트 `--audit-level=low` — **0건** (low 까지 내려도 깨끗)
- `audit-install-scripts` — install-script 3개(`@scarf/scarf`, `esbuild`, `fsevents`) 전부 허용목록 내
- `audit-action-pins` — 액션 참조 19개 전부 커밋 SHA 고정
- `audit-ci-branch-coverage` / `audit-cron-coverage` — 통과
- `audit-published-deps --offline` — 선언 범위 4개 전부 상한 있음
- 가드 **87/87** 통과 (16 + 16 + 39 + 6 + 6 + 4)

새 `apps/server` 테스트를 추가하지 않았으므로 `package.json` 의 `test` 스크립트에
등록할 대상은 없다 — 기존 등록의 완전성은 `test-registration-completeness` 4건으로
확인했다.

### 배포 브랜치 `production.private` — **현재 취약. 병합 필요**

`audit-deploy-branch-deps` 가 `production.private`(`0ddec72f`) 에 대해 **FAIL —
moderate 이상 7건**을 반환했다. 위 7건과 정확히 같은 목록이다. 이 브랜치의
lockfile 은 수정 전 `main` 과 blob 동일(`37538a2e`)이라 당연한 결과다.

지금까지의 재검증에서 `production.private` 는 "drift 없음 = 문제 없음" 이었지만,
**이번엔 실제로 취약한 트리가 배포돼 돌고 있는 상태**다. 이전 주기들과 성격이 다르다.

다만 그 브랜치로의 병합은 `deploy.yml` 을 태워 GHCR 이미지 빌드 + NAS SSH 배포까지
자동 실행하는 **되돌리기 어려운 외부 조작**이므로, 이번에도 감사 런이 독단으로
하지 않고 **운영자 승인 사항으로 남긴다.** 과거 주기의 교훈대로 정규 릴리스 경로
(`main` → `production.private` 정기 병합)를 타면 이 수정도 그대로 따라간다. 다만
이번 건은 성격상 **다음 정기 병합을 기다릴지, 앞당길지를 운영자가 판단**해야 한다.

### 이월 (변동 없음) — PR #8 정리

PR #8 은 여전히 열려 있고 `CONFLICTING` 이며, 내용은 이미 정규 병합 경로로 배포
브랜치에 도달했다. 남은 조치는 닫는 것뿐이고 코드 영향은 없다 — 이번에도 운영자
판단으로 남긴다.

## 재검증 로그 — 2026-09-11 (`main` @ `ef98b93b`)

**`main` 은 깨끗해졌고, 배포 브랜치는 아직 아니다.** 어제(09-10) 고친 7건이 PR #9
로 `main` 에 들어왔고(`ef98b93b`, 병합 2026-09-10T07:37+09:00), 오늘 재검증에서
`main` 은 `--audit-level=moderate` **0건**, 내려서 `--audit-level=low` 로도
**0건**이었다(패키지 538개 / 버전 579개, 출처 npm). 반면
`production.private`(`0ddec72f`) 은 **어제와 똑같은 7건을 그대로 안고 있다.**

### 이번 주기의 핵심 — 드리프트가 "없음" 에서 "있음" 으로 바뀌었다

여태 재검증에서 `production.private` 는 lockfile 이 `main` 과 blob 동일이라
"드리프트 없음 = 결론 승계" 로 끝났다. **오늘부터는 아니다.** 의존성 표면 자체가
갈라졌다:

| 파일 | `production.private` | `main` | |
|---|---|---|---|
| `package.json` | `a3cc6b2c` | `17cbfa8b` | **DIFF** |
| `package-lock.json` | `37538a2e` | `e464f1db` | **DIFF** |
| `apps/server/package.json` | `eb3560ac` | `2fcf291c` | DIFF |
| `apps/client/package.json` | `f3585229` | `ae324662` | DIFF |
| `apps/agent-manager/package.json` | `0161cfdf` | `0161cfdf` | SAME |

앞의 둘이 실제 취약점 축이다. 루트 `package.json` 차이는 정확히 **어제의 override
수정분**이다 — `multer ^2.2.0 → ^2.3.0`, `hono ^4.13.5` 신규,
`cosmiconfig → js-yaml ^4.3.2` 신규. 배포 브랜치에는 이 세 줄이 없으므로 lockfile 도
수정 전 상태 그대로다.

`audit-deploy-branch-deps` 결과는 **FAIL — moderate 이상 7건**, 어제 `main` 에서
봤던 것과 정확히 같은 목록이다:

- `[high] multer` 2.2.0 — DoS 3건 (GHSA-wc9g-mqfw-jrwm / GHSA-qfvm-cv95-jqjf / GHSA-535w-7cp7-47q4)
- `[high] js-yaml` 4.3.1 — `maxTotalMergeKeys` CPU 소진 (GHSA-2883-xcg3-v3hh)
- `[moderate] hono` 4.13.0 — `toSSG()` 경로 탈출 / `parseBody()` 메모리 소진 / 쿼리 파서 differential (GHSA-gqvv-2mrq-wpjv, GHSA-g6gw-c38x-mqfc, GHSA-crvj-82cr-hjcx)

### 알람은 이미 울리고 있다 — 그리고 병합 전까지 계속 붉다

`main` 의 **정기(schedule) CI 가 어제부터 실패 중**이고, 오늘 원인을 스텝 단위로
확인해 두었다. 두 번의 실패는 원인이 서로 다르다:

- run `34332063974` (09-09 08:58Z) — 실패 스텝 **`취약점 감사`**. 즉 그 시점엔
  `main` 자신이 취약했다(7건이 막 공개된 직후).
- run `34457959150` (09-10 08:57Z) — 앞의 오프라인 가드 5종과 `취약점 감사` 는 전부
  **success**, 실패는 오직 **`배포 브랜치 lockfile 재감사 (schedule 전용)`** 하나다.

두 번째 run 은 이미 병합된 `ef98b93b` 위에서 돌았다. 다시 말해 **`main` 의 야간
CI 가 지금 붉은 이유는 100% `production.private` 때문**이며, 그 브랜치를 갱신하기
전까지 매일 밤 같은 자리에서 계속 실패한다. 이건 게이트 고장이 아니라 게이트가
설계대로 작동하는 모습이다 — `audit-deploy-branch-deps` 는 `if: github.event_name
== 'schedule'` 이라 push/PR 에서는 돌지 않으므로, 배포 브랜치의 시간축 취약점을
잡아 주는 축은 이 cron 하나뿐이다.

### 조치 — 릴리스 PR 을 열어 두었다 (병합은 하지 않음)

`production.private` 를 고치는 방법은 lockfile 을 그 브랜치에서 따로 만지는 게
아니라 **`main` 을 정규 릴리스 경로로 병합하는 것**이다. 수정본이 이미 `main` 에
있고, 두 브랜치 차이는 226개 파일인데 **배포 브랜치에만 있는 파일은
`.github/workflows/deploy.yml` 하나뿐**이라 병합이 그것을 지우지 않는다.

다만 `production.private` 로의 **push** 는 `deploy.yml` 을 태워 GHCR 이미지 빌드 +
NAS SSH 배포까지 자동 실행하는 되돌리기 어려운 외부 조작이다. 그래서 이번에도
감사 런이 병합을 직접 하지는 않는다. 대신 한 단계 앞까지만 진행했다 —
`main` → `production.private` **릴리스 PR 을 열어 두었다.** `deploy.yml` 의 트리거를
직접 확인한 결과 `on: push: branches: [production.private]` 와 `workflow_dispatch`
뿐이므로 **PR 을 여는 것만으로는 배포가 일어나지 않는다.** 배포를 트리거하는 것은
merge 버튼이고, 그 클릭은 운영자 몫으로 남긴다.

지난 주기의 교훈("정규 병합을 기다리면 감사 수정도 공짜로 따라간다")은 그대로
유효하지만, 이번 건은 **기다리는 동안 실제 취약 트리가 배포돼 돌고 있다**는 점이
다르다. 그래서 "기다린다" 가 아니라 "운영자가 즉시 판단할 수 있도록 PR 로 올려
둔다" 로 한 칸만 옮겼다.

### 게이트 결과 (`main` @ `ef98b93b`)

- `audit-lockfile-advisories --audit-level=moderate` — **0건** (패키지 538 / 버전 579, 출처 npm)
- 같은 스크립트 `--audit-level=low` — **0건**
- `audit-deploy-branch-deps` — **FAIL 7건** (`production.private`, 위 참조)
- `audit-install-scripts` — install-script 3개(`@scarf/scarf`, `esbuild`, `fsevents`) 전부 허용목록 내
- `audit-action-pins` — 액션 참조 19개 전부 커밋 SHA 고정
- `audit-ci-branch-coverage` / `audit-cron-coverage` — 통과
- `audit-published-deps --offline` — 선언 범위 4개 전부 상한 있음
- 가드 **87/87** 통과 (16 + 16 + 39 + 6 + 6 + 4)

root `overrides` 는 의도한 버전으로 그대로 해석됐다 — `multer` 2.3.0,
`@hono/node-server` 2.1.1, `hono` 4.13.7, `js-yaml` 4.3.2 / 5.4.1,
`picomatch` 4.0.7.

패키지 변경과 lockfile 재생성은 하지 않았다(`main` 이 이미 0건이라 고칠 것이 없다).
`npm audit fix` 는 사용하지 않았고 root `overrides` 도 유지했다. **새 `apps/server`
테스트를 추가하지 않았으므로 `package.json` 의 `test` 스크립트에 등록할 대상도
없다** — 기존 등록의 완전성은 `test-registration-completeness` 4건으로 확인했다.

### 이월 (변동 없음) — PR #8 정리

PR #8 은 여전히 열려 있고 `CONFLICTING` 이며, 내용은 이미 정규 병합 경로로 배포
브랜치에 도달했다. 남은 조치는 닫는 것뿐이고 코드 영향은 없다 — 이번에도 운영자
판단으로 남긴다.

---

## 재검증 로그 — 2026-09-12 (`main` @ `ef98b93b`)

**`main` 은 이틀째 0건, 배포 브랜치는 이틀째 같은 7건이다.** 두 브랜치 모두 팁이
어제와 같고(`main` `ef98b93b`, `production.private` `0ddec72f`), 재검증 결과도
그대로다 — `main` 은 `--audit-level=moderate` **0건**, 내려서 `--audit-level=low`
로도 **0건**(패키지 538개 / 버전 579개, 출처 npm). `production.private` 의
lockfile 을 직접 감사하면 **FAIL — moderate 이상 7건**, 어제와 문자 그대로 같은
목록이다:

- `[high] multer` 2.2.0 — DoS 3건 (GHSA-wc9g-mqfw-jrwm / GHSA-qfvm-cv95-jqjf / GHSA-535w-7cp7-47q4)
- `[high] js-yaml` 4.3.1 — `maxTotalMergeKeys` CPU 소진 (GHSA-2883-xcg3-v3hh)
- `[moderate] hono` 4.13.0 — `toSSG()` 경로 탈출 / `parseBody()` 메모리 소진 / 쿼리 파서 differential (GHSA-gqvv-2mrq-wpjv, GHSA-g6gw-c38x-mqfc, GHSA-crvj-82cr-hjcx)

`main` 에는 고칠 것이 없으므로 **패키지 변경도 lockfile 재생성도 하지 않았다.**
이 주기의 실질 산출물은 두 가지 정밀화다.

### 1. 드리프트 축을 좁혔다 — 취약점 축은 루트 두 파일뿐이다

어제 표는 워크스페이스 manifest 세 개가 모두 DIFF 라고만 적었다. 오늘 그 DIFF 의
내용을 직접 열어 보니 **`apps/server` 와 `apps/client` 의 차이는 의존성이 아니다** —
양쪽 다 `test` / `pretest` 스크립트의 **테스트 등록 줄** 차이이고, `main` 쪽에만
`action-fanout`, `agent-manager-refresh-*`, `boot-port-guard`,
`orchestration-mission-user-chat-mode` 등이 더 등록돼 있다. 즉 배포 브랜치가
아직 안 받은 기능 커밋의 흔적이지 의존성 표면이 아니다. `dependencies` /
`devDependencies` 블록은 두 브랜치가 동일하다.

| 파일 | `production.private` | `main` | 판정 |
|---|---|---|---|
| `package.json` | `a3cc6b2c` | `17cbfa8b` | **DIFF — 취약점 축 (override 3줄)** |
| `package-lock.json` | `37538a2e` | `e464f1db` | **DIFF — 취약점 축** |
| `apps/server/package.json` | `eb3560ac` | `2fcf291c` | DIFF — `test` 등록 줄만 |
| `apps/client/package.json` | `f3585229` | `ae324662` | DIFF — `pretest` 등록 줄만 |
| `apps/agent-manager/package.json` | `0161cfdf` | `0161cfdf` | SAME |

그래서 **배포 트리의 취약점은 정확히 루트 `overrides` 세 줄의 부재**로 환원된다 —
`multer ^2.2.0`(→`^2.3.0` 미적용), `hono ^4.13.5` 없음, `cosmiconfig → js-yaml
^4.3.2` 없음. 그 밖의 드리프트는 보안적으로 중립이다.

### 2. 게이트 자체는 배포 브랜치에서도 최신이다 (오독 방지)

"배포 브랜치가 취약하다" 를 "배포 브랜치의 감사 게이트가 낡았다" 로 읽지 않도록
도구 쪽도 blob 으로 확인했다 — **전부 SAME** 이다:

| 파일 | 판정 |
|---|---|
| `.github/workflows/ci.yml` | SAME (`79070ad3`) |
| `scripts/audit-lockfile-advisories.mjs` | SAME (`563eefef`) |
| `scripts/audit-deploy-branch-deps.mjs` | SAME (`6e9d30d7`) |
| `apps/server/test/lockfile-advisory-audit-guard.test.mjs` | SAME (`a7b1d203`) |

`0ddec72f` 에서 정규 병합으로 이미 넘어간 대로다(09-06 기록 참조). **드리프트는
의존성 표면 한 곳에만 있고, 감시 장치는 양쪽 다 현행**이다.

### 야간 CI — 예측대로 3일째, 같은 한 스텝에서만 붉다

어제 기록한 신호("모든 스텝이 green 인데 `main` 야간 CI 만 붉으면 그건 배포 브랜치
때문")가 그대로 재현됐다. 최신 schedule run `34581581878`(09-11 08:55Z)의 스텝별
결과:

- `install-script 허용목록 가드` … `취약점 감사 (advisory 조회, moderate 이상 실패)` — **6개 전부 success**
- **`배포 브랜치 lockfile 재감사 (schedule 전용)` — failure** ← 유일한 실패
- `발행 트리 재감사 (schedule 전용)` — skipped (앞 스텝 실패로 도달 못 함)

09-09(`34332063974`, 그때는 `main` 자신이 취약)→09-10(`34457959150`)→09-11
(`34581581878`) 로 3연속 실패이며, 09-10 부터는 원인이 배포 브랜치 하나로 고정됐다.
**PR #11 이 병합되기 전까지 매일 밤 같은 자리에서 계속 실패한다** — 게이트 고장이
아니라 설계대로의 동작이다. 오늘(09-12) 분 cron 은 아직 돌기 전이며, 같은 실패를
예상한다.

### 조치 — PR #11 은 여전히 `CLEAN`, 병합은 운영자 몫

`main` → `production.private` 릴리스 PR **#11** 을 다시 확인했다:
`mergeable: MERGEABLE`, `mergeStateStatus: **CLEAN**`. 어제 이후 리베이스나 충돌
해소가 필요 없어졌거나 새로 생기지도 않았다는 뜻이고, **운영자가 merge 버튼만
누르면 7건이 그대로 해소된다.** 이 감사 런은 이번에도 병합하지 않았다 —
`production.private` 로의 push 는 `deploy.yml` 을 태워 GHCR 빌드 + NAS SSH 배포까지
자동 실행하는 되돌리기 어려운 외부 조작이기 때문이다. 대신 PR #11 에 **2일째
잔존 중임을 알리는 상태 코멘트만 남겼다**(코드·배포 영향 없음).

### 게이트 결과 (`main` @ `ef98b93b`)

- `audit-lockfile-advisories --audit-level=moderate` — **0건** (패키지 538 / 버전 579, 출처 npm)
- 같은 스크립트 `--audit-level=low` — **0건**
- `audit-deploy-branch-deps` 상당 (`--lockfile` 로 `production.private` lockfile 직접 감사) — **FAIL 7건**
- `audit-install-scripts` — install-script 3개(`@scarf/scarf`, `esbuild`, `fsevents`) 전부 허용목록 내
- `audit-action-pins` — 액션 참조 19개 전부 커밋 SHA 고정
- `audit-ci-branch-coverage` — 배포 브랜치 1개 전부 커버
- `audit-cron-coverage` — 잡 8개 중 cron 은 `dependency-audit` 만 태움
- `audit-published-deps --offline` — 선언 범위 4개 전부 상한 있음
- 가드 **87/87** 통과 (16 + 16 + 39 + 6 + 6 + 4)

root `overrides` 는 의도한 버전으로 그대로 해석됐다 — `multer` 2.3.0,
`@hono/node-server` 2.1.1, `hono` 4.13.7, `js-yaml` 4.3.2 / 5.4.1,
`picomatch` 4.0.7 (`cosmiconfig` 8.3.6 하위의 js-yaml 이 4.3.2 로 끌어올려진 상태).

`npm audit fix` 는 사용하지 않았고 root `overrides` 도 유지했다. **새 `apps/server`
테스트를 추가하지 않았으므로 `package.json` 의 `test` 스크립트에 등록할 대상도
없다** — 기존 등록의 완전성은 `test-registration-completeness` 4건으로 확인했다.

### 이월 (변동 없음)

- **PR #10** — 09-11 감사 기록. 아직 열려 있고 `MERGEABLE`, CI 전 잡 green. 오늘 기록도 같은 브랜치에 얹었다.
- **PR #8** — 여전히 `CONFLICTING`, 내용은 이미 정규 병합 경로로 배포 브랜치에 도달했다. 닫는 것 외에 남은 조치 없음 — 운영자 판단.

## 재검증 로그 — 2026-09-13 (`main` @ `ef98b93b`)

정기 의존성 감사 3일째. **`main` 은 moderate/low 양쪽 모두 0건**이고, 배포 브랜치
`production.private` @ `0ddec72f` 의 **7건은 사흘째 그대로**다. 양쪽 tip 모두 어제와
동일해(`ef98b93b` / `0ddec72f`) 새로 유입된 advisory 도, 해소된 항목도 없다.

이번 회차에서 **새로 코드/의존성을 고친 것은 없다** — `main` 에 고칠 것이 남아 있지
않기 때문이다. 남은 위험은 전부 "이미 `main` 에서 고친 것이 배포 트리에 아직 도달하지
않았다" 한 줄로 환원되며, 그 해소 경로는 PR #11 병합(운영자 권한)뿐이다.

### 1. 드리프트 범위 재확인 — 여전히 루트 `overrides` 세 줄뿐

manifest blob 이 DIFF 로 나오는 것만 보고 "의존성이 드리프트했다" 고 적지 않도록,
올해 09-12 기록의 교훈대로 **내용을 파싱해** 비교했다. `dependencies` +
`devDependencies` 객체를 JSON 으로 정규화해 비교한 결과:

| 파일 | blob | `dependencies`/`devDependencies` 실내용 |
|---|---|---|
| `package.json` | DIFF | **IDENTICAL** (차이는 `overrides` 세 줄뿐) |
| `apps/server/package.json` | DIFF | **IDENTICAL** (차이는 `test` 등록 줄뿐) |
| `apps/client/package.json` | DIFF | **IDENTICAL** (차이는 `pretest` 등록 줄뿐) |
| `apps/agent-manager/package.json` | SAME | — |

즉 워크스페이스 manifest 의 DIFF 두 건은 **보안적으로 중립인 테스트 등록 줄**이고
(main 쪽 기능 커밋들이 추가한 것), 취약점 축은 정확히 루트 `overrides` 의
`multer ^2.3.0` / `hono ^4.13.5` / `cosmiconfig → js-yaml ^4.3.2` 부재로 환원된다.

### 2. 게이트는 배포 브랜치에서도 현행 — 이번엔 9개 파일로 확대 확인

"배포 트리가 취약하다" 를 "배포 트리의 감사 게이트가 낡았다" 로 오독하지 않도록,
어제의 4개에서 **감사 도구 전체 9개로 범위를 넓혀** blob 을 비교했다. **전부 SAME**:

`ci.yml`, `audit-lockfile-advisories.mjs`, `audit-deploy-branch-deps.mjs`,
`lockfile-advisory-audit-guard.test.mjs`, `audit-ci-branch-coverage.mjs`,
`audit-cron-coverage.mjs`, `audit-install-scripts.mjs`, `audit-published-deps.mjs`,
`audit-action-pins.mjs`.

**감시 장치는 양쪽 다 최신이고, 드리프트는 의존성 표면 한 곳에만 있다.**

### 3. 야간 CI — 어제의 예측이 그대로 적중

어제 기록은 "오늘(09-12) 분 cron 은 아직 돌기 전이며 같은 실패를 예상한다" 로 끝났다.
그 run(`34683798507`, 09-12 08:38Z)이 돌았고, **예측대로 같은 한 스텝에서만 붉다**:

- `install-script 허용목록 가드` … `취약점 감사 (advisory 조회, moderate 이상 실패)` — **6개 전부 success**
- **`배포 브랜치 lockfile 재감사 (schedule 전용)` — failure** ← 유일한 실패
- `발행 트리 재감사 (schedule 전용)` — skipped (앞 스텝 실패로 미도달)

`34332063974`(09-09) → `34457959150`(09-10) → `34581581878`(09-11) →
`34683798507`(09-12) 로 **4연속 실패**이며, 09-10 부터는 원인이 배포 브랜치 하나로
고정됐다. 다시 확인하지만 이는 **게이트 고장이 아니라 설계대로의 동작**이고, PR #11
이 병합되기 전까지 매일 밤 같은 자리에서 계속 실패한다.

### 4. 조치 — PR #11 `CLEAN` 유지, 병합은 운영자 몫

`main` → `production.private` 릴리스 PR **#11** 재확인: `mergeable: MERGEABLE`,
`mergeStateStatus: **CLEAN**`. **병합 버튼 한 번으로 7건이 그대로 해소된다.**

이 감사 런은 이번에도 병합하지 않았다 — `production.private` 로의 push 는 `deploy.yml`
을 태워 GHCR 빌드 + NAS SSH 배포까지 자동 실행하는, 되돌리기 어려운 외부 조작이기
때문이다. 대신 PR #11 에 **3일째 잔존 상태 코멘트**를 남겼다(코드·배포 영향 없음).

### 게이트 결과 (`main` @ `ef98b93b`)

- `audit-lockfile-advisories --audit-level=moderate` — **0건** (패키지 538 / 버전 579, 출처 npm)
- 같은 스크립트 `--audit-level=low` — **0건**
- `audit-deploy-branch-deps` — **FAIL 7건** (`production.private`, 목록 어제와 동일)
- `audit-install-scripts` — install-script 3개(`@scarf/scarf`, `esbuild`, `fsevents`) 전부 허용목록 내
- `audit-action-pins` — 액션 참조 19개 전부 커밋 SHA 고정
- `audit-ci-branch-coverage` — 배포 브랜치 1개 전부 커버
- `audit-cron-coverage` — 잡 8개 중 cron 은 `dependency-audit` 만 태움
- `audit-published-deps --offline` — 선언 범위 4개 전부 상한 있음
- 가드 **87/87** 통과 (16 + 16 + 39 + 6 + 6 + 4)

root `overrides` 는 의도한 버전으로 그대로 해석됐다 — `multer` 2.3.0,
`@hono/node-server` 2.1.1, `hono` 4.13.7, `js-yaml` 4.3.2 / 5.4.1,
`picomatch` 4.0.7, `cosmiconfig` 8.3.6(하위 js-yaml 이 4.3.2 로 상승).

`npm audit fix` 는 사용하지 않았고 root `overrides` 도 유지했다. lockfile 재생성도
불필요했다(변경 없음). **새 `apps/server` 테스트를 추가하지 않았으므로 `package.json`
의 `test` 스크립트에 등록할 대상도 없다** — 기존 등록의 완전성은
`test-registration-completeness` 4건으로 확인했다.

### 이월 (변동 없음)

- **PR #10** — 09-11~09-12 감사 기록. 아직 열려 있고 `MERGEABLE`. 오늘 기록도 같은 브랜치에 얹었다.
- **PR #11** — `main` → `production.private` 릴리스. `MERGEABLE`/`CLEAN`, 3일째 대기. **운영자 병합 필요.**
- **PR #8** — 여전히 `CONFLICTING`, 내용은 이미 정규 병합 경로로 배포 브랜치에 도달했다. 닫는 것 외 남은 조치 없음 — 운영자 판단.

## 재검증 로그 — 2026-09-14 (`main` @ `ef98b93b`)

정기 의존성 감사 4일째. 결론은 어제와 같다 — **`main` 은 moderate/low 양쪽 모두 0건**,
배포 브랜치 `production.private` @ `0ddec72f` 의 **7건은 나흘째 그대로**. 양쪽 tip 모두
어제와 동일하므로(`ef98b93b` / `0ddec72f`) 새로 유입된 advisory 도, 해소된 항목도 없다.

이번 회차에도 **새로 고친 코드·의존성은 없다** — `main` 에 고칠 것이 남아 있지 않기
때문이다. 남은 위험은 전부 "이미 `main` 에서 고친 것이 배포 트리에 아직 도달하지
않았다" 한 줄로 환원되고, 해소 경로는 PR #11 병합(운영자 권한)뿐이다.

### 1. 드리프트 범위 — 여전히 루트 `overrides` 세 줄뿐

manifest blob 의 DIFF 를 곧바로 "의존성 드리프트" 로 적지 않도록 이번에도 **파싱해서**
비교했다(`dependencies` + `devDependencies` 정규화 후 비교):

| 파일 | blob | `dependencies`/`devDependencies` 실내용 |
|---|---|---|
| `package.json` | DIFF | **IDENTICAL** (차이는 `overrides` 세 줄뿐) |
| `apps/server/package.json` | DIFF | **IDENTICAL** (차이는 `test` 등록 줄뿐) |
| `apps/client/package.json` | DIFF | **IDENTICAL** (차이는 `pretest` 등록 줄뿐) |
| `apps/agent-manager/package.json` | SAME | — |

`overrides` 실물 비교로도 같은 결론이다. 배포 브랜치에 없는 것은 정확히 세 가지:
`multer` 가 `^2.2.0` 에 머물러 있고(main 은 `^2.3.0`), `hono` 항목과
`cosmiconfig → js-yaml ^4.3.2` 항목이 아예 부재하다. 나머지(`@hono/node-server`,
`@nestjs/swagger → js-yaml`, `picomatch` 3종)는 양쪽 동일하다. **취약점 축은 이
세 줄로 정확히 환원된다.**

### 2. 게이트는 배포 브랜치에서도 현행 (9개 파일 재확인)

"배포 트리가 취약하다" 를 "배포 트리의 감사 게이트가 낡았다" 로 오독하지 않도록 감사
도구 9개의 blob 을 다시 비교했다 — **전부 SAME**: `ci.yml`,
`audit-lockfile-advisories.mjs`, `audit-deploy-branch-deps.mjs`,
`audit-ci-branch-coverage.mjs`, `audit-cron-coverage.mjs`,
`audit-install-scripts.mjs`, `audit-published-deps.mjs`, `audit-action-pins.mjs`,
`lockfile-advisory-audit-guard.test.mjs`.

**감시 장치는 양쪽 다 최신이고, 드리프트는 의존성 표면 한 곳에만 있다.**

### 3. 야간 CI — 예측 5연속 적중

어제 기록의 예측("같은 한 스텝에서만 붉을 것")이 또 맞았다. run `34749722678`
(09-13 09:33Z) 의 `dependency audit` 잡 스텝별 결과:

- 오프라인 가드 5개 + `취약점 감사 (advisory 조회, moderate 이상 실패)` — **6개 전부 success**
- **`배포 브랜치 lockfile 재감사 (schedule 전용)` — failure** ← 유일한 실패
- `발행 트리 재감사 (schedule 전용)` — skipped (앞 스텝 실패로 미도달)

`34332063974`(09-09) → `34457959150` → `34581581878` → `34683798507` →
`34749722678`(09-13) 로 **5연속**이며, 09-10 이후 원인은 배포 브랜치 하나로 고정됐다.
반복하지만 이는 **게이트 고장이 아니라 설계대로의 동작**이고, PR #11 이 병합되기
전까지 매일 밤 같은 자리에서 계속 실패한다.

### 4. 조치 — PR #11 `CLEAN` 유지, 병합은 운영자 몫

`main` → `production.private` 릴리스 PR **#11** 재확인: `mergeable: MERGEABLE`,
`mergeStateStatus: **CLEAN**`. **병합 버튼 한 번으로 7건이 그대로 해소된다.**

이 감사 런은 이번에도 병합하지 않았다 — `production.private` 로의 push 는 `deploy.yml`
을 태워 GHCR 빌드 + NAS SSH 배포까지 자동 실행하는, 되돌리기 어려운 외부 조작이기
때문이다. 대신 PR #11 에 **4일째 잔존 상태 코멘트**를 남겼다(코드·배포 영향 없음).

### 게이트 결과 (`main` @ `ef98b93b`)

- `audit-lockfile-advisories --audit-level=moderate` — **0건** (패키지 538 / 버전 579, 출처 npm)
- 같은 스크립트 `--audit-level=low` — **0건**
- `audit-deploy-branch-deps` — **FAIL 7건** (`production.private`, 목록 어제와 동일: multer DoS 3건 · js-yaml 1건 · hono 3건)
- `audit-install-scripts` — install-script 3개(`@scarf/scarf`, `esbuild`, `fsevents`) 전부 허용목록 내
- `audit-action-pins` — 액션 참조 19개 전부 커밋 SHA 고정
- `audit-ci-branch-coverage` — 배포 브랜치 1개 전부 커버
- `audit-cron-coverage` — 잡 8개 중 cron 은 `dependency-audit` 만 태움
- `audit-published-deps --offline` — 선언 범위 4개 전부 상한 있음
- 가드 **87/87** 통과 (16 + 16 + 39 + 6 + 6 + 4)

root `overrides` 는 의도한 버전으로 그대로 해석됐다 — `multer` 2.3.0,
`@hono/node-server` 2.1.1, `hono` 4.13.7, `js-yaml` 4.3.2 / 5.4.1,
`picomatch` 4.0.7, `cosmiconfig` 8.3.6(하위 js-yaml 이 4.3.2 로 상승).

`npm audit fix` 는 사용하지 않았고 root `overrides` 도 유지했다. lockfile 재생성도
불필요했다(변경 없음). **새 `apps/server` 테스트를 추가하지 않았으므로 `package.json`
의 `test` 스크립트에 등록할 대상도 없다** — 기존 등록의 완전성은
`test-registration-completeness` 4건으로 확인했다.

### 이월 (변동 없음)

- **PR #10** — 09-11~09-14 감사 기록. 아직 열려 있고 `MERGEABLE`/`CLEAN`. 오늘 기록도 같은 브랜치에 얹었다.
- **PR #11** — `main` → `production.private` 릴리스. `MERGEABLE`/`CLEAN`, 4일째 대기. **운영자 병합 필요.**
- **PR #8** — 여전히 `CONFLICTING`, 내용은 이미 정규 병합 경로로 배포 브랜치에 도달했다. 닫는 것 외 남은 조치 없음 — 운영자 판단.

## 재검증 로그 — 2026-09-15 (`main` @ `ef98b93b`)

정기 의존성 감사 5일째. 결론은 어제와 같다 — **`main` 은 moderate/low 양쪽 모두 0건**,
배포 브랜치 `production.private` @ `0ddec72f` 의 **7건은 닷새째 그대로**. 양쪽 tip 모두
어제와 동일하므로(`ef98b93b` / `0ddec72f`) 새로 유입된 advisory 도, 해소된 항목도 없다.

이번 회차에도 **새로 고친 코드·의존성은 없다** — `main` 에 고칠 것이 남아 있지 않기
때문이다. 남은 위험은 전부 "이미 `main` 에서 고친 것이 배포 트리에 아직 도달하지
않았다" 한 줄로 환원되고, 해소 경로는 PR #11 병합(운영자 권한)뿐이다.

### 1. 드리프트 범위 — 여전히 루트 `overrides` 세 줄뿐

manifest blob 의 DIFF 를 곧바로 "의존성 드리프트" 로 적지 않도록 이번에도 **파싱해서**
비교했다(`dependencies` + `devDependencies` 정규화 후 비교):

| 파일 | blob | `dependencies`/`devDependencies` 실내용 |
|---|---|---|
| `package.json` | DIFF | **IDENTICAL** (차이는 `overrides` 세 줄뿐) |
| `apps/server/package.json` | DIFF | **IDENTICAL** (차이는 `test` 등록 줄뿐) |
| `apps/client/package.json` | DIFF | **IDENTICAL** (차이는 `pretest` 등록 줄뿐) |
| `apps/agent-manager/package.json` | SAME | — |

`overrides` 객체도 양쪽을 나란히 출력해 **이번 회차의 브랜치 tip 에서 다시 유도**했다
(09-10 수정 커밋에서 물려받은 주장을 반복하지 않기 위함). 배포 브랜치에 없는 것은
정확히 세 가지: `multer` 가 `^2.2.0` 에 머물러 있고(main 은 `^2.3.0`), `hono` 항목과
`cosmiconfig → js-yaml ^4.3.2` 항목이 아예 부재하다. 나머지 다섯 항목
(`@hono/node-server`, `@nestjs/swagger → js-yaml`, `picomatch` 3종)은 양쪽 동일하다.
**취약점 축은 이 세 줄로 정확히 환원된다.**

### 2. 게이트는 배포 브랜치에서도 현행 (9개 파일 재확인)

"배포 트리가 취약하다" 를 "배포 트리의 감사 게이트가 낡았다" 로 오독하지 않도록 감사
도구 9개의 blob 을 다시 비교했다 — **전부 SAME**: `ci.yml`,
`audit-lockfile-advisories.mjs`, `audit-deploy-branch-deps.mjs`,
`audit-ci-branch-coverage.mjs`, `audit-cron-coverage.mjs`,
`audit-install-scripts.mjs`, `audit-published-deps.mjs`, `audit-action-pins.mjs`,
`lockfile-advisory-audit-guard.test.mjs`.

**감시 장치는 양쪽 다 최신이고, 드리프트는 의존성 표면 한 곳에만 있다.**

### 3. 야간 CI — 예측 6연속 적중

어제 기록의 예측("같은 한 스텝에서만 붉을 것")이 또 맞았다. 새 run `34830287705`
(09-14 09:53Z) 의 `dependency audit` 잡 스텝별 결과:

- 오프라인 가드 5개 + `취약점 감사 (advisory 조회, moderate 이상 실패)` — **6개 전부 success**
- **`배포 브랜치 lockfile 재감사 (schedule 전용)` — failure** ← 유일한 실패
- `발행 트리 재감사 (schedule 전용)` — skipped (앞 스텝 실패로 미도달)

`34332063974`(09-09) → `34457959150` → `34581581878` → `34683798507` →
`34749722678` → `34830287705`(09-14) 로 **6연속**이며, 09-10 이후 원인은 배포 브랜치
하나로 고정됐다. 반복하지만 이는 **게이트 고장이 아니라 설계대로의 동작**이고,
PR #11 이 병합되기 전까지 매일 밤 같은 자리에서 계속 실패한다. 따라서 **다른 스텝이
모두 초록인 채 이 한 스텝만 붉은 야간 CI 는 "저장소 회귀" 가 아니라 "배포 브랜치가
병합을 기다린다" 는 신호로 읽어야 한다.**

### 4. 조치 — PR #11 `CLEAN` 유지, 병합은 운영자 몫

`main` → `production.private` 릴리스 PR **#11** 재확인: `mergeable: MERGEABLE`,
`mergeStateStatus: **CLEAN**`. **병합 버튼 한 번으로 7건이 그대로 해소된다.**

이 감사 런은 이번에도 병합하지 않았다 — `production.private` 로의 push 는 `deploy.yml`
을 태워 GHCR 빌드 + NAS SSH 배포까지 자동 실행하는, 되돌리기 어려운 외부 조작이기
때문이다. 대신 PR #11 에 **5일째 잔존 상태 코멘트**를 남겼다(코드·배포 영향 없음).

### 게이트 결과 (`main` @ `ef98b93b`)

- `audit-lockfile-advisories --audit-level=moderate` — **0건** (패키지 538 / 버전 579, 출처 npm)
- 같은 스크립트 `--audit-level=low` — **0건**
- `audit-deploy-branch-deps` — **FAIL 7건** (`production.private`, 목록 어제와 동일: multer DoS 3건 · js-yaml 1건 · hono 3건)
- `audit-install-scripts` — install-script 3개 전부 허용목록 내
- `audit-action-pins` — 액션 참조 19개 전부 커밋 SHA 고정
- `audit-ci-branch-coverage` — 배포 브랜치 1개 전부 커버
- `audit-cron-coverage` — 잡 8개 중 cron 은 `dependency-audit` 만 태움
- `audit-published-deps --offline` — 선언 범위 4개 전부 상한 있음
- 가드 **87/87** 통과 (16 + 16 + 39 + 6 + 6 + 4)

root `overrides` 의 실제 해석 버전도 lockfile 에서 다시 추출해 확인했다 — `multer`
2.3.0, `hono` 4.13.7, `@hono/node-server` 2.1.1, `js-yaml` 4.3.2 / 5.4.1,
`picomatch` 4.0.7, `cosmiconfig` 8.3.6(하위 js-yaml 이 4.3.2 로 상승). 전부 의도한
범위 안이다.

`npm audit fix` 는 사용하지 않았고 root `overrides` 도 유지했다. lockfile 재생성도
불필요했다(`main` 0건, 변경 없음). **새 `apps/server` 테스트를 추가하지 않았으므로
`package.json` 의 `test` 스크립트에 등록할 대상도 없다** — 기존 등록의 완전성은
`test-registration-completeness` 4건으로 확인했다.

### 이월 (변동 없음)

- **PR #10** — 09-11~09-15 감사 기록. 아직 열려 있고 `MERGEABLE`/`CLEAN`. 오늘 기록도 같은 브랜치에 얹었다.
- **PR #11** — `main` → `production.private` 릴리스. `MERGEABLE`/`CLEAN`, 5일째 대기. **운영자 병합 필요.**
- **PR #8** — 여전히 `CONFLICTING`, 내용은 이미 정규 병합 경로로 배포 브랜치에 도달했다. 닫는 것 외 남은 조치 없음 — 운영자 판단.

## 재검증 로그 — 2026-09-16 (`main` @ `ef98b93b`)

정기 의존성 감사 6일째. 의존성 자체의 결론은 어제와 같다 — **`main` 은 moderate/low
양쪽 모두 0건**, 배포 브랜치 `production.private` @ `0ddec72f` 의 **7건은 엿새째 그대로**.
양쪽 tip 이 어제와 동일하므로(`ef98b93b` / `0ddec72f`) 새로 유입된 advisory 도, 해소된
항목도 없다.

다만 이번 회차에는 **닷새 만에 처음으로 달라진 사실이 하나 있다**: 야간 재감사 cron 이
**09-15 에 아예 돌지 않았다**. 아래 3절에 따로 적는다.

이번 회차에도 새로 고친 코드·의존성은 없다 — `main` 에 고칠 것이 남아 있지 않기 때문이다.
남은 의존성 위험은 전부 "이미 `main` 에서 고친 것이 배포 트리에 아직 도달하지 않았다"
한 줄로 환원되고, 해소 경로는 PR #11 병합(운영자 권한)뿐이다.

### 1. 드리프트 범위 — 여전히 루트 `overrides` 세 줄뿐

manifest blob 의 DIFF 를 곧바로 "의존성 드리프트" 로 적지 않도록 이번에도 **파싱해서**
비교했다(`dependencies` + `devDependencies` 정규화 후 비교):

| 파일 | `dependencies`/`devDependencies` 실내용 | `overrides` |
|---|---|---|
| `package.json` | **IDENTICAL** | **DIFF** (세 줄) |
| `apps/server/package.json` | **IDENTICAL** | SAME |
| `apps/client/package.json` | **IDENTICAL** | SAME |
| `apps/agent-manager/package.json` | **IDENTICAL** | SAME |

`overrides` 객체도 양쪽을 나란히 출력해 **이번 회차의 브랜치 tip 에서 다시 유도**했다.
배포 브랜치에 없는 것은 정확히 세 가지: `multer` 가 `^2.2.0` 에 머물러 있고(main 은
`^2.3.0`), `hono` 항목과 `cosmiconfig → js-yaml ^4.3.2` 항목이 아예 부재하다. 나머지
다섯 항목(`@hono/node-server`, `@nestjs/swagger → js-yaml`, `picomatch` 3종)은 양쪽
동일하다. **취약점 축은 이 세 줄로 정확히 환원된다.**

### 2. 게이트는 배포 브랜치에서도 현행 (9개 파일 재확인)

"배포 트리가 취약하다" 를 "배포 트리의 감사 게이트가 낡았다" 로 오독하지 않도록 감사
도구 9개의 blob 을 다시 비교했다 — **전부 SAME**: `ci.yml`,
`audit-lockfile-advisories.mjs`, `audit-deploy-branch-deps.mjs`,
`audit-ci-branch-coverage.mjs`, `audit-cron-coverage.mjs`,
`audit-install-scripts.mjs`, `audit-published-deps.mjs`, `audit-action-pins.mjs`,
`lockfile-advisory-audit-guard.test.mjs`.

**감시 장치는 양쪽 다 최신이고, 드리프트는 의존성 표면 한 곳에만 있다.**

### 3. 야간 CI — 6연속 적중하던 예측이 "검증 불가" 로 끊겼다 (신규)

어제까지의 예측은 "같은 한 스텝에서만 붉을 것" 이었고 6연속 적중했다. **오늘은 그
예측을 검증할 수 없다 — 검증 대상인 run 자체가 없기 때문이다.**

`ci.yml` 의 cron 은 `17 4 * * *`(04:17 UTC)이다. 감사 시각(2026-09-15T19:02Z) 기준으로
09-15 분은 **약 14.8시간 초과**인데도 run 이 존재하지 않는다. API 로 좁혀 확인했다
(`actions/workflows/ci.yml/runs?created=>=2026-09-14`) — 09-14 이후 기록은 두 건뿐이고
그중 schedule 은 09-14 하나다:

| 날짜(UTC) | schedule run | 예정 04:17 대비 지연 |
|---|---|---|
| 09-09 | `34332063974` | +4h41m |
| 09-10 | `34457959150` | +4h40m |
| 09-11 | `34581581878` | +4h38m |
| 09-12 | `34683798507` | +4h21m |
| 09-13 | `34749722678` | +5h16m |
| 09-14 | `34830287705` | +5h36m |
| **09-15** | **없음** | **미실행** |

저장소 쪽 원인은 배제했다: 워크플로 상태는 `state=active` 이고, `ci.yml` blob 은 양쪽
브랜치에서 SAME(2절) 이라 cron 식이 바뀐 적도 없다. 즉 **GitHub 측 schedule 디스패치
누락**으로 보이며, 위 표의 **지연이 4h21m → 5h36m 으로 늘어나다가 결국 한 번 누락된**
추이와도 일치한다(GitHub 의 schedule 트리거는 best-effort 라 고부하 시 지연·유실된다).

영향 범위를 과장하지 않고 적는다:

- 이 cron 의 존재 이유는 "의존성을 안 건드려도 새 advisory 가 붙는다" 는 공백을 메우는
  것이다(`ci.yml` 주석). 09-15 하루치 자동 재감사가 비었다.
- 다만 **그 공백은 오늘 이 수동 감사가 그대로 메웠다** — advisory 조회는 캐시가 아니라
  오늘자 실조회이고, 결과는 `main` 0건이다. 즉 **실제로 놓친 취약점은 없다.**
- 이 누락은 `main` 의 취약점 건수(0)나 배포 브랜치의 7건과 **무관하다**. 의존성 결론은
  바뀌지 않는다.

**다음 회차에 확인할 것:** 09-16 분 cron 이 도는지. 돌면 09-15 는 GitHub 측 1회성
유실로 종결하고, 이틀 연속 누락이면 그때는 일회성이 아니라 cron 시각 조정(04:17 UTC 는
야간 배치가 몰리는 구간이다) 등 실제 조치 대상으로 올린다. **한 번의 누락만으로 cron
식을 바꾸는 것은 근거가 얇아 이번 회차에서는 하지 않았다** — 병합 대기 중인 브랜치에
추측성 변경을 얹지 않는다는 판단.

부수적으로 드러난 구조적 공백 하나를 기록해 둔다(이번 회차 조치 대상 아님): 현재
`audit-cron-coverage.mjs` 는 cron **설정**(어떤 잡을 태우는지)만 정적으로 검사하고,
cron 이 **실제로 돌았는지**를 보는 장치는 없다. 그래서 오늘 같은 유실은 사람이
run 목록을 눈으로 볼 때만 드러난다. 감시의 감시를 새로 만들 가치가 있는지는 위
"이틀 연속" 판정 이후에 결정하는 편이 낫다.

### 4. 조치 — PR #11 `CLEAN` 유지, 병합은 운영자 몫

`main` → `production.private` 릴리스 PR **#11** 재확인: `mergeable: MERGEABLE`,
`mergeStateStatus: **CLEAN**`. **병합 버튼 한 번으로 7건이 그대로 해소된다.**

이 감사 런은 이번에도 병합하지 않았다 — `production.private` 로의 push 는 `deploy.yml`
을 태워 GHCR 빌드 + NAS SSH 배포까지 자동 실행하는, 되돌리기 어려운 외부 조작이기
때문이다. 대신 PR #11 에 6일째 잔존 상태 코멘트를 남겼다(코드·배포 영향 없음).

### 게이트 결과 (`main` @ `ef98b93b`)

- `audit-lockfile-advisories --audit-level=moderate` — **0건** (패키지 538 / 버전 579, 출처 npm)
- 같은 스크립트 `--audit-level=low` — **0건**
- `audit-deploy-branch-deps` — **FAIL 7건** (`production.private`, 목록 어제와 동일: multer DoS 3건 · js-yaml 1건 · hono 3건)
- `audit-install-scripts` — install-script 3개(`@scarf/scarf`, `esbuild`, `fsevents`) 전부 허용목록 내
- `audit-action-pins` — 액션 참조 19개 전부 커밋 SHA 고정
- `audit-ci-branch-coverage` — 배포 브랜치 1개 전부 커버
- `audit-cron-coverage` — 잡 8개 중 cron 은 `dependency-audit` 만 태움
- `audit-published-deps --offline` — 선언 범위 4개 전부 상한 있음
- 가드 **87/87** 통과 (16 + 16 + 39 + 6 + 6 + 4)

root `overrides` 의 실제 해석 버전도 lockfile 에서 다시 추출해 확인했다 — `multer`
2.3.0, `hono` 4.13.7, `@hono/node-server` 2.1.1, `js-yaml` 4.3.2 / 5.4.1,
`picomatch` 4.0.7, `cosmiconfig` 8.3.6(하위 js-yaml 이 4.3.2 로 상승). 전부 의도한
범위 안이다. 참고로 배포 브랜치의 해석 버전은 `multer` 2.2.0, `hono` 4.13.0,
`js-yaml` 4.3.1 / 5.2.3 — 7건의 근거와 정확히 일치한다.

`npm audit fix` 는 사용하지 않았고 root `overrides` 도 유지했다. lockfile 재생성도
불필요했다(`main` 0건, 변경 없음). **새 `apps/server` 테스트를 추가하지 않았으므로
`package.json` 의 `test` 스크립트에 등록할 대상도 없다** — 기존 등록의 완전성은
`test-registration-completeness` 4건으로 확인했다.

### 이월

- **PR #10** — 09-11~09-16 감사 기록. 아직 열려 있고 `MERGEABLE`/`CLEAN`. 오늘 기록도 같은 브랜치에 얹었다.
- **PR #11** — `main` → `production.private` 릴리스. `MERGEABLE`/`CLEAN`, 6일째 대기. **운영자 병합 필요.**
- **PR #8** — 여전히 `CONFLICTING`, 내용은 이미 정규 병합 경로로 배포 브랜치에 도달했다. 닫는 것 외 남은 조치 없음 — 운영자 판단.
- **신규 관찰** — 09-15 야간 cron 미실행(3절). 09-16 분 실행 여부가 다음 회차의 판정 기준.

## 재검증 로그 — 2026-09-17 (`main` @ `dd862665`)

정기 의존성 감사 7일째. **의존성 판정 자체는 어제와 같다 — `main` 은 moderate/low 양쪽
모두 0건.** 그런데 이번 회차는 6일 만에 처음으로 *구조*가 바뀌었다: 배포 브랜치
`production.private` 이 **원격에서 삭제됐다**. 취약점이 해소된 것이 아니라 **추적 경로가
사라진 것**이라, 아래 2~4절에 나눠 적는다.

### 1. `main` — 0건, 의존성 트리는 어제와 바이트 단위로 동일

`main` 이 `ef98b93b` → `dd862665` 로 20여 커밋 전진했지만(Agent Session 표면, chat
아키텍처 리팩터 등) **`package-lock.json` blob 은 `e464f1db` 로 변함이 없다.** 매니페스트
변경분도 파싱해서 비교했고 — 루트는 `workspaces` 포매팅 + `sync:agent-instructions`
스크립트 2줄 삭제, `apps/server`·`apps/client` 는 테스트 등록 줄 — **`dependencies` /
`devDependencies` 실내용은 세 파일 모두 IDENTICAL**. 즉 새로 유입된 의존성이 없고, 어제의
0건 판정이 그대로 유효하다. 그럼에도 advisory 조회는 새로 돌렸다(신규 advisory 유입
여부는 tip 이 같아도 달라질 수 있다): **moderate 0건 / low 0건, 패키지 538 / 버전 579.**

root `overrides` 의 실제 해석 버전도 lockfile 에서 다시 추출했다 — `multer` 2.3.0,
`hono` 4.13.7, `@hono/node-server` 2.1.1, `js-yaml` 4.3.2 / 5.4.1, `picomatch` 4.0.7,
`cosmiconfig` 8.3.6. 전부 의도한 범위 안이다.

### 2. 배포 브랜치 `production.private` 이 삭제됐다 (2026-09-16 ~14:20 UTC)

`git ls-remote` 와 REST API 양쪽으로 확인했다 — **`refs/heads/production.private` 이 없다**
(`GET /branches/production.private` → **404**). 원격에 남은 브랜치는 7개이고 그중 배포
브랜치는 없다.

같은 시각 대기 중이던 PR 두 건이 함께 닫혔다. 이것은 누가 검토해서 닫은 것이 아니라
**base 브랜치 삭제에 따른 GitHub 의 자동 close** 다 — 둘 다 base 가
`production.private` 이고, `updatedAt` 이 `14:20:15Z` / `14:20:16Z` 로 1초 차이이며,
상태가 `CLOSED` + `CONFLICTING`/`DIRTY` 로 함께 뒤집혔다:

- **PR #11** — `main` → `production.private` 릴리스 PR. **7건을 한 번에 해소하는 경로였는데 닫혔다.**
- **PR #8** — 이미 정규 병합 경로로 도달해 잉여였던 PR. 닫힌 것 자체는 무해하다.

### 3. 그래서 위험은 줄지 않았다 — 배포된 트리는 그대로 돌고 있다

**브랜치 삭제는 배포를 되돌리지 않는다.** `deploy.yml` 실행 이력상 마지막 배포는
**2026-09-05, `production.private` @ `0ddec72f`** 이고 그 뒤로 배포가 없다. 즉 NAS 에서
지금 돌고 있는 이미지는 여전히 `0ddec72f` 에서 빌드된 것이고, 그 트리의 **moderate 이상
7건(multer DoS 3건 · js-yaml 1건 · hono 3건)은 7일째 그대로 서비스 중**이라고 봐야 한다.

달라진 것은 위험의 크기가 아니라 **가시성**이다. 어제까지는 "PR #11 을 병합하면 해소" 라는
단일 경로와, 그 상태를 매일 알려주는 cron 게이트가 있었다. 오늘은 둘 다 없다 — 병합 대상
브랜치가 없어졌고, 배포 트리의 lockfile 을 꺼내 볼 방법도 없어졌다. **취약한 트리가 감사
대상에서만 빠진 상태**가 가장 정확한 요약이다.

### 4. 조치 — 게이트가 이 상황을 '일시적 네트워크 오류' 로 보고하던 것을 고쳤다

`scripts/audit-deploy-branch-deps.mjs` 를 그대로 돌려 보니 이렇게 나왔다:

```
FAIL production.private — fetch 실패
  - production.private: git fetch 실패 (Command failed: git fetch --no-tags --depth=1 origin production.private)
  ... main 에서 고친 뒤 production.private 로 머지할 것.
```

판정(FAIL)은 옳지만 **문장이 틀렸다.** 이 출력은 재시도하면 되는 일시적 네트워크 오류와
구분되지 않고, 붙어 나오는 권고("`production.private` 로 머지할 것")는 **이제 불가능한
조치**를 지시한다. 배포 트리가 영구히 감사 불가가 된 사건이 네트워크 플레이크로 읽혀
묻히기 딱 좋다.

그래서 **원인을 갈라서 보고하도록** 고쳤다(`remoteBranchExists()` 추가 — `ls-remote` 로
있음/없음/모름 3상태):

```
FAIL production.private — 원격에 이 브랜치가 없다 (삭제됐거나 이름이 바뀌었다)
  - production.private: 원격에 없다 — 배포 브랜치가 삭제/개명됐다. 브랜치가 사라져도
    이미 배포된 이미지는 그대로 돌아간다: 마지막 배포분이 계속 서비스 중이면서 감사
    대상에서만 빠진 상태일 수 있다.
```

**fail-closed 는 그대로다** — 세 경우 모두 여전히 exit 1 이다. 이번 변경은 판정이 아니라
진단을 고친 것이고, 조회 자체가 실패했을 때는 `null`(모름)로 두어 "삭제됨" 으로 단정하지
않는다. 푸터의 권고도 브랜치명 하드코딩을 걷어내고, **배포 브랜치 목록에서 그냥 빼면
게이트는 초록이 되지만 배포된 트리는 여전히 감사되지 않는다**는 경고를 덧붙였다.

회귀 테스트 `apps/server/test/deploy-branch-audit-guard.test.mjs` **4건**을 추가했다 —
임시 로컬 bare 저장소를 origin 으로 써서 네트워크 없이 3상태를 실제로 단언하고, 마지막
1건은 "'없음' 이 통과 경로가 되지 않는다"는 fail-closed 계약을 지킨다. 표준 절차대로
`apps/server/package.json` 의 `test` 스크립트에도 등록했고
(`test-registration-completeness` 4건 통과로 확인), 가드 합계는 **87 → 91** 이 됐다.

**일부러 하지 않은 것 두 가지** — 둘 다 운영자 판단이다:

- **`production.private` 재생성/푸시 안 함.** 그 브랜치로의 push 는 `deploy.yml` 을 태워
  GHCR 빌드 + NAS SSH 배포까지 자동 실행한다. 되돌리기 어려운 외부 조작이라 감사 런이
  단독으로 할 일이 아니다.
- **배포 브랜치 목록에서 제거 안 함.** `ci.yml` / `deployBranches()` 에서 빼면 cron 은
  즉시 초록이 되지만, 그건 **배포 트리가 취약하다는 유일한 자동 신호를 끄는 것**이다.
  브랜치 삭제가 배포 파이프라인 은퇴인지 실수인지부터 확인돼야 한다. 참고로 `main` 의
  `README.md`, `ci.yml`, `audit-ci-branch-coverage.mjs`, 가드 테스트는 **여전히
  `production.private` 을 배포 브랜치로 문서화/단언**하고 있다 — 은퇴였다면 같이
  정리됐을 것이므로, 현재로선 **의도적 은퇴로 보기 어렵다.**

### 5. 어제 남긴 cron 미실행 건 — one-off 로 종결

09-15 에 야간 cron 이 아예 돌지 않은 건의 판정 기준은 "09-16 분이 뜨는가" 였다.
**떴다** — 스케줄 실행 `35078672216` (2026-09-16T09:18:34Z). 따라서 09-15 미실행은
GitHub 쪽 best-effort 스케줄 유실의 **일회성 사건**으로 종결하고, cron 설정은 건드리지
않는다(한 건의 데이터로 튜닝하지 않는다는 어제 판단 유지).

그 실행의 실패 서명도 예상과 정확히 일치했다: 오프라인 가드 5종 + `main` advisory 단계
전부 green, **10번 단계 `배포 브랜치 lockfile 재감사` 만 red**. 이 실행은 브랜치 삭제
(14:20Z) *이전*인 09:18Z 라 아직 "7건" 으로 실패한 것이다. **다음 cron 부터는 같은 단계가
'원격에 이 브랜치가 없다' 로 바뀐다** — 이번 회차의 예측이자 다음 회차의 확인 항목이다.
(부수 관찰: 10번이 실패하면서 11번 `발행 트리 재감사` 가 skip 됐다. 알려진 단계 순서
취약성이 같은 잡 안에 아직 남아 있다.)

### 6. `main` push CI 의 red 두 건은 의존성과 무관

09-16 의 `main` push 실행 중 두 건이 red 인데, 실패 잡은
`agent-manager tests (windows-latest)` 와 `apps/server full test suite (sqlite)` 다.
**`dependency audit` 잡은 해당 실행들에서 전부 green** 이므로 이번 감사의 결론에 영향이
없다. 기능 테스트 쪽 이슈라 이 감사의 범위 밖으로 둔다.

### 게이트 결과 (`main` @ `dd862665`)

- `audit-lockfile-advisories --audit-level=moderate` — **0건** (패키지 538 / 버전 579, 출처 npm)
- 같은 스크립트 `--audit-level=low` — **0건**
- `audit-deploy-branch-deps` — **FAIL 1건** (`production.private` 원격에 없음 — 2·3·4절)
- `audit-install-scripts` — install-script 3개(`@scarf/scarf`, `esbuild`, `fsevents`) 전부 허용목록 내
- `audit-action-pins` — 액션 참조 19개 전부 커밋 SHA 고정
- `audit-ci-branch-coverage` — 배포 브랜치 1개 커버 (단, *설정상* 커버일 뿐 대상 브랜치는 이제 존재하지 않는다 — 4절)
- `audit-cron-coverage` — 잡 8개 중 cron 은 `dependency-audit` 만 태움
- `audit-published-deps --offline` — 선언 범위 4개 전부 상한 있음
- 가드 **91/91** 통과 (16 + 16 + 39 + 6 + 6 + 4 + **4 신규**)

`npm audit fix` 는 사용하지 않았고 root `overrides` 도 유지했다. lockfile 재생성도
불필요했다(`main` 0건, lockfile blob 무변화).

### 이월

- **운영자 결정 필요 (신규·최우선)** — `production.private` 삭제가 **의도된 은퇴인가, 실수인가.**
  - 은퇴라면: `README.md`·`ci.yml`·`audit-ci-branch-coverage.mjs`·가드 테스트에서 배포 브랜치
    참조를 함께 걷어내야 하고, **새 배포 트리를 무엇으로 감사할지**가 같이 정해져야 한다.
  - 실수라면: 브랜치 복원 후 옛 PR #11 에 해당하는 릴리스를 다시 태워야 **7건이 해소된다.**
  - 어느 쪽이든 **지금 NAS 에서 도는 이미지는 `0ddec72f` (7건 포함)** 라는 사실은 변하지 않는다.
- **PR #10** — 09-11~09-17 감사 기록. 열려 있고 base `main`. 오늘 기록도 같은 브랜치에 얹었다.
- **PR #11 / #8** — base 브랜치 삭제로 **자동 CLOSED**. #11 은 재개하려면 브랜치 복원이 선행돼야 한다.
- **다음 회차 확인 항목** — cron 10번 단계의 실패 문구가 '원격에 이 브랜치가 없다' 로 바뀌었는지(5절).

---

## 재검증 로그 — 2026-09-18 (`main` @ `b231e34a`)

8회차. 일주일 만에 `main` 팁이 움직였고(`ef98b93b` → `b231e34a`, 커밋 약 30개),
어제 세운 예측 하나가 **빗나갔다**. 아래 3절이 이번 회차의 핵심이다.

### 1. `main` — 취약점 0건 (의존성 축은 팁 이동에도 불변)

- `audit-lockfile-advisories --audit-level=moderate` — **0건** (패키지 538 / 버전 579, 출처 npm)
- 같은 스크립트 `--audit-level=low` — **0건**

팁이 크게 움직였으므로 "커밋이 많으니 의존성도 바뀌었겠지" 로 넘기지 않고 blob 으로 재확인했다.
루트 `package.json` 과 `package-lock.json` 은 직전 감사 시점과 **blob 동일**이다. 즉 신규 커밋
약 30개는 전부 기능/테스트 변경이고 **의존성 축은 건드리지 않았다**. 패키지 538 / 버전 579 라는
수치가 지난 회차와 같은 것도 이와 일치한다.

`apps/server`·`apps/client` 의 `package.json` 은 DIFF 로 보이지만, 정규화한
`dependencies`+`devDependencies`+`overrides` 는 **완전히 동일**하고 차이는 `scripts` 키
하나뿐이다(테스트 등록 줄). 이전 회차들에서 확립한 판정 그대로 **security-neutral** 이다 —
DIFF 를 눈으로 보고 드리프트라 부르지 말 것.

### 2. 배포 브랜치 — 여전히 없음, 그리고 여전히 취약

- `git ls-remote` 및 `GET /branches/production.private` → **404** (조회 자체는 성공 = 진짜 삭제).
- `gh run list --workflow=deploy.yml` → 마지막 배포는 **2026-09-05, `0ddec72f`** 로 변동 없음.

따라서 결론도 어제와 같다: **NAS 에서 도는 이미지는 7건(multer DoS x3, js-yaml, hono x3)을
포함한 트리이고, 그것을 감사할 브랜치도 고칠 머지 경로도 없다.** 브랜치가 사라진 것은 위험이
해소된 게 아니라 가시성만 사라진 것이다.

### 3. 어제의 예측은 틀렸다 — 머지되지 않은 PR 의 코드로 CI 동작을 예측했다

7회차에 "다음 cron 부터 10번 단계가 '원격에 이 브랜치가 없다' 로 바뀐다" 고 적었다.
09-17 스케줄 실행 `35205211091` 의 10번 단계 실제 출력은 **옛 문구 그대로**였다:

```
FAIL production.private — fetch 실패
  - production.private: git fetch 실패 (Command failed: git fetch ... origin production.private)
  ... main 에서 고친 뒤 production.private 로 머지할 것.
```

원인은 단순하고 전적으로 내 쪽 오류다. 그 진단 개선(`remoteBranchExists`)은
**`sec-audit-20260911` 브랜치 = PR #10 에만 있고 `main` 에는 없다.** 확인:
`git show origin/main:scripts/audit-deploy-branch-deps.mjs | grep -c remoteBranchExists` → **0**,
`apps/server/test/deploy-branch-audit-guard.test.mjs` 도 `main` 에 **부재**. cron 은 `main` 에서
도니 당연히 옛 코드가 돈다.

**재사용할 교훈: 머지되지 않은 PR 안의 수정으로 CI 동작 변화를 예측하지 말 것.** 예측을 적을 때는
"그 코드가 어느 브랜치에 있고, 그 잡이 어느 브랜치에서 도는가" 를 먼저 맞춰봐야 한다. 이 예측은
PR #10 이 `main` 에 들어가기 전까지는 **성립할 수 없다** — 확인 항목이 아니라 머지 대기 항목이다.

같은 브랜치에서 직접 돌린 수정본은 의도대로 동작하고 **fail-closed 도 유지**된다(real exit=1):

```
FAIL production.private — 원격에 이 브랜치가 없다 (삭제됐거나 이름이 바뀌었다)
  ... 브랜치가 사라져도 이미 배포된 이미지는 그대로 돌아간다 ...
```

### 4. cron 실행 서명과 지연

09-17 스케줄 실행 `35205211091` (09:27:24Z). 예정 `17 4 * * *` 대비 **+5시간 10분** 지연으로,
이전 회차들에서 관찰한 지연 폭(+4h21m ~ +5h36m) 범위 안이다. 09-15 의 미실행은 일회성으로
종결된 상태가 유지된다. 실패 서명은 구조적으로 예상대로였다 — 4~9번 단계 green,
**10번만 red**, 11번 `발행 트리 재감사` 는 skip. 10번 실패가 11번을 건너뛰게 하는 **단계 순서
취약성은 여전히 살아 있다.**

### 5. 감사 브랜치에 `origin/main` 머지 — 테스트 등록 합집합

팁이 움직였으므로 감사 브랜치에 `origin/main` 을 머지했고, `apps/server/package.json` 의
`test` 스크립트에서 충돌이 났다(양쪽 다 테스트를 추가). 한쪽을 고르지 않고 **합집합**으로
해소했다 — `main` 쪽 6개(`chat-messages-workspace-boundary`,
`chat-rooms-list-workspace-boundary`, `chat-rename-workspace-boundary`, `chat-dm-promotion`,
`migration-sqlite-dialect-guard`, `comment-dedupe-created-at-precision`) + 이쪽 1개
(`deploy-branch-audit-guard`). `test:qa:pg` 의 `main` 쪽 추가 2건도 보존했다.
비테스트 부분(skeleton)이 양쪽 동일함을 확인한 뒤 합쳤고, 결과는 `origin/main` 대비 **정확히
한 줄** 차이다. `test-registration-completeness` 가 green 이므로 등록 누락은 없다.

### 게이트 결과 (`main` @ `b231e34a`)

- `audit-lockfile-advisories --audit-level=moderate` — **0건** / `--audit-level=low` — **0건**
- `audit-deploy-branch-deps` — **FAIL 1건** (`production.private` 원격에 없음, exit=1 — 2·3절)
- `audit-install-scripts` — install-script 3개 전부 허용목록 내
- `audit-action-pins` — 액션 참조 19개 전부 커밋 SHA 고정
- `audit-ci-branch-coverage` — *설정상* 커버, 단 대상 브랜치는 존재하지 않음 (2절)
- `audit-cron-coverage` — 잡 8개 중 cron 은 `dependency-audit` 만 태움
- `audit-published-deps --offline` — 선언 범위 4개 전부 상한 있음
- 가드 **91/91** 통과 (16 + 16 + 39 + 6 + 6 + 4 + 4)

`npm audit fix` 는 사용하지 않았고 root `overrides` 도 유지했다. lockfile 재생성은 불필요했다
(`main` 0건, lockfile blob 무변화).

### 이월

- **운영자 결정 필요 (최우선, 8회차 연속 미해결)** — `production.private` 삭제가 **의도된
  은퇴인가, 실수인가.** 어느 쪽이든 **지금 NAS 에서 도는 이미지는 `0ddec72f` (7건 포함)** 다.
- **PR #10** — 09-11~09-18 감사 기록 + 배포 브랜치 게이트 진단 수정. 열려 있고 base `main`.
  이 PR 이 머지되기 전에는 cron 의 10번 단계 문구가 **바뀌지 않는다**(3절).
- **PR #11 / #8** — base 브랜치 삭제로 자동 CLOSED. 복원이 선행돼야 재개 가능.
- **다음 회차 확인 항목** — (a) PR #10 이 머지됐다면, 그 이후 cron 의 10번 단계 문구가
  '원격에 이 브랜치가 없다' 로 바뀌는지. 머지 전이면 확인 자체가 성립하지 않는다.
  (b) `main` 팁이 또 움직였다면 루트 lockfile blob 동일성부터 재확인.

---

## 재검증 로그 — 2026-09-19 (`main` @ `b231e34a`)

9회차. `main` 의존성 축은 8회차와 완전히 동일하지만, 이번 회차는 **감사 장치 자체의 결함을
하나 찾아 고쳤다**. 배포 브랜치가 사라진 뒤로 `발행 트리 재감사` 단계가 9일 넘게 한 번도
돌지 않고 있었다 — 4절이 이번 회차의 핵심이다.

### 1. `main` — 취약점 0건 (팁·lockfile 모두 무변화)

- `audit-lockfile-advisories --audit-level=moderate` — **0건** (패키지 538 / 버전 579, 출처 npm)
- 같은 스크립트 `--audit-level=low` — **0건**

`main` 팁은 `b231e34a` 로 8회차와 같고, 루트 `package.json` / `package-lock.json` 은 감사
브랜치와 **blob 동일**(`3a357fd3` / `e464f1db`)이다. 머지할 것도 재생성할 것도 없다.

### 2. 배포 브랜치 — 여전히 없음

- `git fetch --prune` 이 이번에 로컬의 낡은 `origin/production.private` 참조를 정리했다
  (원격 삭제의 지연 반영일 뿐, 새로운 사건이 아니다).
- `git ls-remote --heads origin production.private` → **조회 성공, 결과 0행** = 진짜 없음.
- `gh run list --workflow=deploy.yml` → 마지막 배포는 **2026-09-05, `0ddec72f`** 로 변동 없음.

### 3. 방법 개선 — 브랜치가 없어도 **배포된 트리는 감사할 수 있다**

지금까지 회차들은 배포 브랜치가 사라진 뒤 "감사할 대상이 없다" 로 처리하고, 7건이라는 숫자는
09-10 시점 판정을 **물려받아** 적어 왔다. 그럴 필요가 없다는 것을 이번에 확인했다 —
배포를 식별하는 건 브랜치가 아니라 **커밋 sha** 이고, 그 sha 는 브랜치가 지워져도 여전히
받아올 수 있다:

```
git fetch origin 0ddec72f699ebee87d8c0a4af51bcc469f17479d --depth=1
git show 0ddec72f:package-lock.json > <tmp>
node scripts/audit-lockfile-advisories.mjs --lockfile=<tmp> --audit-level=moderate
```

오늘자 advisory 데이터로 **실제 배포 중인 트리**를 직접 조회한 결과는 **7건, exit=1**
(패키지 537 / 버전 580):

| 심각도 | 패키지 | 설치됨 | 취약 범위 | advisory |
| --- | --- | --- | --- | --- |
| high | js-yaml | 4.3.1, 5.2.3 | `>=4.0.0 <4.3.2` | GHSA-2883-xcg3-v3hh |
| high | multer | 2.2.0 | `<2.3.0` | GHSA-wc9g-mqfw-jrwm |
| high | multer | 2.2.0 | `=2.2.0` | GHSA-qfvm-cv95-jqjf |
| high | multer | 2.2.0 | `<2.3.0` | GHSA-535w-7cp7-47q4 |
| moderate | hono | 4.13.0 | `<4.13.5` | GHSA-gqvv-2mrq-wpjv |
| moderate | hono | 4.13.0 | `<4.13.5` | GHSA-g6gw-c38x-mqfc |
| moderate | hono | 4.13.0 | `<4.13.5` | GHSA-crvj-82cr-hjcx |

즉 **7건은 인용이 아니라 오늘 재도출한 값**이고, 목록도 늘지 않았다. 결론은 바뀌지 않는다 —
NAS 에서 도는 이미지는 이 7건을 포함하며, 고칠 머지 경로는 여전히 없다. 다만 앞으로는
브랜치 부재를 이유로 배포 트리 판정을 물려받지 말 것.

### 4. 결함 발견 및 수정 — 가드 하나의 실패가 뒤따르는 가드를 침묵시킨다

ticket 1019e57d 는 "네트워크 스텝이 죽으면 오프라인 가드가 전부 skipped 된다" 를 **순서
변경**으로 고쳤다. 그런데 결합 자체는 남아 있었다. GitHub Actions 는 앞 스텝이 실패하면 뒤
스텝을 기본적으로 skip 하므로, 순서를 어떻게 놓든 **먼저 죽은 가드가 나중 가드를 침묵시킨다.**

실측 — 최근 스케줄 실행 4회 전부 동일하다:

| run | 스텝 10 `배포 브랜치 lockfile 재감사` | 스텝 11 `발행 트리 재감사` |
| --- | --- | --- |
| 34830287705 (09-14) | failure | **skipped** |
| 35078672216 (09-16) | failure | **skipped** |
| 35205211091 (09-17) | failure | **skipped** |
| 35327285746 (09-18) | failure | **skipped** |

배포 브랜치가 삭제돼 스텝 10 이 **매일 확정적으로** 실패하므로, 스텝 11 은 그 이후 단 한 번도
돌지 않았다. 이게 왜 중요한가: 스텝 11 은 `npm i -g awb-agent-manager` 가 깔 트리를 보는
**유일한 시간축 검사**이고, 그 설치 경로는 **lockfile 을 읽지 않는다**(`^` 범위를 그 시점
레지스트리에서 새로 해석한다). 따라서 lockfile 감사가 초록이어도 그 축은 9일 넘게
**전혀 감사되지 않은 상태**였다. 이것이 바로 이 가드들이 막으라고 있는 false-pass 다.

**비어 있던 기간의 실제 위험은 없었다** — 오늘 `audit-published-deps.mjs` 를 직접 돌린 결과
live/next 양쪽 **moderate 이상 0건**, install script 0개, 선언 범위 4개 전부 상한 있음(exit=0).
lockfile → 실제 해석 드리프트 7건(`ajv` 8.18.0→8.20.0, `fast-uri` 3.1.7→3.1.8,
`hono` 4.13.7→4.13.8, `ip-address` 10.7.0→10.7.2, `proxy-addr` 2.0.7→2.0.8,
`type-is` 1.6.18→2.1.0, `zod` 4.5.4→4.6.5)은 오늘 기준 전부 깨끗하다. 즉 **취약점이 숨어
있었던 게 아니라, 볼 수 있는 눈이 감겨 있었다.**

수정: `dependency-audit` 잡의 가드 `run:` 스텝 **8개 전부**에 `if: ${{ !cancelled() }}` 를
붙여 서로 독립시켰다(schedule 전용 2개는 기존 조건과 AND). 실패는 그대로 잡 실패로 올라가므로
게이트는 약해지지 않고, 한 번에 **모든** 실패가 보인다. `always()` 가 아니라 `!cancelled()` 인
이유는 취소된 워크플로까지 계속 돌리지 않기 위해서다.

회귀 가드는 `lockfile-advisory-audit-guard.test.mjs` 에 3건 추가했다(파서가 `if:` 를 읽도록
확장). 새 파일이 아니라 **ci.yml 스텝 순서 가드를 이미 소유한 기존 파일을 확장**했으므로
`package.json` 의 `test` 스크립트 등록은 불필요하다(`test-registration-completeness` green).

- `dependency-audit 의 모든 가드 스텝은 앞 스텝 실패와 무관하게 실행된다`
- `현재 ci.yml 에서 if 조건을 실제로 읽어낸다 (파서 공허성 차단)`
- `조건 없는 스텝을 넣으면 독립성 가드가 FAIL 한다 (가드의 공허성 차단)` — 수정 전 형태를
  픽스처로 넣어 가드가 실제로 잡는지 단언한다. `always()` 는 인정하지 않는 것도 여기서 단언.

### 5. 8회차 교훈 재확인 — 예측은 브랜치를 맞춰야 한다

8회차에서 세운 규칙("머지되지 않은 PR 안의 수정으로 CI 동작을 예측하지 말 것")이 그대로
확인됐다. 09-18 스케줄 실행 `35327285746` 의 10번 단계 출력은 여전히 **옛 문구**다:

```
FAIL production.private — fetch 실패
  - production.private: git fetch 실패 (Command failed: git fetch ... origin production.private)
```

`remoteBranchExists` 수정이 아직 PR #10 에만 있고 cron 은 `main` 에서 돌기 때문이다. 같은
이유로 **이번 회차의 ci.yml 수정도 `main` 에 머지되기 전에는 cron 동작을 바꾸지 않는다** —
다음 회차에서 스텝 11 이 도는지 확인하려 하지 말 것. 머지 대기 항목이다.

cron 지연: `35327285746` 는 09:00:37Z 실행으로 예정 `17 4 * * *` 대비 **+4시간 43분**,
관찰 범위(+4h21m ~ +5h36m) 안이다. 09-15 미실행은 일회성 종결 상태 유지.

### 게이트 결과 (`main` @ `b231e34a`)

- `audit-lockfile-advisories --audit-level=moderate` — **0건** / `--audit-level=low` — **0건**
- `audit-deploy-branch-deps` — **FAIL 1건** (`production.private` 원격에 없음, exit=1)
- `audit-install-scripts` — install-script 3개 전부 허용목록 내
- `audit-action-pins` — 액션 참조 19개 전부 커밋 SHA 고정
- `audit-ci-branch-coverage` — *설정상* 커버, 단 대상 브랜치는 존재하지 않음 (2절)
- `audit-cron-coverage` — 잡 8개 중 cron 은 `dependency-audit` 만 태움
- `audit-published-deps --offline` — 선언 범위 4개 전부 상한 있음
- `audit-published-deps` (전체, 네트워크) — **live/next 양쪽 0건** (4절, CI 가 9일간 건너뛴 검사)
- 배포 트리 `0ddec72f` 직접 감사 — **7건** (3절)
- 가드 **94/94** 통과 (16 + 16 + 42 + 6 + 6 + 4 + 4) — 직전 91 에서 +3

`npm audit fix` 는 사용하지 않았고 root `overrides` 도 유지했다. lockfile 재생성은 불필요했다.

### 이월

- **운영자 결정 필요 (최우선, 9회차 연속 미해결)** — `production.private` 삭제가 **의도된
  은퇴인가, 실수인가.** 어느 쪽이든 **지금 NAS 에서 도는 이미지는 `0ddec72f`** 이고, 오늘
  재도출한 대로 **7건을 포함**한다.
- **PR #10** — 09-11~09-19 감사 기록 + 배포 브랜치 게이트 진단 수정 + 이번 회차의 스텝 독립성
  수정. 열려 있고 base `main`. 이 PR 이 머지되기 전에는 cron 의 10번 단계 문구도, 11번 단계의
  실행 여부도 **바뀌지 않는다**(5절).
- **PR #11 / #8** — base 브랜치 삭제로 자동 CLOSED. 복원이 선행돼야 재개 가능.
- **다음 회차 확인 항목** — (a) `main` 팁이 움직였다면 루트 lockfile blob 동일성부터 재확인.
  (b) 배포 트리는 브랜치가 아니라 `deploy.yml` 이 알려주는 **sha 로** 감사할 것(3절).
  (c) PR #10 머지 후에는 cron 에서 스텝 10 이 red 여도 스텝 11 이 도는지 확인.
- **아직 만들지 않은 것** — cron *liveness* 검사(`audit-cron-coverage` 는 설정만 본다). 09-15
  미실행 같은 사건은 여전히 자동으로 잡히지 않는다.

---

## 재검증 로그 — 2026-09-20 (`main` @ `8cbd696c`)

10회차. 의존성 축은 조용하다 — `main` 0건, 배포 트리는 여전히 `0ddec72f` 의 7건. 이번 회차의
실질 작업은 **그 7건을 사람이 아니라 게이트가 세게 만든 것**이다. 9회차에서 "배포된 sha 를
직접 감사하라" 는 방법을 손으로 실행했는데, 두 회차 연속 손으로 하고 있다는 건 게이트에
구멍이 있다는 뜻이었다.

### 1. `main` — 0건, 팁은 움직였지만 의존성은 그대로

팁이 `b231e34a` → `8cbd696c` 로 움직였다. 8회차 규칙대로 **루트 두 blob 부터** 확인했다:

| 파일 | `b231e34a` | `8cbd696c` |
| --- | --- | --- |
| `package.json` | `3a357fd3` | `3a357fd3` |
| `package-lock.json` | `e464f1db` | `e464f1db` |

동일. 따라서 팁 이동은 의존성 축과 무관하다 — `git rev-parse` 두 번으로 끝나는 확인이고,
이 확인 없이 "팁이 움직였으니 드리프트겠지" 로 가면 매번 전수 재검사를 하게 된다.

- `audit-lockfile-advisories --audit-level=moderate` → **0건** (패키지 538 / 버전 579)
- `--audit-level=low` → **0건**

### 2. 배포 트리 — `0ddec72f`, 7건 (오늘 다시 도출)

`production.private` 는 여전히 원격에 없다(`gh api .../branches/production.private` → 404,
브랜치 7개 중 배포 브랜치 없음). `gh run list --workflow=deploy.yml` 기준 **마지막 배포는
2026-09-05 의 `0ddec72f`** 로 9회차와 같다. 그 sha 의 lockfile 을 오늘 advisory 데이터로 다시
감사해 **7건 (537 패키지 / 580 버전)** 을 확인했다 — 인용이 아니라 재도출이다.

| 패키지 | 설치됨 | 취약 범위 | 심각도 |
| --- | --- | --- | --- |
| js-yaml | 4.3.1 | `>=4.0.0 <4.3.2` | high |
| multer | 2.2.0 | `<2.3.0` (x2), `=2.2.0` | high x3 |
| hono | 4.13.0 | `<4.13.5` | moderate x3 |

`main` 과 배포 트리의 차이는 **루트 `overrides` 세 줄뿐**이다. 선언 의존성은 전부 동일하다
(루트 + `apps/server` + `apps/client` + `apps/agent-manager` 의 정규화된
`dependencies`+`devDependencies` 를 파싱해 비교 → 4개 전부 SAME):

```
main      multer ^2.3.0   hono ^4.13.5   cosmiconfig→js-yaml ^4.3.2
deployed  multer ^2.2.0   (없음)          (없음)
```

### 3. 수정 — 배포 브랜치가 사라져도 게이트가 **배포된 sha** 를 감사한다

7·8회차는 브랜치 404 를 "감사할 대상이 없다" 로 처리했고, 9회차는 배포 sha 를 손으로 감사했다.
게이트 쪽은 그대로여서, `audit-deploy-branch-deps.mjs` 의 출력은 이랬다:

```
FAIL production.private — 원격에 이 브랜치가 없다 (삭제됐거나 이름이 바뀌었다)
```

참이지만 약한 문장이다. **지금 돌고 있는 트리에 취약점이 몇 건인지**는 아무 데도 나오지 않는다.
브랜치 상태와 배포 상태는 다른 축이고, 배포는 **커밋 sha** 로 식별되므로 브랜치가 지워져도
감사 대상 자체는 남아 있다.

그래서 브랜치가 없을 때 `deploy.yml` 실행 이력에서 마지막 배포 sha 를 찾아 그 트리를 대신
감사하는 폴백을 넣었다. 지금 출력:

```
FAIL production.private — 원격에 이 브랜치가 없다 (삭제됐거나 이름이 바뀌었다)
     ↳ 마지막 배포 sha 0ddec72f (2026-09-05T11:38:38Z) — 이 트리를 대신 감사한다.
     ↳ 배포 sha 0ddec72f — moderate 이상 취약점 7건:
       [high] js-yaml ... [high] multer x3 ... [moderate] hono x3
```

설계 제약 세 가지:

- **판정은 그대로 FAIL 이다** (exit=1 유지). 폴백은 진단만 채운다. 배포 sha 가 0건으로
  나와도 통과시키지 않는다 — 브랜치가 없다는 사실 자체가 미해결이기 때문이다.
- **조회 실패는 절대 던지지 않는다.** `lastDeployedSha()` 는 네트워크 오류·404·JSON 파싱
  실패·빈 이력·토큰 부재를 전부 `null` 로 떨어뜨린다. 폴백이 예외를 던지면 게이트 본체가
  죽어서 FAIL 문장 자체가 사라진다.
- **토큰이 없으면 API 를 때리지 않는다.** github.com 리모트가 아니면 슬러그도 만들지 않는다.

CI 쪽은 `dependency-audit` 잡에만 `actions: read` 를 더했다(워크플로 기본값은
`contents: read`). 잡 단위 선언은 워크플로 선언을 **대체**하므로 `contents: read` 를 다시
적었다. 이 잡은 `npm ci` 를 하지 않아 서드파티 install script 가 돌지 않는다 — 다른 잡들과
달리 토큰과 신뢰할 수 없는 코드가 같은 프로세스 트리에 있지 않다.

### 4. 기존 가드가 이 수정을 막았고, 그게 맞았다 — secrets 계약 재평가

`supply-chain-integrity-guard` 가 즉시 FAIL 했다:

```
ci.yml now references a secret — re-evaluate this read-only guard, since a workflow
that handles secrets on `pull_request` is exposed to PR-authored code
```

가드가 요구한 건 금지가 아니라 **재평가**다. 재평가 결과, 옛 계약(`ci.yml` 은 `secrets.` 를
일절 참조하지 않는다)이 지키려던 진짜 성질은 "PR 이 작성한 코드가 도는 턴에 secret 이 환경에
깔리지 않는다" 이지 문자열 `secrets.` 의 부재가 아니었다. 그래서 부재 대신 **성질 자체**를
단언하도록 바꿨다:

- (a) `GITHUB_TOKEN` 이 아닌 **커스텀 secret 은 여전히 금지**. 배포 키·레지스트리 토큰은
  탈취 시 피해 차원이 다르고, 이 워크플로는 `npm ci` 와 PR 테스트 코드를 돌린다.
- (b) 토큰을 환경에 까는 스텝은 **반드시 `github.event_name == 'schedule'` 게이트**를 가져야
  한다. `pull_request` 에서 checkout 되는 건 PR 의 머지 ref 이므로 이 잡이 돌리는
  `scripts/*.mjs` 자체가 PR 이 고칠 수 있는 코드다. schedule 게이트가 있으면 그 스텝은 PR
  이벤트에서 실행되지 않으므로 토큰이 환경에 존재하지 않는다.

**새 계약이 옛 계약보다 엄격하다.** 옛 검사는 `${{ github.token }}` 로 쓰면 그냥 통과했다 —
같은 토큰인데 문자열만 다르다. 새 검사는 그 우회도 막는다. 가드가 공허하지 않은지 세 가지
변이로 확인했다(전부 검출):

| 변이 | 검출 | 옛 검사였다면 |
| --- | --- | --- |
| schedule 게이트 제거 | ✅ leaky 스텝으로 보고 | ❌ 통과 |
| 커스텀 secret(`NAS_DEPLOY_KEY`) 추가 | ✅ custom 으로 보고 | ✅ 통과 못 함 |
| `github.token` 으로 우회 + 게이트 제거 | ✅ leaky 스텝으로 보고 | ❌ **통과** |

가드를 초록으로 만들려고 `github.token` 으로 바꿔 쓰는 선택지는 의도적으로 택하지 않았다.
보안 성질은 같고 문자열만 피하는 것이라, 게이트를 해결하지 않고 침묵시키는 쪽이다.

### 5. 회귀 가드 — 기존 파일 확장, 94 → 98 (머지 후 114)

`deploy-branch-audit-guard.test.mjs` 에 4건 추가(4 → 8). 네트워크를 타지 않는다 — GitHub API
는 주입한 fetch 스텁으로, git 은 임시 로컬 bare 저장소로 검사한다.

- `repoSlugFromRemote — ssh/https/.git 형태를 모두 owner/repo 로 푼다` (github.com 이 아니면
  `null` — 엉뚱한 호스트로 토큰을 보내지 않는다)
- `lastDeployedSha — deploy 워크플로의 마지막 성공 실행에서 sha 를 읽는다` (`status=success`
  조회인지까지 단언 — 실패한 실행은 배포된 적이 없다)
- `lastDeployedSha — 조회가 어떤 식으로 실패하든 throw 하지 않고 null 이다` (5가지 실패 경로 +
  토큰 없으면 fetch 자체를 호출하지 않음)
- `배포 sha 폴백은 진단만 채운다 — FAIL 판정을 완화하지 않는다`

`supply-chain-integrity-guard` 는 기존 테스트 **안에서** 단언을 교체했으므로 건수는 16 그대로다.
새 테스트 **파일**은 만들지 않았으므로 스위트 등록도 불필요하다 —
`test-registration-completeness` green 이 그 증거다.

### 6. 병합 규칙 변경 — 8회차의 union 규칙은 폐기됐다

8회차는 `apps/server/package.json` 의 `test` 스크립트 충돌을 "main 쪽 파일을 통째로 받고 내
테스트를 앵커 뒤에 다시 끼운다" 는 union 으로 풀라고 적었다. **그 규칙은 이제 쓰지 말 것.**
`main` 이 티켓 5dc241d8 로 실행 목록을 `package.json` 밖으로 빼서
**`apps/server/test/suites/<name>.txt` 줄 단위 매니페스트**로 옮겼다:

```
ours    node test/run-suite.mjs test/a.test.mjs test/b.test.mjs ... (1만 자 한 줄)
theirs  node test/run-suite.mjs --suite test
```

즉 충돌은 append 충돌이 아니라 **구조 변경**이다. 해소는 `package.json` 을 `--theirs` 로
통째로 받고(= `origin/main` 과 blob 동일함을 확인), 내 테스트를 매니페스트에 등록하는 것이다.
`test/suites/test.txt` 에 `test/deploy-branch-audit-guard.test.mjs` 한 줄 추가 — `origin/main`
대비 **정확히 한 줄** 차이, 나머지 7개 스위트 파일은 전부 SAME.

매니페스트가 알파벳 정렬처럼 보이지만 `main` 쪽에도 이미 6곳의 예외가 있다. 정렬을 "고치지"
말 것 — 무관한 줄을 건드리면 이 매니페스트가 해결하려던 병합 충돌이 되돌아온다. 삽입 위치만
지역적으로 맞추고, `origin/main` 과의 diff 가 한 줄인지로 검증하는 게 맞다.

이 변경으로 `test-registration-completeness` 가 4 → 20 건으로 커졌고(‘main’ 쪽 증가분),
가드 합계는 머지 후 **114/114** 가 됐다.

### 7. 스텝 11 은 10일째 skipped — 이번에도 손으로 돌렸다

09-19 스케줄 실행 `35433001603` 의 단계별 결론:

```
 4~9  success   (오프라인 가드 5개 + main advisory 감사)
10    failure   배포 브랜치 lockfile 재감사
11    skipped   발행 트리 재감사
```

9회차에서 `!cancelled()` 로 고쳤지만 **그 수정은 PR #10 에만 있고 cron 은 `main` 에서 돈다** —
8회차 규칙대로 예측하지 않고 머지 대기 항목으로 둔다. 그동안 비는 축은 이번에도 수동 보완했다:
`audit-published-deps` 전체 실행 → **live/next 양쪽 0건**, install script 0개.

드리프트는 양쪽 7건으로 보고됐다(lockfile → 실제 해석: `ajv` 8.18.0→8.20.0, `fast-uri`
3.1.7→3.1.8, `hono` 4.13.7→4.13.8, `ip-address` 10.7.0→10.7.2, `proxy-addr` 2.0.7→2.0.8,
`type-is` 1.6.18→2.1.0, `zod` 4.5.4→4.6.5). 오늘은 전부 깨끗하지만 lockfile 감사가 본 적 없는
버전들이라는 점이 이 축을 따로 두는 이유다.

cron 지연: 예정 `17 4 * * *` 대비 `35433001603` 는 08:48:36Z → **+4시간 31분**. 관찰 범위
(+4h21m ~ +5h36m) 안이고, 09-15 이후 미실행은 없다.

### 게이트 결과 (`main` @ `8cbd696c` + 이번 회차 수정)

- `audit-lockfile-advisories --audit-level=moderate` — **0건** / `--audit-level=low` — **0건**
- `audit-deploy-branch-deps` — **FAIL 1건**, exit=1 (브랜치 404 + **배포 sha `0ddec72f` 7건**, 3절)
- `audit-install-scripts` — install-script 3개 전부 허용목록 내
- `audit-action-pins` — 액션 참조 19개 전부 커밋 SHA 고정
- `audit-ci-branch-coverage` — *설정상* 커버, 단 대상 브랜치는 존재하지 않음
- `audit-cron-coverage` — 잡 8개 중 cron 은 `dependency-audit` 만 태움
- `audit-published-deps --offline` — 선언 범위 4개 전부 상한 있음
- `audit-published-deps` (전체, 네트워크) — **live/next 양쪽 0건** (7절, CI 가 10일째 건너뛴 검사)
- 가드 **114/114** 통과 (16 + 16 + 42 + 6 + 6 + 20 + 8) — 이번 회차 신규 +4, 나머지 증가는 `main` 쪽

`npm audit fix` 는 사용하지 않았고 root `overrides` 도 유지했다. lockfile 재생성은 불필요했다
(루트 두 blob 이 `origin/main` 과 동일).

### 이월

- **운영자 결정 필요 (최우선, 10회차 연속 미해결)** — `production.private` 삭제가 **의도된
  은퇴인가, 실수인가.** 어느 쪽이든 **NAS 에서 도는 이미지는 `0ddec72f`** 이고 **7건을
  포함**한다. 이번 회차부터는 이 사실을 게이트가 직접 출력하므로, 판단 근거를 사람이 매번
  손으로 만들 필요는 없어졌다.
- **PR #10** — 09-11~09-20 기록 + 배포 브랜치 게이트 진단 수정 + 스텝 독립성 수정 + 이번
  회차의 배포 sha 폴백/secrets 계약. 열려 있고 base `main`.
- **PR #11 / #8** — base 브랜치 삭제로 자동 CLOSED. 복원이 선행돼야 재개 가능.
- **다음 회차 확인 항목** — (a) 루트 두 blob 동일성 먼저. (b) PR #10 머지 후에는 cron 에서
  스텝 10 이 red 여도 스텝 11 이 도는지, 그리고 스텝 10 출력에 **배포 sha 7건**이 찍히는지
  확인(머지 전에는 확인하지 말 것). (c) 배포 sha 가 `0ddec72f` 에서 움직였는지 —
  움직였다면 누군가 배포 경로를 되살렸다는 뜻이다.
- **아직 만들지 않은 것** — cron *liveness* 검사(`audit-cron-coverage` 는 설정만 본다).

---

## 재검증 로그 — 2026-09-21 (`main` @ `56eaf70a`)

11회차. **새로 발견된 문제는 없다** — `main` 0건, 배포 트리는 여전히 `0ddec72f` 의 7건.
코드 수정도 하지 않았다. 이번 회차의 값어치는 두 가지다: 10회차에 넣은 배포 sha 폴백이
**테스트가 아니라 실제 실행에서** 처음으로 제 일을 했다는 확인, 그리고 5회차째 "아직 만들지
않은 것" 으로 이월되던 cron liveness 검사가 **저장소 안의 가드로는 닫을 수 없는 항목**임을
정리한 것이다.

### 1. `main` — 0건, 팁은 또 움직였고 의존성은 또 그대로

팁이 `8cbd696c` → `56eaf70a` 로 움직였다. 8회차 규칙대로 루트 두 blob 부터 확인했다:

| 파일 | `8cbd696c` | `56eaf70a` |
| --- | --- | --- |
| `package.json` | `3a357fd3` | `3a357fd3` |
| `package-lock.json` | `e464f1db` | `e464f1db` |

동일. **이 규칙이 세 회차 연속 들어맞았다**(8회차 `ef98b93b`→`b231e34a`, 10회차
`b231e34a`→`8cbd696c`, 이번 `8cbd696c`→`56eaf70a`). 팁 이동량과 의존성 드리프트는 무관하다는
게 이제 일회성 관찰이 아니다 — 팁이 움직였다는 이유만으로 전수 재검사를 시작하지 말 것.

- `audit-lockfile-advisories --audit-level=moderate` → **0건** (패키지 538 / 버전 579)
- `--audit-level=low` → **0건**

머지한 `origin/main` 커밋들은 agent-sessions 쪽 기능 변경이고(`AgentSessionCliSetting` 엔티티
추가 등) 선언 의존성을 건드리지 않았다. 머지 후 루트 두 blob 은 `origin/main` 과 SAME 을
유지했고, 머지된 트리로 다시 돌린 moderate 감사도 exit=0 이다.

### 2. `overrides` — 선언만이 아니라 **해석 결과**까지 확인

4회차는 `main` 과 배포 브랜치의 `overrides` 를 나란히 출력하라고 적었는데, 배포 브랜치가
사라진 지금 그 비교는 대상이 없다. 대신 이번엔 한 단계 더 안쪽을 봤다 — **override 가
선언돼 있다는 것과 실제로 그 버전으로 해석됐다는 것은 다른 명제**이고, `npm audit fix` 금지
규칙이 지키려는 건 후자다. lockfile 에서 실제 해석된 버전을 뽑아 안전 하한과 대조했다:

| override | 선언 | lockfile 해석 | 안전 하한 | |
| --- | --- | --- | --- | --- |
| `multer` | `^2.3.0` | 2.3.0 | ≥2.3.0 | ✅ |
| `hono` | `^4.13.5` | 4.13.7 | ≥4.13.5 | ✅ |
| `@hono/node-server` | `^2.0.10` | 2.1.1 | — | ✅ |
| `cosmiconfig`→`js-yaml` | `^4.3.2` | 4.3.2 | ≥4.3.2 | ✅ |
| `@nestjs/swagger`→`js-yaml` | `^5.2.3` | 5.4.1 | ≥5.2.3 | ✅ |
| `picomatch` (x3) | `^4.0.4` | 4.0.7 | — | ✅ |

8개 항목 전부 살아 있고 전부 하한 위다. `packages[""].overrides` 가 lockfile 에 없는 건
정상이므로 그걸로 판단하지 말고 이렇게 해석된 버전으로 확인할 것.

### 3. 배포 트리 — `0ddec72f`, 7건. 이번엔 **손으로 세지 않았다**

10회차 이월 항목 (c)("배포 sha 가 움직였는지") 확인: `gh run list --workflow=deploy.yml` 의
마지막 성공 실행은 여전히 **2026-09-05 의 `0ddec72f`**. 움직이지 않았다 — 배포 경로를 되살린
사람은 없다. `production.private` 도 여전히 원격에 없다(원격 브랜치 7개, 배포 브랜치 없음).

9·10회차는 이 7건을 손으로 도출했다. 이번엔 `audit-deploy-branch-deps.mjs` 를 그냥 돌렸고,
게이트가 스스로 출력했다:

```
FAIL production.private — 원격에 이 브랜치가 없다 (삭제됐거나 이름이 바뀌었다)
     ↳ 마지막 배포 sha 0ddec72f (2026-09-05T11:38:38Z) — 이 트리를 대신 감사한다.
     ↳ 배포 sha 0ddec72f — moderate 이상 취약점 7건: js-yaml / multer x3 / hono x3
exit=1
```

**10회차 폴백의 첫 실전 검증이다.** 그동안은 주입한 fetch 스텁으로만 확인됐고, 실제 GitHub
API·실제 shallow 워크트리·실제 advisory 조회를 함께 태운 건 이번이 처음이다. 세 가지 설계
제약이 실제로도 지켜지는 것을 확인했다: 판정은 그대로 exit=1, 폴백은 진단만 채웠고, 조회
경로에서 예외가 새어나와 FAIL 문장을 잡아먹는 일은 없었다.

두 회차 연속 손으로 하던 작업이 이번엔 0회가 된 것 — 이게 10회차 수정의 실제 효과다.

### 4. cron — 실행됐고, 서명도 그대로

09-20 스케줄 실행 `35501899006`, 09:17:31Z. 예정 `17 4 * * *` 대비 **+5시간 00분**으로 관찰
범위(+4h21m ~ +5h36m) 안이다. 6회차 교훈대로 **red 인지 미실행인지부터** 구분했고, 실행은
존재한다. 단계별 결론:

```
 4~9  success   (오프라인 가드 5개 + main advisory 감사)
10    failure   배포 브랜치 lockfile 재감사
11    skipped   발행 트리 재감사
```

익숙한 서명 그대로다. 스텝 11 은 이제 **11일째** 돌지 않았다. 스텝 10 의 출력이 아직 옛
`fetch 실패` 문장인지, 스텝 11 이 도는지는 **확인하지 않았다** — 8회차 규칙대로, cron 은
`main` 에서 돌고 세 수정은 전부 미머지 PR #10 에만 있기 때문이다. `origin/main` 기준으로
그 사실만 재확인했다:

| 수정 | 도입 회차 | `origin/main` 에 있는가 |
| --- | --- | --- |
| `remoteBranchExists` | 7 | 없음 (`grep -c` → 0) |
| `lastDeployedSha` 폴백 | 10 | 없음 (0) |
| `!cancelled()` 스텝 독립성 | 9 | 없음 (0) |

즉 스텝 11 의 11일 공백은 **머지 대기 항목이지 새 회귀가 아니다**. 비는 축은 이번에도 수동
보완했다: `audit-published-deps` 전체 실행 → **live/next 양쪽 0건**, install script 0개.
드리프트 7건은 10회차와 동일한 목록(`ajv` 8.18.0→8.20.0, `fast-uri` 3.1.7→3.1.8, `hono`
4.13.7→4.13.8, `ip-address` 10.7.0→10.7.2, `proxy-addr` 2.0.7→2.0.8, `type-is` 1.6.18→2.1.0,
`zod` 4.5.4→4.6.5).

### 5. cron liveness — 저장소 가드로는 닫히지 않는다 (이월 항목 정리)

6회차 이후 "아직 만들지 않은 것" 으로 다섯 회차 이월된 항목이다. 이번에 설계를 따져 보고
**만들지 않기로 결론냈다.** 근거를 적어 두니 다음 회차는 다시 검토하지 말 것.

- **스케줄 잡 안에 넣으면 순환이다.** cron 이 안 돌면 검사도 안 돈다. 잡기는 "공백 후 재개"
  뿐인데, 그때는 이미 공백이 스스로 아물어 있다.
- **push CI 에 넣으면 비순환이지만 소음이다.** push 는 schedule 과 독립이므로 "마지막 스케줄
  실행이 N시간 넘었다" 를 잡을 수 있다. 그러나 6회차에서 확인했듯 이 지연은 **GitHub 측
  best-effort 스케줄 손실**이고, 관찰된 지연은 이미 +4~5시간대다. 무관한 커밋을 올린 사람의
  CI 가 GitHub 사정으로 red 가 되는 게이트는 조치 가능한 신호가 아니다.
- **진짜로 필요한 건 저장소 밖의 heartbeat** (외부 모니터가 "최근 성공한 dependency-audit
  실행" 을 관측). 이건 가드가 아니라 인프라 항목이므로 **운영자 몫**으로 옮긴다.

`audit-cron-coverage` 가 설정만 본다는 사실 자체는 결함이 아니다 — 설정 축에서 그게 검사할
수 있는 전부다. 이월 목록에서 "만들 것" 이 아니라 "운영자 인프라 항목" 으로 재분류한다.

### 게이트 결과 (`main` @ `56eaf70a` 머지 후)

- `audit-lockfile-advisories --audit-level=moderate` — **0건** / `--audit-level=low` — **0건**
- `audit-deploy-branch-deps` — **FAIL 1건**, exit=1 (브랜치 404 + 배포 sha `0ddec72f` **7건**, 3절)
- `audit-install-scripts` — install-script 3개 전부 허용목록 내
- `audit-action-pins` — 액션 참조 19개 전부 커밋 SHA 고정
- `audit-ci-branch-coverage` — *설정상* 커버, 단 대상 브랜치는 존재하지 않음
- `audit-cron-coverage` — 잡 8개 중 cron 은 `dependency-audit` 만 태움
- `audit-published-deps` (전체, 네트워크) — **live/next 양쪽 0건** (4절, CI 가 11일째 건너뛴 검사)
- 가드 **114/114** 통과 (16 + 16 + 42 + 6 + 6 + 20 + 8) — 이번 회차 신규 0

`npm audit fix` 는 사용하지 않았고 root `overrides` 도 유지했다(2절에서 해석 결과까지 확인).
lockfile 재생성은 불필요했다 — 루트 두 blob 이 `origin/main` 과 동일하다.

### 이월

- **운영자 결정 필요 (최우선, 11회차 연속 미해결)** — `production.private` 삭제가 **의도된
  은퇴인가, 실수인가.** 어느 쪽이든 **NAS 에서 도는 이미지는 `0ddec72f`** 이고 **7건을
  포함**한다. 배포 sha 는 16일째 움직이지 않았다.
- **PR #10 머지** — 09-11~09-21 기록 + 세 건의 게이트 수정(브랜치 404 진단, 배포 sha 폴백,
  스텝 독립성). 이 세 수정은 전부 `main` 에 없으므로 cron 은 계속 옛 동작을 한다. 머지가
  스텝 11 의 11일 공백을 닫는 유일한 경로다.
- **PR #11 / #8** — base 브랜치 삭제로 자동 CLOSED. 복원이 선행돼야 재개 가능.
- **운영자 인프라 항목 (신규, 5절)** — cron liveness 는 저장소 안 가드로 닫을 수 없다.
  외부 heartbeat 모니터가 필요하다.
- **다음 회차 확인 항목** — (a) 루트 두 blob 동일성 먼저. (b) PR #10 머지 후에만 cron 에서
  스텝 10 red 에도 스텝 11 이 도는지 + 스텝 10 에 배포 sha 7건이 찍히는지 확인. (c) 배포 sha
  가 `0ddec72f` 에서 움직였는지.

---

## 재검증 로그 — 2026-09-22 (`main` @ `773b2ff0`)

12회차. **`main` 은 moderate/low 양쪽 0건**, 코드 변경 없음. 배포된 트리(sha `0ddec72f`)의
7건은 17일째 그대로이며 고칠 경로는 여전히 운영자 손에 있다.

### 1. `main` — 0건, 그리고 "tip 이 움직였다" 는 드리프트 신호가 아니다 (4회 연속)

`main` tip 이 `56eaf70a` → `773b2ff0` 으로 6커밋 움직였는데 루트 두 blob 은 **동일**하다:

| 파일 | blob | 판정 |
| --- | --- | --- |
| `package.json` | `3a357fd3` | SAME |
| `package-lock.json` | `e464f1db` | SAME |

8회차에 세운 "큰 tip 점프를 드리프트 신호로 읽지 말고 루트 두 blob 을 먼저 봐라" 규칙이
**4회 연속** 맞았다(8·10·11·12회차). 이번엔 그 추론을 한 단계 더 굳혔다 — 이 저장소는 npm
workspaces 라 **루트 lockfile 안에 workspace 별 의존성이 들어있다**(`apps/agent-manager`
deps 4/devDeps 4, `apps/client` 8/8, `apps/server` 21/8). 즉 **루트 lockfile blob 이 동일하면
workspace 매니페스트의 의존성도 바뀌지 않았다** — "루트만 봤다" 는 빈틈이 아니다.

실제로 이번 6커밋 중 매니페스트를 건드린 건 `apps/client/package.json` 하나뿐이고, 변경분은
`scripts.test` 에 `cli-settings-defaults.test.mjs` 한 줄이 추가된 **테스트 등록 라인**이다.
정규화 비교로 확인: `dependencies`+`devDependencies` **SAME** — 보안 중립.

- `audit-lockfile-advisories --audit-level=moderate` → **0건** (538 패키지 / 579 버전, 출처 npm)
- `--audit-level=low` → **0건** (동일 규모)

### 2. overrides 는 선언이 아니라 **해소된 버전**으로 확인 (11회차 방식 유지)

`npm audit fix` 금지가 지키려는 건 선언의 존재가 아니라 그 선언이 실제로 먹었는지다.
lockfile 에서 해소 버전을 직접 읽어 안전 하한과 대조했다 — 8개 항목 전부 충족:

| override | 선언 | 해소 | 안전 하한 |
| --- | --- | --- | --- |
| `multer` | `^2.3.0` | 2.3.0 | ≥2.3.0 ✓ |
| `hono` | `^4.13.5` | 4.13.7 | ≥4.13.5 ✓ |
| `@hono/node-server` | `^2.0.10` | 2.1.1 | ✓ |
| `@nestjs/swagger→js-yaml` | `^5.2.3` | 4.3.2, 5.4.1 | ≥5.2.3 ✓ |
| `cosmiconfig→js-yaml` | `^4.3.2` | 4.3.2, 5.4.1 | ≥4.3.2 ✓ |
| `@angular-devkit/core→picomatch` | `^4.0.4` | 4.0.7 | ✓ |
| `fdir→picomatch` | `^4.0.4` | 4.0.7 | ✓ |
| `vite→picomatch` | `^4.0.4` | 4.0.7 | ✓ |

lockfile 의 `packages[""].overrides` 는 이번에도 **부재**다 — 정상이며 실패 신호가 아니다.

### 3. 배포된 트리 — 7건, 17일째. 게이트가 스스로 뽑아냈다 (2회 연속)

`production.private` 는 원격에 여전히 **없다**(브랜치 7개, 배포 브랜치 아님). 그래도 감사 대상은
사라지지 않았다 — 배포는 브랜치가 아니라 **sha** 로 식별되기 때문이다.
`gh run list --workflow=deploy.yml` → 마지막 성공 배포는 **2026-09-05T11:38:38Z, `0ddec72f`**.
10회차 폴백 덕에 이번에도 손으로 계산하지 않았고, `audit-deploy-branch-deps` 가 sha·날짜·7건을
직접 출력했다:

- [high] `js-yaml` 4.3.1 / 5.2.3 — GHSA-2883-xcg3-v3hh (취약 `>=4.0.0 <4.3.2`)
- [high] `multer` 2.2.0 — GHSA-wc9g-mqfw-jrwm / GHSA-qfvm-cv95-jqjf / GHSA-535w-7cp7-47q4 (DoS 3건)
- [moderate] `hono` 4.13.0 — GHSA-gqvv-2mrq-wpjv / GHSA-g6gw-c38x-mqfc / GHSA-crvj-82cr-hjcx

판정은 의도대로 **exit 1 (fail-closed)** 이다. 폴백은 진단만 채우고 판정을 바꾸지 않는다.

**오독 주의 (7회차부터 반복):** "배포 브랜치가 사라졌으니 배포 쪽 취약점도 정리됐다" 는 틀렸다.
브랜치 삭제는 배포를 롤백하지 않는다. NAS 는 `0ddec72f` 이미지를 계속 서비스 중이고, 사라진 건
위험이 아니라 **그 위험을 고칠 머지 경로**다.

### 4. cron — 실행은 됐고, 서명도 그대로, 스텝 11 은 12일째 건너뜀

6회차 규칙대로 **red 인지 부재인지부터** 구분했다. 스케줄 실행 `35586099951` 은 09-21
09:57:10Z 에 **실재**한다 — `17 4 * * *`(04:17Z) 대비 **+5h40m**. 관찰 밴드(+4h21m~+5h36m)의
상단을 4분 넘겼을 뿐이라 추세 안으로 본다. 스텝별 결론도 익숙한 서명 그대로다:

| 스텝 4~9 | 스텝 10 (배포 브랜치 재감사) | 스텝 11 (발행 트리 재감사) |
| --- | --- | --- |
| 전부 success | **failure** | **skipped** |

8회차 규칙("머지 안 된 PR 의 코드로 CI 동작 변화를 예측하지 말 것") 의 전제만 한 줄로
재확인했다 — `origin/main` 기준 `remoteBranchExists` 0, `lastDeployedSha` 0, `cancelled()` 0,
`deploy-branch-audit-guard.test.mjs` **부재**. 세 수정이 전부 미머지 PR #10 에만 있으니 cron 은
아직 옛 동작을 할 수밖에 없다. **스텝 11 의 12일 공백은 머지 대기 항목이지 새 회귀가 아니다.**

비는 축은 이번에도 수동 보완: `audit-published-deps` 전체 실행 → **live/next 양쪽 0건**,
install script 0개, 선언 범위 4개 전부 상한 있음. 드리프트도 10·11회차와 동일한 7건
(`ajv` 8.18.0→8.20.0, `fast-uri` 3.1.7→3.1.8, `hono` 4.13.7→4.13.8, `ip-address` 10.7.0→10.7.2,
`proxy-addr` 2.0.7→2.0.8, `type-is` 1.6.18→2.1.0, `zod` 4.5.4→4.6.5).

### 게이트 결과 (`main` @ `773b2ff0` 머지 후)

- `audit-lockfile-advisories --audit-level=moderate` — **0건** / `--audit-level=low` — **0건**
- `audit-deploy-branch-deps` — **FAIL 1건**, exit=1 (브랜치 404 + 배포 sha `0ddec72f` **7건**, 3절)
- `audit-install-scripts` — install-script 3개 전부 허용목록 내
- `audit-action-pins` — 액션 참조 19개 전부 커밋 SHA 고정
- `audit-ci-branch-coverage` — *설정상* 커버, 단 대상 브랜치는 존재하지 않음
- `audit-cron-coverage` — 잡 8개 중 cron 은 `dependency-audit` 만 태움
- `audit-published-deps` (전체, 네트워크) — **live/next 양쪽 0건** (4절, CI 가 12일째 건너뛴 검사)
- 가드 **114/114** 통과 (16 + 16 + 42 + 6 + 6 + 20 + 8) — 이번 회차 신규 0, 머지 전후 동일

`npm audit fix` 는 사용하지 않았고 root `overrides` 도 유지했다(2절에서 해석 결과까지 확인).
lockfile 재생성은 불필요했다 — 루트 두 blob 이 `origin/main` 과 동일하다. `ci.yml` 은 이번
머지로 바뀌지 않았다(가드 결과가 머지 전후 동일한 이유).

### 이월

- **운영자 결정 필요 (최우선, 12회차 연속 미해결)** — `production.private` 삭제가 **의도된
  은퇴인가, 실수인가.** 어느 쪽이든 **NAS 에서 도는 이미지는 `0ddec72f`** 이고 **7건을
  포함**한다. 배포 sha 는 **17일째** 움직이지 않았다.
- **PR #10 머지** — 09-11~09-22 기록 + 세 건의 게이트 수정(브랜치 404 진단, 배포 sha 폴백,
  스텝 독립성). 세 수정 모두 `main` 에 없으므로 cron 은 계속 옛 동작을 한다. 머지가 스텝 11 의
  12일 공백을 닫는 유일한 경로다.
- **PR #11 / #8** — base 브랜치 삭제로 자동 CLOSED. 복원이 선행돼야 재개 가능.
- **운영자 인프라 항목 (11회차)** — cron liveness 는 저장소 안 가드로 닫을 수 없다. 외부
  heartbeat 모니터가 필요하다. **재검토하지 말 것** (근거는 11회차 5절).
- **다음 회차 확인 항목** — (a) 루트 두 blob 동일성 먼저. (b) PR #10 머지 후에만 cron 에서
  스텝 10 red 에도 스텝 11 이 도는지 + 스텝 10 에 배포 sha 7건이 찍히는지 확인. (c) 배포 sha
  가 `0ddec72f` 에서 움직였는지.

---

## 재검증 로그 — 2026-09-23 (`main` @ `06d4d1a9`)

13회차. **`main` 은 moderate/low 양쪽 0건.** 배포된 트리(sha `0ddec72f`)의 7건은 **18일째**
그대로다. 이번 회차엔 두 건이 새로 나왔다 — (1) `main` 이 **red 였고** 원인이 우리 가드가
지키는 성질이라 **고쳤다**, (2) 삭제된 배포 브랜치의 의존성 상태를 그대로 담은 브랜치가
원격에 **아직 살아있다**.

### 1. `main` — 0건, 루트 blob 규칙 5회 연속

`main` tip 이 `773b2ff0` → `06d4d1a9` 으로 2커밋(opencode CLI 어댑터, 호스트 CLI 업데이트)
움직였는데 루트 두 blob 은 **동일**하다:

| 파일 | blob | 판정 |
| --- | --- | --- |
| `package.json` | `3a357fd3` | SAME |
| `package-lock.json` | `e464f1db` | SAME |

8회차 규칙이 **5회 연속**(8·10·11·12·13회차) 맞았다. 12회차에 정리한 근거(npm workspaces 라
루트 lockfile 이 workspace 별 의존성까지 담으므로 "루트만 봤다" 가 빈틈이 아니다)가 그대로
적용되어 이번엔 우회 검증을 생략했다.

- `audit-lockfile-advisories --audit-level=moderate` → **0건** (538 패키지 / 579 버전, 출처 npm)
- `--audit-level=low` → **0건** (동일 규모)

### 2. overrides — 해소된 버전으로 확인 (11회차 방식 유지)

| 패키지 | 선언 | 해소 | 안전 하한 | 판정 |
| --- | --- | --- | --- | --- |
| `multer` | `^2.3.0` | 2.3.0 | ≥2.3.0 | ok |
| `hono` | `^4.13.5` | 4.13.7 | ≥4.13.5 | ok |
| `@hono/node-server` | `^2.0.10` | 2.1.1 | — | ok |
| `js-yaml` (cosmiconfig) | `^4.3.2` | 4.3.2 | ≥4.3.2 | ok |
| `js-yaml` (@nestjs/swagger) | `^5.2.3` | 5.4.1 | ≥5.2.3 | ok |
| `picomatch` (×3) | `^4.0.4` | 4.0.7 | — | ok |

8개 항목 전부 살아있고 해소까지 확인됐다. `npm audit fix` 는 쓰지 않았다.

### 3. 배포된 트리 — 여전히 7건, 18일째

`production.private` 는 원격에 **없다**(원격 브랜치 10개, 배포 브랜치 아님). 10회차 폴백이
이번에도 스스로 sha 를 찾아 감사했다:

```
FAIL production.private — 원격에 이 브랜치가 없다 (삭제됐거나 이름이 바뀌었다)
     ↳ 마지막 배포 sha 0ddec72f (2026-09-05T11:38:38Z) — 이 트리를 대신 감사한다.
     ↳ 배포 sha 0ddec72f — moderate 이상 취약점 7건
```

- [high] `js-yaml` 4.3.1 / 5.2.3 — GHSA-2883-xcg3-v3hh (취약 `>=4.0.0 <4.3.2`)
- [high] `multer` 2.2.0 — GHSA-wc9g-mqfw-jrwm / GHSA-qfvm-cv95-jqjf / GHSA-535w-7cp7-47q4 (DoS 3건)
- [moderate] `hono` 4.13.0 — GHSA-gqvv-2mrq-wpjv / GHSA-g6gw-c38x-mqfc / GHSA-crvj-82cr-hjcx

판정은 의도대로 **exit 1 (fail-closed)**. 7회차부터 반복하는 오독 주의도 그대로다 — 브랜치
삭제는 배포를 롤백하지 않는다. 사라진 건 위험이 아니라 **그 위험을 고칠 머지 경로**다.

### 4. 신규 — 삭제된 배포 브랜치의 의존성 상태가 담긴 브랜치가 원격에 살아있다

원격 브랜치를 세다가 발견했다(12회차 7개 → 13회차 10개). `fix/prod-dependency-audit-gate`
@ `f6b9a0eb` 는 **PR #8 의 head 브랜치**다 — base(`production.private`) 가 삭제돼 PR 만
자동 CLOSED 됐고 **head 브랜치는 남았다**. 루트 두 blob 이 배포 sha 와 **바이트 동일**하다:

| 파일 | 배포 sha `0ddec72f` | `f6b9a0eb` | `main` |
| --- | --- | --- | --- |
| `package.json` | `a3cc6b2c` | `a3cc6b2c` (동일) | `3a357fd3` |
| `package-lock.json` | `37538a2e` | `37538a2e` (동일) | `e464f1db` |

그래서 감사 결과도 같다 — `--lockfile=` 로 직접 돌려 **7건, exit 1** (537 패키지 / 580 버전).
4회차에 기록한 **세 줄 override 갭**도 그대로 재현된다: `multer` 가 `^2.2.0` 에 멈춰 있고,
`hono` 와 `cosmiconfig→js-yaml` 항목은 **아예 없다**. 나머지 5개 항목은 `main` 과 같다.

**위험도 판정: 취약하지만 비활성(inert).** 근거 두 개를 확인했다.

- **배포되지 않는다.** `deploy.yml` 은 `production.private` 로의 push 와 `workflow_dispatch`
  에만 걸린다. 이 브랜치로의 push 는 배포를 일으키지 않는다.
- **`main` 으로 머지되면 게이트가 잡는다.** `ci.yml` 의 `on:` 에 `pull_request:` 가 있고
  취약점 감사 스텝에는 schedule 조건이 **없다** — 즉 모든 PR 에서 돈다. 이 브랜치를 `main`
  으로 올리면 override 회귀가 moderate 7건으로 **exit 1** 이 된다.

**그래도 기록하는 이유:** 이 브랜치는 배포된 트리의 의존성 상태를 가리키는 **유일한 살아있는
브랜치 ref** 다. 지금까지 배포 sha 는 `deploy.yml` 실행 이력에서만 얻을 수 있었고(9·10회차),
그 이력은 GitHub 보존 정책에 묶여 있다. 운영자가 `production.private` 복원을 택한다면 출발점의
후보가 된다 — **단, 복원 자체가 배포를 일으키는 행위이므로 이 감사가 하지 않는다**(7회차 규칙).

### 5. 신규 — `main` 이 red 였다: 스위트 매니페스트 정렬 위반 (고침)

가드를 돌리다 `test-registration-completeness` 가 **19/20, exit 1** 로 떨어졌다. 내 머지
산물이 아니라 **`origin/main` 자신의 위반**임을 먼저 확인했다(가드 파일은 blob SAME, 문제
줄은 `origin/main:apps/server/test/suites/test.txt` 에 그대로 있음):

```
test.txt 가 사전순이 아니다 — 16번째 step 이 "test/agent-manager-update-cli.test.mjs",
기대는 "test/agent-manager-tool-call-telemetry.test.mjs"
```

`06d4d1a9` 이 새 테스트를 `refresh-available-models` 와 `tool-call-telemetry` **사이**에
끼웠다 — 사전순으로는 `tool-call-telemetry` < `update-cli` 이므로 한 칸 뒤여야 한다. CI 에서도
확인됐다: `9b0bc8d4` push 는 **success**, 바로 다음 `06d4d1a9` push(`35705473920`) 는
**failure** 이고, `apps/server full test suite (sqlite)` 잡의 `not ok` 는 **이 단언 하나뿐**이다.

**고쳤다** — 한 줄을 제 자리로 옮겼다. 가드는 **20/20** 으로 복귀, 총계 **114/114**.

**10회차 지침 한 줄이 낡았다(정정).** 10회차엔 "매니페스트는 사전순처럼 보이지만 `main` 에
이미 정렬 예외가 ~6개 있으니 정렬을 '고치지' 말 것" 이라고 적었다. **지금은 사실이 아니다** —
매니페스트 259줄을 훑어 위반은 이 한 건뿐이었고(끝의 `npm run test:qa` 는 가드가 별도 그룹으로
정렬하므로 위반이 아니다), 가드가 사전순을 **강제**한다. 즉 정렬 위반은 회피 대상이 아니라
**고칠 대상**이다.

> 남은 red 는 감사 범위 밖이다 — 같은 실행에서 `agent-manager tests` 가 ubuntu/windows 양쪽
> 실패했다. `dependency audit` 잡은 green 이고, 7회차부터 "쫓지 않을 red" 로 분류해 둔 계열이다.

### 6. cron — 실행됐고, 서명 그대로, 스텝 11 은 13일째 건너뜀

6회차 규칙대로 **red 인지 부재인지부터** 구분했다. 스케줄 실행 `35709645137` 은 09-22
09:18:38Z 에 **실재**하고 `17 4 * * *`(04:17Z) 대비 **+5h01m** — 관찰 밴드(+4h21m~+5h40m)
안이다. 스텝별 결론도 익숙한 서명 그대로:

| 스텝 4~9 | 스텝 10 (배포 브랜치 재감사) | 스텝 11 (발행 트리 재감사) |
| --- | --- | --- |
| 전부 success | **failure** | **skipped** |

8회차 규칙의 전제를 한 줄로 재확인 — `origin/main` 기준 `remoteBranchExists` 0,
`lastDeployedSha` 0, `cancelled()` 0. 세 수정이 전부 미머지 PR #10 에만 있으니 cron 은 아직
옛 동작을 할 수밖에 없다. **스텝 11 의 13일 공백은 머지 대기 항목이지 새 회귀가 아니다.**

비는 축은 수동 보완: `audit-published-deps` 전체 → **live/next 양쪽 0건**, install script 0개,
선언 범위 4개 전부 상한 있음. 드리프트는 7건 → **8건** 으로 하나 늘었다
(`smol-toml` 1.8.0→1.9.0 신규; 나머지 7건은 10~12회차와 동일). 양쪽 다 깨끗하다.

### 게이트 결과 (`main` @ `06d4d1a9` 머지 후)

- `audit-lockfile-advisories --audit-level=moderate` — **0건** / `--audit-level=low` — **0건**
- `audit-deploy-branch-deps` — **FAIL 1건**, exit=1 (브랜치 404 + 배포 sha `0ddec72f` **7건**, 3절)
- `audit-install-scripts` — install-script 3개 전부 허용목록 내
- `audit-action-pins` — 액션 참조 19개 전부 커밋 SHA 고정
- `audit-ci-branch-coverage` — *설정상* 커버, 단 대상 브랜치는 존재하지 않음
- `audit-cron-coverage` — 잡 8개 중 cron 은 `dependency-audit` 만 태움
- `audit-published-deps` (전체, 네트워크) — **live/next 양쪽 0건** (6절, CI 가 13일째 건너뛴 검사)
- 가드 **114/114** (16 + 16 + 42 + 6 + 6 + 20 + 8) — 5절 수정 **전에는 113/114**

`npm audit fix` 는 사용하지 않았고 root `overrides` 도 유지했다(2절). lockfile 재생성은
불필요했다 — 루트 두 blob 이 `origin/main` 과 동일하다.

### 이월

- **운영자 결정 필요 (최우선, 13회차 연속 미해결)** — `production.private` 삭제가 **의도된
  은퇴인가, 실수인가.** 어느 쪽이든 **NAS 에서 도는 이미지는 `0ddec72f`** 이고 **7건을
  포함**한다. 배포 sha 는 **18일째** 움직이지 않았다. 4절에서 나온 새 재료: 그 트리의 의존성
  상태와 바이트 동일한 브랜치(`fix/prod-dependency-audit-gate`)가 원격에 남아 있다.
- **PR #10 머지** — 09-11~09-23 기록 + 게이트 수정 3건(브랜치 404 진단, 배포 sha 폴백, 스텝
  독립성) + 5절의 매니페스트 정렬 수정. 앞의 세 건은 `main` 에 없어 cron 이 계속 옛 동작을
  하고, 5절 수정은 **`main` 의 red 를 푸는 한 줄**이다.
- **`fix/prod-dependency-audit-gate` 처리 (신규)** — 취약하지만 비활성(4절). 선택지는 (a)
  `production.private` 복원 출발점으로 보존, (b) 삭제. **둘 다 운영자 판단** — 이 감사는
  브랜치를 지우지도 복원하지도 않는다.
- **PR #11 / #8** — base 브랜치 삭제로 자동 CLOSED. 복원이 선행돼야 재개 가능.
- **운영자 인프라 항목 (11회차)** — cron liveness 는 저장소 안 가드로 닫을 수 없다. 외부
  heartbeat 모니터가 필요하다. **재검토하지 말 것** (근거는 11회차 5절).
- **다음 회차 확인 항목** — (a) 루트 두 blob 동일성 먼저. (b) PR #10 머지 후에만 cron 에서
  스텝 10 red 에도 스텝 11 이 도는지 + 스텝 10 에 배포 sha 7건이 찍히는지 확인. (c) 배포 sha
  가 `0ddec72f` 에서 움직였는지. (d) `main` 의 `apps/server full test suite (sqlite)` 가 5절
  수정 머지 후 green 인지.

---

## 재검증 로그 — 2026-09-24 (`main` @ `8750a5ca`)

14회차. **`main` 은 moderate/low 양쪽 0건.** 배포된 트리(sha `0ddec72f`)의 7건은 **19일째**
그대로다. 의존성 축에서는 새 사건이 없는 조용한 회차이고, **코드 변경도 하지 않았다** —
11·12회차의 "조용한 회차에 변경을 지어내지 말 것" 이 그대로 적용된다. 다만 13회차가 고친
`main` 의 red 가 **아직도 red** 라는 점이 이번 회차의 유일한 새 관찰이다(5절).

### 1. `main` — 0건, 루트 blob 규칙 6회 연속

`main` tip 이 `06d4d1a9` → `8750a5ca` 으로 1커밋(opencode 세션 UI) 움직였는데 루트 두 blob 은
**동일**하다:

| 파일 | blob | 판정 |
| --- | --- | --- |
| `package.json` | `3a357fd3` | SAME |
| `package-lock.json` | `e464f1db` | SAME |

8회차 규칙이 **6회 연속**(8·10·11·12·13·14회차) 맞았다. 12회차에 정리한 근거(npm workspaces
라 루트 lockfile 이 workspace 별 의존성까지 담는다)로 우회 검증은 생략했다.

- `audit-lockfile-advisories --audit-level=moderate` → **0건** (538 패키지 / 579 버전, 출처 npm)
- `--audit-level=low` → **0건** (동일 규모)

`origin/main` 머지는 충돌 없이 끝났고(agent-session 관련 5파일), 머지 후에도 루트 두 blob 은
`origin/main` 과 동일하다. lockfile 재생성은 불필요했다.

### 2. overrides — 해소된 버전으로 확인 (11회차 방식 유지)

| 패키지 | 선언 | 해소 | 안전 하한 | 판정 |
| --- | --- | --- | --- | --- |
| `multer` | `^2.3.0` | 2.3.0 | ≥2.3.0 | ok |
| `hono` | `^4.13.5` | 4.13.7 | ≥4.13.5 | ok |
| `@hono/node-server` | `^2.0.10` | 2.1.1 | — | ok |
| `js-yaml` (cosmiconfig) | `^4.3.2` | 4.3.2 | ≥4.3.2 | ok |
| `js-yaml` (@nestjs/swagger) | `^5.2.3` | 5.4.1 | ≥5.2.3 | ok |
| `picomatch` (×3) | `^4.0.4` | 4.0.7 | — | ok |

8개 항목 전부 살아있고 해소까지 확인됐다. `npm audit fix` 는 쓰지 않았다.

### 3. 배포된 트리 — 여전히 7건, 19일째

`production.private` 는 원격에 **없다**(404 재확인, 원격 브랜치 **10개** — 13회차와 동수).
10회차 폴백이 이번에도 스스로 sha 를 찾아 감사했다:

```
FAIL production.private — 원격에 이 브랜치가 없다 (삭제됐거나 이름이 바뀌었다)
     ↳ 마지막 배포 sha 0ddec72f (2026-09-05T11:38:38Z) — 이 트리를 대신 감사한다.
     ↳ 배포 sha 0ddec72f — moderate 이상 취약점 7건
```

- [high] `js-yaml` 4.3.1 / 5.2.3 — GHSA-2883-xcg3-v3hh (취약 `>=4.0.0 <4.3.2`)
- [high] `multer` 2.2.0 — GHSA-wc9g-mqfw-jrwm / GHSA-qfvm-cv95-jqjf / GHSA-535w-7cp7-47q4 (DoS 3건)
- [moderate] `hono` 4.13.0 — GHSA-gqvv-2mrq-wpjv / GHSA-g6gw-c38x-mqfc / GHSA-crvj-82cr-hjcx

판정은 의도대로 **exit 1 (fail-closed)**. `gh run list --workflow=deploy.yml` 기준 마지막 배포는
**2026-09-05 `0ddec72f`** 로 움직이지 않았다. 7회차부터의 오독 주의 그대로 — 브랜치 삭제는
배포를 롤백하지 않는다.

13회차가 찾은 `fix/prod-dependency-audit-gate` @ `f6b9a0eb` 도 그대로 살아있고, 루트 두 blob 이
배포 sha 와 **여전히 바이트 동일**하다(`a3cc6b2c` / `37538a2e`, GitHub contents API 로 재확인 —
shallow 워크트리라 fetch 없이 확인되는 편이 싸다). 취약하지만 비활성이라는 판정도 그대로다.

### 4. 발행 트리 (`npm i -g awb-agent-manager`) — live/next 0건, 드리프트 8 → 9

CI 스텝 11 이 **14일째** 건너뛰어지고 있어 이번에도 수동으로 덮었다:

- live / next 양쪽 **moderate 이상 0건**, install script 0개, 선언 범위 4개 전부 상한 있음
- lockfile → 실제 해석 드리프트 **9건** (13회차 8건에서 +1: `hono` 4.13.7 → **4.13.8** 신규).
  나머지 8건은 13회차와 동일. 드리프트 자체는 취약점이 아니라 **lockfile 감사가 본 적 없는
  버전**이라는 뜻이고, 오늘 기준 그 해석본도 0건이다.

### 5. `main` 의 red — 13회차가 고친 그 한 줄이 머지되지 않아 이틀째 red

이번 회차의 유일한 새 관찰이다. 13회차는 `06d4d1a9` 가 넣은 매니페스트 정렬 위반을 찾아
한 줄로 고쳤는데, 그 수정이 **PR #10 에만 있고 `main` 에는 없다**. 그래서:

- `origin/main:apps/server/test/suites/test.txt` 에 위반이 **그대로** 남아 있다
  (`test/agent-manager-update-cli.test.mjs` 가 `tool-call-telemetry` 뒤에 있다)
- `main` push CI (`35798148540`, `8750a5ca`) 의 `apps/server full test suite (sqlite)` 잡에서
  **`not ok` 는 정확히 그 한 건** — `매니페스트는 중복 없이 사전순이다` 뿐이다

8회차 규칙("머지되지 않은 PR 의 코드로 CI 동작 변화를 예측하지 말 것")의 **거울상**이다:
예측이 아니라 **이미 고친 red 가 머지 대기 때문에 계속 red 로 남는다**. 여기서 새로 할 일은
없다 — 고칠 코드는 이미 이 브랜치에 있고, 남은 건 머지뿐이다. 그래서 이번 회차엔 이 항목을
**"확인 항목" 이 아니라 "머지 대기 항목" 으로 재분류**한다(스텝 10/11, `remoteBranchExists`,
`lastDeployedSha` 와 같은 칸).

**감사 범위 밖의 red(추적하지 말 것, 단 범위는 갱신):** 같은 push 런에서
`agent-manager tests` 가 **ubuntu-latest 와 windows-latest 양쪽** 실패한다(13회차엔
windows 만). 실패 단언은 `claude 는 update 서브커맨드를 돌리고 전후 버전을 각각 다시 읽는다`
/ `codex 도 같은 계약을 따른다` — `06d4d1a9` 이 넣은 CLI 업데이트 기능의 회귀이고 의존성과
무관하다. **`dependency audit` 잡은 이 런에서 success** 이므로 감사 신호는 오염되지 않았다.

### 6. cron — 정상 발화, 익숙한 시그니처

`35842225615` 가 09-23 **09:19:11Z** 에 발화했다. `17 4 * * *` 대비 **+5h02m** 으로 관측 대역
(+4h21m ~ +5h40m) 안이다. 6회차 규칙(red 인지 **부재**인지부터 가르라)대로 런 존재를 먼저
확인했다. 스텝별 결론도 익숙한 모양 그대로다:

```
4~9  가드 + main advisory  -> success
10   배포 브랜치 lockfile 재감사 -> failure
11   발행 트리 재감사        -> skipped
```

머지 대기 전제조건도 재확인했다 — `origin/main` 에서 `remoteBranchExists` / `lastDeployedSha`
/ `cancelled()` grep 카운트가 **0 / 0 / 0**. 즉 cron 은 아직 달라질 수 **없다**. 8회차 규칙대로
스텝 11 이 도는지는 #10 머지 전까지 확인 항목이 아니다.

### 이번 회차에 돌린 것

- `audit-lockfile-advisories` moderate / low → **0건 / 0건** (538 / 579)
- `audit-deploy-branch-deps` → **exit 1**, 배포 sha `0ddec72f` 7건을 게이트가 직접 출력 (3절)
- `audit-install-scripts` / `audit-action-pins` / `audit-ci-branch-coverage` /
  `audit-cron-coverage` / `audit-published-deps --offline` → 전부 **exit 0**
- `audit-published-deps` (전체, 네트워크) → **live/next 양쪽 0건** (4절)
- 가드 **114/114** (16 + 16 + 42 + 6 + 6 + 20 + 8) — 머지 전후 동일

`npm audit fix` 는 사용하지 않았고 root `overrides` 도 유지했다(2절). **코드 변경 없음.**

### 이월

- **운영자 결정 필요 (최우선, 14회차 연속 미해결)** — `production.private` 삭제가 **의도된
  은퇴인가, 실수인가.** 어느 쪽이든 **NAS 에서 도는 이미지는 `0ddec72f`** 이고 **7건을
  포함**한다. 배포 sha 는 **19일째** 움직이지 않았다.
- **PR #10 머지** — 09-11~09-24 기록 + 게이트 수정 3건(브랜치 404 진단, 배포 sha 폴백, 스텝
  독립성) + 매니페스트 정렬 수정. 뒤의 한 줄은 **지금 `main` 을 red 로 두고 있는 바로 그
  수정**이다(5절). 머지 하나로 `main` green + cron 동작 갱신이 같이 해결된다.
- **`fix/prod-dependency-audit-gate` 처리** — 취약하지만 비활성. 보존 / 삭제 **둘 다 운영자
  판단**이며 이 감사는 브랜치를 지우지도 복원하지도 않는다.
- **PR #11 / #8** — base 브랜치 삭제로 자동 CLOSED. 복원이 선행돼야 재개 가능.
- **운영자 인프라 항목 (11회차)** — cron liveness 는 저장소 안 가드로 닫을 수 없다. 외부
  heartbeat 모니터가 필요하다. **재검토하지 말 것**.
- **다음 회차 확인 항목** — (a) 루트 두 blob 동일성 먼저. (b) 배포 sha 가 `0ddec72f` 에서
  움직였는지. (c) 원격 브랜치 수(현재 10).
- **머지 대기 항목 (확인하지 말 것, #10 머지 전까지 달라질 수 없다)** — cron 스텝 10 의 배포
  sha 7건 출력, 스텝 10 red 에도 스텝 11 이 도는지, `main` 의 sqlite 잡 green 여부.

---

## 재검증 로그 — 2026-09-25 (`main` @ `50ffc167`)

15회차. **`main` 은 moderate/low 양쪽 0건**, 배포된 트리(sha `0ddec72f`)의 7건은 **20일째**
그대로다. 의존성 축 자체는 조용했지만, 이번 회차에는 **처음으로 원격 브랜치 전체의 루트
lockfile 을 훑었고**, 거기서 두 가지 새 사실이 나왔다 — 취약한 트리를 고정하고 있는 브랜치가
13회차에 적은 **1개가 아니라 4개**라는 것(6절), 그리고 **`deploy.yml` 이 저장소에서
`fix/prod-dependency-audit-gate` 한 브랜치에만 남아 있다**는 것(7절). 뒤의 것은 15회차째 열려
있는 운영자 질문(은퇴인가 실수인가)에 기계적인 증거를 처음으로 붙여 준다. **코드 변경은 하지
않았다** — 자세한 근거는 8절.

### 1. `main` — 0건, 루트 blob 규칙 7회 연속

`main` tip 이 `8750a5ca` → `50ffc167` 로 움직였는데(agent-session·orchestration 기능 커밋들)
루트 두 blob 은 **동일**하다:

| 파일 | blob | 판정 |
| --- | --- | --- |
| `package.json` | `3a357fd3` | SAME |
| `package-lock.json` | `e464f1db` | SAME |

8회차 규칙이 **7회 연속**(8·10·11·12·13·14·15회차) 맞았다. 12회차에 정리한 구조적 근거(npm
workspaces 라 루트 lockfile 이 `packages["apps/*"]` 로 workspace 의존성까지 담는다)로 우회
검증은 생략했다.

- `audit-lockfile-advisories --audit-level=moderate` → **0건** (538 패키지 / 579 버전, 출처 npm)
- `--audit-level=low` → **0건** (동일 규모)

`origin/main` 머지는 `apps/server/test/suites/test.txt` 한 곳에서만 충돌했고 — `main` 이
`agent-manager-sudo-ticket.test.mjs` 를 추가한 줄 vs 내 쪽 없음 — 사전순 자리에 그대로 넣는
것으로 끝났다. 머지 후 매니페스트는 `origin/main` 과 **정확히 한 줄**(내
`deploy-branch-audit-guard.test.mjs`)만 다르고, 나머지 7개 suite 파일은 전부 SAME 이다.

### 2. overrides — 해소된 버전으로 확인 (11회차 방식 유지)

선언이 아니라 lockfile 이 **실제로 해소한** 버전으로 본다. 8개 항목 전부 안전 하한 이상이다:

| 패키지 | 해소된 버전 | 안전 하한 | 판정 |
| --- | --- | --- | --- |
| `multer` | 2.3.0 | 2.3.0 | OK |
| `hono` | 4.13.7 | 4.13.5 | OK |
| `@hono/node-server` | 2.1.1 | 2.1.1 | OK |
| `js-yaml` (cosmiconfig) | 4.3.2 | 4.3.2 | OK |
| `js-yaml` (@nestjs/swagger) | 5.4.1 | 5.2.3 | OK |
| `picomatch` x3 | 4.0.7 | 4.0.4 | OK |

`packages[""].overrides` 가 lockfile 에 없는 것은 정상이며 실패 신호가 아니다.

### 3. 배포된 트리 — sha `0ddec72f`, 7건, 20일째

`audit-deploy-branch-deps` 가 **exit 1** (fail-closed 유지)로, 10회차에 넣은 폴백이 배포 sha 와
날짜, 7건을 직접 출력했다. 손으로 유도한 값이 아니다.

```
FAIL production.private — 원격에 이 브랜치가 없다 (삭제됐거나 이름이 바뀌었다)
     ↳ 마지막 배포 sha 0ddec72f (2026-09-05T11:38:38Z) — 이 트리를 대신 감사한다.
     ↳ 배포 sha 0ddec72f — moderate 이상 취약점 7건
```

내역은 종전과 동일 — `multer` DoS 3건(2.2.0), `js-yaml` 1건(4.3.1), `hono` 3건(4.13.0).
`gh run list --workflow=deploy.yml` 상 마지막 성공 배포는 여전히 **2026-09-05 `0ddec72f`** 이다.
브랜치가 사라져도 배포된 이미지는 그대로 돈다 — "배포 브랜치가 없어졌으니 해결됐다" 는 여전히
틀린 요약이다.

### 4. 발행 트리 — live/next 0건, 드리프트 9건

`audit-published-deps` 전체 실행 → **live/next 양쪽 moderate 이상 0건**, install script 0개,
선언 범위 4개 전부 상한 있음. 드리프트는 9건으로 개수는 14회차와 같지만 구성이 바뀌었다
(`hono` 4.13.7→4.13.9, `@modelcontextprotocol/sdk` 1.30.0→1.30.1, `ajv` 8.18.0→8.20.0,
`fast-uri` 3.1.7→3.1.8, `ip-address` 10.7.0→10.7.2, `proxy-addr` 2.0.7→2.0.8, `smol-toml`
1.8.0→1.9.0, `type-is` 1.6.18→2.1.0, `zod` 4.5.4→4.6.5). `npm i -g` 경로는 lockfile 을 읽지
않으므로 이 축은 계속 수동으로 덮어 준다(스텝 11 이 머지 대기라서).

### 5. 가드 114/114 — 그리고 `main` 은 이제 green

13회차 규칙대로 가드를 **먼저** 돌렸고, 이번에는 전부 통과했다:

| 가드 | 통과 |
| --- | --- |
| `lockfile-advisory-audit-guard` | 42 |
| `published-deps-audit-guard` | 16 |
| `supply-chain-integrity-guard` | 16 |
| `test-registration-completeness` | 20 |
| `deploy-branch-audit-guard` | 8 |
| `ci-branch-coverage-guard` | 6 |
| `cron-coverage-guard` | 6 |
| **합계** | **114** |

**머지 대기 항목 하나가 스스로 풀렸다.** 13회차가 고치고 14회차가 "머지 전까지 red 로 남는다"
고 적은 suite 매니페스트 정렬 위반이 **`main` 에서 독립적으로 사라졌다** — `origin/main` 의
`test.txt` 를 가드의 정본 순서(`test/` 경로 정렬 → `npm run` 정렬)로 검사하면 260 스텝 중
위반 **0건**이다. `main` 의 최근 push CI 5건도 전부 `success` 로, 14회차에 "범위 밖 red" 로
적어 둔 `agent-manager tests` 실패까지 함께 사라졌다. 결과적으로 **#10 의 정렬 수정 한 줄은
이제 중복**이며, "이 PR 을 머지하면 `main` 이 green 이 된다" 는 14회차의 머지 논거도 더는
성립하지 않는다. #10 의 값어치는 게이트 수정 3건으로 좁혀졌다 — 머지 요청 시 이 점을 정확히
말할 것.

머지 대기 전제조건은 그대로다 — `origin/main` 에서 `remoteBranchExists` / `lastDeployedSha` /
`cancelled()` grep 카운트 **0 / 0 / 0**, `deploy-branch-audit-guard` 등록도 0. cron 은 아직
달라질 수 **없다**.

### 6. 새로 확인 — 취약한 트리를 고정한 브랜치는 1개가 아니라 4개

원격 브랜치가 10 → **12** 로 늘어서(13회차가 세라고 한 신호) 이번엔 **12개 ref 전부의 루트
`package-lock.json` blob** 을 `gh api contents` 로 훑었다. `main` 과 다른 것이 4개다:

| 브랜치 | 마지막 커밋 | lockfile | moderate 이상 |
| --- | --- | --- | --- |
| `fix/prod-dependency-audit-gate` | 2026-09-04 | 배포 sha 와 **byte-identical** | **7건** |
| `codex` | 2026-08-20 | 독자 | **13건** |
| `sec-audit-20260824` | 2026-08-24 | 독자 | **13건** |
| `ticket/2dc3c62f-mission-execution-workspace` | 2026-08-22 | 독자 | **13건** |

13건은 09-10 수정 이전 트리라 그 7건을 그대로 포함하고, 거기에 `main` 이 노출되지 않은
`fast-uri` 4건과 `qs` 2건이 얹힌 것이다. `main` 은 각각 `fast-uri` 3.1.7 / `qs` 6.16.0 으로
해소돼 있어 해당 없음. 새로 늘어난 두 브랜치(`ticket/0ef405f9…`, `ticket/128d62cd…`)는 lockfile
이 `main` 과 SAME 이라 무관하다.

**판정: 취약하지만 비활성.** 근거를 단정하지 말고 두 다리로 확인했다 — (a) 세 브랜치 모두
**8월 커밋이 마지막**이라 한 달 넘게 잠들어 있고, (b) `ci.yml` 의 advisory 스텝에는 schedule
조건이 없어 `main` 으로 PR 을 열면 **exit 1 로 막힌다**. 13회차에 `fix/prod-dependency-audit-gate`
를 두고 "배포 트리의 의존성 상태를 고정한 **유일한** 살아있는 ref" 라고 적었는데, 그 "유일한"
은 **틀렸다** — 확인 범위를 그 브랜치 하나로 좁혔던 탓이다. 브랜치 **수**만 세지 말고 ref 전체의
루트 lockfile blob 을 훑을 것. `gh api contents` 로 12개 ref 가 한 번에 끝난다(shallow 워크트리
에서 fetch 불필요).

### 7. 새로 확인 — `deploy.yml` 이 남은 곳은 한 브랜치뿐

12개 ref 전부에서 `.github/workflows/deploy.yml` 존재 여부를 확인했다. **`main` 에는 없고**,
`fix/prod-dependency-audit-gate` (blob `cd585e06`) **한 곳에만** 남아 있다. 그런데
`gh workflow list --all` 에는 `Deploy AI Workflow Board` (id `261543002`) 가 여전히 **active**
로 등록돼 있다.

이 사실의 값어치는 두 가지다:

- **15회차째 열려 있는 운영자 질문에 처음 붙는 기계적 증거.** 깨끗한 은퇴였다면 `deploy.yml`
  이 저장소 어디에도 남지 않고 워크플로 등록도 정리됐을 것이다. 7회차가 든 정황(`README.md`,
  `ci.yml`, `audit-ci-branch-coverage.mjs` 가 아직 `production.private` 를 배포 브랜치로
  문서화/단언한다)에 더해, **배포 워크플로 자체가 기능 브랜치에 유물로 남아 active 인 상태**는
  "실수로 지워졌다" 쪽을 한층 더 가리킨다.
- **`fix/prod-dependency-audit-gate` 의 처분이 단순한 restore point 문제가 아니게 됐다.** 이
  브랜치는 배포 트리를 고정할 뿐 아니라 **`deploy.yml` 의 마지막 사본**이다. 지우면 배포
  파이프라인 정의가 저장소에서 사라지고, 두면 7건짜리 트리로 가는 dispatch 경로가 남을
  가능성이 남는다. 어느 쪽이든 **운영자 판단**이며, 판단에 필요한 정보가 이번에 늘었다.

**workflow_dispatch 로 실제 발사가 가능한지는 시험하지 않았다.** 성공하면 그 자체가 NAS 배포
이기 때문이다 — 되돌릴 수 없는 외부 작용이라 감사가 할 일이 아니다. "가능한지 불명" 으로 남기고
운영자에게 넘기는 것이 맞다. 같은 이유로 브랜치를 복원하지도, 지우지도, push 하지도 않았다.

### 8. 코드 변경을 하지 않은 이유

게이트의 진단문은 운영자에게 "배포 파이프라인이 은퇴한 것인지 실수로 지워진 것인지 먼저
확인할 것" 이라고 시킨다. 7절은 그 확인을 **손으로** 한 것이고, 게이트가 스스로 할 수 있는
일이기도 하다(`deploy.yml` 이 어느 ref 에 남았는지 + 워크플로 등록 상태). 다만 10회차가 세운
기준은 **같은 수동 단계를 두 번 밟았을 때** 게이트에 구멍이 있다고 보는 것이었고, 이번이
**첫 번째**다. 11·12회차의 "조용한 회차에 변경을 지어내지 말 것" 과, 이 브랜치가 이미 머지되지
않은 수정 3건을 지고 있다는 사정도 그대로다. 13회차의 단서(red 인 게이트를 찾았으면 고쳐라)는
적용되지 않는다 — 이번 회차에 red 인 가드가 없다.

따라서 이번엔 **기록만** 남긴다. **다음 회차에 같은 수동 확인을 또 하게 되면 그때
`audit-deploy-branch-deps.mjs` 에 넣을 것** — 판정(exit 1)은 건드리지 말고 진단문만 채우는,
10회차 폴백과 같은 모양으로.

### 9. cron — 정상 발화, 익숙한 시그니처

`35980510482` 가 09-24 **09:19:18Z** 에 발화했다. `17 4 * * *` 대비 **+5h02m** 으로 관측 대역
(+4h21m ~ +5h40m) 안이다. 6회차 규칙(red 인지 **부재**인지부터 가르라)대로 런 존재를 먼저
확인했다. 스텝별 결론도 그대로다:

```
4~9  가드 + main advisory  -> success
10   배포 브랜치 lockfile 재감사 -> failure
11   발행 트리 재감사        -> skipped
```

### 이번 회차에 돌린 것

- `audit-lockfile-advisories` moderate / low → **0건 / 0건** (538 / 579)
- `audit-deploy-branch-deps` → **exit 1**, 배포 sha `0ddec72f` 7건을 게이트가 직접 출력 (3절)
- `audit-install-scripts` / `audit-action-pins` / `audit-ci-branch-coverage` /
  `audit-cron-coverage` → 전부 **exit 0**
- `audit-published-deps` (전체, 네트워크) → **live/next 양쪽 0건** (4절)
- 원격 12개 ref 의 루트 lockfile blob 전수 + 다른 3개 브랜치 lockfile advisory 조회 (6절)
- 원격 12개 ref 의 `deploy.yml` 존재 여부 + 워크플로 등록 상태 (7절)
- 가드 **114/114** (42 + 16 + 16 + 20 + 8 + 6 + 6) — 머지 전후 동일

`npm audit fix` 는 사용하지 않았고 root `overrides` 도 유지했다(2절). **코드 변경 없음.**

### 이월

- **운영자 결정 필요 (최우선, 15회차 연속 미해결)** — `production.private` 삭제가 **의도된
  은퇴인가, 실수인가.** 7절이 새 증거를 보탠다: `deploy.yml` 이 `fix/prod-dependency-audit-gate`
  에만 유물로 남아 있고 워크플로는 여전히 active 다. 어느 쪽이든 **NAS 에서 도는 이미지는
  `0ddec72f`** 이고 **7건을 포함**한다. 배포 sha 는 **20일째** 움직이지 않았다.
- **PR #10 머지** — 09-11~09-25 기록 + 게이트 수정 3건(브랜치 404 진단, 배포 sha 폴백, 스텝
  독립성). 14회차의 "머지하면 `main` 이 green" 논거는 **폐기** — `main` 은 이미 green 이고 정렬
  수정 한 줄은 중복이 됐다(5절).
- **`fix/prod-dependency-audit-gate` 처리** — 취약(7건)하지만 비활성. 이제 **`deploy.yml` 의
  마지막 사본**이기도 하다(7절). 보존 / 삭제 **둘 다 운영자 판단**.
- **잠든 취약 브랜치 3개** — `codex`, `sec-audit-20260824`, `ticket/2dc3c62f-mission-execution-workspace`
  각 13건. PR 시 `ci.yml` 이 막으므로 조치 불요. 되살려 쓸 일이 생기면 `main` 을 먼저 머지할 것.
- **PR #11 / #8** — base 브랜치 삭제로 자동 CLOSED. 복원이 선행돼야 재개 가능.
- **운영자 인프라 항목 (11회차)** — cron liveness 는 저장소 안 가드로 닫을 수 없다. 외부
  heartbeat 모니터가 필요하다. **재검토하지 말 것**.
- **다음 회차 확인 항목** — (a) 루트 두 blob 동일성 먼저. (b) 배포 sha 가 `0ddec72f` 에서
  움직였는지. (c) 원격 브랜치 수(현재 12)와 **ref 전체의 루트 lockfile blob**(6절). (d) 7절의
  수동 확인을 또 하게 되면 그때 게이트에 넣을 것(8절).
- **머지 대기 항목 (확인하지 말 것, #10 머지 전까지 달라질 수 없다)** — cron 스텝 10 의 배포
  sha 7건 출력, 스텝 10 red 에도 스텝 11 이 도는지. ~~`main` 의 sqlite 잡 green 여부~~ →
  **해소됨**(5절).

---

## 재검증 로그 — 2026-09-26 (`main` @ `7c1678a1`)

16회차. **이 회차는 조용한 회차가 아니다 — 15회차 동안 열려 있던 것이 전부 닫혔다.**

1. **PR #10 이 머지됐다** (2026-09-25T15:52:32Z, 머지 커밋 `993c8254`). 게이트 수정 3건이
   `main` 에 올라갔고, 14~15회차의 **머지 대기 항목 버킷은 비었다**.
2. **운영자 질문(은퇴인가 실수인가)의 답은 "의도된 은퇴"다.** `main` 의 `README.md` 가 이제
   배포 형상을 명시한다 — 배포 호스트가 `git checkout --detach origin/main` 으로 main tip 을
   체크아웃해 돌며, `production.private` 브랜치·`deploy.yml`·`scripts/deploy-sync.*` 는
   **2026-09 에 함께 은퇴**했다. 7~15회차가 "은퇴라면 정리됐을 것" 의 근거로 들던 미정리
   문서들이 바로 그 정리를 받은 것이다(1절).
3. **배포된 트리의 7건은 해소됐다 — 패치가 아니라 배포 형상 변경으로.** 배포 대상이 `main`
   자신이므로 배포 트리의 lockfile 은 정의상 `main` 의 것이고, 그건 **0건**이다(3절).
4. **20일째 red 였던 게이트가 green 이 됐다.** `audit-deploy-branch-deps` 가 2026-09-09 이후
   처음으로 **exit 0** 이다(3절).

그 위에서 의존성 축은 깨끗하다 — `main` 은 moderate/low 양쪽 **0건**. 이번 회차의 코드 변경은
**`ci.yml` 주석 1건**으로, 감사 잡 자신의 헤더가 아직 은퇴한 브랜치를 "정작 돌고 있는 트리" 로
서술하고 있던 것을 고쳤다(8절).

### 1. 운영자 질문 종결 — 의도된 은퇴

`main` 에 랜딩한 네 커밋이 형상 변경을 문서·게이트 양쪽에 반영했다:

| 커밋 | 내용 |
| --- | --- |
| `a2a69904` | 배포 브랜치 감사 목록을 실제 배포 대상인 `main` 으로 돌림 (가드 2개 동반) |
| `5ff85739` | `ci.yml` push 트리거 주석 + `audit-deploy-branch-deps.mjs` 헤더 정정 |
| `920fb7b3` | 릴리스 절차 서술을 현재 배포 형상으로 정정 |
| `1ed5b6af` | 죽은 릴리스 스크립트 `deploy-sync.sh`/`.ps1` 제거 |

`README.md:131-140` 이 원천이다 — *"`main` is the only branch that ships. The deploy host keeps
its own worktree … and updates it with `git checkout --detach origin/main`"*, 그리고
*"The old `production.private` branch, the `.github/workflows/deploy.yml` it carried, and the
`scripts/deploy-sync.*` helpers … were all retired in 2026-09."*

`ci.yml` 의 `production.private` push 트리거와 무거운 잡들의 `github.ref !=` 조건은 **일부러
남겼다** — 그 브랜치가 되살아나 push 되는 날 감사 없이 나가지 않게 하는 안전망이고, 주석에 그
의도가 적혀 있다. 즉 저장소에 남은 `production.private` 문자열은 이제 **유물이 아니라 안전망**
이다. 다음 회차는 이걸 드리프트로 오인하지 말 것.

### 2. `main` — 0건, overrides 8개 전부 하한 이상

이번 회차는 감사 브랜치를 `origin/main` 에서 새로 떠서(`sec-audit-20260926`) 시작했으므로 루트
두 blob 은 `main` 과 **정의상 동일**하다(`package.json` `3a357fd3`, `package-lock.json`
`e464f1db` — 15회차와도 같은 값). 8회차 루트 blob 규칙은 이 회차에 적용 대상이 아니다.

- `audit-lockfile-advisories --audit-level=moderate` → **0건** (538 패키지 / 579 버전, 출처 npm)
- `--audit-level=low` → **0건** (동일 규모)

선언이 아니라 lockfile 이 **실제로 해소한** 버전으로 본다(11회차 방식). 8개 항목 전부 안전 하한
이상이다:

| 패키지 | 해소된 버전 | 안전 하한 | 판정 |
| --- | --- | --- | --- |
| `multer` | 2.3.0 | 2.3.0 | OK |
| `hono` | 4.13.7 | 4.13.5 | OK |
| `@hono/node-server` | 2.1.1 | 2.0.10 | OK |
| `js-yaml` (cosmiconfig) | 4.3.2 | 4.3.2 | OK |
| `js-yaml` (@nestjs/swagger) | 5.4.1 | 5.2.3 | OK |
| `picomatch` x3 | 4.0.7 | 4.0.4 | OK |

`packages[""].overrides` 가 lockfile 에 없는 것은 정상이며 실패 신호가 아니다.
`npm audit fix` 는 사용하지 않았고 root `overrides` 도 유지했다.

### 3. 배포된 트리 — 7건 종결, 게이트 20일 만에 green

배포 대상이 `main` 이므로 감사 대상은 하나다. 게이트가 그 사실을 스스로 출력한다:

```
$ node scripts/audit-deploy-branch-deps.mjs   # exit 0
ok   main — lockfile 이 현재 브랜치와 동일 (같은 감사 결과)
배포 브랜치 1개 확인 — 별도 감사 0건, 나머지는 현재 트리와 동일.
```

**exit 0 은 2026-09-09 이후 처음이다.** 게이트가 무르게 바뀐 것이 아님을 확인해 둔다 —
`a2a69904` 의 근거대로, 목록이 `main` 을 가리키면 "브랜치가 없으면 통과" 가 아니라 **"같은 run
의 `audit-lockfile-advisories` 가 방금 그 트리를 판정했음"** 을 증명하고 넘어가는 경로로 빠진다.
404 폴백 코드(7·10회차에 넣은 `remoteBranchExists`/`lastDeployedSha`)는 지금 실행되지 않지만
배포 브랜치가 다시 분리될 때를 위한 안전망으로 남고, 가드 8개가 그 3상태를 계속 고정한다.

9~15회차가 추적해 온 **sha `0ddec72f` / 7건**은 이로써 닫힌다. `deploy.yml` 실행 이력의 마지막
성공은 여전히 **2026-09-05 `0ddec72f`** 이고 그 워크플로는 은퇴했다 — 지금 배포를 움직이는 것은
호스트의 detached 체크아웃이다. 남는 한 가지 한계를 명시한다: **호스트가 실제로 어느 시점의
`origin/main` 을 체크아웃해 두었는지는 이 저장소에서 확인할 수 없다.** 판정의 근거는 문서화된
배포 메커니즘이며, "언제 마지막으로 pull 했는가" 는 호스트 측 사실이다.

### 4. 발행 트리 — live/next 0건, 드리프트 9건

`npm i -g awb-agent-manager` 축은 lockfile 을 읽지 않으므로 따로 본다.
`audit-published-deps` (전체, 네트워크) → **exit 0**, live 93 패키지 / next 92 패키지 둘 다
**moderate 이상 0건**, install script **0개**, 선언 범위 4개 전부 상한 있음.

드리프트 **9건** (lockfile → 실제 해석; 오늘은 양쪽 깨끗하지만 lockfile 감사가 본 적 없는 버전):
`@modelcontextprotocol/sdk` 1.30.0→1.30.1, `ajv` 8.18.0→8.20.0, `fast-uri` 3.1.7→3.1.8,
`hono` 4.13.7→4.13.9, `ip-address` 10.7.0→10.7.2, `proxy-addr` 2.0.7→2.0.8,
`smol-toml` 1.8.0→1.9.0, `type-is` 1.6.18→2.1.0, `zod` 4.5.4→4.6.5.

### 5. 가드 115/115 — 114 에서 하나 늘어난 이유

`main` 의 `a2a69904` 가 `ci-branch-coverage-guard` 에 "목록이 `main` 을 가리키는가" 축을
추가해 6 → 7 이 됐다. 내가 늘린 것은 없다.

| 가드 | 단언 |
| --- | --- |
| `lockfile-advisory-audit-guard` | 42 |
| `supply-chain-integrity-guard` | 16 |
| `published-deps-audit-guard` | 16 |
| `test-registration-completeness` | 20 |
| `deploy-branch-audit-guard` | 8 |
| `ci-branch-coverage-guard` | **7** (6 → 7) |
| `cron-coverage-guard` | 6 |
| **합계** | **115** |

`ci.yml` 주석 수정 전후 모두 **115/115**. 동반 게이트 `audit-install-scripts`,
`audit-action-pins`, `audit-ci-branch-coverage`, `audit-cron-coverage` 전부 **exit 0**.

### 6. 잠든 취약 브랜치 — 15회차와 동일한 4개

원격 **12개 ref** 의 루트 `package-lock.json` blob 전수(`gh api …/contents/…?ref=`, fetch 불필요).
`main` 과 다른 것은 15회차와 **같은 4개, 같은 blob** 이다:

| 브랜치 | lockfile blob | 15회차 측정 |
| --- | --- | --- |
| `fix/prod-dependency-audit-gate` | `37538a2e` | 7건 (은퇴한 배포 sha 와 byte-identical) |
| `codex` | `cfd853a9` | 13건 |
| `sec-audit-20260824` | `29d0a360` | 13건 |
| `ticket/2dc3c62f-mission-execution-workspace` | `87a97f02` | 13건 |

**이제 감사 범위 밖이다** — 감사 대상은 배포 대상인 `main` 하나다. 그리고 전부 **비활성**:
마지막 커밋이 모두 8월이고, `ci.yml` 의 advisory 스텝에는 schedule 조건이 없어 `main` 으로
PR 을 열면 곧바로 exit 1 에 걸린다. 되살려 쓸 일이 생기면 `main` 을 먼저 머지할 것.

### 7. `deploy.yml` — 유물 1개 + 등록만 살아 있는 워크플로

15회차 관찰이 그대로 유지된다: `deploy.yml` 은 원격 12개 ref 중 **`fix/prod-dependency-audit-gate`
에만** 존재하고(`cd585e06`) `main` 에는 없다. 그런데 `gh workflow list --all` 은 여전히
`Deploy AI Workflow Board` (id `261543002`) 를 **active** 로 보여 준다.

1절로 성격이 확정됐다 — 이건 미해결 질문의 증거가 아니라 **은퇴 정리의 잔재**다. 남는 리스크는
하나뿐이고 작다: 그 브랜치에 은퇴한 파이프라인의 마지막 사본이 있고, 그 브랜치의 트리가 7건을
싣고 있다. **`workflow_dispatch` 가 실제로 발화하는지는 시험하지 않았다 — 성공하는 시험이 곧
NAS 배포다.** 처리(보존 vs 삭제)는 여전히 **운영자 판단**이며, 1절로 은퇴가 확정된 만큼 이제는
삭제 쪽 근거가 더 분명하다.

**측정 도구 주의:** `gh api "…/contents/<path>?ref=<b>" --jq .sha` 는 404 일 때 에러가 아니라
**에러 JSON 본문**을 돌려주므로 `[ -n "$s" ]` 로 존재 판정을 하면 전 브랜치가 PRESENT 로 나온다.
`.sha` 가 40자 hex 인지로 판정할 것.

### 8. 코드 변경 1건 — 감사 잡 헤더가 은퇴한 브랜치를 배포 대상으로 서술하고 있었다

`5ff85739` 는 `ci.yml` 의 **push 트리거 주석**과 `audit-deploy-branch-deps.mjs` **헤더**를
정정했지만, `dependency-audit` **잡 자신의 헤더 목록**을 놓쳤다. 남아 있던 두 문장:

- 항목 1: *"현재 트리는 main/production.private 모두 0건이므로…"* — 두 번 틀렸다. 그 브랜치는
  은퇴했고, 은퇴 시점의 그 트리는 0건이 아니라 **7건**이었다.
- 항목 6: *"정작 돌고 있는 트리는 production.private 이므로, cron 때만 그 브랜치 lockfile 도
  따로 훑는다"* — 배포 대상을 정면으로 잘못 적고 있다. `a2a69904` 와 `README.md` 와 모순된다.

**고쳤다.** 이건 만들어 낸 변경이 아니다 — 7~15회차가 유령을 9회차 동안 쫓은 원인이 정확히 이
부류의 문서 드리프트이고, 이 문장은 감사 게이트 **자신의** 문서다. 덧붙여 헤더가 *"여섯 가지를
본다"* 라고 개수를 박아 둔 채 실제 가드 스텝은 **8개**로 늘어나 있었다(발행 범위 상한 가드와
발행 트리 재감사가 목록에 없었다). `AGENTS.md` 가 경고하는 그 패턴이라 **개수 표현을 없애고**
`steps:` 를 원천으로 지목했으며, 빠져 있던 발행 축을 항목 7로 넣었다.

**주석 전용 변경이고 동작 변경은 없다.** 확인: YAML 파싱 정상(잡 8개), `dependency-audit` 의
`run:` 스텝 **8개** 전부 `!cancelled()` 유지, schedule 전용 2개는 `&& github.event_name ==
'schedule'` 유지, 가드 **115/115** 전후 동일, `audit-ci-branch-coverage`/`audit-cron-coverage`
(둘 다 `ci.yml` 을 파싱한다) exit 0.

### 9. cron / CI — 아직 형상 변경 이후로 돌지 않았다

마지막 schedule run 은 `36119450891` (09-25 09:37:09Z, `17 4 * * *` 대비 **+5h20m**, 관측
밴드 내). **PR #10 머지(15:52Z) 이전**이므로 그 run 은 아직 구버전 코드다 — 8회차 규칙(머지되지
않은 PR 의 코드로 CI 동작 변화를 예측하지 말 것)이 이번엔 반대로 작용해서, **머지 이후 첫 cron
(2026-09-26 예정)이 처음으로 새 동작을 보여 줄 run 이다.** 예상: 스텝 10 이 `main` 판정으로
green, 따라서 스텝 11(`발행 트리 재감사`)이 **16일 만에** 실제로 실행. 다음 회차에서 확인할 것.

**범위 밖 red:** `main` push CI 는 최근 4 run 연속 실패이고 tip `7c1678a1` 도 실패다. 원인은
`apps/server full test suite (sqlite)` 잡의 **`test/qa-flows/hermes-runtime-dispatch.test.mjs`
단 하나**(262/263 스텝 통과, 다른 모든 테스트 파일은 `# fail 0`). 범위 밖임을 단언이 아니라
확인으로 처리한다 — **같은 run 에서 `dependency audit` 잡은 `success`** 다. 의존성·공급망 축과
무관한 기능 테스트이며, 이 감사의 판정에 영향이 없다.

### 이번 회차에 돌린 것

- 가드 7종 — `lockfile-advisory-audit` 42 + `supply-chain-integrity` 16 +
  `published-deps-audit` 16 + `test-registration-completeness` 20 +
  `deploy-branch-audit` 8 + `ci-branch-coverage` 7 + `cron-coverage` 6 = **115/115**
  (`ci.yml` 수정 전후 동일)
- `audit-lockfile-advisories` — moderate **0건**, low **0건** (538/579)
- `audit-install-scripts`, `audit-action-pins`, `audit-ci-branch-coverage`,
  `audit-cron-coverage` → 전부 **exit 0**
- `audit-deploy-branch-deps` → **exit 0** (2026-09-09 이후 처음, 3절)
- `audit-published-deps` (전체, 네트워크) → **live/next 양쪽 0건** (4절)
- overrides 8개 항목의 **해소된** 버전 확인 (2절)
- 원격 12개 ref 의 루트 lockfile blob 전수 + `deploy.yml` 존재 여부 (6·7절)
- `main` push CI 최신 run 의 잡·스텝별 판정 — `dependency audit` green 확인 (9절)

`npm audit fix` 는 사용하지 않았고 root `overrides` 도 유지했다. **코드 변경: `ci.yml` 주석 1건**(8절).

### 이월

- **해소됨 — 운영자 질문 (15회차 연속 미해결이었던 항목)**: `production.private` 삭제는
  **의도된 은퇴**다. 근거는 `main` 의 `README.md` + 커밋 4개(1절). 다시 열지 말 것.
- **해소됨 — 배포 트리의 7건**: 배포 대상이 `main` 이 되어 종결. 배포 sha `0ddec72f` 추적도
  종료(3절).
- **해소됨 — 머지 대기 항목 버킷**: PR #10 머지로 비었다. 게이트 수정 3건이 `main` 에 있다.
- **`fix/prod-dependency-audit-gate` 처리 (유일하게 남은 운영자 판단)** — 취약(7건)하지만
  비활성이고, 은퇴한 `deploy.yml` 의 마지막 사본이다. 은퇴가 확정된 만큼 삭제 근거가 분명해
  졌지만 여전히 운영자 몫. **되살리거나 push 하지 말 것.**
- **잠든 취약 브랜치 3개** — `codex`, `sec-audit-20260824`, `ticket/2dc3c62f-mission-execution-workspace`
  각 13건. 감사 범위 밖이고 PR 시 `ci.yml` 이 막는다. 되살려 쓸 일이 생기면 `main` 을 먼저 머지.
- **운영자 인프라 항목 (11회차)** — cron liveness 는 저장소 안 가드로 닫을 수 없다. 외부
  heartbeat 모니터가 필요하다. **재검토하지 말 것**.
- **범위 밖, 추적만** — `main` sqlite 잡의 `hermes-runtime-dispatch.test.mjs` red. `dependency
  audit` 잡은 green 이므로 이 감사의 판정과 무관하다(9절).
- **다음 회차 확인 항목** — (a) 머지 이후 첫 cron 에서 스텝 10 green / 스텝 11 실제 실행 확인
  (9절의 예측). (b) 루트 두 blob 동일성. (c) 원격 브랜치 수(현재 12)와 ref 전체의 루트 lockfile
  blob. (d) `production.private` 문자열은 이제 **안전망**이다 — 드리프트로 오인하지 말 것(1절).

## 재검증 로그 — 2026-09-27 (`main` @ `a1855811`)

17회차. **조용한 회차가 아니다 — 루트 lockfile blob 이 움직였고, 그 움직임이 이 감사 자신의
게이트에 있던 커버리지 구멍을 드러냈다.**

1. **실질 드리프트.** 루트 blob 규칙(8회차)이 "변했다" 를 가리켰다 — `package-lock.json`
   `e464f1db` → `896fce76`(`package.json` 은 `3a357fd3` 그대로). 최근 회차들이 계속 같은 값을
   보고해 온 뒤의 변화이고, 헛경보가 아니라 실제 의존성 3종 추가였다(1절).
2. **발견·수정 — 발행 축 감사가 `optionalDependencies` 를 통째로 보지 못했다.**
   `scripts/audit-published-deps.mjs` 의 `declaredRanges()` 가 `dependencies` 만 읽어서,
   전날 랜딩한 `@lydell/node-pty` 가 **범위 상한 검사·`next` 축 advisory 감사 양쪽에서 빠져
   있었다**. lockfile 을 읽지 않는 유일한 경로(`npm i -g`)를 담당하는 게이트에 생긴 구멍이다.
   고치고 tripwire 로 못박았다(2절). **이번 회차의 코드 변경은 이것뿐이다.**
3. `main` 은 여전히 moderate/low **양쪽 0건** (547 패키지 / 588 버전). 새 3종 포함 판정이다(3절).
4. **16회차 이월 항목 (a) 종결 — 단, 그 초록은 부분적으로 눈먼 초록이었다.** 머지 이후 첫
   cron 에서 스텝 10·11 이 실제로 **실행되고 success** 했다(16일간의 침묵 해소). 그런데 그
   스텝 11 의 success 가 바로 2절의 구멍을 타고 나온 false green 이다(6절).

### 1. 추가된 의존성 3종 — 전부 정상 패키지

16회차 이후 `main` 에 **39개 커밋**이 랜딩했다(`gh api compare/7c1678a1...main` → `ahead_by: 39`).
의존성을 바꾼 것은 그중 **`47cb2e63`**(2026-09-26T04:02:50Z, `기능(terminals): Runtime Host 의
셸을 AWB 화면에서 직접 연다`) 하나다 — `apps/server/src/modules/terminals/`, `docs/terminals.md`
가 같이 들어왔다. 워크스페이스 매니페스트 3개 중 의존성이 바뀐 것은 둘이고, `apps/server` 는
테스트 등록 스크립트 줄만 바뀌었다(8회차가 말한 그 패턴 그대로).

> **방법 주의 — shallow 워크트리에서 `git rev-list --count` 를 믿지 말 것.** 이 워크트리에서
> `git rev-list --count 7c1678a1..origin/main` 은 **1** 을 돌려준다. 실제로는 39다. 이 값을
> 그대로 적었다가 "단일 squash 커밋" 이라는 틀린 서술을 거의 남길 뻔했고, 그 틀린 전제가
> 2절의 cron 판정까지 뒤집었다(아래). 커밋 범위는 서버측 `gh api .../compare/A...B` 로 볼 것 —
> blob 비교를 쓰라는 8회차 지침과 같은 이유(shallow graft)다.

| 패키지 | 범위 | 해소 | 블록 / 워크스페이스 | 판정 근거 |
| --- | --- | --- | --- | --- |
| `@lydell/node-pty` | `^1.2.0-beta.15` | 1.2.0-beta.15 | `optionalDependencies` / agent-manager | maintainer `lydell`, repo `github.com/lydell/node-pty`, MIT, deprecate 안 됨. 레지스트리 `latest` dist-tag 자체가 이 beta 다 |
| `@xterm/xterm` | `^6.0.0` | 6.0.0 | `dependencies` / client | xterm.js 공식 org, maintainer `tyriar`, **6.0.0 이 현재 stable `latest`** |
| `@xterm/addon-fit` | `^0.11.0` | 0.11.0 | `dependencies` / client | 위와 동일 org·maintainer, 0.11.0 이 stable `latest` |

`@lydell/node-pty` 는 플랫폼별 prebuilt 바이너리 6개(`darwin/linux/win32 × arm64/x64`)를 다시
optional 로 달고 있어 lockfile 노드가 9개 늘었다 — advisory 감사의 패키지 수 증가분(538→547,
버전 579→588)과 정확히 일치한다. **install script 는 없다** — `audit-install-scripts` 가 여전히
3개(전부 허용목록 내)를 보고하고, 발행 트리 양쪽 축도 `install script 0개`다. 네이티브 모듈이
추가됐는데도 `self-update` 의 `npm i -g --ignore-scripts` 결합이 깨지지 않았다는 뜻이다
(그 결합은 `published-deps-audit-guard` 가 강제한다).

### 2. 수정 — `optionalDependencies` 가 발행 축 감사 밖에 있었다

**무엇이 문제였나.** 이 저장소의 모든 의존성 게이트는 `package-lock.json` 을 본다. 예외가
하나 있고 그게 `audit-published-deps.mjs` 다 — agent-manager 는 호스트에 `npm i -g
awb-agent-manager` 로 깔리고 그 경로는 lockfile 을 읽지 않는다. 그 게이트의 입력이 이거였다:

```js
export function declaredRanges(manifest) {
  return { ...(manifest?.dependencies ?? {}) };   // ← optionalDependencies 누락
}
```

주석은 *"devDependencies 는 발행 tarball 의 소비자에게 설치되지 않으므로 제외한다"* 라고 포함
기준을 **"소비자에게 설치되는가"** 로 정확히 적어 뒀는데, 구현이 그 기준을 따르지 않았다.
`optionalDependencies` 는 "없어도 되는" 이 아니라 **"해석에 실패해도 설치를 중단하지 않는"**
이다 — 해석에 성공하면 소비자 호스트에 그대로 깔리고 실행된다(`--omit=optional` 을 준 소비자만
예외). `dependencies` 와 같은 위험을 갖는 코드다.

**실제 영향.** `a1855811` 이 랜딩한 시점부터 `@lydell/node-pty` 는 발행 축에서 이렇게 보였다:

| 검사 | 구멍 이전 | 구멍 상태 | 수정 후 |
| --- | --- | --- | --- |
| 범위 상한 검사(층 1, 매 push) | 4개 검사 | **4개** — 새 패키지 미포함 | **5개** |
| `next` 축 advisory 감사(cron) | 92 패키지 | **미포함** (92) | **99 패키지** |
| `live` 축 advisory 감사(cron) | — | 영향 없음 (npm 이 발행 tarball 의 optional 을 스스로 해석) | 100 패키지 |

증가분 **+7** 은 `@lydell/node-pty` 1개와 플랫폼별 prebuilt 바이너리 6개로 정확히 떨어진다
(루트 lockfile 이 늘어난 9개 중 `@xterm/*` 2개는 client 전용이라 발행 트리에 없다). 수정 전후
모두 실제로 돌려 얻은 수치다.

`live` 축은 원래 안전했다 — 합성 매니페스트가 `{ "awb-agent-manager": "latest" }` 라 npm 이
optional 까지 알아서 따라간다. 구멍은 **`next` 축**, 즉 "다음 publish 가 호스트에 넘길 트리" 를
보는 전방 축에만 있었다. 하필 그 축이 존재하는 이유가 lockfile 이 못 보는 것을 보는 것이다.

**이 구멍은 이미 한 번 false green 을 냈다.** 정기 감사 run `36232538912` 는
2026-09-26T09:21:43Z 에 sha `0d0712c5` 로 돌았고, 그 sha 의 발행 매니페스트에는
`optionalDependencies` 가 **이미 있었다**(터미널 기능이 04:02Z 에 랜딩했으므로 — 1절):

```
$ gh api ".../contents/apps/agent-manager/package.json?ref=0d0712c5"
  optionalDependencies: {'@lydell/node-pty': '^1.2.0-beta.15'}
```

그런데 그 run 의 스텝 11(`발행 트리 재감사`)은 **success** 다(6절). 즉 그 초록은
`@lydell/node-pty` 를 **한 번도 보지 않은 채** 나온 초록이다 — `next` 축이 92 패키지만 보고
판정했다. 게이트가 "있지만 아무것도 막지 않는 상태" 였고, 그게 이 가드 파일 헤더가 2026-08-22
에 적어 둔 바로 그 실패 양상이다(*"범위 판정 층이 느슨해지면 조용히 전부 통과한다"*).

같은 날 14:24:31Z 에 `awb-agent-manager@1.6.244` 가 **실제로 발행됐고**, 그 발행본의 매니페스트에도
`optionalDependencies` 가 들어 있다. 즉 구멍은 이론이 아니라 이미 라이브 발행 축에 적용된 상태였다.
다행히 실질 노출은 없다 — 3절의 lockfile 감사와 오늘 수정 후의 `next` 축 재감사 양쪽 모두 이
패키지를 포함해 **0건**이다. 취약 버전이 깔린 적은 없고, **감사가 그것을 모르고 있었다는 것**이
문제였다.

**어떻게 고쳤나.** 커버리지 결정을 코드에 명시하고, 분류되지 않은 블록이 조용히 지나가지
못하게 했다:

- `AUDITED_DEPENDENCY_BLOCKS` = `dependencies`, `optionalDependencies` — 층 1 과 `next` 축 양쪽의 입력.
- `UNAUDITED_DEPENDENCY_BLOCKS` = `devDependencies`(사유 명기). 여기까지 넓히면 tooling 의
  관습적으로 넓은 범위 때문에 게이트가 상시 red 가 되고, 그러면 누군가 게이트를 끈다.
- `unclassifiedDependencyBlocks()` + `main()` 의 fail-closed 검사 — 발행 매니페스트에 어느 쪽에도
  분류되지 않은 `*Dependencies` 블록이 생기면 **exit 1**. 실측:

```
$ node scripts/audit-published-deps.mjs --offline     # peerDependencies 를 임시로 넣고
exit=1
FAIL apps/agent-manager/package.json 에 분류되지 않은 의존성 블록이 있다: peerDependencies.
     소비자 호스트에 깔리는 블록이면 AUDITED_DEPENDENCY_BLOCKS 에, 아니면 사유와 함께
     UNAUDITED_DEPENDENCY_BLOCKS 에 추가하라 (scripts/audit-published-deps.mjs).
```

`peerDependencies` 를 미리 어느 쪽에도 넣지 않은 것은 의도다 — npm 7+ 는 peer 를 소비자에게
자동 설치하므로 "무시해도 되는 블록"이 아니지만, peer 범위는 관습적으로 넓어 상한 검사에 그대로
태우면 거짓 실패가 난다. 실제로 생기는 날 사람이 판단하게 남기고, 그때까지 **조용히 지나가지만
않게** 만들었다. 오늘의 실패 양상이 정확히 "새 블록이 조용히 커버리지 밖에 놓였다" 였다.

`next` 축 합성 매니페스트는 블록 구분을 **보존**한다(`declaredBlocks()`). optional 을 hard
dependency 로 올려 합성하면 소비자에겐 무해한 해석 실패가 감사 실패로 바뀌어 축이 어긋난다 —
플랫폼 전용 optional 바이너리 6개가 정확히 그 경우다.

### 3. `main` — 0건, overrides 8개 전부 하한 이상

루트 `package.json` blob 은 `3a357fd3` 으로 **그대로**고 lockfile 만 움직였다(1절). 즉 직접
선언이 아니라 워크스페이스 매니페스트 경유 추가 — npm workspaces 가 per-workspace 의존성을
루트 lockfile 의 `packages["apps/*"]` 노드에 담기 때문에 나타나는 정상 형태다.

- `audit-lockfile-advisories --audit-level=moderate` → **0건** (547 패키지 / 588 버전, 출처 npm)
- `--audit-level=low` → **0건** (동일 규모)

선언이 아니라 lockfile 이 **실제로 해소한** 버전으로 본다(11회차 방식):

| 패키지 | 해소된 버전 | 안전 하한 | 판정 |
| --- | --- | --- | --- |
| `multer` | 2.3.0 | 2.3.0 | OK |
| `hono` | 4.13.7 | 4.13.5 | OK |
| `@hono/node-server` | 2.1.1 | 2.0.10 | OK |
| `js-yaml` (cosmiconfig) | 4.3.2 | 4.3.2 | OK |
| `js-yaml` (@nestjs/swagger) | 5.4.1 | 5.2.3 | OK |
| `picomatch` (3개 스코프 override → hoist 1노드) | 4.0.7 | 4.0.4 | OK |

`packages[""].overrides` 가 lockfile 에 없는 것은 정상이며 실패 신호가 아니다.
`npm audit fix` 는 사용하지 않았고 root `overrides` 도 유지했다.

### 4. 배포된 트리 — `main` 자신, 별도 감사 없음

16회차에서 종결된 형상 그대로다. `audit-deploy-branch-deps` → **exit 0**,
`ok main — lockfile 이 현재 브랜치와 동일 (같은 감사 결과)`. 이 경로가 약화된 게이트가 아닌
이유는 같은 회차의 advisory 감사가 방금 그 트리를 판정했다는 것이다(3절).

### 5. 가드 124/124 — 119 에서 5 늘었다

`apps/server` 에서 직접 실행(워크트리 `node_modules` 가 stale symlink 라 `npm test -w server` 는
`nest build` 에서 죽는다 — 12회차와 동일, 저장소 회귀가 아니다):

| 가드 | 통과 | 비고 |
| --- | --- | --- |
| `lockfile-advisory-audit-guard` | 42 | |
| `supply-chain-integrity-guard` | 16 | 새 노드 9개의 integrity 포함 |
| `published-deps-audit-guard` | **21** | 16 → **+5** (2절) |
| `test-registration-completeness` | 20 | |
| `deploy-branch-audit-guard` | **12** | 16회차 8 → 12 (`main` 랜딩분) |
| `ci-branch-coverage-guard` | 7 | |
| `cron-coverage-guard` | 6 | |

16회차 115 → 오늘 124. 증가분은 `deploy-branch-audit-guard` +4(`main` 에서 온 것)와
`published-deps-audit-guard` +5(이번 회차)다. 새 **테스트 파일**은 추가하지 않았으므로
`apps/server/test/suites/*.txt` 매니페스트 변경은 없다 — 기존 파일에 단언만 늘렸다.

추가한 5개 단언: optional 블록이 상한 검사에 실제로 태워지는가 / dev 블록이 제외된 채 유지되는가
(거짓 양성 방지) / `declaredBlocks` 가 블록 구분을 보존하는가 / 미분류 블록을 잡는가 + 의존성이
아닌 키에 반응하지 않는가 / **실제 발행 매니페스트에 미분류 블록이 없는가**(저장소 현재 상태 단언,
새 블록이 추가되는 커밋에서 즉시 red).

### 6. 이월 (a) 종결 — cron 스텝 10·11 이 실제로 돌았다

16회차의 예측을 실측으로 확인했다. 머지 이후 첫 정기 실행(run `36232538912`,
2026-09-26T09:21:43Z)은 3연속 실패를 끊고 **success** 이고, `dependency audit` 잡의 스텝별
판정에서 schedule 전용 두 스텝이 `skipped` 가 아니라 **success** 다:

```
10  success  배포 브랜치 lockfile 재감사 (schedule 전용)
11  success  발행 트리 재감사 (schedule 전용)
```

`!cancelled()` 수정이 의도대로 동작한다는 뜻이고, 16일간 앞선 실패에 가려 침묵했던
발행 트리 게이트가 실제로 판정을 내리기 시작했다. **이 항목은 닫는다.**

단 **그 초록을 무결로 읽지 말 것**: 스텝 11 은 돌았지만 그 판정에는 2절의 구멍이 있었고,
`@lydell/node-pty` 를 보지 않은 채 success 를 냈다. 이월 항목 (a) 가 묻던 것은 "스텝이 실제로
실행되는가" 이고 그 답은 **예**다. 판정 내용의 정확성은 별개 문제였고, 그건 2절에서 닫았다.
이 회차의 교훈은 이 둘이 같이 와야 한다는 것이다 — **스텝이 돌았다는 사실이 그 스텝이 옳은
것을 봤다는 증거는 아니다.**

`main` push CI 최신 run(`36255283213`, `a1855811`)은 **전 잡 green** 이다 — 16회차에서 범위 밖
red 로 추적하던 `hermes-runtime-dispatch.test.mjs` 도 해소됐다. `dependency audit` 잡도 success.

### 7. 잠든 취약 브랜치 — 브랜치 수 12 → 8, 취약 4개는 그대로

원격 ref 가 12개에서 **8개**로 줄었다(4개 삭제). 전 ref 의 루트 lockfile blob 전수 확인
(shallow 워크트리라 fetch 없이 `gh api contents` 로 — `--jq .sha` 가 404 본문을 돌려주므로
40자 hex 인지로 판정한다, 12회차 교훈):

| ref | lockfile blob | 판정 |
| --- | --- | --- |
| `main` | `896fce76` | 기준, **0건** |
| `sec-audit-20260826`, `sec-audit-20260911`, `sec-audit-20260926` | `e464f1db` | **어제 main 의 lockfile** — 16회차가 0/0 으로 판정한 그 blob. 취약 아님 |
| `codex`, `sec-audit-20260824`, `ticket/2dc3c62f-mission-execution-workspace` | 각각 상이 | 각 13건, 잠들어 있음 |
| `fix/prod-dependency-audit-gate` | `37538a2e` | 7건, 잠들어 있음 + 운영자 판단 대기 |

취약한 4개는 16회차와 **동일한 4개**다. `main` 이 오늘 움직여서 `sec-audit-*` 3개가 "diverges"
로 보이지만 이건 드리프트가 아니라 그 브랜치들이 어제 tip 을 들고 있는 것이다 — 다음 회차가
이걸 새 위험으로 오인하지 말 것. 감사 범위 밖이고 PR 시 `ci.yml` 이 막는다.

### 8. 관찰 — prerelease 를 자동으로 받아들이는 범위 (운영자 판단)

`@lydell/node-pty: ^1.2.0-beta.15` 는 상한이 있어 게이트를 정당하게 통과한다(`<2.0.0`).
다만 semver 규칙상 이 범위는 **같은 `1.2.0` 튜플의 이후 prerelease 를 자동으로 받아들인다** —
업스트림이 `1.2.0-beta.16` 을 올리는 순간 `npm i -g awb-agent-manager` 는 그걸 집어온다.
발행 축은 lockfile 보호가 없는 경로라 검토 없이 호스트에 들어온다는 뜻이다.

이건 "상한 없음"(임의 메이저 유입)과는 다른 종류의, 더 좁은 위험이고, 업스트림이 stable 로
1.1.0 밖에 갖고 있지 않아(`latest` dist-tag 가 beta 다) 기능 작성자가 의식적으로 고른 값일
가능성이 높다. 정확히 고정(`1.2.0-beta.15`)하면 이 창이 닫히지만 prebuilt 바이너리 해석에
영향을 줄 수 있어 **의존성 감사가 단독으로 바꿀 판단이 아니다.** 사실만 남기고 기능 소유자·
운영자에게 넘긴다. 게이트를 이 사유로 red 로 만들지도 않았다 — 거짓 실패가 될 형태다.

### 이번 회차에 돌린 것

- 가드 7종 **124/124** (`apps/server` 직접 실행, 5절) — 변경 전 119 도 green 이었음을 먼저 확인
- `audit-lockfile-advisories` — moderate **0건**, low **0건** (547/588)
- `audit-install-scripts`, `audit-action-pins`, `audit-ci-branch-coverage`,
  `audit-cron-coverage`, `audit-deploy-branch-deps` → 전부 **exit 0**
- `audit-published-deps --offline` → 선언 범위 **5개** 전부 상한 있음 (수정 전 4개)
- `audit-published-deps` (전체, 네트워크) → **live 100 / next 99 패키지, 양쪽 0건 + install script 0개**
- tripwire fail-closed 실측 (`peerDependencies` 임시 주입 → exit 1, 매니페스트 원복 확인)
- 추가된 3종의 레지스트리 메타데이터 직접 조회 (maintainer·repo·license·deprecate·dist-tag)
- overrides 8개 항목의 **해소된** 버전 확인 (3절)
- 원격 **8개** ref 의 루트 lockfile blob 전수 (7절)
- `main` push CI 최신 run + **머지 이후 첫 cron run 의 스텝별 판정** (6절)
- **커밋 범위·시점 검증** — `gh api compare/7c1678a1...main`(39개), 터미널 커밋 `47cb2e63` 의
  시각, cron sha `0d0712c5` 의 발행 매니페스트, `awb-agent-manager@1.6.244` 발행 시각/매니페스트
  (1·2절). shallow `rev-list --count` 의 오답(1)을 서버측으로 교정한 것이 이 회차의 판정 하나를
  뒤집었다

`npm audit fix` 는 사용하지 않았고 root `overrides` 도 유지했다.
**코드 변경: `scripts/audit-published-deps.mjs` + 그 가드 1건**(2절).

### 이월

- **해소됨 — 16회차 이월 (a)**: 머지 이후 첫 cron 에서 스텝 10·11 실제 실행·success 확인(6절).
  다시 확인하지 말 것.
- **해소됨 — 범위 밖 red**: `hermes-runtime-dispatch.test.mjs` green. `main` 전 잡 green(6절).
- **신규 — 운영자/기능 소유자 판단**: `@lydell/node-pty` 의 `^1.2.0-beta.15` 가 이후 prerelease
  를 자동 수용한다(8절). 감사가 단독으로 바꾸지 않는다.
- **`fix/prod-dependency-audit-gate` 처리 (기존 운영자 판단)** — 취약(7건)하지만 비활성이고,
  은퇴한 `deploy.yml` 의 마지막 사본이다. **되살리거나 push 하지 말 것.**
- **잠든 취약 브랜치 3개** — `codex`, `sec-audit-20260824`, `ticket/2dc3c62f-mission-execution-workspace`
  각 13건. 감사 범위 밖이고 PR 시 `ci.yml` 이 막는다. 되살려 쓸 일이 생기면 `main` 을 먼저 머지.
- **운영자 인프라 항목 (11회차)** — cron liveness 는 저장소 안 가드로 닫을 수 없다. 외부
  heartbeat 모니터가 필요하다. **재검토하지 말 것**.
- **다음 회차 확인 항목** — (a) 루트 두 blob. 오늘 lockfile 이 `896fce76` 으로 움직였으니 이게
  새 기준이다. (b) 원격 브랜치 수(현재 **8**)와 ref 전체 lockfile blob. `sec-audit-*` 3개가
  어제 tip 을 들고 있는 것은 위험이 아니다(7절). (c) **PR #12 머지 여부** — 머지되면 2절의
  수정이 `main` 에 올라가고, 첫 cron 에서 `next` 축이 99 패키지로 올라간 것을 확인할 수 있다.
  (d) `production.private` 문자열은 **안전망**이다 — 드리프트로 오인하지 말 것(16회차 1절).

## 재검증 로그 — 2026-09-28 (`main` @ `e52d3234`)

18회차. **의존성은 조용했지만 게이트는 조용하지 않았다** — 발행 축이 감사받지 않은 ref 에서
publish 될 수 있는 경로를 발견해 막았다. 또한 17회차의 운영자 판단 항목이 브랜치 삭제로
종결됐다.

1. **의존성 드리프트 0.** 루트 두 blob 이 `origin/main` 과 **글자 그대로 동일**
   (`package.json` `3a357fd3`, `package-lock.json` `896fce76` — 17회차가 세운 새 기준값 그대로).
   `main` 이 46개 파일 규모로 움직였지만 `apps/*/package.json` 의 변경은 `apps/client` 의
   테스트 등록 script 한 줄뿐이었다. 루트 blob 규칙 **8회 연속 유지**(1절).
2. **발견·수정 — publish 가 임의 ref 에서 나갈 수 있었다.**
   `publish-agent-manager.yml` 의 `on.push.branches` 는 main 한정인데 `workflow_dispatch` 는
   **임의 ref** 로 실행 가능하고, `publish` 잡에는 ref 조건이 **전혀 없었다**. 즉 잠든
   브랜치에서 dispatch 하면 의존성 감사가 한 번도 판정하지 않은 트리가 npm 에 올라가고
   `npm i -g awb-agent-manager` 하는 모든 호스트가 그것을 받는다. job 레벨 `if:` 로 막고
   가드로 못박았다. **이번 회차의 코드 변경은 이것뿐이다**(2절).
3. **종결 — 17회차 운영자 판단 항목.** `fix/prod-dependency-audit-gate` 가 origin 에서
   **삭제**됐다. 이로써 취약(7건) ref 가 사라졌고, 은퇴한 `deploy.yml` 은 이제 **어느 ref 에도
   없다**. 원격 브랜치는 **8개 → 3개**(4절).
4. `main` 은 moderate/low **양쪽 0건** (547 패키지 / 588 버전 — 17회차와 동일 수치, lockfile
   무변과 일치). `main` CI 전 잡 green, cron 의 schedule 전용 스텝 2개도 success(3·5절).

### 1. 드리프트 없음 — 루트 blob 규칙 8회 연속

| 대상 | 값 | 판정 |
| --- | --- | --- |
| `package.json` (root) | `3a357fd3` | 17회차와 동일 |
| `package-lock.json` (root) | `896fce76` | 17회차와 동일 |

`main` tip 은 `a1855811` → `e52d3234` 로 움직였고 머지 diff 는 46 파일 / +2144 −445 였다
(workspace-schedules, session lock, terminal 관련). 그런데 루트 두 blob 이 모두 그대로이므로
**의존성은 하나도 드리프트하지 않았다** — npm workspaces 는 워크스페이스별 의존성 집합까지
루트 lockfile 의 `packages["apps/*"]` 노드에 적기 때문이다. 확인 사살로 `apps/*/package.json`
diff 를 직접 떠 보니 `apps/client` 의 `test` script 에 `session-connect-error-visible.test.mjs`
한 줄이 추가된 것이 전부였다(의존성 블록 무변). **큰 tip 점프는 드리프트 신호가 아니다.**

발행물 쪽도 확인: `awb-agent-manager` 는 `1.6.244` → **`1.6.246`** 으로 두 번 더 publish 됐다.
전부 main push 경로이고, 2절의 가드는 이 정상 경로를 건드리지 않는다(`push` 는 이미 main 한정).

### 2. 발견·수정 — `workflow_dispatch` 가 감사받지 않은 ref 를 publish 할 수 있었다

17회차의 교훈("초록 게이트가 곧 커버하는 게이트는 아니다 — 의존성이 들어올 때 각 게이트가
그것을 **볼 수 있는지** 물어라")을 이번엔 트리거 쪽에 적용했다. 물음: **발행물이 감사받지 않은
트리에서 나갈 수 있는 경로가 있는가?**

`publish-agent-manager.yml` 의 상태:

```yaml
on:
  push:
    branches: [main]      # ← main 한정
  workflow_dispatch:      # ← ref 제약 없음

jobs:
  publish:
    runs-on: ubuntu-latest
    steps:                # ← job 레벨 if 가 없었다
```

`workflow_dispatch` 는 실행 시 임의 ref 를 고를 수 있다. `publish` 잡에 ref 조건이 없었으므로
`gh workflow run publish-agent-manager.yml --ref sec-audit-20260824` 같은 실행이 **그 ref 의
트리를 npm 에 publish** 한다. 버전은 레지스트리 latest 기준으로 계산되므로 정상적인 새 버전이
나가고, `compute-publish-version.mjs` 는 ref 를 보지 않는다.

**왜 이 축이 특히 위험한가.** 발행물은 lockfile 이 아니라 **선언 범위(`^`)를 설치 시점에
재해석**한다 — `audit-published-deps.mjs` 의 `next` 축이 따로 존재하는 이유가 바로 이것이다.
그래서 "lockfile 이 초록"은 이 경로에 아무 보장을 주지 않는다. 그리고 그 `next` 축 게이트는
`ci.yml` 에서 도는데, `publish-agent-manager.yml` 은 **별개 워크플로**라 그 게이트를 통과할
의무가 없다. 폭발 반경은 이 저장소에서 가장 크다(`npm i -g` 하는 모든 운영자 호스트).

기존 `supply-chain-integrity-guard` 는 `npm publish --provenance` 와 `id-token: write` 는
못박고 있었지만 **publish 대상 ref 는 못박지 않았다.** provenance 는 사후 귀속(attribution)을
가능하게 할 뿐, 잠든 브랜치에서의 publish 를 **막지는** 않는다.

조치 — job 레벨 `if:` 하나:

```yaml
    if: github.ref == format('refs/heads/{0}', github.event.repository.default_branch)
```

설계 근거 두 가지:

- **job 레벨**이어야 한다. step 별 `if:` 는 checkout·setup-node 를 이미 실행시킨 뒤라
  잡 자체를 막지 못한다.
- 리터럴 `'refs/heads/main'` 대신 `default_branch` 를 읽는다. AGENTS.md 가 경계하는 "숫자·이름을
  베껴 적어 stale 해지는" 형태를 피하고 **진실의 출처를 가리키기** 위함이다. 기본 브랜치가
  개명되면 이 조건은 자동으로 따라가고, 만약 `default_branch` 가 비면 조건은
  `refs/heads/` 가 되어 **어떤 ref 와도 일치하지 않는다 — fail-closed**(publish 가 막히는
  방향으로 실패한다). 이 저장소 감사 게이트들의 fail-closed 원칙과 같은 방향이다.

가드는 `supply-chain-integrity-guard.test.mjs` 에 1건 추가(16 → 17). **뮤테이션으로 실측**해
게이트가 tautology 가 아님을 확인했다:

| 변형 | 결과 |
| --- | --- |
| `if:` 줄 제거 | exit 1 — "has no job-level `if:` guard" |
| `if: github.actor != 'nobody'` (ref 무관 조건) | exit 1 — "must constrain `github.ref`" |
| `if: github.ref == 'refs/heads/sec-audit-20260824'` (엉뚱한 브랜치) | exit 1 — "must pin the ref to the default branch" |

세 경우 모두 실패시킨 뒤 원복해 17/17 green 을 재확인했다. 가드는 `workflow_dispatch` 선언
존재도 함께 단언한다 — 나중에 그것이 사라져 이 가드의 전제가 무효가 되면 **스스로 stale 임을
알리도록** 했다.

### 3. 취약점 감사 — moderate/low 양쪽 0건

| 임계 | 결과 | 규모 |
| --- | --- | --- |
| `moderate` | **0건** | 547 패키지 / 588 버전 |
| `low` | **0건** | 547 패키지 / 588 버전 |

17회차와 **동일 수치**다. lockfile blob 이 안 움직였으므로 일치하는 것이 정상이고, 값이 달라졌다면
그것 자체가 조사 대상이었다.

**overrides 8개 전부 해소된 버전으로 확인**(선언이 아니라 실제 해소값 기준):

| override | 선언 | 해소 |
| --- | --- | --- |
| `multer` | `^2.3.0` | 2.3.0 |
| `hono` | `^4.13.5` | 4.13.7 |
| `@hono/node-server` | `^2.0.10` | 2.1.1 |
| `@nestjs/swagger` → `js-yaml` | `^5.2.3` | 5.4.1 (hoisted) |
| `cosmiconfig` → `js-yaml` | `^4.3.2` | 4.3.2 (nested) |
| `@angular-devkit/core`·`fdir`·`vite` → `picomatch` | `^4.0.4` | 4.0.7 (단일 hoisted) |

`packages[""].overrides` 는 이 lockfile 에 **여전히 없다** — 정상이다(해소 버전으로 판정할 것).
`npm audit fix` 는 쓰지 않았고 root `overrides` 도 유지했다.

### 4. 원격 브랜치 8 → 3, 그리고 운영자 판단 항목의 종결

브랜치 수가 트리거이고 blob 전수가 확인이다. **8개 → 3개.**

| ref | 루트 lockfile blob | 판정 |
| --- | --- | --- |
| `main` | `896fce76` | 기준 |
| `sec-audit-20260926` (이 브랜치, PR #12) | `896fce76` | main 과 동일 |
| `sec-audit-20260824` | `29d0a360` | 상이 — 잠들어 있음, 범위 밖 |

사라진 5개 중 셋은 17회차가 취약으로 기록한 ref 다 — `fix/prod-dependency-audit-gate`(7건),
`codex`·`ticket/2dc3c62f-mission-execution-workspace`(각 13건). 이제 **취약한 divergent ref 는
`sec-audit-20260824` 하나**만 남았고, `ci.yml` 의 `pull_request:` 는 브랜치 필터가 없어 이 ref
에서 PR 이 열리면 dependency-audit 이 무조건 걸린다(확인함). 되살려 쓸 일이 생기면 `main` 을
먼저 머지할 것.

**17회차 운영자 판단 항목 종결.** `fix/prod-dependency-audit-gate` 는 은퇴한 `deploy.yml` 의
마지막 사본이었고, 그 브랜치가 삭제되면서 `deploy.yml` 은 남은 3개 ref 전부에서 **부재**다
(직접 확인). 한편 `gh workflow list --all` 은 아직 `Deploy AI Workflow Board`(`261543002`) 를
**active** 로 보여준다 — 이는 파일 없는 **고아 등록**이다. GitHub 은 대상 ref 에 워크플로
파일이 있어야 dispatch 하므로 이 등록은 **무해·무동작**이다. 지난 회차들의 지시대로
`workflow_dispatch` 로 시험하지 않았다(성공하면 그것이 곧 NAS 배포다). 이 스레드는 닫는다.

### 5. `main` 건강 — 전 잡 green, cron 의 schedule 전용 스텝도 green

범위 밖 red 는 단언하지 말고 확인한다는 원칙대로, 같은 run 에서 `dependency audit` 잡이
success 인지를 봤다. 최신 push run `36315075601`(`e52d3234`, 내가 머지한 바로 그 tip):

```
success  dependency audit          success  apps/server full test suite (sqlite)
success  qa-flows on Postgres      success  client unit + interaction tests
success  agent-manager tests (ubuntu / windows)
success  Ontology Graph browser smoke      success  chat-rooms join cast guard
skipped  agent-manager windows flake repro (조건부)
```

**전 잡 success** — 16회차의 `hermes-runtime-dispatch` red 는 17회차에 이미 해소됐고 이번에도
green 이다. `dependency audit` 잡의 스텝별 판정도 전부 success 이며, skip 된 2개는
`배포 브랜치 lockfile 재감사`·`발행 트리 재감사`로 **schedule 전용**(push run 이므로 정상 skip)
이다. 그 두 스텝이 실제로 도는지는 최신 cron run `36311178163`(2026-09-27T10:00Z)에서 확인 —
**둘 다 success**. `!cancelled()` 수정이 계속 유지되고 있다(어떤 스텝도 선행 실패로 조용히
건너뛰이지 않았다).

### 6. 발행 축 — 커버리지 산술까지 재확인

| 축 | 패키지 | advisory | install script |
| --- | --- | --- | --- |
| `live` (레지스트리 latest) | 100 | **0건** | 0개 |
| `next` (선언 범위) | 99 | **0건** | 0개 |

선언 범위 **5개 전부 상한 있음**. 17회차 수정의 효과를 산술로 교차 확인했다 — 매니페스트의
런타임 항목은 `dependencies` 4개 + `optionalDependencies` 1개 = **5개**이고 게이트가 보고한
수와 정확히 일치한다(17회차 이전에는 4개를 보고해 `@lydell/node-pty` 가 빠져 있었다).
`AUDITED_DEPENDENCY_BLOCKS` + `unclassifiedDependencyBlocks()` tripwire 도 그대로 있다.

**단, 이 초록은 이 브랜치의 스크립트로 얻은 것이다.** `origin/main` 의
`scripts/audit-published-deps.mjs` 는 blob `3c60b3b9` 로 **아직 그 수정을 갖고 있지 않다**
(이 브랜치는 `dd2ccb03`, `AUDITED_DEPENDENCY_BLOCKS` 검색 결과 0건). 즉 **PR #12 가 머지되기
전까지 `main` 의 cron 은 `optionalDependencies` 에 대해 계속 눈먼 상태**다. 17회차에 이미
원인·수정이 확정된 사안이므로 다시 파생시키지 않았다("불변 PR 안의 코드로 CI 동작을 예측하지
말 것"의 대칭 — 고친 red 는 머지될 때까지 main 에 남는다). 실제 위험은 이번 회차에 수동으로
0건임을 확인했으니 없고, **막힌 것은 자동 게이트의 시야뿐**이다. 조치는 하나: PR #12 머지.

### 7. 이월 항목 추적

- `@lydell/node-pty` 의 `^1.2.0-beta.15` 가 이후 prerelease 를 자동 수용하는 창(17회차 8절):
  **아직 발화하지 않았다.** 레지스트리 최신 prerelease 는 여전히 `1.2.0-beta.15` 이고
  `latest`/`beta` dist-tag 둘 다 그 값이다(`beta.16` 없음). lockfile 도 7개 플랫폼 패키지
  전부 `1.2.0-beta.15`. 감사가 단독으로 바꿀 판단이 아니므로 사실만 갱신해 넘긴다.

### 이번 회차에 돌린 것

- 가드 7종 **125/125** (`apps/server` 직접 실행) — 변경 전 **124** 도 green 임을 먼저 확인
- `audit-lockfile-advisories` — moderate **0건**, low **0건** (547/588)
- `audit-install-scripts`, `audit-action-pins`, `audit-ci-branch-coverage`,
  `audit-cron-coverage`, `audit-deploy-branch-deps` → 전부 **exit 0**
- `audit-published-deps` (전체, 네트워크) → **live 100 / next 99, 양쪽 0건 + install script 0개**,
  선언 범위 5개 전부 상한 있음 + 매니페스트 런타임 항목 수와 **산술 교차 확인**(6절)
- overrides **8개**의 해소된 버전 확인, 중첩 override 대상(`js-yaml`·`picomatch`)까지 실측(3절)
- 루트 두 blob + `apps/*/package.json` diff 직접 확인 → 드리프트 0(1절)
- 원격 **3개** ref 의 루트 lockfile blob 전수(40자 hex 검사로 404 본문 오판 회피)(4절)
- `main` push CI 최신 run **잡·스텝 단위** 판정 + 최신 cron run 의 schedule 전용 스텝 2개(5절)
- `deploy.yml` 의 전 ref 부재 + 고아 워크플로 등록 확인(4절)
- `@lydell/node-pty` 레지스트리 버전·dist-tag 재조회(7절)
- 신규 가드의 **뮤테이션 3종 실측**(2절)

`npm audit fix` 는 사용하지 않았고 root `overrides` 도 유지했다.
**코드 변경: `publish-agent-manager.yml` 의 job 레벨 `if:` + 그 가드 1건**(2절).

### 이월

- **해소됨 — `fix/prod-dependency-audit-gate` 운영자 판단**: 브랜치가 삭제됐다. `deploy.yml` 은
  어느 ref 에도 없고, 남은 `Deploy AI Workflow Board` 등록은 파일 없는 고아라 무동작이다.
  **이 스레드는 닫혔다 — 다시 열지 말 것**(4절).
- **조치 대기 — PR #12 머지**: 머지되어야 17회차의 `optionalDependencies` 수정과 이번 회차의
  publish ref 가드가 `main` 에 올라간다. 그때까지 `main` cron 은 `optionalDependencies` 에
  눈먼 상태다(6절). 머지 후 첫 cron 에서 `next` 축이 **99 패키지**로 올라간 것을 확인하면 종결.
- **운영자/기능 소유자 판단**: `@lydell/node-pty` 의 `^1.2.0-beta.15` prerelease 자동 수용(7절).
  아직 발화 안 함. 감사가 단독으로 바꾸지 않는다.
- **잠든 취약 브랜치 1개** — `sec-audit-20260824` (blob `29d0a360`). 감사 범위 밖이고 PR 시
  `ci.yml` 이 막는다. 되살려 쓸 일이 생기면 `main` 을 먼저 머지.
- **운영자 인프라 항목 (11회차)** — cron liveness 는 저장소 안 가드로 닫을 수 없다. 외부
  heartbeat 모니터가 필요하다. **재검토하지 말 것**.
- **다음 회차 확인 항목** — (a) 루트 두 blob(현재 `3a357fd3` / `896fce76`). (b) 원격 브랜치
  수(현재 **3**)와 ref 전체 lockfile blob. (c) **PR #12 머지 여부** 및 머지 후 첫 cron 의
  `next` 축 패키지 수. (d) `production.private` 문자열은 **안전망**이다 — 드리프트로 오인하지
  말 것(16회차 1절).

## 2026-11-26 — 정기 CI의 Hono 취약점 6건 해소

`main`의 [2026-11-25 정기 실행](https://github.com/parnmanas/ai-workflow-board/actions/runs/45633619008)은
`dependency audit`의 전체 lockfile 검사에서 실패했다. 같은 커밋 `6ed3f89d`의 push CI는 통과했지만,
push 검사는 기존 버전의 advisory를 경고로 남기므로 전체 의존성이 안전하다는 증거가 아니었다.
다른 테스트 잡의 `Skipped`는 정기 실행에서 감사만 돌리는 `schedule` 조건에 따른 정상 동작이다.

| 패키지 | lockfile 이전 → 이후 | root override 최소 버전 | 해소한 advisory |
| --- | --- | --- | --- |
| `@hono/node-server` | 2.1.5 → 2.1.11 | `^2.1.11` | [GHSA-qv5m-9pm6-hqp3](https://github.com/advisories/GHSA-qv5m-9pm6-hqp3), [GHSA-jpvv-r467-5p4w](https://github.com/advisories/GHSA-jpvv-r467-5p4w) |
| `hono` | 4.13.13 → 4.13.22 | `^4.13.22` | [GHSA-4m76-xfj5-7975](https://github.com/advisories/GHSA-4m76-xfj5-7975), [GHSA-h7mg-cq63-vhpq](https://github.com/advisories/GHSA-h7mg-cq63-vhpq), [GHSA-46wx-v44x-9hh2](https://github.com/advisories/GHSA-46wx-v44x-9hh2), [GHSA-4h7h-rv7c-7m2v](https://github.com/advisories/GHSA-4h7h-rv7c-7m2v) |

두 패키지는 `@modelcontextprotocol/sdk`의 전이 의존성이다. 레지스트리에서 재해결한 두 항목의 버전·tarball·integrity를
lockfile에 반영하고, 나머지 항목은 유지했다. `npm audit fix`는 사용하지 않았다. 감사 기준·예외·CI 조건도 바꾸지 않았다.

확인한 결과:

- `npm ci --no-audit --no-fund` — lockfile로 새 설치 성공. 설치된 Hono 두 버전도 위와 일치.
- `node scripts/audit-lockfile-advisories.mjs` — **moderate 이상 6건 → 0건**.
  기준 비교 없이 전체를 판정했으며, 검사 대상은 변경 전후 **756개 패키지 / 804개 버전**으로 동일하다.
- install-script·액션 SHA·배포 브랜치·정기 감사 커버리지 가드 통과.
- `node scripts/audit-published-deps.mjs` — **live/next 양쪽 moderate 이상 0건**, install script 0개.
- 루트 `npm run build`, 감사 가드 회귀 **125개**, 서버·Host의 MCP 통신 및 인증 테스트 **23개** 통과.

정기 실패를 고쳤는지 확인할 때는 push CI의 성공 여부와 함께 **기준 없는 전체 감사** 결과를 확인한다.
실패한 이전 실행을 재실행하면 이전 SHA의 취약한 lockfile을 다시 검사하므로, 수정된 SHA로 검증해야 한다.

## 2026-12-18 — 정기 CI의 Vite 원격 코드 실행(critical)·semver ReDoS 해소

`main`의 [2026-12-17 정기 실행 #1785](https://github.com/parnmanas/ai-workflow-board/actions/runs/50036948512)는
`dependency audit`의 전체 lockfile 검사에서 2건으로 실패했다. 같은 커밋 `156b1f0d`의 push CI는 통과했는데,
두 advisory가 push보다 늦게(12-15, 12-16) 공개됐기 때문이다. push 검사는 기존 버전에 새로 공개된 advisory를 경고로만 남긴다.

| 패키지 | lockfile 이전 → 이후 | 선언 범위 | 해소한 advisory |
| --- | --- | --- | --- |
| `vite` | 8.2.4 → 8.2.6 | `apps/client` devDependency `^8.2.4` → `^8.2.6` | [GHSA-p4f5-76q4-ffq7](https://github.com/advisories/GHSA-p4f5-76q4-ffq7) (critical) |
| `rolldown`, `@rolldown/binding-*` | 1.2.8 → 1.2.19 | vite 8.2.6이 요구하는 `~1.2.18` | 위 advisory의 실제 수정 위치 |
| `semver` | 7.8.5 → 7.8.6 | `fork-ts-checker-webpack-plugin`의 `^7.3.5` (변경 없음) | [GHSA-rfgr-cjwv-66j6](https://github.com/advisories/GHSA-rfgr-cjwv-66j6) (moderate) |

- advisory는 8.2 계열의 첫 패치를 8.2.5로 적지만 레지스트리에는 8.2.5가 없다. 8.2.4 다음 버전은 8.2.6(2026-11-09)이다.
  8.3·8.4로 올리지 않고 같은 minor의 패치만 택했다.
- Vite 8의 취약 코드는 Rolldown 바이너리 안에 있다. advisory는 "8.2.5는 Rolldown 1.2.17의 수정에 의존한다"고 적는다.
  레지스트리에 1.2.17이 없고, vite 8.2.6의 `~1.2.18`은 1.2.19로 해석됐다. rolldown 1.2.19가 새로 선언한
  `@rolldown/binding-wasm32-wasi`와 그 의존성 5개(`@emnapi/core`·`runtime`·`wasi-threads`, `@napi-rs/wasm-runtime`,
  `@tybys/wasm-util`)가 lockfile에 들어왔다. 모두 dev·optional이다. 바인딩은 `cpu: wasm32`라서 x64·arm64 설치에는
  포함되지 않고, install script도 없다.
- semver에는 `npm update semver`를 쓰지 않았다. 이 명령이 루트 overrides의
  `fork-ts-checker-webpack-plugin` → `tools/minimatch-compat` 연결을 풀어 버렸기 때문이다.
  대신 `node_modules/semver` 항목의 version·resolved·integrity만 레지스트리 값으로 바꿨다.
  이후 `npm install --package-lock-only`를 실행해도 lockfile이 한 바이트도 바뀌지 않는 것을 확인했다.
  `npm audit fix`는 쓰지 않았고 감사 기준·예외·CI 조건도 바꾸지 않았다.

### 노출 판정 — Rolf와 운영

이 advisory는 dev 서버가 `--host`나 `server.host`로 네트워크에 열린 경우에만 해당한다. 다음은 2026-12-18 설정·프로세스 수준에서만 확인한 결과다.
공격 재현이나 외부 스캔은 하지 않았다.

- **저장소 설정**: `apps/client/vite.config.ts`에는 초기 커밋부터 `server.host: '0.0.0.0'`이 있었다.
  그래서 `npm run dev`만 실행해도 LAN과 tailnet 전체에 열렸다. 취약 조건 그대로였다.
  `vite preview`도 이 값을 물려받는다.
- **Rolf 프로세스**: 실행 중인 vite 프로세스는 0개였다. 7700(기본 dev 포트)에도 리스너가 없었다.
- **운영**: awb-server(`/mnt/data/awb-deploy`)는 빌드된 `apps/client/dist`를 NestJS로 서빙하고 Vite를 실행하지 않는다.
  `/`의 index.html은 `/assets/index-*.js`를 참조하고 `/@vite/client`는 없다.
  Cloudflare Tunnel ingress는 원격 관리되며, 로컬 cloudflared의 `/config`로 읽었다.
  대상은 `localhost:7701`(awb-server)과 nginx 포트들뿐이고 Vite 포트는 없다.
- **결론**: 확인 시점에 노출된 Vite dev 서버는 없었다. 다만 기본값 자체가 노출이었으므로 `server.host`를 지웠다.
  이제 Vite 기본값대로 localhost에서만 연다. 다른 기기에서 열 때는 그 실행에 한해 `npm run dev -w client -- --host <주소>`를 쓴다.
  Playwright 설정과 ontology 스모크는 이미 `127.0.0.1`을 명시하므로 영향이 없다.
- **미검증**: 과거에 dev 서버가 열린 채 떠 있던 적이 있는지는 남은 기록이 없어 확인하지 못했다.
  다른 Host(Ralf·Ragnar·개발 PC)에서 띄운 AWB dev 서버와 다른 저장소의 Vite도 보지 않았다.

### 확인한 결과

- `node scripts/audit-lockfile-advisories.mjs --audit-level=moderate` — 기준 없는 전체 감사에서 **moderate 이상 2건 → 0건**.
  검사 대상은 759 → 765개 패키지, 800 → 806개 버전이다. 위 wasm 바인딩 체인 6개가 늘었다.
- install-script·액션 SHA·배포 브랜치·정기 감사 커버리지 가드와 `audit-published-deps.mjs --offline`이 통과했다.
  감사 가드 회귀 테스트 **121개**도 통과했다.
- `npm install` — 6개 패키지만 바뀌었고 lockfile은 그대로였다. 설치본은 vite 8.2.6, rolldown 1.2.19, semver 7.8.6이다.
- 클라이언트 빌드(`tsc && vite build`, vite v8.2.6)와 서버 빌드가 통과했다.
- 기본 설정으로 띄운 dev 서버는 `127.0.0.1`에만 바인딩됐다. Vite도 `Network: use --host to expose`라고 표시했다.
- vite 8.2.6 dev 서버로 도는 브라우저 스모크가 통과했다. CI와 같은 `test:e2e:responsive`는 **198개 통과**했고,
  환경변수로만 켜는 2개는 건너뛰었다. `test:e2e:ontology`는 1개 통과했다.
  클라이언트 단위 테스트는 **1523개 + 72개** 통과했다. 테스트 DB는 SQLite 임시 파일만 썼다.

## 2026-12-22 — parse5 두 경로의 서비스 거부 취약점 해소

[정기 CI #1799](https://github.com/parnmanas/ai-workflow-board/actions/runs/51047807133)는
`6215e217`의 lockfile에서 [GHSA-wp8c-jm64-5g84 / CVE-2026-133245](https://github.com/advisories/GHSA-wp8c-jm64-5g84)를
발견했다. 취약 범위는 `>=7.0.0 <8.1.1`이다. 이 실행에서는 의존성 감사만 실행됐다.

| 경로 | 이전 parse5 | 변경 |
| --- | --- | --- |
| 테스트용 `jsdom@29.1.1` | 8.0.1 | 기존 `^8.0.1` 범위에서 8.1.1로 갱신 |
| `rehype-katex → hast-util-from-html-isomorphic → hast-util-from-html` | 7.3.0 | [hast-util-from-html 2.1.0](https://github.com/syntax-tree/hast-util-from-html/releases/tag/2.1.0)의 `^8.0.0` 범위로 전환해 같은 8.1.1 사용 |

`npm update hast-util-from-html parse5 --package-lock-only --ignore-scripts --no-audit`로
lockfile을 갱신했다. parse5가 요구하는 `entities`는 9.0.0으로 올라갔고 중첩된 두 패키지는 제거됐다.
기존 루트 overrides, 설치 스크립트 허용목록, 감사 기준과 예외는 그대로 유지했다.

- `npm ci` 후 `npm ls parse5 --all`과 설치 디렉터리에서 8.1.1 한 사본을 확인했다.
  `--omit=dev`로 조회해도 KaTeX 경로에 같은 버전이 남는다.
- `node scripts/audit-lockfile-advisories.mjs --audit-level=moderate`로 전체를 검사해
  moderate 이상 1건에서 0건으로 감소했다. `npm audit`에는 변경 전부터 있던
  [KaTeX의 low 권고](https://github.com/advisories/GHSA-238p-pmpm-9mq7)가 `katex`와 `rehype-katex`에 표시된다.
- Node에서 실행하는 `markdown-rendering.test.mjs`는 실제 수식 변환과 jsdom 파싱을 모두 거친다.
  브라우저에서는 `hast-util-from-html-isomorphic`이 DOM API를 사용하고, Vite 빌드의 JS 청크에는 parse5가 포함되지 않는다.
  따라서 운영 반영은 브라우저 파일명만으로 판단할 수 없다. 배포한 커밋과 설치 트리, 빌드 및 서버 재시작 결과를 함께 확인한다.
- Chromium에서 세션·채팅·티켓·산출물의 Markdown 렌더링과 스트리밍 회귀를 확인했다.
  `session-history-paging.e2e.mjs`에는 세션 화면으로 들어가 모의 실시간 응답의 굵은 글씨와
  인라인·블록 수식, 지수와 분수의 MathML을 확인하는 테스트를 추가했다.

## 2026-12-23 — KaTeX의 trust 설정 관련 Low 권고 해소

[GHSA-238p-pmpm-9mq7 / CVE-2026-103923](https://github.com/advisories/GHSA-238p-pmpm-9mq7)의
수정 하한은 0.18.2다. 이전 lockfile은 스타일을 가져오는 클라이언트와 수식 변환을 맡는
`rehype-katex`에 각각 KaTeX 0.16.47을 설치했다. 두 경로를 0.19.1 한 사본으로 통합했다.

- `rehype-katex@7.0.1`은 여전히 `katex@^0.16.0`을 요구한다. 클라이언트의 직접 의존성을
  `^0.19.1`로 올리고 루트에서 `rehype-katex`의 하위 `katex`에만 같은 범위를 지정했다.
  플러그인이 수정판을 허용하면 이 override를 제거하고 두 경로의 실제 버전을 다시 확인한다.
  KaTeX CLI의 `commander@15.1.0`은 프로젝트의 Node.js 22.12 이상 요구사항과 맞는다.
- npm 11.11.0의 `npm ls katex --all`은 원래 범위와 달라 `invalid`를 표시한다.
  Node 22의 npm 10.9.4에서는 같은 트리가 `overridden`과 `deduped`로 표시된다.
  양쪽 모두 깨끗한 설치에서 0.19.1만 확인했다. `markdown-rendering.test.mjs`에서
  클라이언트와 플러그인 위치를 기준으로 실제로 해석되는 버전도 비교한다.
- 모든 클라이언트 의존성이 루트에 설치돼 별도 `apps/client/node_modules`가 생기지 않는다.
  Docker 빌드에서는 `deps` 단계의 `apps/client/`를 복사해 이 경우와 하위 설치가 있는 경우를 모두 지원한다.
- [0.18의 내부 CSS 클래스 변경](https://github.com/KaTeX/KaTeX/releases/tag/v0.18.0)에 맞춰
  세션 화면에서 `.katex-base`의 계산된 스타일, 실제 글꼴 로드, 인라인 지수와 블록 분수,
  잘못된 수식의 원문과 후속 문장을 1280px와 390px에서 검증한다. 기존 `trust: false` 등 렌더링 제한은 유지했다.
- `npm audit --audit-level=low`의 Low 항목은 2개에서 0개로, 전체 lockfile의
  `node scripts/audit-lockfile-advisories.mjs --audit-level=low` 결과는 1건에서 0건으로 줄었다.
  CI의 moderate 기준과 예외, 기존 overrides, parse5 8.1.1은 그대로 유지했다.

## 2026-12-30 — minimatch의 패턴 컴파일과 Hono의 Lambda 어댑터

- [정기 감사](https://github.com/parnmanas/ai-workflow-board/actions/runs/52745219533)에서
  [GHSA-p9q2-3w37-w9wr](https://github.com/advisories/GHSA-p9q2-3w37-w9wr)가 검출됐다.
  11.x의 첫 수정판은 11.0.25다. 루트 override와 로컬 어댑터의 요구 버전을 함께 올려
  `glob`과 `tools/minimatch-compat`에 설치되던 11.0.10 두 사본을 11.0.31로 교체했다.
  서버와 MCP가 시작할 때 TypeORM은 코드에 고정된 `*.{js,ts}`로 이관 파일을 찾는다.
- npm 10.9.4의 `npm ls minimatch --all`은 변경 전후 모두 로컬 어댑터 링크를
  `invalid`로 표시한다. `glob-dependency-compat.test.mjs`에서 두 소비자가 실제로 불러오는
  버전, webpack 이슈 필터 호출과 TypeORM의 이관 파일 검색을 검증한다.
- Low까지 확인해 [GHSA-fchq-xxfc-3c5m](https://github.com/advisories/GHSA-fchq-xxfc-3c5m)의
  Hono 4.13.22도 기존 MCP SDK 의존성 범위와 override 안에서 4.13.28로 갱신했다.
  깨끗한 설치에서 `npm audit --audit-level=low`와 기준 커밋 없이 실행한
  `node scripts/audit-lockfile-advisories.mjs --audit-level=low` 모두 0건이었다.

## 2026-12-31 — js-yaml, ws, glob 정기 감사

[정기 감사](https://github.com/parnmanas/ai-workflow-board/actions/runs/52964637144/job/163985622579)에서
High 3건과 Moderate 3건을 확인했다. Low까지 조회하면 glob 권고가 한 건 더 있었다.

- [js-yaml](https://github.com/advisories/GHSA-2xrw-5p2q-h55j)은 감사 출력에 설치된 두 버전이
  함께 표시됐다. 영향받는 4.x는 Nest 빌드에서 webpack 플러그인의 설정을 읽는
  `cosmiconfig` 아래의 4.3.2다. 이 경로를 4.3.3으로 올렸다. Swagger가 OpenAPI 문서를
  내보내는 데 쓰는 5.4.1은 권고 범위 밖이므로 기존 override와 버전을 유지했다.
- 서버의 전화 음성 스트림과 실시간 음성 합성은 `ws`를 사용한다.
  [압축 해제](https://github.com/advisories/GHSA-8862-65x6-997w)와
  [프레임 처리](https://github.com/advisories/GHSA-25qv-j4h4-x525) 두 권고의 8.x 수정판인
  8.23.4로 올렸다.
- `glob` 14.0.8과 14.0.9는 각각 [첫 번째](https://github.com/advisories/GHSA-hp5p-9wvv-f553),
  [두 번째](https://github.com/advisories/GHSA-c2rc-mfgr-7g6v) 경로 제외 문제를 고쳤다.
  [하위 경로 제외](https://github.com/advisories/GHSA-ph72-6qx5-m2gq)는 15.0.5,
  [경로 접두사 처리](https://github.com/advisories/GHSA-w4g8-mp59-hhc3)는 15.0.14부터 수정됐다.
  TypeORM, Nest CLI, 매니저의 개발용 rimraf가 15.0.20을 쓰도록 루트 override를 올렸다.
  `minimatch` 11.0.31과 webpack용 로컬 어댑터는 유지했다.
- `npm ci` 뒤 기준 커밋 없이 실행한 전체 lockfile 감사는 786개 패키지, 828개 버전에서
  Low 이상 0건이었다. `npm audit --audit-level=low`도 0건이었다.
