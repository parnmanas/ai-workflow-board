
export interface GithubActionTarget {
  repoOwner: string;
  repo: string;
  operation: 'read_repository' | 'star_repository';
}
export type GithubActionResult =
  | { outcome: 'success'; stars: number; private: boolean; archived: boolean }
  | { outcome: 'success' | 'failed' | 'unknown' };

// Reconstruct the value at the worker boundary. Only these fields may enter
// an AWB completion request, even if a worker returns unexpected properties.
export function providerResult(operation: GithubActionTarget['operation'], value: unknown): GithubActionResult {
  if (!value || typeof value !== 'object' || !('outcome' in value)) return { outcome: 'unknown' };
  if (value.outcome === 'failed') return { outcome: 'failed' };
  if (value.outcome !== 'success') return { outcome: 'unknown' };
  if (operation === 'star_repository') return { outcome: 'success' };
  if (
    'stars' in value &&
    typeof value.stars === 'number' &&
    Number.isSafeInteger(value.stars) &&
    value.stars >= 0 &&
    'archived' in value &&
    typeof value.archived === 'boolean' &&
    'private' in value &&
    typeof value.private === 'boolean'
  ) {
    return { outcome: 'success', stars: value.stars, private: value.private, archived: value.archived };
  }
  return { outcome: 'failed' };
}

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;
const MAX_RESPONSE_BYTES = 256 * 1024;

// Only website logins have an origin; VPN, app and directory accounts never match.
export type SiteLogin = { origin?: string; username: string; password: string };
export function isGithubTokenEntry(entry: SiteLogin): boolean {
  return (
    entry?.origin === 'https://github.com' &&
    typeof entry.username === 'string' &&
    OWNER.test(entry.username) &&
    typeof entry.password === 'string' &&
    /^github_pat_[a-zA-Z0-9_]{82}$/.test(entry.password)
  );
}

async function providerJson(response: Response) {
  const contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (
    (contentType !== 'application/json' && contentType !== 'application/vnd.github+json') ||
    !response.body ||
    Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES
  )
    return { outcome: 'failed' };
  // Repository JSON can contain URLs, user-controlled text and temporary clone
  // credentials. Bound even a chunked response and return only approved scalars.
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        return { outcome: 'failed' };
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    reader.releaseLock();
  }
}

export async function runGithubAction(
  target: GithubActionTarget,
  entry: SiteLogin,
  signal: AbortSignal,
  deadline = Date.now() + 15_000,
): Promise<GithubActionResult> {
  if (
    !(deadline > Date.now()) ||
    !isGithubTokenEntry(entry) ||
    !target ||
    signal?.aborted !== false ||
    typeof target.repoOwner !== 'string' ||
    !OWNER.test(target.repoOwner) ||
    typeof target.repo !== 'string' ||
    !REPO.test(target.repo) ||
    target.repo === '.' ||
    target.repo === '..' ||
    (target.operation !== 'read_repository' && target.operation !== 'star_repository')
  )
    return { outcome: 'failed' };
  const read = target.operation === 'read_repository';
  const fullName = `${target.repoOwner}/${target.repo}`;
  const url = `https://api.github.com/${read ? 'repos' : 'user/starred'}/${fullName}`;
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, 15_000);
  let writeStarted = false;
  try {
    // Use the browser fetch directly. AWB's API client attaches AWB session
    // credentials and handles errors/telemetry for same-origin server calls.
    const options: RequestInit = {
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${entry.password}`,
        'X-GitHub-Api-Version': '2026-03-10',
      },
    };
    const identityUrl = 'https://api.github.com/user';
    const identity = await globalThis.fetch(identityUrl, { ...options, method: 'GET' });
    if (identity.status !== 200 || identity.redirected || identity.url !== identityUrl)
      return { outcome: 'failed' };
    const profile = await providerJson(identity);
    if (
      controller.signal.aborted ||
      !(deadline > Date.now()) ||
      typeof profile?.login !== 'string' ||
      profile.login.toLowerCase() !== entry.username.toLowerCase()
    )
      return { outcome: 'failed' };
    writeStarted = !read;
    const response = await globalThis.fetch(url, { ...options, method: read ? 'GET' : 'PUT' });
    if (response.redirected || response.url !== url || controller.signal.aborted)
      return { outcome: read ? 'failed' : 'unknown' };
    if (read) {
      if (response.status !== 200) return { outcome: 'failed' };
      const data = await providerJson(response);
      if (
        controller.signal.aborted ||
        typeof data?.full_name !== 'string' ||
        data.full_name.toLowerCase() !== fullName.toLowerCase() ||
        !Number.isSafeInteger(data.stargazers_count) ||
        data.stargazers_count < 0 ||
        typeof data.private !== 'boolean' ||
        typeof data.archived !== 'boolean'
      )
        return { outcome: 'failed' };
      return { outcome: 'success', stars: data.stargazers_count, private: data.private, archived: data.archived };
    }
    if (response.status === 204) return { outcome: 'success' };
    if ([400, 401, 403, 404, 405, 422, 429].includes(response.status)) return { outcome: 'failed' };
    return { outcome: 'unknown' };
  } catch {
    // A lost response to a PUT cannot establish whether GitHub applied it.
    return { outcome: writeStarted ? 'unknown' : 'failed' };
  } finally {
    controller.abort();
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}
