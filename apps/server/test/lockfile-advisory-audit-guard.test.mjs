// Regression guard — ticket 1019e57d.
//
// 2026-09-04, main 을 포함한 모든 CI 가 red 가 됐다. 원인은 취약점이 아니라 npm
// 클라이언트의 폴백 정책이었다: bulk advisory 엔드포인트가 흔들리면 npm 10 이
// **은퇴 대상인 quick 엔드포인트로 폴백**하는데, 그쪽은 이 저장소의 accounts
// lockfile 에 400 Invalid package tree 를 돌려준다 — 폴백이 성공할 수 있는 경우가
// 없어서, bulk 가 한 번 흔들리면 잡이 확정적으로 죽는다.
//
// 이 파일이 지키는 것은 두 가지다.
//
//   1) **감사 로직 자신** — scripts/audit-lockfile-advisories.mjs. 이 계열 가드의
//      가장 위험한 실패 모드는 시끄럽게 죽는 게 아니라 **조용히 통과**하는 것이다:
//      lockfile 파서가 망가져 패키지를 0개 읽으면 "검사할 대상이 없어 통과" 가 되고,
//      아무도 눈치채지 못한 채 취약점 게이트만 사라진다. 그래서 파서가 실제 lockfile
//      에서 패키지를 읽어내는지, 0개면 실제로 실패하는지, 조회 실패를 통과로 바꿔
//      읽지 않는지를 직접 단언한다.
//
//   2) **ci.yml 의 스텝 순서** — 이번 사고의 절반은 순서 결함이었다. 네트워크에
//      의존하는 `npm audit` 이 첫 스텝이라 그게 죽자 뒤따르는 공급망 가드 5종이
//      전부 skipped 됐다(run 33823224505 실측). 순서는 주석으로만 지켜지지 않으므로
//      "오프라인 가드보다 앞에 네트워크 스텝이 오면 실패" 를 여기서 강제한다.
//
//   3) **기준(base) 대비 판정** — push 마다 lockfile 전체를 판정하던 동안 advisory 공개
//      하나가 의존성을 건드리지 않은 커밋까지 전부 red 로 만들었다(run 41422645526).
//      push · PR 은 그 변경이 들인 버전에 걸린 것만 실패시키고, schedule 은 전체를 본다.
//      기준을 못 구하면 전체로 떨어지는지, 들인 취약점이 경고로 새지 않는지를 단언한다.
//
// 앱 부팅도 서브프로세스도 없다 — 순수 로직 + 문자열 파싱이고, 네트워크는 전부
// 주입한 fetch 로 대체한다. 매 `npm test` 에 싸다.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BASE_FROM_GITHUB_EVENT,
  DEFAULT_ATTEMPTS,
  DEFAULT_BACKOFF_MS,
  DEFAULT_TIMEOUT_MS,
  GITHUB_AFFECTS_MAX_CHARS,
  SEVERITY_ORDER,
  affectsChunks,
  auditBaseFromGithubEvent,
  candidateNames,
  fetchGithubAdvisories,
  gateFindings,
  githubReportFor,
  atOrAboveLevel,
  auditLockfile,
  auditSummary,
  bulkPayload,
  collectFindings,
  fetchAdvisories,
  introducedPackages,
  lockfilePackages,
  packageNameFromKey,
  parseArgs,
  readBaseLockfile,
  workflowCommand,
} from '../../../scripts/audit-lockfile-advisories.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CI_YML = path.join(REPO_ROOT, '.github/workflows/ci.yml');
const readCi = () => fs.readFileSync(CI_YML, 'utf8');
const readRealLock = () =>
  JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package-lock.json'), 'utf8'));

/** 성공 응답 하나를 돌려주는 fetch 대역. */
const okFetch = (body) => async () => ({ ok: true, status: 200, json: async () => body });

// ───────────────────────── lockfile 파서 ─────────────────────────

test('실제 package-lock.json 에서 레지스트리 패키지를 다수 읽어낸다', () => {
  const byName = lockfilePackages(readRealLock());
  assert.ok(
    byName.size > 100,
    `패키지를 ${byName.size}개만 읽었다 — 파서가 깨지면 검사 대상 없이 침묵 통과한다`,
  );
  // 계정 자신은 레지스트리 패키지가 아니다.
  assert.equal(byName.has('server'), false);
  assert.equal(byName.has('awb-agent-manager'), false);
});

test('alias 엔트리는 키가 아니라 name 필드의 실제 패키지명으로 물어본다', () => {
  const byName = lockfilePackages(readRealLock());
  // node_modules/string-width-cjs 는 string-width 의 alias 설치다. 키로만 유추하면
  // 존재하지 않는 패키지를 물어보게 되고 그 패키지의 advisory 는 영영 안 걸린다.
  assert.ok(byName.has('string-width'), 'alias 대상 string-width 가 없다');
  assert.equal(byName.has('string-width-cjs'), false, 'alias 키를 패키지명으로 썼다');
});

test('루트·계정·link·비HTTP resolved 는 제외한다', () => {
  const byName = lockfilePackages({
    packages: {
      '': { name: 'root', version: '1.0.0' },
      'apps/server': { name: 'server', version: '1.0.0' },
      'node_modules/server': { link: true, resolved: 'apps/server' },
      'node_modules/from-git': {
        version: '1.0.0',
        resolved: 'git+ssh://git@github.com/x/y.git#abc',
      },
      'node_modules/from-file': { version: '1.0.0', resolved: 'file:../tarball.tgz' },
      'node_modules/no-version': { resolved: 'https://registry.npmjs.org/x/-/x-1.0.0.tgz' },
      'node_modules/real': {
        version: '2.0.0',
        resolved: 'https://registry.npmjs.org/real/-/real-2.0.0.tgz',
      },
    },
  });
  assert.deepEqual([...byName.keys()], ['real']);
  assert.deepEqual([...byName.get('real')], ['2.0.0']);
});

test('같은 패키지의 중첩 사본은 버전 집합으로 합쳐진다', () => {
  const reg = (n, v) => ({ version: v, resolved: `https://registry.npmjs.org/${n}/-/${n}-${v}.tgz` });
  const byName = lockfilePackages({
    packages: {
      'node_modules/ajv': reg('ajv', '8.0.0'),
      'node_modules/x/node_modules/ajv': reg('ajv', '6.12.6'),
    },
  });
  assert.deepEqual([...byName.get('ajv')].sort(), ['6.12.6', '8.0.0']);
  assert.deepEqual(bulkPayload(byName), { ajv: ['6.12.6', '8.0.0'] });
});

test('packageNameFromKey — 중첩·scoped·node_modules 없는 키', () => {
  assert.equal(packageNameFromKey('node_modules/lodash'), 'lodash');
  assert.equal(packageNameFromKey('node_modules/a/node_modules/@scope/b'), '@scope/b');
  // 계정 디렉터리 키. 잘라내기 산술로 엉뚱한 이름을 만들면 안 된다.
  assert.equal(packageNameFromKey('apps/server'), null);
  assert.equal(packageNameFromKey(''), null);
});

test('packages 맵이 없는 lockfile 은 통과가 아니라 예외다', () => {
  assert.throws(() => lockfilePackages({ lockfileVersion: 1 }), /packages 맵이 없다/);
});

// ───────────────────────── 심각도 판정 ─────────────────────────

test('atOrAboveLevel 은 npm 과 같은 심각도 순서를 쓴다', () => {
  assert.deepEqual(SEVERITY_ORDER, ['info', 'low', 'moderate', 'high', 'critical']);
  assert.equal(atOrAboveLevel('low', 'moderate'), false);
  assert.equal(atOrAboveLevel('moderate', 'moderate'), true);
  assert.equal(atOrAboveLevel('critical', 'moderate'), true);
  assert.equal(atOrAboveLevel('info', 'low'), false);
});

test('모르는 심각도는 통과가 아니라 최고 등급으로 취급한다 (fail-closed)', () => {
  // 레지스트리가 새 등급을 도입했을 때 조용히 빠져나가면 게이트가 사라진다.
  assert.equal(atOrAboveLevel('catastrophic', 'critical'), true);
  assert.equal(atOrAboveLevel(undefined, 'moderate'), true);
});

test('알 수 없는 audit level 은 조용히 무시하지 않는다', () => {
  assert.throws(() => atOrAboveLevel('high', 'severe'), /알 수 없는 audit level/);
  assert.throws(() => parseArgs(['--audit-level=severe']), /알 수 없는 audit level/);
  assert.throws(() => parseArgs(['--nope']), /알 수 없는 인자/);
});

// ───────────────────────── findings ─────────────────────────

const advisory = (severity, over = {}) => ({
  severity,
  title: `${severity} 문제`,
  url: `https://example.test/${severity}`,
  vulnerable_versions: '<9.9.9',
  ...over,
});

test('collectFindings 는 문턱 미만을 걸러내고 심각도 내림차순으로 정렬한다', () => {
  const byName = new Map([
    ['a', new Set(['1.0.0'])],
    ['b', new Set(['2.0.0'])],
    ['c', new Set(['3.0.0'])],
  ]);
  const findings = collectFindings(
    { a: [advisory('low')], b: [advisory('critical')], c: [advisory('moderate')] },
    byName,
    'moderate',
  );
  assert.deepEqual(
    findings.map((f) => [f.name, f.severity]),
    [
      ['b', 'critical'],
      ['c', 'moderate'],
    ],
  );
  assert.deepEqual(findings[0].installedVersions, ['2.0.0']);
  assert.equal(findings[0].vulnerableVersions, '<9.9.9');
});

test('collectFindings 는 빈 응답과 배열 아닌 값에 넘어지지 않는다', () => {
  assert.deepEqual(collectFindings({}, new Map(), 'moderate'), []);
  assert.deepEqual(collectFindings({ a: null }, new Map(), 'moderate'), []);
});

// ───────────────────────── 재시도 / fail-closed ─────────────────────────

test('일시적 실패는 재시도로 흡수한다 — 이번 사고에서 실제로 필요한 동작', async () => {
  let calls = 0;
  const retries = [];
  const body = await fetchAdvisories(
    { lodash: ['4.17.21'] },
    {
      attempts: 4,
      timeoutMs: 50,
      backoffMs: () => 0,
      onRetry: (n) => retries.push(n),
      fetchImpl: async () => {
        calls += 1;
        if (calls < 3) throw new Error('The operation was aborted due to timeout');
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    },
  );
  assert.deepEqual(body, { ok: true });
  assert.equal(calls, 3);
  assert.deepEqual(retries, [1, 2]);
});

test('기본 재시도 예산은 주석에 적힌 그대로다 (문서-코드 드리프트 차단)', () => {
  // 이 숫자들은 실측으로 정한 값이라 주석에 근거가 붙어 있다. 코드만 바뀌고 주석이
  // 남으면 다음 사람이 잘못된 근거를 읽게 되므로 여기서 값을 고정한다.
  assert.equal(DEFAULT_ATTEMPTS, 2);
  assert.equal(DEFAULT_TIMEOUT_MS, 60_000);
  assert.deepEqual([1, 2, 3].map(DEFAULT_BACKOFF_MS), [5000, 20_000, 30_000]);

  // npm 축이 죽었을 때 GitHub 폴백까지 가는 데 드는 최악 벽시계.
  //
  // 예산을 작게 잡은 근거가 여기 있다: 폴백이 생기기 전에는 4회*90s 였는데, 그게 CI 에서
  // 415초를 통째로 태우고 실패했다(run 33826709579 step 9). 이제 두 번째 출처가 몇 초에
  // 답을 주므로 npm 에서 오래 버틸 이유가 없다.
  const npmWorstMs = DEFAULT_ATTEMPTS * DEFAULT_TIMEOUT_MS + DEFAULT_BACKOFF_MS(1);
  assert.ok(npmWorstMs <= 130_000, `npm 축 최악 ${Math.round(npmWorstMs / 1000)}s — 너무 길다`);
});

test('전부 실패하면 통과시키지 않고 시도별 사유를 남긴다 (fail-closed)', async () => {
  let calls = 0;
  await assert.rejects(
    fetchAdvisories(
      { lodash: ['4.17.21'] },
      {
        attempts: 3,
        timeoutMs: 50,
        backoffMs: () => 0,
        fetchImpl: async () => {
          calls += 1;
          throw new Error('Service Unavailable');
        },
      },
    ),
    (e) => {
      assert.match(e.message, /3회 모두 실패/);
      assert.equal(e.attemptErrors.length, 3);
      assert.match(e.attemptErrors[0], /Service Unavailable/);
      return true;
    },
  );
  assert.equal(calls, 3);
});

test('HTTP 오류 응답을 빈 결과로 읽지 않는다', async () => {
  // 503 본문이 JSON 이라 json() 이 성공해도 통과시키면 안 된다 — 이번 사고의 첫
  // 관측치가 정확히 `{ error: 'Service Unavailable' }` 였다.
  await assert.rejects(
    fetchAdvisories(
      {},
      {
        attempts: 1,
        timeoutMs: 50,
        backoffMs: () => 0,
        fetchImpl: async () => ({
          ok: false,
          status: 503,
          statusText: 'Service Unavailable',
          json: async () => ({ error: 'Service Unavailable' }),
        }),
      },
    ),
    /HTTP 503/,
  );
});

test('객체가 아닌 응답은 실패로 취급한다', async () => {
  await assert.rejects(
    fetchAdvisories(
      {},
      {
        attempts: 1,
        timeoutMs: 50,
        backoffMs: () => 0,
        fetchImpl: okFetch([{ nope: true }]),
      },
    ),
    /응답이 객체가 아니다/,
  );
});

// ───────────────────────── auditLockfile ─────────────────────────

test('패키지를 하나도 못 읽으면 침묵 통과가 아니라 실패다', async () => {
  let fetched = false;
  await assert.rejects(
    auditLockfile(
      { packages: { '': { name: 'root' }, 'apps/server': { name: 'server' } } },
      {
        fetchImpl: async () => {
          fetched = true;
          return { ok: true, status: 200, json: async () => ({}) };
        },
      },
    ),
    /레지스트리 패키지를 하나도 읽지 못했다/,
  );
  assert.equal(fetched, false, '패키지가 없는데 엔드포인트를 때렸다');
});

test('취약 패키지가 있으면 findings 로 드러난다', async () => {
  const lock = {
    packages: {
      'node_modules/lodash': {
        version: '4.17.20',
        resolved: 'https://registry.npmjs.org/lodash/-/lodash-4.17.20.tgz',
      },
    },
  };
  let sent;
  const result = await auditLockfile(lock, {
    level: 'moderate',
    fetchImpl: async (_url, init) => {
      sent = JSON.parse(init.body);
      return { ok: true, status: 200, json: async () => ({ lodash: [advisory('high')] }) };
    },
  });
  assert.deepEqual(sent, { lodash: ['4.17.20'] });
  assert.equal(result.packageCount, 1);
  assert.equal(result.versionCount, 1);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].severity, 'high');
});

test('advisory 가 없으면 findings 는 비고 패키지 수는 실제로 센 값이다', async () => {
  const reg = (n, v) => ({ version: v, resolved: `https://registry.npmjs.org/${n}/-/${n}-${v}.tgz` });
  const result = await auditLockfile(
    { packages: { 'node_modules/a': reg('a', '1.0.0'), 'node_modules/b': reg('b', '2.0.0') } },
    { fetchImpl: okFetch({}) },
  );
  assert.deepEqual(result.findings, []);
  assert.equal(result.packageCount, 2);
});

// ───────────────── GitHub Advisory Database 폴백 축 ─────────────────
//
// npm 축이 죽었을 때의 두 번째 출처. 이게 없으면 npm 측 장애가 곧 저장소 전체의 병합
// 차단이다 — 실제로 2026-09-04 npm bulk 는 200초 동안 0바이트를 돌려줬고, 같은 시각
// GitHub 은 청크당 0.5초에 응답했다.

const reg = (n, v) => ({ version: v, resolved: `https://registry.npmjs.org/${n}/-/${n}-${v}.tgz` });
const ghAdvisory = (over = {}) => ({
  ghsa_id: 'GHSA-test',
  severity: 'high',
  summary: '테스트 advisory',
  html_url: 'https://github.com/advisories/GHSA-test',
  withdrawn_at: null,
  vulnerabilities: [],
  ...over,
});

test('affects 청크는 URL 길이 한계 아래로 유지된다 (전체를 보내면 HTTP 414)', () => {
  // 실측한 414 경계: 5,632자(200쌍)는 200, 6,523자(250쌍)는 414. 전체 580쌍은 12,688자다.
  const byName = lockfilePackages(readRealLock());
  const chunks = affectsChunks(byName);
  assert.ok(chunks.length > 1, '실제 lockfile 이 한 청크에 들어갔다 — 414 를 다시 밟는다');
  for (const c of chunks) {
    assert.ok(
      c.join(',').length <= GITHUB_AFFECTS_MAX_CHARS,
      `청크가 ${c.join(',').length}자 — 예산 ${GITHUB_AFFECTS_MAX_CHARS} 초과`,
    );
  }
  assert.ok(GITHUB_AFFECTS_MAX_CHARS < 5632, '예산이 실측된 통과 상한보다 커졌다');
  // 쌍은 하나도 빠지지 않는다.
  const total = [...byName.values()].reduce((n, set) => n + set.size, 0);
  assert.equal(chunks.flat().length, total);
});

test('청크는 개수가 아니라 문자 예산으로 잘린다 (긴 scoped 이름 대비)', () => {
  // 개수로 자르면 이름이 긴 lockfile 에서 같은 개수라도 길이가 한계를 넘는다.
  const long = (i) => `@very-long-scope-name/package-with-a-long-name-${i}`;
  const byName = new Map(Array.from({ length: 40 }, (_, i) => [long(i), new Set(['1.0.0'])]));
  const chunks = affectsChunks(byName, 200);
  assert.ok(chunks.length > 1, '예산을 넘겼는데 한 청크로 뭉쳤다');
  for (const c of chunks) assert.ok(c.join(',').length <= 200, `${c.join(',').length}자`);
  assert.equal(chunks.flat().length, 40);
});

test('한 쌍이 예산보다 길어도 잃어버리지 않는다', () => {
  // 예산보다 긴 단일 쌍은 쪼갤 수 없다 — 버리면 그 패키지가 조용히 감사에서 빠진다.
  const byName = new Map([['@scope/really-long-package-name', new Set(['1.0.0'])]]);
  const chunks = affectsChunks(byName, 5);
  assert.deepEqual(chunks, [['@scope/really-long-package-name@1.0.0']]);
});

test('affectsChunks 는 scoped 패키지를 name@version 그대로 싣는다', () => {
  const byName = lockfilePackages({
    packages: { 'node_modules/@babel/traverse': reg('@babel/traverse', '7.23.1') },
  });
  assert.deepEqual(affectsChunks(byName), [['@babel/traverse@7.23.1']]);
});

test('candidateNames 는 철회된 advisory 와 우리 목록 밖 패키지를 뺀다', () => {
  const byName = new Map([['lodash', new Set(['4.17.21'])]]);
  const advisories = [
    ghAdvisory({ vulnerabilities: [{ package: { name: 'lodash' } }, { package: { name: 'lodash-es' } }] }),
    ghAdvisory({ withdrawn_at: '2026-05-05T12:59:17Z', vulnerabilities: [{ package: { name: 'lodash' } }] }),
  ];
  // lodash-es 는 우리 lockfile 에 없고, 철회된 건은 통째로 무시된다.
  assert.deepEqual([...candidateNames(advisories, byName)], ['lodash']);
});

test('githubReportFor 는 medium 을 npm 어휘의 moderate 로 옮긴다', () => {
  const rows = githubReportFor('lodash', [
    ghAdvisory({
      severity: 'medium',
      vulnerabilities: [
        { package: { name: 'lodash' }, vulnerable_version_range: '<= 4.17.23' },
        { package: { name: 'lodash-es' }, vulnerable_version_range: '< 1.0.0' },
      ],
    }),
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].severity, 'moderate');
  // 동반 패키지의 범위가 아니라 **이 패키지의** 범위를 실어야 한다.
  assert.equal(rows[0].vulnerableVersions ?? rows[0].vulnerable_versions, '<= 4.17.23');
});

test('githubReportFor 는 철회된 advisory 를 버린다', () => {
  // 이걸 안 거르면 npm 축과 판정이 갈린다 — 실제 사례: GHSA-qmq6-f8pr-cx5x (uuid,
  // 2026-05-05 철회). npm bulk 는 안 주는데 GitHub 은 준다.
  const rows = githubReportFor('uuid', [
    ghAdvisory({
      withdrawn_at: '2026-05-05T12:59:17Z',
      vulnerabilities: [{ package: { name: 'uuid' }, vulnerable_version_range: '< 14.0.0' }],
    }),
  ]);
  assert.deepEqual(rows, []);
});

/** GitHub `/advisories` 대역. affects 쿼리별로 응답을 지정한다. */
function githubFetchStub(byAffects) {
  const calls = [];
  const fetchImpl = async (url) => {
    const affects = new URL(url).searchParams.get('affects');
    calls.push(affects);
    return { ok: true, status: 200, json: async () => byAffects[affects] ?? [] };
  };
  return { fetchImpl, calls };
}

test('동반 패키지를 위양성으로 보고하지 않는다 — 쌍 단위로 다시 물어 확정한다', async () => {
  // 실제로 관측된 함정: 안전한 lodash@4.17.21 과 취약한 lodash-es@4.17.15 를 한 청크로
  // 물으면, lodash-es 때문에 온 GHSA-35jh(`<4.17.21`) 의 vulnerabilities 에 lodash 도
  // 들어 있다. 그대로 믿으면 안전한 lodash 를 취약하다고 보고하게 된다.
  const byName = new Map([
    ['lodash', new Set(['4.17.21'])],
    ['lodash-es', new Set(['4.17.15'])],
  ]);
  const shared = ghAdvisory({
    ghsa_id: 'GHSA-35jh',
    vulnerabilities: [
      { package: { name: 'lodash' }, vulnerable_version_range: '< 4.17.21' },
      { package: { name: 'lodash-es' }, vulnerable_version_range: '< 4.17.21' },
    ],
  });
  const { fetchImpl, calls } = githubFetchStub({
    'lodash-es@4.17.15,lodash@4.17.21': [shared], // 넓은 청크 질의
    'lodash-es@4.17.15': [shared], // 쌍 단위: 실제로 취약
    'lodash@4.17.21': [], // 쌍 단위: 안전
  });

  const report = await fetchGithubAdvisories(byName, { fetchImpl, attempts: 1, backoffMs: () => 0 });
  assert.deepEqual(Object.keys(report), ['lodash-es'], `lodash 가 위양성으로 들어갔다: ${calls}`);
  // 넓은 질의 1회 + 후보 2개에 대한 쌍 단위 재질의 2회.
  assert.equal(calls.length, 3);
});

test('후보가 없으면 쌍 단위 재질의를 아예 하지 않는다 (정상 상태의 비용)', async () => {
  const byName = new Map([['a', new Set(['1.0.0'])]]);
  const { fetchImpl, calls } = githubFetchStub({ 'a@1.0.0': [] });
  const report = await fetchGithubAdvisories(byName, { fetchImpl, attempts: 1, backoffMs: () => 0 });
  assert.deepEqual(report, {});
  assert.equal(calls.length, 1, `재질의가 돌았다: ${calls}`);
});

test('npm 축이 죽으면 GitHub 축으로 넘어가고, 출처를 밝힌다', async () => {
  const byName = { packages: { 'node_modules/a': reg('a', '1.0.0') } };
  const fallbacks = [];
  const fetchImpl = async (url) => {
    if (url.includes('registry.npmjs.org')) throw new Error('The operation was aborted due to timeout');
    return {
      ok: true,
      status: 200,
      json: async () => [
        ghAdvisory({
          severity: 'critical',
          vulnerabilities: [{ package: { name: 'a' }, vulnerable_version_range: '< 2.0.0' }],
        }),
      ],
    };
  };
  const res = await auditLockfile(byName, {
    level: 'moderate',
    fetchImpl,
    attempts: 1,
    backoffMs: () => 0,
    onSourceFallback: (e) => fallbacks.push(e.message),
  });
  assert.equal(res.source, 'github');
  assert.equal(res.findings.length, 1);
  assert.equal(res.findings[0].severity, 'critical');
  assert.equal(fallbacks.length, 1, '폴백이 조용히 일어났다 — 로그에 남아야 한다');
});

test('npm 축이 살아 있으면 GitHub 을 아예 부르지 않는다', async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(new URL(url).host);
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const res = await auditLockfile(
    { packages: { 'node_modules/a': reg('a', '1.0.0') } },
    { fetchImpl, attempts: 1, backoffMs: () => 0 },
  );
  assert.equal(res.source, 'npm');
  assert.deepEqual(seen, ['registry.npmjs.org']);
});

test('두 출처가 모두 죽으면 통과가 아니라 실패다 (fail-closed)', async () => {
  await assert.rejects(
    auditLockfile(
      { packages: { 'node_modules/a': reg('a', '1.0.0') } },
      {
        fetchImpl: async (url) => {
          throw new Error(url.includes('api.github.com') ? 'github 503' : 'npm timeout');
        },
        attempts: 1,
        backoffMs: () => 0,
      },
    ),
    (e) => {
      assert.match(e.message, /두 곳이 모두 실패/);
      assert.match(e.message, /npm timeout/);
      assert.match(e.message, /github 503/);
      assert.equal(e.sourceErrors.length, 2);
      return true;
    },
  );
});

// ───────────── 기준(base) 대비 판정 — 이 변경이 들인 버전만 실패 ─────────────
//
// push 마다 lockfile 전체를 판정하던 동안, advisory 공개 하나가 의존성을 건드리지 않은
// 커밋까지 전부 red 로 만들었다(run 41422645526 — opencode 모델 목록 수정 커밋이
// glob/minimatch advisory 로 실패). 기준이 있으면 그 변경이 들인 버전에 걸린 것만
// 실패시키고, 기존 버전의 advisory 는 경고로 내린다. 기준이 없으면(schedule) 전부다.

/**
 * name@version 쌍으로 lockfile 을 만든다. 같은 패키지의 여러 버전은 실제 lockfile 처럼
 * 중첩 경로에 둔다 — 키의 마지막 `node_modules/` 뒤가 패키지명이다.
 */
const lockOf = (pairs) => ({
  packages: Object.fromEntries(
    pairs.map(([n, v]) => [`node_modules/host-${n}-${v}/node_modules/${n}`, reg(n, v)]),
  ),
});

/**
 * npm bulk 대역 — **보낸 버전에 걸리는** advisory 만 돌려준다(스크립트 헤더의 실측 동작).
 * `vulnerable` 은 `{ 패키지명: [{ ...advisory, versions: [걸리는 버전] }] }`.
 */
function bulkStub(vulnerable) {
  const sent = [];
  const fetchImpl = async (url, init) => {
    if (!url.includes('registry.npmjs.org')) throw new Error(`예상 못 한 조회: ${url}`);
    const payload = JSON.parse(init.body);
    sent.push(payload);
    const body = {};
    for (const [name, versions] of Object.entries(payload)) {
      const hits = (vulnerable[name] ?? []).filter((a) => a.versions.some((v) => versions.includes(v)));
      if (hits.length > 0) body[name] = hits.map(({ versions: _hit, ...rest }) => rest);
    }
    return { ok: true, status: 200, json: async () => body };
  };
  return { fetchImpl, sent };
}

const stale = { ...advisory('high', { url: 'https://example.test/stale' }), versions: ['1.0.0'] };
const partial = {
  ...advisory('moderate', { url: 'https://example.test/partial' }),
  versions: ['1.0.0', '1.1.0'],
};

test('introducedPackages 는 기준에 없던 name@version 쌍만 고른다', () => {
  const head = new Map([
    ['kept', new Set(['1.0.0'])],
    ['bumped', new Set(['1.0.0', '1.1.0'])],
    ['fresh', new Set(['3.0.0'])],
  ]);
  const base = new Map([
    ['kept', new Set(['1.0.0'])],
    ['bumped', new Set(['1.0.0'])],
    ['gone', new Set(['9.0.0'])],
  ]);
  assert.deepEqual(
    [...introducedPackages(head, base)].map(([n, v]) => [n, [...v]]),
    [
      ['bumped', ['1.1.0']],
      ['fresh', ['3.0.0']],
    ],
  );
});

test('lockfile 이 그대로인 변경은 들인 버전이 0개다 (거의 모든 push 의 경로)', () => {
  const real = lockfilePackages(readRealLock());
  assert.equal(introducedPackages(real, lockfilePackages(readRealLock())).size, 0);
});

test('의존성을 안 건드린 push 의 advisory 는 실패가 아니라 경고다 (run 41422645526 재현)', async () => {
  const lock = lockOf([
    ['glob', '1.0.0'],
    ['minimatch', '1.0.0'],
  ]);
  const { fetchImpl, sent } = bulkStub({
    glob: [{ ...stale, url: 'https://example.test/glob' }],
    minimatch: [{ ...stale, url: 'https://example.test/minimatch' }],
  });
  const result = await auditLockfile(lock, { baseLock: lock, fetchImpl, attempts: 1 });
  const { blocking, preexisting } = gateFindings(result);
  assert.deepEqual(blocking, []);
  assert.deepEqual(preexisting.map((f) => f.name), ['glob', 'minimatch']);
  assert.equal(result.introduced.versionCount, 0);
  assert.equal(sent.length, 1, '들인 버전이 없는데 다시 물었다');
});

test('기준이 있으면 들인 버전에 걸린 것만 실패다 — 덜 된 수정(취약 → 취약)도 들인 것이다', async () => {
  const base = lockOf([
    ['stale', '1.0.0'],
    ['partial', '1.0.0'],
    ['clean', '1.0.0'],
  ]);
  const head = lockOf([
    ['stale', '1.0.0'], // 그대로 — 기존 버전에 advisory → 경고
    ['partial', '1.1.0'], // 올렸지만 아직 취약 → 이 변경이 들인 취약 버전
    ['clean', '2.0.0'], // 새 버전이지만 깨끗하다
    ['added', '1.0.0'], // 새 패키지, 깨끗하다
  ]);
  const { fetchImpl, sent } = bulkStub({ stale: [stale], partial: [partial] });
  const result = await auditLockfile(head, { baseLock: base, fetchImpl, attempts: 1 });

  const { blocking, preexisting } = gateFindings(result);
  assert.deepEqual(blocking.map((f) => [f.name, f.installedVersions]), [['partial', ['1.1.0']]]);
  assert.deepEqual(preexisting.map((f) => f.name), ['stale']);
  assert.equal(result.introduced.versionCount, 3);
  // 다시 묻는 건 걸린 패키지의 들인 버전뿐이다 — 깨끗한 새 버전과 기존 버전은 싣지 않는다.
  assert.deepEqual(sent[1], { partial: ['1.1.0'] });
  assert.equal(sent.length, 2);
});

test('기준이 없으면 예전처럼 전부 실패 대상이다 (schedule · 로컬 실행)', async () => {
  const head = lockOf([
    ['stale', '1.0.0'],
    ['partial', '1.1.0'],
  ]);
  const { fetchImpl, sent } = bulkStub({ stale: [stale], partial: [partial] });
  const result = await auditLockfile(head, { fetchImpl, attempts: 1 });
  assert.equal(result.introduced, null);
  const { blocking, preexisting } = gateFindings(result);
  assert.deepEqual(blocking.map((f) => f.name).sort(), ['partial', 'stale']);
  assert.deepEqual(preexisting, []);
  assert.equal(sent.length, 1);
});

test('들인 버전이 있어도 전체 질의가 깨끗하면 다시 묻지 않는다 (정상 경로의 비용)', async () => {
  const { fetchImpl, sent } = bulkStub({});
  const result = await auditLockfile(lockOf([['added', '1.0.0']]), {
    baseLock: lockOf([['other', '1.0.0']]),
    fetchImpl,
    attempts: 1,
  });
  assert.deepEqual(result.introduced.findings, []);
  assert.equal(result.introduced.versionCount, 1);
  assert.equal(sent.length, 1);
});

test('들인 버전을 다시 묻다 두 출처가 모두 죽으면 통과가 아니라 실패다 (fail-closed)', async () => {
  let npmCalls = 0;
  const fetchImpl = async (url) => {
    if (url.includes('api.github.com')) throw new Error('github 503');
    npmCalls += 1;
    if (npmCalls > 1) throw new Error('npm timeout');
    return { ok: true, status: 200, json: async () => ({ partial: [advisory('high')] }) };
  };
  await assert.rejects(
    auditLockfile(lockOf([['partial', '1.1.0']]), {
      baseLock: lockOf([['partial', '1.0.0']]),
      fetchImpl,
      attempts: 1,
      backoffMs: () => 0,
    }),
    /두 곳이 모두 실패/,
  );
});

test('gateFindings — 다시 물은 결과와 짝이 안 맞아도 들인 취약점은 경고로 새지 않는다', () => {
  // 두 질의의 출처가 갈리면(npm ↔ GitHub) 같은 advisory 의 제목·주소가 다를 수 있다.
  // 실패 여부는 다시 물은 결과가 정한다 — 짝 맞추기는 경고 목록의 중복 제거에만 쓴다.
  const full = { name: 'p', severity: 'high', title: 'npm 제목', url: 'https://npm.test/1' };
  const recheck = { name: 'p', severity: 'high', title: 'GitHub 제목', url: 'https://gh.test/1' };
  const { blocking } = gateFindings({ findings: [full], introduced: { findings: [recheck] } });
  assert.deepEqual(blocking, [recheck]);

  const same = { ...full };
  const matched = gateFindings({ findings: [full], introduced: { findings: [same] } });
  assert.deepEqual(matched.preexisting, [], '같은 advisory 를 경고에도 한 번 더 실었다');
});

const SHA_A = 'a'.repeat(40);

test('schedule 은 기준이 없다 — 기존 의존성의 새 advisory 를 실패로 잡는 유일한 자리', () => {
  const base = auditBaseFromGithubEvent('schedule', { schedule: '17 4 * * *' });
  assert.equal(base.sha ?? base.branch ?? base.ref ?? null, null);
});

test('push 는 이전 tip 을 기준으로 삼는다 — 여러 커밋을 한 번에 밀어도 전부 범위에 든다', () => {
  assert.equal(auditBaseFromGithubEvent('push', { before: SHA_A, after: 'b'.repeat(40) }).sha, SHA_A);
});

test('새 브랜치 push 나 모양이 틀린 before 는 기준이 없다', () => {
  for (const before of ['0'.repeat(40), 'abc123', SHA_A.toUpperCase(), undefined, 42]) {
    const base = auditBaseFromGithubEvent('push', { before });
    assert.equal(base.sha ?? null, null, String(before));
  }
});

test('PR 은 base sha, dispatch 는 기본 브랜치 tip 을 기준으로 삼는다', () => {
  const pr = auditBaseFromGithubEvent('pull_request', { pull_request: { base: { sha: SHA_A } } });
  assert.equal(pr.sha, SHA_A);
  const dispatch = auditBaseFromGithubEvent('workflow_dispatch', { repository: { default_branch: 'main' } });
  assert.equal(dispatch.branch, 'main');
  // git 인자로 넘어가는 값이다 — 옵션처럼 보이면 받지 않는다.
  const injected = auditBaseFromGithubEvent('workflow_dispatch', {
    repository: { default_branch: '--upload-pack=touch /tmp/x' },
  });
  assert.equal(injected.branch ?? null, null);
});

test('모르는 이벤트나 payload 가 없으면 기준이 없다 (전체 판정으로 떨어진다)', () => {
  for (const [name, event] of [
    ['merge_group', {}],
    [undefined, null],
    ['push', null],
    ['pull_request', {}],
    ['workflow_dispatch', {}],
  ]) {
    const base = auditBaseFromGithubEvent(name, event);
    assert.equal(base.sha ?? base.branch ?? null, null, `${name}`);
    assert.ok(base.why, `${name}: 왜 기준이 없는지 로그에 남길 문장이 없다`);
  }
});

/** git 대역 — 부른 인자를 기록하고, 정해 둔 결과만 돌려준다. */
function gitStub({ shallow = true, fetchOk = true, files = {} } = {}) {
  const calls = [];
  const exec = (cmd, args, opts) => {
    assert.equal(cmd, 'git');
    calls.push({ line: args.join(' '), opts });
    if (args[0] === 'rev-parse') return shallow ? 'true\n' : 'false\n';
    if (args[0] === 'fetch') {
      if (!fetchOk) throw new Error('fatal: could not fetch');
      return '';
    }
    if (args[0] === 'show') {
      if (!(args[1] in files)) throw new Error(`fatal: invalid object name ${args[1]}`);
      return files[args[1]];
    }
    throw new Error(`예상 못 한 git 호출: ${args.join(' ')}`);
  };
  return { exec, lines: () => calls.map((c) => c.line), calls };
}

test('readBaseLockfile — sha 는 가져와서 그 sha 로 읽고, fetch 에는 시간 한도가 있다', () => {
  const git = gitStub({ files: { [`${SHA_A}:package-lock.json`]: '{"packages":{}}' } });
  assert.equal(readBaseLockfile({ sha: SHA_A }, { exec: git.exec }), '{"packages":{}}');
  assert.deepEqual(git.lines(), [
    'rev-parse --is-shallow-repository',
    `fetch --no-tags --depth=1 origin ${SHA_A}`,
    `show ${SHA_A}:package-lock.json`,
  ]);
  const fetchCall = git.calls.find((c) => c.line.startsWith('fetch'));
  assert.ok(fetchCall.opts.timeout > 0, '멈춘 fetch 가 잡을 6시간 붙들 수 있다');
});

test('readBaseLockfile — 완전한 클론에서는 depth 를 붙이지 않는다 (이력을 자르지 않는다)', () => {
  const git = gitStub({ shallow: false, files: { [`${SHA_A}:package-lock.json`]: '{}' } });
  readBaseLockfile({ sha: SHA_A }, { exec: git.exec });
  assert.ok(git.lines().includes(`fetch --no-tags origin ${SHA_A}`), git.lines().join(' | '));
});

test('readBaseLockfile — sha 는 가져오기가 실패해도 이미 있으면 그 커밋으로 읽는다', () => {
  const git = gitStub({ fetchOk: false, files: { [`${SHA_A}:package-lock.json`]: '{}' } });
  assert.equal(readBaseLockfile({ sha: SHA_A }, { exec: git.exec }), '{}');
});

test('readBaseLockfile — 브랜치 가져오기가 실패하면 FETCH_HEAD 를 읽지 않는다 (조용한 통과 차단)', () => {
  // actions/checkout 이 남긴 FETCH_HEAD 는 지금 커밋 자신이다. 그걸 기준으로 읽으면 들인
  // 버전이 0개가 돼, 이 변경이 들인 취약점까지 경고로 내려간다.
  const git = gitStub({ fetchOk: false, files: { 'FETCH_HEAD:package-lock.json': '{"stale":1}' } });
  assert.equal(readBaseLockfile({ branch: 'main' }, { exec: git.exec }), null);
  assert.equal(git.lines().some((l) => l.startsWith('show')), false, git.lines().join(' | '));
});

test('readBaseLockfile — 브랜치는 가져온 뒤 FETCH_HEAD 로 읽는다', () => {
  const git = gitStub({ files: { 'FETCH_HEAD:package-lock.json': '{"main":1}' } });
  assert.equal(readBaseLockfile({ branch: 'main' }, { exec: git.exec }), '{"main":1}');
  assert.ok(git.lines().includes('fetch --no-tags --depth=1 origin main'));
});

test('readBaseLockfile — 로컬 ref 는 가져오지 않고, 못 읽으면 null 이다', () => {
  const git = gitStub({ files: { 'origin/main:package-lock.json': '{}' } });
  assert.equal(readBaseLockfile({ ref: 'origin/main' }, { exec: git.exec }), '{}');
  assert.deepEqual(git.lines(), ['show origin/main:package-lock.json']);

  assert.equal(readBaseLockfile({ ref: 'nope' }, { exec: gitStub().exec }), null);
  assert.equal(readBaseLockfile({}, { exec: gitStub().exec }), null);
});

test('--base 는 github-event 나 git ref 를 받고, 비었거나 옵션처럼 보이면 거부한다', () => {
  assert.equal(parseArgs([]).base, null);
  assert.equal(parseArgs([`--base=${BASE_FROM_GITHUB_EVENT}`]).base, 'github-event');
  assert.equal(parseArgs(['--base=origin/main']).base, 'origin/main');
  assert.throws(() => parseArgs(['--base=']), /--base 값이 올바르지 않다/);
  assert.throws(() => parseArgs(['--base=--upload-pack=x']), /--base 값이 올바르지 않다/);
});

// 알림과 분석이 "이 커밋의 회귀" 와 "기존 의존성의 advisory" 를 섞지 않도록, run 요약이
// 둘을 따로 세고 첫 줄에 기계가 읽는 결과를 남긴다.
const summaryFinding = (name, version, severity = 'high') => ({
  name, severity, title: `${name} problem`, url: `https://example.test/${name}`, installedVersions: [version], vulnerableVersions: '<9',
});

test('auditSummary — push 에서 경고로 지나간 기존 advisory 는 "해결된 것이 아니다" 로 남는다', () => {
  const text = auditSummary({
    blocking: [],
    preexisting: [summaryFinding('old-dep', '3.2.2'), summaryFinding('old-dep', '3.2.2', 'moderate')],
    introduced: { versionCount: 0, findings: [] },
    level: 'moderate',
  });
  assert.match(text.split('\n')[0], /^audit-result: mode=change level=moderate introduced=0 existing_unresolved=2$/);
  assert.match(text, /이 변경이 들인 취약 버전: 0건/);
  assert.match(text, /기존 의존성의 미해결 advisory 2건/);
  assert.match(text, /해결된 것이 아니다/);
  assert.match(text, /`old-dep@3\.2\.2` \[high\]/);
});

test('auditSummary — 이 변경이 들인 취약 버전은 기존 것과 따로 센다', () => {
  const text = auditSummary({
    blocking: [summaryFinding('new-dep', '1.0.0')],
    preexisting: [summaryFinding('old-dep', '3.2.2')],
    introduced: { versionCount: 1, findings: [summaryFinding('new-dep', '1.0.0')] },
    level: 'moderate',
  });
  assert.match(text.split('\n')[0], /introduced=1 existing_unresolved=1$/);
  assert.ok(text.indexOf('new-dep') < text.indexOf('기존 의존성의 미해결 advisory'), '들인 것이 기존 것 목록에 섞였다');
  assert.ok(text.indexOf('old-dep') > text.indexOf('기존 의존성의 미해결 advisory'));
});

test('auditSummary — 기준 없는 run(정기 감사)의 실패는 커밋 회귀가 아니라고 적는다', () => {
  const text = auditSummary({ blocking: [summaryFinding('old-dep', '3.2.2')], preexisting: [], introduced: null, level: 'moderate' });
  assert.match(text.split('\n')[0], /^audit-result: mode=full level=moderate introduced=0 existing_unresolved=1$/);
  assert.match(text, /커밋 회귀가 아니다/);
  assert.doesNotMatch(text, /이 변경이 들인/);

  const clean = auditSummary({ blocking: [], preexisting: [], introduced: null, level: 'moderate' });
  assert.match(clean.split('\n')[0], /existing_unresolved=0$/);
  assert.match(clean, /0건/);
});

test('workflowCommand 는 Actions 안에서만 찍고 메시지·제목을 이스케이프한다', () => {
  const env = { GITHUB_ACTIONS: 'true' };
  assert.equal(
    workflowCommand('warning', 'a: b, c', '50%\r\nnext', env),
    '::warning title=a%3A b%2C c::50%25%0D%0Anext',
  );
  assert.equal(workflowCommand('warning', 't', 'm', {}), null);
});

// ───────────────────── ci.yml 스텝 순서 회귀 가드 ─────────────────────

const AUDIT_JOB = 'dependency-audit';

/**
 * ci.yml 의 한 잡에서 `- name:` / `run:` 쌍을 **선언 순서대로** 뽑는다.
 * 파서가 조용히 0개를 읽으면 아래 검사가 전부 공허해지므로, 호출부에서 개수를
 * 먼저 단언한다.
 */
export function jobRunSteps(yml, jobName) {
  const start = yml.indexOf(`\n  ${jobName}:\n`);
  if (start < 0) return [];
  const rest = yml.slice(start + 1);
  const next = rest.search(/\n {2}[a-z0-9-]+:\n/);
  const block = next < 0 ? rest : rest.slice(0, next);

  const steps = [];
  // `name` 과 `run` 사이의 줄(=`if:` 등)을 통째로 잡아 둔다 — 실행 조건까지 봐야
  // "앞 스텝이 죽으면 이 스텝이 skip 되는가" 를 판정할 수 있다.
  const re = /^ {6}- name: (.+)$\n((?:^ {8}(?!run:).*$\n)*)^ {8}run: (.+)$/gm;
  for (const m of block.matchAll(re)) {
    const cond = /^ {8}if: (.+)$/m.exec(m[2] ?? '');
    steps.push({ name: m[1].trim(), if: cond ? cond[1].trim() : null, run: m[3].trim() });
  }
  return steps;
}

/**
 * 오프라인 가드 **허용목록**. 분류를 denylist(=네트워크 스크립트 열거)로 짜면 안 된다:
 * 사고 당시의 첫 스텝은 `npm audit` 이었고, 스크립트 이름 목록으로는 그게 네트워크
 * 스텝인 줄 몰라 가드가 통째로 공허하게 통과한다(실제로 이 파일 초안이 그랬다).
 *
 * 그래서 반대로 간다 — 여기 적힌 것만 오프라인이고 **나머지는 전부 네트워크로
 * 간주**한다. 새 오프라인 가드를 추가하면 이 목록에도 넣어야 하고, 그 강제가 곧
 * "새 가드를 네트워크 스텝 앞에 두라" 는 리마인더가 된다.
 */
const OFFLINE_GUARD_SCRIPTS = [
  'audit-install-scripts.mjs',
  'audit-action-pins.mjs',
  'audit-ci-branch-coverage.mjs',
  'audit-cron-coverage.mjs',
];
const isOfflineStep = (step) =>
  OFFLINE_GUARD_SCRIPTS.some((s) => step.run.includes(s)) ||
  // audit-published-deps 는 --offline 일 때만 오프라인이다.
  (step.run.includes('audit-published-deps.mjs') && step.run.includes('--offline'));

test('ci.yml 의 dependency-audit 잡 스텝을 실제로 읽어낸다 (파서 공허성 차단)', () => {
  const steps = jobRunSteps(readCi(), AUDIT_JOB);
  assert.ok(
    steps.length >= 7,
    `run 스텝을 ${steps.length}개만 읽었다 — 파서가 깨지면 아래 순서 검사가 전부 공허하게 통과한다`,
  );
  assert.ok(
    steps.some((s) => s.run.includes('audit-install-scripts.mjs')),
    `install-script 가드 스텝을 못 읽었다: ${steps.map((s) => s.run).join(' | ')}`,
  );
});

/** 첫 네트워크 스텝 뒤에 남아 있는 오프라인 가드들. 있으면 그게 곧 결함이다. */
function strandedOfflineGuards(steps) {
  const firstNetwork = steps.findIndex((s) => !isOfflineStep(s));
  if (firstNetwork < 0) return null; // 네트워크 스텝이 하나도 없다
  return steps.slice(firstNetwork + 1).filter(isOfflineStep);
}

test('네트워크 감사보다 뒤에 오프라인 가드가 남아 있으면 안 된다', () => {
  const steps = jobRunSteps(readCi(), AUDIT_JOB);
  const stranded = strandedOfflineGuards(steps);
  assert.notEqual(stranded, null, '네트워크 감사 스텝이 아예 없다 — 취약점 게이트가 사라졌다');
  assert.deepEqual(
    stranded.map((s) => s.name),
    [],
    '네트워크 스텝이 죽으면 이 오프라인 가드들이 skipped 된다 — 앞으로 옮길 것 (ticket 1019e57d)',
  );
});

test('사고 당시의 실제 ci.yml 을 넣으면 이 가드가 FAIL 한다 (가드의 공허성 차단)', () => {
  // affb2266 의 dependency-audit 잡을 그대로 재현한다 — 첫 스텝이 `npm audit` 이고
  // 오프라인 가드 5종이 그 뒤에 줄줄이 있었다. 이 형태를 못 잡으면 가드가 무의미하다.
  const broken = `
  ${AUDIT_JOB}:
    name: dependency audit
    steps:
      - name: npm audit (moderate 이상 실패)
        run: npm audit --audit-level=moderate
      - name: install-script 허용목록 가드
        run: node scripts/audit-install-scripts.mjs
      - name: 액션 SHA 고정 가드
        run: node scripts/audit-action-pins.mjs
      - name: 발행 패키지 선언 범위 가드
        run: node scripts/audit-published-deps.mjs --offline

  other-job:
`;
  const steps = jobRunSteps(broken, AUDIT_JOB);
  assert.equal(steps.length, 4, '픽스처 파싱이 안 됐다');
  assert.deepEqual(
    strandedOfflineGuards(steps).map((s) => s.name),
    ['install-script 허용목록 가드', '액션 SHA 고정 가드', '발행 패키지 선언 범위 가드'],
    '깨진 순서를 넣었는데도 가드가 아무것도 못 잡는다 — 검사가 공허하다',
  );
});

test('모르는 명령은 오프라인으로 가정하지 않는다 (분류가 fail-closed)', () => {
  // `npm audit` 처럼 목록에 없는 명령을 오프라인으로 취급하면 가드가 통째로 공허해진다.
  assert.equal(isOfflineStep({ name: 'x', run: 'npm audit --audit-level=moderate' }), false);
  assert.equal(isOfflineStep({ name: 'x', run: 'curl https://example.test' }), false);
  assert.equal(isOfflineStep({ name: 'x', run: 'node scripts/audit-published-deps.mjs' }), false);
  assert.equal(
    isOfflineStep({ name: 'x', run: 'node scripts/audit-published-deps.mjs --offline' }),
    true,
  );
  assert.equal(isOfflineStep({ name: 'x', run: 'node scripts/audit-cron-coverage.mjs' }), true);
});

/**
 * 앞 스텝이 실패해도 이 스텝이 자기 판정을 내는가. GitHub Actions 의 기본 동작은
 * "앞 스텝 실패 → 뒤 스텝 skip" 이라, 조건이 없으면 가드끼리 서로를 침묵시킨다.
 * `always()` 는 취소된 워크플로까지 돌리므로 `!cancelled()` 만 인정한다.
 */
const runsIndependently = (step) => step.if != null && /!\s*cancelled\(\)/.test(step.if);

test('dependency-audit 의 모든 가드 스텝은 앞 스텝 실패와 무관하게 실행된다', () => {
  // 순서를 고쳐도 남아 있던 결합(ticket 1019e57d 의 후속). 실측: 배포 브랜치 삭제로
  // 스텝 10 이 매일 죽자 그 뒤의 `발행 트리 재감사` 가 9일 넘게 skipped 였다 —
  // `npm i -g` 경로(= lockfile 을 읽지 않는 축)의 유일한 시간축 검사가 침묵한 것이다.
  const steps = jobRunSteps(readCi(), AUDIT_JOB);
  assert.ok(steps.length >= 7, `run 스텝을 ${steps.length}개만 읽었다 — 검사가 공허해진다`);
  assert.deepEqual(
    steps.filter((s) => !runsIndependently(s)).map((s) => s.name),
    [],
    '이 스텝들은 앞 가드가 실패하면 skipped 된다 — `if: ${{ !cancelled() }}` 를 붙일 것',
  );
});

test('현재 ci.yml 에서 if 조건을 실제로 읽어낸다 (파서 공허성 차단)', () => {
  // `if:` 를 못 읽으면 위 검사는 "전부 조건 없음" 이 아니라 조용히 반대로 깨진다.
  const steps = jobRunSteps(readCi(), AUDIT_JOB);
  const scheduled = steps.filter((s) => s.if && s.if.includes('schedule'));
  assert.ok(
    scheduled.length >= 2,
    `schedule 전용 스텝의 if 를 못 읽었다: ${JSON.stringify(steps.map((s) => s.if))}`,
  );
  // schedule 전용 스텝도 독립 실행 조건을 함께 갖고 있어야 한다.
  assert.deepEqual(scheduled.filter((s) => !runsIndependently(s)).map((s) => s.name), []);
});

test('조건 없는 스텝을 넣으면 독립성 가드가 FAIL 한다 (가드의 공허성 차단)', () => {
  const coupled = `
  ${AUDIT_JOB}:
    name: dependency audit
    steps:
      - name: 배포 브랜치 lockfile 재감사 (schedule 전용)
        if: github.event_name == 'schedule'
        run: node scripts/audit-deploy-branch-deps.mjs
      - name: 발행 트리 재감사 (schedule 전용)
        if: github.event_name == 'schedule'
        run: node scripts/audit-published-deps.mjs

  other-job:
`;
  const steps = jobRunSteps(coupled, AUDIT_JOB);
  assert.equal(steps.length, 2, '픽스처 파싱이 안 됐다');
  assert.deepEqual(
    steps.filter((s) => !runsIndependently(s)).map((s) => s.name),
    ['배포 브랜치 lockfile 재감사 (schedule 전용)', '발행 트리 재감사 (schedule 전용)'],
    '결합된 스텝을 넣었는데 가드가 아무것도 못 잡는다 — 검사가 공허하다',
  );
  // `always()` 는 취소까지 돌리므로 인정하지 않는다.
  assert.equal(runsIndependently({ name: 'x', if: 'always()' }), false);
  assert.equal(runsIndependently({ name: 'x', if: '${{ !cancelled() }}' }), true);
  assert.equal(runsIndependently({ name: 'x', if: null }), false);
});

test('ci.yml 은 취약점 게이트로 audit-lockfile-advisories.mjs 를 돌린다', () => {
  const steps = jobRunSteps(readCi(), AUDIT_JOB);
  const gate = steps.find((s) => s.run.includes('audit-lockfile-advisories.mjs'));
  assert.ok(gate, '취약점 감사 스텝이 없다');
  assert.match(gate.run, /--audit-level=moderate/, '문턱이 moderate 가 아니다');
});

test('취약점 게이트는 이벤트 기준으로 판정한다 — 무관한 push 가 advisory 공개로 red 가 되지 않게', () => {
  const gate = jobRunSteps(readCi(), AUDIT_JOB).find((s) =>
    s.run.includes('audit-lockfile-advisories.mjs'),
  );
  assert.ok(gate, '취약점 감사 스텝이 없다');
  assert.match(gate.run, new RegExp(`--base=${BASE_FROM_GITHUB_EVENT}(\\s|$)`));
});

test('취약점 게이트는 schedule 에서도 돈다 — 기존 의존성의 새 advisory 를 실패로 잡는 유일한 자리', () => {
  // push · PR 은 그 변경이 들인 버전만 실패시킨다. 이 스텝이 schedule 에서 빠지면 기존
  // 의존성에 새로 공개된 advisory 는 어디서도 실패로 잡히지 않는다(경고만 남는다).
  const gate = jobRunSteps(readCi(), AUDIT_JOB).find((s) =>
    s.run.includes('audit-lockfile-advisories.mjs'),
  );
  assert.ok(gate, '취약점 감사 스텝이 없다');
  assert.ok(runsIndependently(gate), `조건이 바뀌었다: ${gate.if}`);
  assert.doesNotMatch(gate.if, /schedule/, `schedule 에서 이 스텝이 빠진다: ${gate.if}`);
});

/** 전체-줄 주석을 걷어낸 ci.yml. 이 저장소의 ci.yml 주석은 전부 전체-줄 형식이다. */
function ciWithoutComments() {
  return readCi()
    .split('\n')
    .filter((l) => !/^\s*#/.test(l));
}

test('ci.yml 에 `npm audit` 직접 호출이 다시 들어오지 않는다', () => {
  // 되돌아가면 죽은 quick 엔드포인트 폴백 경로로 복귀한다 (ticket 1019e57d).
  //
  // `run:` 한 줄만 보면 안 된다 — 여러 줄 `run: |` 블록 안에 넣으면 그대로 빠져나간다.
  // ci.yml 에는 실제로 그런 블록이 있다(agent-manager-flake-repro 의 pwsh 스크립트).
  // 그래서 주석만 걷어내고 **본문 전체**를 훑는다.
  const offenders = ciWithoutComments().filter((l) => /\bnpm audit\b/.test(l));
  assert.deepEqual(offenders, []);
});

test('그 스캔은 여러 줄 run 블록 안의 호출도 잡는다 (가드의 공허성 차단)', () => {
  // 위 검사가 실제로 FAIL 할 수 있는지 — `run:` 줄 정규식만 쓰던 초안은 이 형태를
  // 통째로 놓쳤다.
  const inBlock = ['      - name: x', '        run: |', '          npm ci', '          npm audit --audit-level=moderate'];
  const legacyRunLineOnly = inBlock.filter((l) => /^\s*run:.*\bnpm audit\b/.test(l));
  assert.deepEqual(legacyRunLineOnly, [], '픽스처가 구 정규식에 걸려버려 대조가 성립하지 않는다');

  const scanned = inBlock.filter((l) => !/^\s*#/.test(l)).filter((l) => /\bnpm audit\b/.test(l));
  assert.deepEqual(scanned, ['          npm audit --audit-level=moderate']);
});

test('주석 안의 `npm audit` 언급은 오탐하지 않는다', () => {
  // 이 저장소의 ci.yml 은 왜 `npm audit` 을 쓰지 않는지를 주석으로 길게 설명한다.
  // 그걸 위반으로 읽으면 가드가 영구 red 가 된다.
  assert.ok(readCi().includes('npm audit'), '주석에서조차 npm audit 언급이 사라졌다 — 픽스처 전제 확인');
  assert.deepEqual(ciWithoutComments().filter((l) => /\bnpm audit\b/.test(l)), []);
});
