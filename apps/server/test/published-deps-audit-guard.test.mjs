// Regression guard — 2026-08-22 의존성 감사.
//
// scripts/audit-published-deps.mjs 는 "호스트에 실제로 깔리는 트리" 를 감사한다.
// 그 감사에서 닫은 구멍이 원인: 이 저장소의 모든 의존성 게이트는 package-lock.json
// 을 보는데, agent-manager 는 라이브 호스트에 `npm i -g awb-agent-manager` 로 깔리고
// 그 경로는 우리 lockfile 을 읽지 않는다 — npm 이 그 시점 레지스트리에서 `^` 범위를
// 새로 해석한다. 2026-08-22 실측에서 그 차이가 10개 패키지였다(`type-is` 는 lockfile
// 1.6.18 / 실제 해석 2.1.0 으로 메이저까지 갈렸다). 즉 lockfile 이 가리키지 않는
// 버전에 advisory 가 붙으면 **CI 는 계속 초록인데 호스트는 취약하다.**
//
// 이 파일이 지키는 것은 **가드 스크립트 자신의 판정 로직**이다 — cron-coverage-guard /
// ci-branch-coverage-guard 와 같은 이유다. 실패 모드가 비대칭이기 때문이다:
//   - 네트워크 층(resolveAndAudit)이 깨지면 → throw 하고 fail-closed 로 죽는다.
//     시끄러우니 누군가 본다.
//   - **범위 판정 층(rangeProblem)이 느슨해지면 → 조용히 전부 통과한다.** `*` 를
//     상한 있음으로 잘못 읽어도 CI 는 초록이고, 그때 이 가드는 존재하지만 아무것도
//     막지 않는 상태가 된다. 그래서 여기서 양성/음성 케이스를 직접 못박는다.
//     (같은 이유로 main() 에도 "런타임 의존성 0개면 FAIL" 을 뒀다 — 파서가 매니페스트
//      구조 변경으로 아무것도 못 읽어도 검사 대상 0개는 통과로 보이기 때문이다.)
//
// 네트워크를 타지 않는다 — 순수 문자열/객체 판정만 단언하므로 매 `npm test` 에 싸다.
// 실제 레지스트리 해석·audit 은 ci.yml 의 schedule 전용 스텝이 담당한다.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDITED_DEPENDENCY_BLOCKS,
  PUBLISHED_MANIFEST,
  PUBLISHED_TREE_INSTALL_SCRIPTS_ALLOWED,
  UNAUDITED_DEPENDENCY_BLOCKS,
  clauseHasUpperBound,
  declaredBlocks,
  declaredRanges,
  disallowedInstallScripts,
  driftRows,
  installScriptPackages,
  lockfileVersions,
  publishedManifest,
  rangeProblem,
  unboundedRanges,
  unclassifiedDependencyBlocks,
  PUBLISHED_TREE_ACCEPTED_ADVISORIES,
  dependentsOf,
  splitAcceptedFindings,
} from '../../../scripts/audit-published-deps.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

test('상한이 있는 범위는 통과시킨다 (거짓 양성 없음)', () => {
  const bounded = [
    '^1.2.3',
    '~1.2.3',
    '1.2.3',
    '=1.2.3',
    '1.x',
    '1',
    '1.2',
    '>=1.0.0 <2.0.0',
    '1.0.0 - 2.0.0',
    '^1.0.0 || ^2.0.0',
  ];
  for (const r of bounded) {
    assert.equal(rangeProblem(r), null, `${r} 는 상한이 있는데 문제로 판정됐다`);
  }
});

test('상한 없는 범위를 잡는다 — 이 가드가 느슨해지면 조용히 전부 통과한다', () => {
  // `>=`/`>` 단독, 와일드카드, 빈 문자열, latest — 전부 미래의 임의 메이저를 끌어온다.
  for (const r of ['*', 'x', 'X', '', '   ', 'latest', '>=1.0.0', '>1.0.0']) {
    assert.notEqual(rangeProblem(r), null, `${JSON.stringify(r)} 는 상한이 없는데 통과했다`);
  }
});

test('`||` 로 이어진 절 중 하나만 열려 있어도 잡는다', () => {
  // 열린 절 하나면 그 절을 통해 임의 버전이 들어온다 — 다른 절이 닫혀 있어도 소용없다.
  assert.notEqual(rangeProblem('^1.0.0 || >=3'), null);
  assert.equal(rangeProblem('^1.0.0 || ^2.0.0 || ~3.1.0'), null);
});

test('비-레지스트리 스펙을 잡는다 (integrity·감사 대상 밖)', () => {
  for (const r of [
    'github:foo/bar',
    'git+https://example.test/x.git',
    'git://example.test/x.git',
    'https://example.test/x.tgz',
    'http://example.test/x.tgz',
    'file:../local',
    'link:../local',
  ]) {
    assert.notEqual(rangeProblem(r), null, `${r} 는 레지스트리 밖인데 통과했다`);
  }
});

test('clauseHasUpperBound — 하한 단독은 상한으로 세지 않는다', () => {
  assert.equal(clauseHasUpperBound('>=1.0.0'), false);
  assert.equal(clauseHasUpperBound('>1.0.0'), false);
  assert.equal(clauseHasUpperBound('*'), false);
  assert.equal(clauseHasUpperBound(''), false);
  assert.equal(clauseHasUpperBound('>=1.0.0 <2.0.0'), true);
  assert.equal(clauseHasUpperBound('^1.0.0'), true);
  assert.equal(clauseHasUpperBound('1.0.0 - 2.0.0'), true);
});

test('unboundedRanges 는 문제 있는 항목만 이유와 함께 돌려준다', () => {
  const bad = unboundedRanges({ good: '^1.0.0', open: '>=2', wild: '*' });
  assert.deepEqual(
    bad.map((b) => b.name).sort(),
    ['open', 'wild'],
    'good 이 섞여 들어왔거나 open/wild 를 놓쳤다',
  );
  for (const b of bad) assert.ok(b.reason && b.reason.length > 0, '이유 문자열이 비어 있다');
});

test('lockfileVersions 는 node_modules 경로에서 이름→버전을 뽑는다', () => {
  const versions = lockfileVersions({
    packages: {
      '': { name: 'root' },
      'node_modules/a': { version: '1.0.0' },
      'node_modules/@scope/b': { version: '2.0.0' },
      // 중첩 설치 — 마지막 node_modules/ 뒤가 패키지 이름이다.
      'node_modules/a/node_modules/c': { version: '3.0.0' },
      // 계정 심링크는 실제 설치본이 아니라 버전 축에서 제외한다.
      'node_modules/ws': { link: true, resolved: 'apps/ws' },
      'apps/ws': { name: 'ws', version: '9.9.9' },
    },
  });
  assert.equal(versions.get('a'), '1.0.0');
  assert.equal(versions.get('@scope/b'), '2.0.0');
  assert.equal(versions.get('c'), '3.0.0');
  assert.equal(versions.get('ws'), undefined);
});

test('driftRows 는 양쪽에 다 있고 버전이 갈린 것만 보고한다', () => {
  const lock = new Map([
    ['same', '1.0.0'],
    ['drifted', '1.0.0'],
    ['lock-only', '1.0.0'],
  ]);
  const resolved = new Map([
    ['same', '1.0.0'],
    ['drifted', '1.2.0'],
    ['resolved-only', '5.0.0'],
  ]);
  assert.deepEqual(driftRows(lock, resolved), [
    { name: 'drifted', lock: '1.0.0', resolved: '1.2.0' },
  ]);
});

test('실제 발행 매니페스트의 선언 범위가 전부 상한을 갖는다', () => {
  // 위 단위 케이스가 아니라 **저장소의 현재 상태** 를 단언한다. 누군가 범위를
  // 넓히면(`^1.7.0` → `*`) 여기서 즉시 red — cron 을 24시간 기다리지 않는다.
  const ranges = declaredRanges(publishedManifest(path.join(REPO_ROOT, PUBLISHED_MANIFEST)));
  const names = Object.keys(ranges);
  assert.ok(
    names.length > 0,
    `${PUBLISHED_MANIFEST} 에서 런타임 의존성을 하나도 읽지 못했다 — ` +
      '검사 대상 0개는 통과가 아니라 파서/매니페스트 구조 문제다',
  );
  assert.deepEqual(
    unboundedRanges(ranges).map((b) => `${b.name}: ${b.reason}`),
    [],
    '발행 패키지가 상한 없는 범위를 선언하고 있다 — 호스트가 임의 상위 메이저를 받게 된다',
  );
});

test('optionalDependencies 도 감사 대상이다 — 소비자 호스트에 그대로 깔린다', () => {
  // 2026-09-27 실제 사고: agent-manager 가 `@lydell/node-pty` 를 optionalDependencies
  // 로 추가했는데 declaredRanges 가 `dependencies` 만 읽어서, 발행 축(`npm i -g`,
  // lockfile 을 읽지 않는 유일한 경로)에서 그 패키지가 **통째로 보이지 않았다**.
  // 범위 상한 검사도, next 축 advisory 감사도 건너뛴 상태였고 CI 는 초록이었다.
  assert.ok(
    AUDITED_DEPENDENCY_BLOCKS.includes('optionalDependencies'),
    'optional 은 "없어도 되는" 이 아니라 "해석 실패가 설치를 막지 않는" 이다 — ' +
      '해석에 성공하면 호스트에 깔리므로 dependencies 와 같은 위험을 갖는다',
  );

  const ranges = declaredRanges({
    dependencies: { hard: '^1.0.0' },
    optionalDependencies: { soft: '*' },
    devDependencies: { tooling: '*' },
  });
  assert.deepEqual(ranges, { hard: '^1.0.0', soft: '*' });
  assert.deepEqual(
    unboundedRanges(ranges).map((b) => b.name),
    ['soft'],
    'optional 블록의 상한 없는 범위가 상한 검사에 실제로 태워져야 한다',
  );
});

test('devDependencies 는 감사 대상에서 제외된 채로 유지된다 (거짓 양성 없음)', () => {
  // 반대 방향 못 — 커버리지를 넓히다 dev 까지 끌어오면 tooling 의 관습적으로 넓은
  // 범위 때문에 게이트가 상시 red 가 되고, 그러면 누군가 게이트를 끈다.
  assert.ok(!AUDITED_DEPENDENCY_BLOCKS.includes('devDependencies'));
  assert.ok(
    Object.prototype.hasOwnProperty.call(UNAUDITED_DEPENDENCY_BLOCKS, 'devDependencies'),
    '제외는 사유와 함께 명시적으로 기록돼 있어야 한다',
  );
  assert.deepEqual(declaredRanges({ devDependencies: { tooling: '*' } }), {});
});

test('declaredBlocks 는 블록 구분을 보존한다 — next 축이 소비자와 같은 semantics 로 해석돼야 한다', () => {
  // optional 을 hard dependency 로 올려 합성하면, 소비자에겐 무해한 해석 실패가
  // 감사 실패로 바뀌어 축이 어긋난다(플랫폼 전용 optional 이 정확히 그 경우다).
  assert.deepEqual(
    declaredBlocks({
      dependencies: { hard: '^1.0.0' },
      optionalDependencies: { soft: '^2.0.0' },
      devDependencies: { tooling: '*' },
    }),
    { dependencies: { hard: '^1.0.0' }, optionalDependencies: { soft: '^2.0.0' } },
  );
  // 빈 블록은 아예 싣지 않는다 — npm 에 빈 객체를 넘길 이유가 없다.
  assert.deepEqual(declaredBlocks({ dependencies: { hard: '^1.0.0' }, optionalDependencies: {} }), {
    dependencies: { hard: '^1.0.0' },
  });
});

test('분류되지 않은 의존성 블록은 조용히 지나가지 않는다', () => {
  // 이 tripwire 가 없으면 다음에 추가되는 블록(peerDependencies 등)이 2026-09-27 과
  // 똑같이 커버리지 밖에 조용히 놓인다. 통과가 아니라 실패로 만들어 사람이 한 번
  // 의식적으로 분류하게 강제하는 것이 요점이다.
  assert.deepEqual(
    unclassifiedDependencyBlocks({
      dependencies: {},
      optionalDependencies: {},
      devDependencies: {},
    }),
    [],
    '분류된 블록만 있으면 조용해야 한다',
  );
  assert.deepEqual(
    unclassifiedDependencyBlocks({ dependencies: {}, peerDependencies: { react: '*' } }),
    ['peerDependencies'],
    'npm 7+ 는 peer 를 소비자에게 자동 설치한다 — 무시해도 되는 블록이 아니다',
  );
  // 의존성 블록이 아닌 키에 반응하면 게이트가 상시 red 가 된다.
  assert.deepEqual(unclassifiedDependencyBlocks({ name: 'x', scripts: {}, files: [] }), []);
});

test('실제 발행 매니페스트에 분류되지 않은 의존성 블록이 없다', () => {
  // 저장소의 현재 상태 단언 — 새 블록이 추가되는 커밋에서 즉시 red 가 된다.
  const manifest = publishedManifest(path.join(REPO_ROOT, PUBLISHED_MANIFEST));
  assert.deepEqual(
    unclassifiedDependencyBlocks(manifest),
    [],
    `${PUBLISHED_MANIFEST} 에 감사 분류가 없는 의존성 블록이 있다 — ` +
      'AUDITED_DEPENDENCY_BLOCKS 또는 UNAUDITED_DEPENDENCY_BLOCKS 에 분류하라',
  );
});

test('가드 스크립트가 ci.yml dependency-audit 잡에 실제로 배선돼 있다', () => {
  // 스크립트만 있고 호출부가 없으면 이 가드 전체가 장식이 된다 — 그 상태도 CI 는
  // 초록이라 아무도 모른다(2026-08-21 감사가 cron 커버리지에서 잡은 것과 같은 침묵형).
  const ci = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
  assert.match(
    ci,
    /node scripts\/audit-published-deps\.mjs --offline/,
    'ci.yml 에 오프라인(항상 도는) 발행 범위 가드 스텝이 없다',
  );
  assert.match(
    ci,
    /node scripts\/audit-published-deps\.mjs\s*$/m,
    'ci.yml 에 전체(레지스트리 해석) 발행 트리 감사 스텝이 없다',
  );
});

// ─── install-script 축 (2026-08-23 감사) ────────────────────────────────────
//
// 2026-08-22 는 해석된 트리에 `npm audit` 만 돌렸다 — advisory 축. 그런데 `npm i -g`
// 는 기본적으로 의존성의 preinstall/install/postinstall 을 실행하므로, CVE 가 하나도
// 없어도 서드파티 postinstall 하나면 모든 라이브 호스트에서 매니저 권한으로 임의
// 코드가 돈다. 그 축을 강제하던 audit-install-scripts.mjs 는 package-lock.json 을
// 읽는다 — 이 스크립트가 존재하는 이유가 된 바로 그 "다른 객체" 다.

test('installScriptPackages 는 해석된 lockfile 에서 install-script 패키지만 뽑는다', () => {
  const found = installScriptPackages({
    packages: {
      '': { name: 'probe' },
      'node_modules/esbuild': { version: '0.25.0', hasInstallScript: true },
      'node_modules/zod': { version: '4.3.6' },
      'node_modules/a/node_modules/@scope/nested': { version: '2.0.0', hasInstallScript: true },
      // link 엔트리는 계정 심링크라 설치 시 스크립트가 도는 대상이 아니다.
      'node_modules/local': { version: '0.0.0', hasInstallScript: true, link: true },
    },
  });
  assert.deepEqual(
    [...found].sort(),
    [
      ['@scope/nested', '2.0.0'],
      ['esbuild', '0.25.0'],
    ],
    'hasInstallScript 엔트리만, 중첩 경로에서도 이름을 정확히 뽑아야 한다',
  );
});

test('hasInstallScript 가 없는 트리는 0개로 읽는다 (거짓 양성 없음)', () => {
  const found = installScriptPackages({
    packages: {
      '': { name: 'probe' },
      'node_modules/zod': { version: '4.3.6' },
      'node_modules/cross-spawn': { version: '7.0.6' },
    },
  });
  assert.equal(found.size, 0);
  assert.deepEqual(disallowedInstallScripts(found), []);
});

test('disallowedInstallScripts 는 허용목록만 빼고 전부 보고한다', () => {
  const found = new Map([
    ['evil', '9.9.9'],
    ['esbuild', '0.25.0'],
  ]);
  // 빈 허용목록(=현재 상태)에서는 둘 다 잡혀야 한다. 이게 느슨해지면 조용히 통과한다.
  assert.deepEqual(disallowedInstallScripts(found, new Set()), [
    { name: 'esbuild', version: '0.25.0' },
    { name: 'evil', version: '9.9.9' },
  ]);
  // 허용된 이름은 빠지되, 허용목록은 **이름을 정확히** 매칭해야 한다.
  assert.deepEqual(disallowedInstallScripts(found, new Set(['esbuild'])), [
    { name: 'evil', version: '9.9.9' },
  ]);
});

test('발행 트리 허용목록은 lockfile 축의 허용목록과 별개이며 지금은 비어 있다', () => {
  // audit-install-scripts.mjs 의 ALLOWED(esbuild/fsevents/@scarf/scarf)를 여기로
  // 끌어다 쓰면 안 된다 — 빌드 체인이 esbuild 의 postinstall 을 필요로 한다는 사실은
  // 라이브 호스트에서 임의 코드가 도는 것을 정당화하지 않는다. 실측상 발행 트리의
  // install-script 패키지는 0개이므로 빈 집합이 현실과 일치한다.
  assert.ok(
    PUBLISHED_TREE_INSTALL_SCRIPTS_ALLOWED instanceof Set,
    '허용목록은 Set 이어야 한다',
  );
  assert.equal(
    PUBLISHED_TREE_INSTALL_SCRIPTS_ALLOWED.size,
    0,
    '발행 트리 install-script 허용목록에 항목이 생겼다 —' +
      ' self-update 의 --ignore-scripts 와 함께 재검토할 것 (아래 결합 테스트 참조)',
  );
});

test('self-update 의 전역 설치는 전부 --ignore-scripts 를 쓴다', () => {
  // 탐지(cron)만으로는 최대 24시간 방치된다. 실제 실행 시점의 차단은 여기다.
  const src = fs.readFileSync(
    path.join(REPO_ROOT, 'apps/agent-manager/src/lib/self-update.ts'),
    'utf8',
  );
  // POSIX 경로와 Windows 헬퍼(템플릿 리터럴에 임베드된 소스) 양쪽.
  const installSites = src
    .split('\n')
    .filter((l) => /['"]install['"],\s*['"]-g['"]/.test(l));
  assert.ok(
    installSites.length >= 2,
    `전역 설치 호출부를 찾지 못했다 (${installSites.length}개) — 파서가 깨졌거나 호출부가 사라졌다`,
  );
  for (const line of installSites) {
    assert.match(
      line,
      /--ignore-scripts/,
      `전역 설치가 서드파티 install script 를 실행한다: ${line.trim()}`,
    );
  }
});

test('허용목록이 비어 있지 않다면 --ignore-scripts 는 재검토돼야 한다 (결합 강제)', () => {
  // 두 결정은 반대 방향으로 묶여 있다. 허용목록에 이름을 넣는다는 건 "이 패키지는
  // install script 가 필요하다" 는 뜻인데, --ignore-scripts 는 그걸 건너뛴다 —
  // 그대로 두면 호스트에 조용히 깨진 트리가 깔린다. 사람 기억 대신 여기서 막는다.
  if (PUBLISHED_TREE_INSTALL_SCRIPTS_ALLOWED.size === 0) return;
  const src = fs.readFileSync(
    path.join(REPO_ROOT, 'apps/agent-manager/src/lib/self-update.ts'),
    'utf8',
  );
  assert.doesNotMatch(
    src,
    /--ignore-scripts/,
    'install-script 허용목록에 항목이 있는데 self-update 가 여전히 스크립트를 건너뛴다 —' +
      ' 그 패키지가 필요로 하는 스크립트가 호스트에서 실행되지 않는다',
  );
});

// ── 기한부 수용 ───────────────────────────────────────────────────────────────

const acceptedRule = { name: 'fixture-lib', advisory: 'GHSA-aaaa-bbbb-cccc', onlyVia: 'fixture-parent', expires: '2030-01-31', reason: 'fixture' };
const acceptedFinding = {
  name: 'fixture-lib', severity: 'moderate', title: 'fixture', vulnerableVersions: '<=2.0.0',
  installedVersions: ['1.0.0'], url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc',
};
const acceptedLock = (extraParent) => ({
  packages: {
    '': { dependencies: { top: '^1.0.0' } },
    'node_modules/fixture-parent': { version: '1.0.0', dependencies: { 'fixture-lib': '^1.0.0' } },
    'node_modules/fixture-lib': { version: '1.0.0' },
    ...(extraParent ? { 'node_modules/@scope/other': { version: '1.0.0', peerDependencies: { 'fixture-lib': '*' } } } : {}),
  },
});

test('기한부 수용은 이름·advisory·경로·심각도·기한이 모두 맞을 때만 걸린다', () => {
  const now = new Date('2029-06-01T00:00:00Z');
  const split = (finding, lock = acceptedLock(), at = now) => splitAcceptedFindings([finding], lock, at, [acceptedRule]);
  assert.deepEqual(split(acceptedFinding).blocking, []);
  assert.equal(split(acceptedFinding).accepted[0].expires, '2030-01-31');
  // 같은 패키지의 다른 advisory, 다른 패키지의 같은 advisory 는 막힌다.
  assert.equal(split({ ...acceptedFinding, url: 'https://github.com/advisories/GHSA-zzzz-zzzz-zzzz' }).blocking.length, 1);
  assert.equal(split({ ...acceptedFinding, name: 'other-lib' }).blocking.length, 1);
  // 심각도가 오르거나 모르는 값이면 막힌다.
  for (const severity of ['high', 'critical', 'unknown']) assert.equal(split({ ...acceptedFinding, severity }).blocking.length, 1);
  // 다른 부모가 끌어오기 시작하면 막힌다.
  assert.deepEqual([...dependentsOf(acceptedLock(true), 'fixture-lib')].sort(), ['@scope/other', 'fixture-parent']);
  assert.equal(split(acceptedFinding, acceptedLock(true)).blocking.length, 1);
  // 만료일 다음 날부터 다시 실패한다.
  assert.equal(split(acceptedFinding, acceptedLock(), new Date('2030-01-31T12:00:00Z')).blocking.length, 0);
  assert.equal(split(acceptedFinding, acceptedLock(), new Date('2030-02-01T00:00:01Z')).blocking.length, 1);
});

test('실제 수용 목록은 항목마다 근거와 반년 이내 만료일을 갖는다', () => {
  for (const rule of PUBLISHED_TREE_ACCEPTED_ADVISORIES) {
    assert.match(rule.advisory, /^GHSA-[\w]{4}-[\w]{4}-[\w]{4}$/);
    assert.ok(rule.name && rule.onlyVia && rule.reason.length >= 20, `${rule.name}: 경로와 근거가 필요하다`);
    const expires = Date.parse(rule.expires + 'T23:59:59Z');
    assert.ok(Number.isFinite(expires), `${rule.name}: 만료일 형식`);
    assert.ok(expires - Date.now() < 184 * 24 * 3600 * 1000, `${rule.name}: 만료일은 반년을 넘기지 않는다`);
  }
});
