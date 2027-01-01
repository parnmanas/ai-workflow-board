import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { APK, fingerprint, github, isApkInput, parseVersion, planRelease, publishDraft, releaseMetadata, verifyApk } from '../android-release.mjs';

const commit = 'a'.repeat(40);
const inputFingerprint = 'b'.repeat(64);
const args = { commit, inputFingerprint, sourceVersion: { code: 12, name: '2.2.0' }, releases: [], baseline: { tag: 'android-v2.1.0', versionCode: 11, fingerprint: 'c'.repeat(64) } };

test('only native APK inputs count, including build dependencies and wrapper', () => {
  for (const file of ['app/src/main/AndroidManifest.xml', 'app/src/main/java/Main.java', 'app/src/main/res/raw/tone.mp3', 'app/build.gradle', 'gradle/wrapper/gradle-wrapper.properties', 'settings.gradle']) {
    assert.equal(isApkInput(`apps/android/${file}`), true, file);
  }
  for (const file of ['docs/android-app.md', 'apps/client/src/native/androidBridge.ts', 'apps/server/src/main.ts', 'apps/android/README.md', 'apps/android/app/src/test/java/Test.java', 'apps/android/app/src/androidTest/java/Test.java', 'apps/android/local.properties', 'apps/android/app/build/outputs/foo.apk']) {
    assert.equal(isApkInput(file), false, file);
  }
});

test('fingerprints compare contents: web/test edits and native reverts skip, native deletion changes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'awb-apk-test-'));
  const previous = process.cwd();
  // Started by a git hook, git would take the repository of that hook for this one.
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete process.env[name];
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  try {
    git('init'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.test');
    mkdirSync(join(dir, 'apps/android/app/src/main'), { recursive: true });
    writeFileSync(join(dir, 'apps/android/app/src/main/app.java'), 'original');
    writeFileSync(join(dir, 'apps/android/build.gradle'), 'build');
    git('add', '.'); git('commit', '-m', 'native');
    process.chdir(dir);
    const initial = fingerprint('HEAD');
    writeFileSync(join(dir, 'web.ts'), 'web change');
    writeFileSync(join(dir, 'apps/android/README.md'), 'docs');
    git('add', '.'); git('commit', '-m', 'web');
    assert.equal(fingerprint('HEAD'), initial);
    writeFileSync(join(dir, 'apps/android/app/src/main/app.java'), 'changed');
    git('add', '.'); git('commit', '-m', 'change');
    assert.notEqual(fingerprint('HEAD'), initial);
    writeFileSync(join(dir, 'apps/android/app/src/main/app.java'), 'original');
    git('add', '.'); git('commit', '-m', 'revert');
    assert.equal(fingerprint('HEAD'), initial);
    git('rm', 'apps/android/app/src/main/app.java'); git('commit', '-m', 'delete');
    assert.notEqual(fingerprint('HEAD'), initial);
  } finally { process.chdir(previous); rmSync(dir, { recursive: true, force: true }); }
});

test('legacy and property-overridden Gradle versions bootstrap without a source bump', () => {
  assert.deepEqual(parseVersion("// previous versionCode 1–3\nversionCode 11\nversionName '2.1.0'"), { code: 11, name: '2.1.0' });
  assert.deepEqual(parseVersion("versionCode providers.gradleProperty('awbVersionCode').getOrElse('12').toInteger()\nversionName providers.gradleProperty('awbVersionName').getOrElse('2.2.0')"), { code: 12, name: '2.2.0' });
  assert.throws(() => parseVersion('no version'));
});

test('initial native change publishes code 12; unchanged input does not build', () => {
  assert.equal(planRelease(args).versionCode, 12);
  assert.equal(planRelease({ ...args, baseline: { ...args.baseline, fingerprint: inputFingerprint } }).build, false);
});

test('version increases past published and abandoned draft versions', () => {
  const releases = [{ tag_name: 'android-build-15', draft: true }];
  assert.equal(planRelease({ ...args, releases }).versionCode, 16);
});

test('retry reuses only a draft for this exact source; successful publish becomes a no-op', () => {
  const plan = planRelease(args);
  const draft = { tag_name: plan.tag, draft: true, meta: plan };
  assert.deepEqual(planRelease({ ...args, releases: [draft] }), plan);
  assert.equal(planRelease({ ...args, commit: 'd'.repeat(40), releases: [draft] }).versionCode, 13);
  assert.equal(planRelease({ ...args, baseline: plan }).build, false);
});

test('release metadata must match its tag and valid identity', () => {
  const plan = planRelease(args);
  const release = { tag_name: plan.tag, body: `notes\n<!-- awb-android-release:${JSON.stringify(plan)} -->` };
  assert.deepEqual(releaseMetadata(release), plan);
  assert.throws(() => releaseMetadata({ ...release, tag_name: 'android-build-99' }));
  assert.equal(releaseMetadata({ body: 'legacy release' }), null);
});

test('wrong package, version, unsigned APK and changed signing key cannot publish', () => {
  const plan = planRelease(args);
  const cert = 'a'.repeat(64);
  const badging = `package: name='com.parnmanas.awb' versionCode='12' versionName='2.2.0+12'`;
  const signatures = `Signer #1 certificate SHA-256 digest: ${cert}`;
  verifyApk(badging, signatures, plan, cert);
  assert.throws(() => verifyApk(badging.replace('12', '11'), signatures, plan, cert));
  assert.throws(() => verifyApk(badging.replace('com.parnmanas.awb', 'another.app'), signatures, plan, cert));
  assert.throws(() => verifyApk(badging, '', plan, cert));
  assert.throws(() => verifyApk(badging, signatures, plan, 'b'.repeat(64)));
  assert.throws(() => verifyApk(badging, signatures + '\n' + signatures.replace('#1', '#2'), plan, cert));
  assert.throws(() => verifyApk(badging.replace('2.2.0', '2.3.0'), signatures, plan, cert));
});

const manifestName = 'awb-android-release.json';
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const root = 'repos/test/repo/releases';
const byId = `${root}/42`;
const latest = `${root}/latest`;
const list = `${root}?per_page=100`;
const refs = 'repos/test/repo/git/matching-refs/tags/android-build-12';
const upload = `https://uploads.github.com/${byId}/assets?name=`;
const httpError = (status) => Object.assign(new Error('gh failed'), { stderr: `gh: request failed (HTTP ${status})` });

// Exercise the actual gh arguments with an in-memory GitHub state. No token, SDK or network required.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'awb-apk-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifest = { ...planRelease(args), apkSha256: hash('signed apk'), certificateSha256: 'f'.repeat(64) };
  writeFileSync(join(dir, APK), 'signed apk');
  writeFileSync(join(dir, manifestName), JSON.stringify(manifest));
  function asset(name) {
    const bytes = readFileSync(join(dir, name));
    return { name, state: 'uploaded', size: bytes.length, digest: `sha256:${hash(bytes)}` };
  }
  const draft = {
    id: 42, draft: true, prerelease: false, published_at: null, tag_name: manifest.tag, target_commitish: commit,
    body: `<!-- awb-android-release:${JSON.stringify(manifest)} -->`, assets: [asset(APK), asset(manifestName)],
  };
  const previous = { id: 41, tag_name: 'android-build-11', draft: false };
  const calls = [];
  const state = { release: draft, previous, manifest, dir, calls, intercept: (_, respond) => respond() };
  const execute = (command, argv) => {
    assert.equal(command, 'gh');
    assert.deepEqual(argv.slice(0, 2), ['api', '--method']);
    const [, , method, path, ...flags] = argv;
    const call = { method, path, flags };
    calls.push(call);
    const body = flags.find((flag) => flag.startsWith('body='))?.slice(5);
    const respond = () => {
      const r = state.release;
      if (method === 'GET') {
        if (path === list) return [r ? [r] : []];
        if (path === byId) return r;
        if (path === latest) return r?.draft ? previous : r;
        if (path === refs) return r?.draft ? [] : [{ ref: 'refs/tags/' + manifest.tag, object: { type: 'commit', sha: commit } }];
        if (path.includes('/releases/tags/')) throw httpError(404);
      }
      if (method === 'POST' && path === root) {
        assert.equal(r, null);
        assert.ok(flags.includes('draft=true') && flags.includes('target_commitish=' + commit));
        assert.ok(flags.includes('tag_name=' + manifest.tag));
        return state.release = { ...draft, assets: [], body };
      }
      if (method === 'POST' && path.startsWith(upload)) {
        const name = path.slice(upload.length);
        assert.equal(flags[flags.indexOf('--input') + 1], join(dir, name));
        assert.ok(r.draft && !r.assets.some((a) => a.name === name));
        r.assets.push(asset(name));
        return r.assets.at(-1);
      }
      if (method === 'DELETE' && path === root + '/assets/99') {
        assert.ok(r.draft);
        r.assets = r.assets.filter((a) => a.id !== 99);
        return null;
      }
      if (method === 'PATCH' && path === byId) {
        assert.ok(r.draft);
        assert.deepEqual(flags, ['-F', 'draft=false', '-F', 'prerelease=false', '-f', 'make_latest=true', '-f', 'body=' + body]);
        assert.deepEqual(releaseMetadata({ ...r, body }), manifest);
        return Object.assign(r, { draft: false, published_at: '2026-10-01T00:00:00Z', body });
      }
      assert.fail(`Unexpected request ${method} ${path}`);
    };
    return JSON.stringify(state.intercept(call, respond));
  };
  const api = github('test/repo', { execute, pause: async () => {} });
  state.publish = async (recoveryId) => publishDraft(api, await api.list(), manifest, dir, recoveryId);
  state.writes = () => calls.filter((c) => c.method !== 'GET').map((c) => c.method + ' ' + c.path);
  return state;
}

test('new draft: uploads and PATCH use the ID even when the pending tag endpoint returns 404', async (t) => {
  const s = fixture(t);
  s.release = null;
  assert.equal(await s.publish(), 42);
  assert.deepEqual(s.writes(), ['POST ' + root, 'POST ' + upload + APK, 'POST ' + upload + manifestName, 'PATCH ' + byId]);
  assert.ok(!s.calls.some((c) => c.path.includes('/releases/tags/')));
  assert.equal(s.release.draft, false);
});

test('existing draft keeps verified files and uploads only the missing file', async (t) => {
  const s = fixture(t);
  s.release.assets.pop();
  await s.publish();
  assert.deepEqual(s.writes(), ['POST ' + upload + manifestName, 'PATCH ' + byId]);
});

test('recovery requires the original ID, both local files and both remote digests', async (t) => {
  const s = fixture(t);
  await assert.rejects(s.publish(43), /Expected existing draft/);
  s.release.assets.pop();
  await assert.rejects(s.publish(42), /both assets/);
  writeFileSync(join(s.dir, APK), 'corrupt');
  await assert.rejects(s.publish(42), /Local release file mismatch/);
  rmSync(join(s.dir, APK));
  await assert.rejects(s.publish(42), /ENOENT/);
  assert.deepEqual(s.writes(), []);
});

test('an older matching draft cannot displace a newer Android release', async (t) => {
  const s = fixture(t);
  const higher = { tag_name: 'android-build-14', draft: false };
  const releases = [{ ...s.release, meta: s.manifest }, higher];
  assert.equal(planRelease({ ...args, releases }).versionCode, 15);
  s.intercept = ({ path }, respond) => path === list ? [releases] : respond();
  await assert.rejects(s.publish(42), /higher Android/);
  assert.deepEqual(s.writes(), []);
});

test('never write to a published, unrelated, malformed or ambiguous draft', async (t) => {
  for (const change of [
    { draft: false }, { prerelease: true }, { target_commitish: 'd'.repeat(40) },
    { meta: { commit: 'd'.repeat(40) } }, { meta: { fingerprint: 'f'.repeat(64) } },
    { meta: { versionName: '2.5.0+12' } }, { meta: { certificateSha256: 'e'.repeat(64) } },
    { meta: { apkSha256: '9'.repeat(64) } }, { assets: [{ name: 'unexpected' }] },
  ]) {
    const s = fixture(t);
    if (change.meta) s.release.body = `<!-- awb-android-release:${JSON.stringify({ ...s.manifest, ...change.meta })} -->`;
    else Object.assign(s.release, change);
    await assert.rejects(s.publish(), /published|mismatch|Unexpected assets/);
    assert.deepEqual(s.writes(), []);
  }
});

test('pin the ID and recheck the draft, tag commit and latest version immediately before PATCH', async (t) => {
  for (const [path, replacement] of [
    [byId, { id: 999 }], [byId, { tag_name: 'android-build-15' }], [byId, { draft: false }],
    [refs, [{ ref: 'refs/tags/android-build-12', object: { type: 'commit', sha: 'd'.repeat(40) } }]],
    [latest, { id: 50, tag_name: 'android-build-15' }],
  ]) {
    const s = fixture(t);
    s.intercept = (c, respond) => c.path === path ? replacement : respond();
    await assert.rejects(s.publish(42), /mismatch|published|Unexpected commit|already at/);
    assert.deepEqual(s.writes(), []);
  }
});

test('bad size, hash, state or missing digest blocks publication without clobbering', async (t) => {
  for (const change of [{ size: 0 }, { digest: 'sha256:bad' }, { state: 'failed' }, { digest: null }]) {
    const s = fixture(t);
    Object.assign(s.release.assets[1], change);
    await assert.rejects(s.publish(), /asset verification failed|Timed out/);
    assert.deepEqual(s.writes(), []);
  }
});

test('403 and 404 identify the failed request without retries or fallback creation', async (t) => {
  for (const code of [403, 404]) {
    for (const [method, path] of [['GET', list], ['GET', byId], ['PATCH', byId]]) {
      const s = fixture(t);
      const matches = (c) => c.method === method && c.path === path;
      s.intercept = (c, respond) => { if (matches(c)) throw httpError(code); return respond(); };
      await assert.rejects(s.publish(), (error) => error.message.includes(method + ' ' + path) && error.message.includes('HTTP ' + code));
      assert.equal(s.calls.filter(matches).length, 1);
      assert.equal(s.writes().length, method === 'PATCH' ? 1 : 0);
    }
  }
});

test('5xx reads and writes are bounded, and only a reverified draft can retry PATCH', async (t) => {
  const s = fixture(t);
  let failures = 0;
  s.intercept = ({ method, path }, respond) => {
    if (path === list && failures === 0 || method === 'PATCH' && failures === 1) {
      failures++;
      throw httpError(503);
    }
    return respond();
  };
  await s.publish();
  assert.deepEqual(s.writes(), ['PATCH ' + byId, 'PATCH ' + byId]);
  const indexes = s.calls.flatMap((c, i) => c.method === 'PATCH' ? [i] : []);
  assert.ok(s.calls.slice(indexes[0] + 1, indexes[1]).some((c) => c.path === byId && c.method === 'GET'));

  for (const method of ['GET', 'PATCH']) {
    const failed = fixture(t);
    failed.intercept = (c, respond) => { if (c.method === method) throw httpError(502); return respond(); };
    await assert.rejects(failed.publish(), /HTTP 502|Timed out/);
    assert.equal(failed.calls.filter((c) => c.method === method).length, 3);
  }
});

test('lost create, upload and publish responses reconcile by reading state; no write is repeated', async (t) => {
  const s = fixture(t);
  s.release = null;
  s.intercept = ({ method }, respond) => {
    const result = respond();
    if (method === 'POST') throw new Error('unexpected EOF');
    if (method === 'PATCH') throw httpError(502);
    return result;
  };
  await s.publish();
  assert.deepEqual(s.writes(), ['POST ' + root, 'POST ' + upload + APK, 'POST ' + upload + manifestName, 'PATCH ' + byId]);
});

test('a lost create with no visible draft times out without creating a duplicate', async (t) => {
  const s = fixture(t);
  s.release = null;
  s.intercept = ({ method }, respond) => {
    if (method === 'POST') throw new Error('error connecting to api.github.com');
    return respond();
  };
  await assert.rejects(s.publish(), /created draft/);
  assert.deepEqual(s.writes(), ['POST ' + root]);
});

test('a stale asset view after timeout and a duplicate-name response still require the correct digest', async (t) => {
  for (const corrupt of [false, true]) {
    const s = fixture(t);
    s.release.assets.pop();
    const before = structuredClone(s.release);
    let uploads = 0;
    s.intercept = ({ method, path }, respond) => {
      if (method === 'POST') {
        if (++uploads > 1) throw httpError(422);
        respond();
        if (corrupt) s.release.assets.at(-1).digest = 'sha256:wrong';
        throw new Error('socket hang up');
      }
      if (path === byId && uploads === 1) return before;
      return respond();
    };
    if (corrupt) await assert.rejects(s.publish(), /verification failed/);
    else await s.publish();
    assert.equal(s.release.draft, corrupt);
    assert.equal(uploads, 2);
  }
});

test('a concurrent publication or replacement seen in the final list prevents PATCH', async (t) => {
  for (const change of [{ id: 99 }, { draft: false }, { target_commitish: 'd'.repeat(40) }]) {
    const s = fixture(t);
    let lists = 0;
    s.intercept = ({ path }, respond) => {
      if (path === list && ++lists === 2) return [[{ ...s.release, ...change }]];
      return respond();
    };
    await assert.rejects(s.publish(), /mismatch|published/);
    assert.deepEqual(s.writes(), []);
  }
});

test('a 502 placeholder can be removed by asset ID only on the same draft', async (t) => {
  const s = fixture(t);
  s.release.assets.pop();
  let failed = false;
  s.intercept = ({ method }, respond) => {
    if (!failed && method === 'POST') {
      failed = true;
      s.release.assets.push({ id: 99, name: manifestName, size: 0, state: 'starter' });
      throw httpError(502);
    }
    return respond();
  };
  await s.publish();
  assert.deepEqual(s.writes(), ['POST ' + upload + manifestName, 'DELETE ' + root + '/assets/99',
    'POST ' + upload + manifestName, 'PATCH ' + byId]);
});

test('failure artifact is gated on verification and allowlists only the APK and manifest', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/publish-android.yml', import.meta.url), 'utf8');
  const step = workflow.slice(workflow.indexOf('      - name: Preserve verified APK')).split('\n      - ')[0];
  assert.match(step, /if: failure\(\) && steps\.publish\.outputs\.verified == 'true'/);
  const paths = step.match(/path: \|\n((?: {12}.+\n)+)/)[1].trim().split(/\n\s*/);
  assert.deepEqual(paths, [APK, manifestName].map((name) => '${{ runner.temp }}/android-release/' + name));
});

test('delayed ID, Latest and tag views converge without repeating a successful PATCH', async (t) => {
  const s = fixture(t);
  const before = structuredClone(s.release);
  const delays = new Map([[byId, 2], [latest, 2], [refs, 1]]);
  s.intercept = ({ method, path }, respond) => {
    if (method === 'GET' && !s.release.draft && delays.get(path)) {
      delays.set(path, delays.get(path) - 1);
      return path === byId ? before : path === latest ? s.previous : [];
    }
    return respond();
  };
  assert.equal(await s.publish(42), 42);
  assert.deepEqual(s.writes(), ['PATCH ' + byId]);
  assert.deepEqual([...delays.values()], [0, 0, 0]);
});

test('wrong PATCH ID, a non-public ID view, or stale Latest cannot report success', async (t) => {
  for (const [method, path, change] of [
    ['PATCH', byId, { id: 999 }], ['GET', byId, { prerelease: true }], ['GET', byId, { published_at: null }],
    ['GET', latest, { id: 41 }], ['GET', latest, { draft: true }], ['GET', latest, { assets: [] }],
  ]) {
    const s = fixture(t);
    s.intercept = (c, respond) => {
      const result = respond();
      return !s.release.draft && c.method === method && c.path === path ? { ...result, ...change } : result;
    };
    await assert.rejects(s.publish(), /mismatch|Timed out/);
    assert.deepEqual(s.writes(), ['PATCH ' + byId]);
  }
});
