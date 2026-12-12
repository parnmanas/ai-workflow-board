#!/usr/bin/env node
// Scheduled APK releases. No npm dependencies; only git, gh and Android build-tools.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';

export const APK = 'awb-android.apk';
const MANIFEST = 'awb-android-release.json';
const MARKER = /<!-- awb-android-release:(\{[^\n]+\}) -->/;
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const run = (command, args) => execFileSync(command, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).trim();
const git = (...args) => run('git', args);
const normalize = (s) => String(s || '').replace(/:/g, '').trim().toLowerCase();
const buildNumber = (release) => Number(release.tag_name?.match(/^android-build-(\d+)$/)?.[1] || 0);

export function isApkInput(path) {
  return path.startsWith('apps/android/')
    && !/\/(?:src\/(?:test|androidTest)|build|\.gradle|\.idea)\//.test(path)
    && !/(?:\.md|\.iml|\.apk|\.aab)$/.test(path)
    && !/(?:^|\/)(?:\.gitignore|local\.properties)$/.test(path);
}

export function fingerprint(ref) {
  // Compare tracked input contents, not commit timestamps: web changes and reverted changes are no-ops.
  const entries = git('ls-tree', '-r', '-z', ref, '--', 'apps/android').split('\0')
    .filter((entry) => entry && isApkInput(entry.slice(entry.indexOf('\t') + 1)));
  if (!entries.length) throw new Error(`No Android build inputs at ${ref}`);
  return sha256(entries.sort().join('\0'));
}

export function parseVersion(gradle) {
  const code = gradle.match(/^\s*versionCode\s+(\d+)/m)?.[1]
    ?? gradle.match(/^\s*versionCode[^\n]*getOrElse\('(\d+)'\)/m)?.[1];
  const name = gradle.match(/^\s*versionName\s+'([^']+)'/m)?.[1]
    ?? gradle.match(/^\s*versionName[^\n]*getOrElse\('([^']+)'\)/m)?.[1];
  if (!code || !name || !/^\d+\.\d+(?:\.\d+)?$/.test(name)) throw new Error('Cannot read Android source version');
  return { code: Number(code), name };
}

export function releaseMetadata(release) {
  const match = release.body?.match(MARKER);
  if (!match) return null;
  const meta = JSON.parse(match[1]);
  if (meta.schema !== 1 || !/^[a-f0-9]{64}$/.test(meta.fingerprint)
    || !/^[a-f0-9]{40}$/.test(meta.commit) || !Number.isSafeInteger(meta.versionCode)
    || meta.versionCode < 1 || meta.versionCode > 2100000000
    || !/^\d+\.\d+(?:\.\d+)?\+\d+$/.test(meta.versionName) || !meta.versionName.endsWith(`+${meta.versionCode}`)
    || release.tag_name !== `android-build-${meta.versionCode}` || meta.tag !== release.tag_name) {
    throw new Error(`Invalid APK release metadata: ${release.tag_name}`);
  }
  return meta;
}

export function planRelease({ commit, inputFingerprint, sourceVersion, releases, baseline }) {
  if (baseline?.fingerprint === inputFingerprint) return { build: false, reason: 'Android build inputs are unchanged', baseline: baseline.tag };
  // A failed upload stays a draft. Reuse its version only for the same source revision.
  const highest = Math.max(sourceVersion.code - 1, baseline?.versionCode || 0, ...releases.map(buildNumber));
  const pending = releases.find((r) => r.draft && r.meta?.versionCode === highest
    && highest >= sourceVersion.code && highest > (baseline?.versionCode || 0)
    && r.meta.fingerprint === inputFingerprint && r.meta.commit === commit);
  const versionCode = pending?.meta.versionCode ?? highest + 1;
  if (versionCode > 2100000000) throw new Error('Android versionCode limit exceeded');
  return {
    build: true, schema: 1, commit, fingerprint: inputFingerprint, versionCode,
    versionName: `${sourceVersion.name}+${versionCode}`,
    tag: `android-build-${versionCode}`, baseline: baseline?.tag ?? null,
  };
}

function currentPlan(releases, commit = git('rev-parse', 'HEAD')) {
  const latest = releases.filter((r) => !r.draft && !r.prerelease
    && r.assets.some((a) => a.name === APK && a.state === 'uploaded' && a.size > 0))
    .sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at))[0];
  let baseline = null;
  if (latest) {
    // Bootstrap from existing manually published APK tags. Never infer "no release" from an API failure.
    const ref = `refs/tags/${latest.tag_name}`;
    baseline = latest.meta ? { ...latest.meta, tag: latest.tag_name } : {
      tag: latest.tag_name, fingerprint: fingerprint(ref),
      versionCode: parseVersion(git('show', `${ref}:apps/android/app/build.gradle`)).code,
    };
  }
  return planRelease({ commit, releases, baseline, inputFingerprint: fingerprint(commit),
    sourceVersion: parseVersion(git('show', `${commit}:apps/android/app/build.gradle`)) });
}

export function verifyApk(badging, signatures, plan, expectedCertificate) {
  const pkg = badging.match(/package: name='([^']+)' versionCode='(\d+)' versionName='([^']+)'/);
  if (!pkg || pkg[1] !== 'com.parnmanas.awb' || Number(pkg[2]) !== plan.versionCode || pkg[3] !== plan.versionName) {
    throw new Error('APK package/version does not match release plan');
  }
  const expected = normalize(expectedCertificate);
  const actual = [...signatures.matchAll(/Signer #\d+ certificate SHA-256 digest: ([a-fA-F0-9:]+)/g)].map((m) => normalize(m[1]));
  if (!/^[a-f0-9]{64}$/.test(expected) || actual.length !== 1 || actual[0] !== expected) {
    throw new Error('APK signing certificate differs from the installed-app release key');
  }
}

const MAX_ATTEMPTS = 3;
const POLL_DELAYS_MS = [0, 1000, 2000, 4000, 8000];

function requestFailure(error) {
  const detail = String(error.stderr || error.message).trim();
  const status = Number(detail.match(/HTTP (\d{3})\b/)?.[1]
    ?? String(error.stdout).match(/"status"\s*:\s*"?(\d{3})/)?.[1]);
  if (status) {
    return { status, transient: status >= 500 && status <= 599,
      message: detail.includes(`HTTP ${status}`) ? detail : `HTTP ${status} ${detail}` };
  }
  const transient = error instanceof SyntaxError || error.code === 'ETIMEDOUT'
    || /timeout|timed out|\bEOF\b|connection (?:reset|refused)|error connecting|network is unreachable/i.test(detail)
    || /temporary failure|no such host|stream error|ECONNRESET|EAI_AGAIN|ETIMEDOUT|socket hang up/i.test(detail);
  return { transient, message: detail };
}

// Only safe reads are retried here. After an ambiguous write the caller must inspect
// the release before deciding whether another write is necessary.
export function github(repo, { execute = execFileSync, pause = sleep } = {}) {
  const root = `repos/${repo}`;
  const releases = `${root}/releases`;
  async function request(method, endpoint, ...flags) {
    for (let attempt = 1; ; attempt++) {
      try {
        const result = execute('gh', ['api', '--method', method, endpoint, ...flags],
          { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 90_000, stdio: 'pipe' });
        return method === 'DELETE' ? true : JSON.parse(result);
      } catch (error) {
        const failure = requestFailure(error);
        const message = `${method} ${endpoint}: ${failure.message}`;
        if (!failure.transient || attempt === MAX_ATTEMPTS) {
          throw Object.assign(new Error(message), { status: failure.status });
        }
        console.warn(`${message} — rechecking GitHub state`);
        if (method !== 'GET') return null;
        await pause(1000 * 2 ** (attempt - 1));
      }
    }
  }

  async function waitFor(description, check) {
    for (const [index, delay] of POLL_DELAYS_MS.entries()) {
      if (delay) await pause(delay);
      // Reserve a final read to reconcile the last write.
      const result = await check(index < POLL_DELAYS_MS.length - 1);
      if (result) return result;
    }
    throw new Error(`Timed out waiting for ${description}`);
  }

  return {
    waitFor,
    list: async () => (await request('GET', `${releases}?per_page=100`, '--paginate', '--slurp')).flat()
      .map((r) => ({ ...r, meta: releaseMetadata(r) })),
    get: (id) => request('GET', `${releases}/${id}`),
    latest: () => request('GET', `${releases}/latest`),
    refs: (tag) => request('GET', `${root}/git/matching-refs/tags/${tag}`),
    create: (plan, notes) => request('POST', releases, '-f', `tag_name=${plan.tag}`, '-f', `target_commitish=${plan.commit}`,
      '-F', 'draft=true', '-F', 'prerelease=false', '-f', `name=AWB Android ${plan.versionName}`, '-f', `body=${notes}`),
    upload: (id, file) => request('POST', `https://uploads.github.com/${releases}/${id}/assets?name=${file.name}`,
      '-H', `Content-Type: ${file.type}`, '--input', file.path),
    removeStarter: (assetId) => request('DELETE', `${releases}/assets/${assetId}`),
    publish: (id, notes) => request('PATCH', `${releases}/${id}`, '-F', 'draft=false', '-F', 'prerelease=false',
      '-f', 'make_latest=true', '-f', `body=${notes}`),
  };
}

function findRelease(releases, plan) {
  const same = releases.filter((r) => r.tag_name === plan.tag);
  if (same.length > 1) throw new Error(`Multiple releases for ${plan.tag}`);
  if (releases.some((r) => !r.draft && buildNumber(r) > plan.versionCode)) {
    throw new Error(`A higher Android version is already published; refusing to promote ${plan.tag}`);
  }
  return same[0];
}

function checkRelease(release, id, manifest) {
  if (!Number.isSafeInteger(id) || id < 1 || release?.id !== id || release.tag_name !== manifest.tag
    || release.target_commitish !== manifest.commit || release.prerelease !== false
    || typeof release.draft !== 'boolean' || !isDeepStrictEqual(releaseMetadata(release), manifest)) {
    throw new Error(`Release identity or manifest mismatch for ${manifest.tag} (id ${id})`);
  }
  const names = release.assets.map((asset) => asset.name);
  if (new Set(names).size !== names.length || names.some((name) => name !== APK && name !== MANIFEST)) {
    throw new Error(`Unexpected assets on release ${id}`);
  }
}

function requireDraft(release) {
  if (!release.draft || release.published_at) throw new Error(`Refusing to modify published release ${release.id}`);
}

function assetReady(release, file) {
  const asset = release.assets.find((a) => a.name === file.name);
  if (!asset || asset.state === 'starter') return false;
  if (asset.state !== 'uploaded' || asset.size !== file.size || (asset.digest && asset.digest !== file.digest)) {
    throw new Error(`Uploaded asset verification failed: ${file.name} on release ${release.id}`);
  }
  return asset.digest === file.digest;
}

async function ensureUploaded(api, getRelease, file) {
  let submitted = false;
  let attempts = 0;
  let removedId;
  await api.waitFor(`upload of ${file.name}`, async (canWrite) => {
    const draft = await getRelease();
    requireDraft(draft);
    if (assetReady(draft, file)) return true;
    if (submitted || !canWrite || attempts >= MAX_ATTEMPTS) return false;
    const asset = draft.assets.find((a) => a.name === file.name);
    if (asset) {
      // A 502 can leave an empty placeholder. Never clobber an uploaded file.
      if (asset.state === 'starter' && asset.size === 0 && Number.isSafeInteger(asset.id) && asset.id > 0 && asset.id !== removedId) {
        if (await api.removeStarter(asset.id)) removedId = asset.id;
      }
    } else {
      attempts++;
      try {
        submitted = Boolean(await api.upload(draft.id, file));
      } catch (error) {
        // A lost response and stale read can race an already completed upload.
        if (error.status !== 422 || attempts === 1) throw error;
        submitted = true; // Still require a matching digest on a fresh GET.
      }
    }
    return false;
  });
}

async function checkTag(api, { tag, commit }, required) {
  // A draft usually has no Git ref. GitHub ignores target_commitish if the ref already exists.
  const ref = (await api.refs(tag)).find((r) => r.ref === `refs/tags/${tag}`);
  if (!ref) return !required;
  if (ref.object.type !== 'commit' || ref.object.sha !== commit) throw new Error(`Unexpected commit for ${tag}`);
  return true;
}

function releaseFiles(directory, manifest) {
  const types = [[APK, 'application/vnd.android.package-archive'], [MANIFEST, 'application/json']];
  return types.map(([name, type]) => {
    const path = join(directory, name);
    const data = readFileSync(path);
    const hash = sha256(data);
    if (!data.length || (name === APK ? hash !== manifest.apkSha256 : !isDeepStrictEqual(JSON.parse(data), manifest))) {
      throw new Error(`Local release file mismatch: ${name}`);
    }
    return { name, type, path, size: data.length, digest: `sha256:${hash}` };
  });
}

export async function publishDraft(api, releases, manifest, directory, recoveryId) {
  const { tag, commit, versionCode, versionName, apkSha256 } = manifest;
  const files = releaseFiles(directory, manifest);
  const notes = `Android native app update: **${versionName}** (versionCode ${versionCode}).\n\n`
    + `Built from ${commit}. Install awb-android.apk over the existing app.\n\n`
    + `APK SHA-256: \`${apkSha256}\`\n\n<!-- awb-android-release:${JSON.stringify(manifest)} -->\n`;
  let draft = findRelease(releases, manifest);
  if (recoveryId !== undefined && draft?.id !== recoveryId) throw new Error(`Expected existing draft id ${recoveryId}`);
  if (recoveryId === undefined) await checkTag(api, manifest, false);
  if (!draft) {
    // Creating twice can leave two drafts with the same pending tag.
    draft = await api.create(manifest, notes) ?? await api.waitFor(`created draft ${tag}`,
      async () => findRelease(await api.list(), manifest));
  }
  const id = draft.id;
  checkRelease(draft, id, manifest);
  requireDraft(draft);
  const getRelease = async () => {
    const release = await api.get(id);
    checkRelease(release, id, manifest);
    return release;
  };
  if (recoveryId === undefined) {
    for (const file of files) await ensureUploaded(api, getRelease, file);
  }

  const complete = (release) => files.every((file) => assetReady(release, file));
  let attempts = 0;
  let acknowledged = false;
  await api.waitFor(`verified public release ${tag} (id ${id}) with both assets`, async (canWrite) => {
    const uploaded = await getRelease();
    if (!uploaded.draft) {
      if (!attempts) throw new Error(`Refusing to modify published release ${id}`);
      return uploaded.published_at && complete(uploaded);
    }
    requireDraft(uploaded);
    if (acknowledged || attempts >= MAX_ATTEMPTS || !canWrite || !complete(uploaded)) return false;

    await checkTag(api, manifest, false);
    if (manifest.baseline) {
      const latest = await api.latest();
      if (attempts && latest.id === id) { acknowledged = true; return false; }
      if (buildNumber(latest) >= versionCode) throw new Error(`Latest is already at or above ${tag}`);
    }
    const current = findRelease(await api.list(), manifest);
    if (!current) return false;
    checkRelease(current, id, manifest);
    if (attempts && !current.draft) { acknowledged = true; return false; }
    requireDraft(current);
    if (!complete(current)) return false;

    // Reconcile an ambiguous PATCH by ID before considering another attempt.
    attempts++;
    const response = await api.publish(uploaded.id, notes);
    if (response) {
      checkRelease(response, id, manifest);
      acknowledged = true;
    }
    return false;
  });

  await api.waitFor(`Latest to point to ${tag} (id ${id})`, async () => {
    const latest = await api.latest();
    if (buildNumber(latest) > versionCode) throw new Error(`Latest has advanced past ${tag}`);
    if (latest.id !== id) return false;
    checkRelease(latest, id, manifest);
    return !latest.draft && latest.published_at && complete(latest) && await checkTag(api, manifest, true);
  });
  return id;
}

function verifySignedFile(apk, plan) {
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  if (!sdk) throw new Error('ANDROID_HOME is required');
  const buildTools = join(sdk, 'build-tools', '36.0.0');
  const certificateSha256 = normalize(process.env.AWB_ANDROID_CERT_SHA256);
  verifyApk(run(join(buildTools, 'aapt'), ['dump', 'badging', apk]),
    run(join(buildTools, 'apksigner'), ['verify', '--print-certs', apk]), plan, certificateSha256);
  return { ...plan, apkSha256: sha256(readFileSync(apk)), certificateSha256 };
}

async function publish(api, directory) {
  const plan = JSON.parse(readFileSync(join(directory, 'plan.json'), 'utf8'));
  if (!plan.build) throw new Error('No APK release planned');
  if (git('status', '--porcelain', '--untracked-files=no', '--', 'apps/android')) throw new Error('Android sources changed after checkout');
  const apk = join(directory, APK);
  copyFileSync(resolve('apps/android/app/build/outputs/apk/release/app-release.apk'), apk);
  const manifest = verifySignedFile(apk, plan);
  writeFileSync(join(directory, MANIFEST), JSON.stringify(manifest, null, 2) + '\n');
  // Make the verified pair available to Actions even if the first GitHub request fails.
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'verified=true\n');

  const releases = await api.list();
  const fresh = currentPlan(releases);
  if (!fresh.build) { console.log(fresh.reason); return; }
  if (!isDeepStrictEqual(fresh, plan)) throw new Error('Release state changed; run plan and build again');
  return publishDraft(api, releases, manifest, directory);
}

async function recover(api, directory, id, commit) {
  if (!Number.isSafeInteger(id) || id < 1 || !/^[a-f0-9]{40}$/.test(commit)) {
    throw new Error('Recovery requires a draft ID and the full commit SHA from the build log');
  }
  git('merge-base', '--is-ancestor', commit, 'HEAD');
  const releases = await api.list();
  const plan = currentPlan(releases, commit);
  if (!plan.build) throw new Error('No pending update for this commit');
  const manifest = verifySignedFile(join(directory, APK), plan);
  return publishDraft(api, releases, manifest, directory, id);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, directoryArg = '.android-release'] = process.argv.slice(2);
  const directory = resolve(directoryArg);
  const repo = process.env.GITHUB_REPOSITORY || 'parnmanas/ai-workflow-board';
  const api = github(repo);
  if (command === 'plan') {
    const plan = currentPlan(await api.list());
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'plan.json'), JSON.stringify(plan, null, 2) + '\n');
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT,
      `build=${plan.build}\nversion_code=${plan.versionCode || ''}\nversion_name=${plan.versionName || ''}\n`);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      plan.build ? `APK build planned: ${plan.versionName} (${plan.commit})\n` : `APK skipped: ${plan.reason}\n`);
    console.log(JSON.stringify(plan, null, 2));
  } else if (command === 'publish' || command === 'recover') {
    const id = command === 'publish' ? await publish(api, directory)
      : await recover(api, directory, Number(process.argv[4]), process.argv[5]);
    if (id) console.log(`Verified release ${id} as Latest: https://github.com/${repo}/releases/latest/download/${APK}`);
  } else {
    throw new Error('Usage: node scripts/android-release.mjs plan|publish <directory> OR recover <directory> <draft-id> <commit>');
  }
}
