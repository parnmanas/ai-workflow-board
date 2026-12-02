import assert from 'node:assert/strict';
import test from 'node:test';
import { isGithubTokenEntry, providerResult, runGithubAction } from '../src/components/siteAccessGithub.ts';

const fakeEntry = {
  id: 'synthetic',
  origin: 'https://github.com',
  username: 'fixture',
  password: 'github_pat_' + 'x'.repeat(82),
};
const target = { repoOwner: 'fixture-org', repo: 'fixture.repo', operation: 'read_repository' };
const data = { full_name: 'Fixture-Org/Fixture.Repo', stargazers_count: 7, private: true, archived: false };
const identity = 'https://api.github.com/user';
const get = 'https://api.github.com/repos/fixture-org/fixture.repo';
const put = 'https://api.github.com/user/starred/fixture-org/fixture.repo';
const signal = () => new AbortController().signal;

function response(url, status, json, overrides = {}) {
  const body = json === undefined ? null : typeof json === 'string' ? json : JSON.stringify(json);
  const result = new Response(body, { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
  Object.defineProperties(
    result,
    Object.fromEntries(Object.entries({ url, ...overrides }).map(([key, value]) => [key, { value }])),
  );
  return result;
}

test('only exact approved provider, method, target and fixed-result fields pass across the adapter', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, ...options });
    if (url === identity) return response(identity, 200, { login: 'Fixture' });
    return url === put
      ? response(url, 204)
      : response(url, 200, {
          ...data,
          temp_clone_token: 'secret-fixture',
          description: 'synthetic untrusted text',
        });
  });
  assert.deepEqual(await runGithubAction(target, fakeEntry, signal()), {
    outcome: 'success',
    stars: 7,
    private: true,
    archived: false,
  });
  assert.deepEqual(await runGithubAction({ ...target, operation: 'star_repository' }, fakeEntry, signal()), {
    outcome: 'success',
  });
  assert.deepEqual(
    requests.map((request) => [request.method, request.url]),
    [
      ['GET', identity],
      ['GET', get],
      ['GET', identity],
      ['PUT', put],
    ],
  );
  for (const request of requests) {
    assert.equal(request.headers.Authorization, `Bearer ${fakeEntry.password}`);
    assert.equal(request.credentials, 'omit');
    assert.equal(request.cache, 'no-store');
    assert.equal(request.redirect, 'error');
    assert.equal(request.referrerPolicy, 'no-referrer');
    assert.equal(request.mode, 'cors');
    assert.equal(request.body, undefined);
  }
});

test('rejects normal login passwords, other token types, untrusted sites, invalid operations and path segments before any network use', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('fixture should never be called');
  });
  for (const override of [
    { password: 'normal fixture password' },
    { password: 'ghp_' + 'x'.repeat(36) },
    { password: 'github_pat_short' },
    { password: fakeEntry.password + '\n' },
    { origin: 'https://github.com.other.test' },
    { origin: 'https://api.github.com' },
    { origin: 'https://github.com/login' },
  ]) {
    assert.equal(isGithubTokenEntry({ ...fakeEntry, ...override }), false);
    assert.deepEqual(await runGithubAction(target, { ...fakeEntry, ...override }, signal()), { outcome: 'failed' });
  }
  for (const override of [
    { repo: '..' },
    { repo: '.' },
    { repo: 'a/../secret' },
    { repoOwner: 'a@other.test' },
    { repo: 'abc?url=https://other.test' },
    { repo: 'a%2F..' },
    { repo: 'a\\b' },
    { repoOwner: '-invalid' },
    { repoOwner: 'a'.repeat(40) },
    { repo: 'x'.repeat(101) },
    { operation: 'DELETE' },
  ]) {
    assert.deepEqual(await runGithubAction({ ...target, ...override }, fakeEntry, signal()), { outcome: 'failed' });
  }
  assert.deepEqual(await runGithubAction(target, fakeEntry, AbortSignal.abort()), { outcome: 'failed' });
  assert.equal(fetch.mock.callCount(), 0);
});

test('redirects, mismatched repository, invalid metadata, oversized response, and provider text never produce a successful read', async (t) => {
  const responses = [
    response(get, 200, data, { redirected: true }),
    response('https://other.test/', 200, data),
    response(get, 302),
    response(get, 200, { ...data, full_name: 'fixture-org/another' }),
    response(get, 200, { ...data, stargazers_count: 7.5 }),
    response(get, 200, { ...data, private: 'true' }),
    response(get, 200, 'synthetic invalid JSON'),
    response(get, 200, JSON.stringify({ ...data, description: 'x'.repeat(262144) })),
  ];
  t.mock.method(globalThis, 'fetch', async (url) =>
    url === identity ? response(identity, 200, { login: 'fixture' }) : responses.shift(),
  );
  while (responses.length)
    assert.deepEqual(await runGithubAction(target, fakeEntry, signal()), { outcome: 'failed' });
});

test('an ambiguous PUT result is reported as unknown without retry, while a provider denial fails', async (t) => {
  const star = { ...target, operation: 'star_repository' };
  let count = 0;
  const fetch = t.mock.method(globalThis, 'fetch', async (url) => {
    if (url === identity) return response(identity, 200, { login: 'fixture' });
    count++;
    if (count === 1) throw new Error('sensitive fixture provider failure');
    return [
      null,
      null,
      response(put, 503),
      response(put, 200, data),
      response(put, 403),
      response('https://other.test/', 204),
    ][count];
  });
  for (const outcome of ['unknown', 'unknown', 'unknown', 'failed', 'unknown'])
    assert.deepEqual(await runGithubAction(star, fakeEntry, signal()), { outcome });
  assert.equal(fetch.mock.callCount(), 10);
});

test('owner cancellation aborts the in-flight PUT; completion remains unknown', async (t) => {
  const controller = new AbortController();
  let started;
  const putStarted = new Promise((resolve) => {
    started = resolve;
  });
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === identity) return response(identity, 200, { login: 'fixture' });
    started();
    return await new Promise((_, reject) =>
      init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }),
    );
  });
  const pending = runGithubAction({ ...target, operation: 'star_repository' }, fakeEntry, controller.signal);
  await putStarted;
  controller.abort();
  assert.deepEqual(await pending, { outcome: 'unknown' });
  assert.equal(fetch.mock.callCount(), 2);
});

test('provider timeout aborts the request and does not retry or disclose its response', async (t) => {
  let timeout;
  t.mock.method(globalThis, 'setTimeout', (callback, milliseconds) => {
    timeout = milliseconds;
    queueMicrotask(callback);
    return 0;
  });
  const fetch = t.mock.method(
    globalThis,
    'fetch',
    async (_url, init) =>
      new Promise((_, reject) =>
        init.signal.addEventListener('abort', () => reject(new Error('fixture timeout')), { once: true }),
      ),
  );
  assert.deepEqual(await runGithubAction({ ...target, operation: 'star_repository' }, fakeEntry, signal()), {
    outcome: 'failed',
  });
  assert.equal(timeout, 15_000);
  assert.equal(fetch.mock.callCount(), 1);
});

test('a token for another account cannot dispatch even an approved star', async (t) => {
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    urls.push(url);
    return response(identity, 200, { login: 'someone-else', email: 'private@example.test' });
  });
  assert.deepEqual(await runGithubAction({ ...target, operation: 'star_repository' }, fakeEntry, signal()), {
    outcome: 'failed',
  });
  assert.deepEqual(urls, [identity]);
});

test('worker result cannot carry free-form or secret-bearing fields into AWB', () => {
  assert.deepEqual(providerResult('star_repository', { outcome: 'success', token: 'synthetic' }), {
    outcome: 'success',
  });
  assert.deepEqual(
    providerResult('read_repository', { outcome: 'success', stars: 'synthetic', archived: false, private: false }),
    { outcome: 'failed' },
  );
  assert.deepEqual(
    providerResult('read_repository', {
      outcome: 'success',
      stars: 0,
      archived: true,
      private: true,
      extra: 'synthetic',
    }),
    { outcome: 'success', stars: 0, archived: true, private: true },
  );
});
