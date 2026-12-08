/**
 * Browser profiles for personal vault logins.
 *
 * A login with a `profile` keeps its signed-in browser session in a Chrome user
 * data dir on this host, under the manager's home (`browser-profiles/<name>`, or
 * AWB_BROWSER_PROFILES_DIR). Sites that sign in with another account ("Sign in
 * with Google") have no password to type: the owner signs in once in a window
 * the manager opens, and login programs reuse the cookies after that.
 *
 * One process uses a profile at a time. `<name>.lock` next to the profile names
 * the process holding it; a holder that is no longer running is ignored, so a
 * crashed program never strands a profile.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { hostname } from 'node:os';
import { AGENT_MANAGER_HOME } from './constants.js';

export const PROFILE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

export class BrowserProfileError extends Error {}

export interface ProfileLockHolder { pid: number; by: string; at: string }

export function profilesRoot(env: NodeJS.ProcessEnv = process.env): string {
  return String(env.AWB_BROWSER_PROFILES_DIR || '').trim() || join(AGENT_MANAGER_HOME, 'browser-profiles');
}

function checkedName(name: string): string {
  if (!PROFILE_NAME.test(name)) throw new BrowserProfileError(`invalid profile name "${name}" (lowercase letters, digits and -)`);
  return name;
}

export function profileDir(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(profilesRoot(env), checkedName(name));
}

const lockPath = (name: string, env: NodeJS.ProcessEnv) => join(profilesRoot(env), checkedName(name) + '.lock');

// Lock holders are this user's own processes (with-logins, the manager, the
// browser it opened). A pid this user may not signal (EPERM) is someone else's
// process that reused the number, so the lock it names is stale.
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readHolder(file: string): ProfileLockHolder | 'unreadable' | null {
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch { return null; }
  try {
    const holder = JSON.parse(text);
    return holder && typeof holder === 'object' ? holder : 'unreadable';
  } catch { return 'unreadable'; }
}

/** The live process holding the profile, or null. */
export function profileLockHolder(name: string, env: NodeJS.ProcessEnv = process.env): ProfileLockHolder | null {
  const holder = readHolder(lockPath(name, env));
  return holder && holder !== 'unreadable' && pidAlive(Number(holder.pid)) ? holder : null;
}

/**
 * A browser that still has the profile open (Chrome's SingletonLock names its
 * host and pid). Windows keeps no such link; there the profile lock is the only
 * check.
 */
export function browserUsingProfile(dir: string): number | null {
  if (process.platform === 'win32') return null;
  let target: string;
  try { target = readlinkSync(join(dir, 'SingletonLock')); } catch { return null; }
  const match = /^(.*)-(\d+)$/.exec(target);
  if (!match || match[1] !== hostname()) return null;
  const pid = Number(match[2]);
  return pidAlive(pid) ? pid : null;
}

// Another process may be between creating the lock file and writing its holder.
function justCreated(file: string): boolean {
  try { return Date.now() - statSync(file).mtimeMs < 2_000; } catch { return false; }
}

export interface ProfileLock {
  dir: string;
  /** Hand the profile to another process (the browser the manager opened). */
  transfer(pid: number): void;
  release(): void;
}

/**
 * Takes the profile for `pid`, waiting up to `waitMs` while another process
 * holds it. Creates the profile directory on first use.
 */
export async function acquireProfileLock(name: string, options: { pid?: number; by: string; waitMs?: number; env?: NodeJS.ProcessEnv }): Promise<ProfileLock> {
  const env = options.env ?? process.env;
  const dir = profileDir(name, env);
  const file = lockPath(name, env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let holder: ProfileLockHolder = { pid: options.pid ?? process.pid, by: options.by, at: new Date().toISOString() };
  const deadline = Date.now() + Math.max(0, options.waitMs ?? 0);
  for (;;) {
    try {
      writeFileSync(file, JSON.stringify(holder), { flag: 'wx', mode: 0o600 });
      break;
    } catch (error: any) {
      if (error?.code !== 'EEXIST') throw error;
    }
    const read = readHolder(file);
    const current = read && read !== 'unreadable' && pidAlive(Number(read.pid)) ? read : null;
    // An unreadable file is usually another taker between creating and writing it;
    // one that stays unreadable was left half-written by a crash.
    if (!current && !(read === 'unreadable' && justCreated(file))) {
      try { unlinkSync(file); } catch { /* raced with another taker */ }
      continue;
    }
    if (Date.now() >= deadline) {
      throw new BrowserProfileError(current
        ? `browser profile "${name}" is in use by ${current.by} (pid ${current.pid})`
        : `browser profile "${name}" is being taken by another process`);
    }
    await new Promise((resolve) => setTimeout(resolve, current ? 500 : 100));
  }
  const open = browserUsingProfile(dir);
  if (open) {
    try { unlinkSync(file); } catch { /* ignore */ }
    throw new BrowserProfileError(`browser profile "${name}" is still open in a browser (pid ${open}); close it first`);
  }
  let released = false;
  return {
    dir,
    transfer(pid: number) {
      holder = { ...holder, pid, at: new Date().toISOString() };
      if (!released) writeFileSync(file, JSON.stringify(holder), { mode: 0o600 });
    },
    release() {
      if (released) return;
      released = true;
      try {
        const current = JSON.parse(readFileSync(file, 'utf8'));
        if (Number(current?.pid) === holder.pid) unlinkSync(file);
      } catch { /* already gone */ }
    },
  };
}

export function listProfiles(env: NodeJS.ProcessEnv = process.env): Array<{ name: string; dir: string; holder: ProfileLockHolder | null }> {
  const root = profilesRoot(env);
  let names: string[];
  try { names = readdirSync(root).filter((name) => PROFILE_NAME.test(name) && statSync(join(root, name)).isDirectory()); } catch { return []; }
  return names.sort().map((name) => ({ name, dir: join(root, name), holder: profileLockHolder(name, env) }));
}

function onPath(names: string[], env: NodeJS.ProcessEnv, exists: (path: string) => boolean): string | null {
  for (const dir of String(env.PATH || '').split(delimiter).filter(Boolean)) {
    for (const name of names) if (exists(join(dir, name))) return join(dir, name);
  }
  return null;
}

/**
 * Chrome (or Chromium / Edge, which read the same profile format). AWB_BROWSER
 * picks one explicitly. Returns null with nothing found; the caller says so.
 */
export function findBrowser(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync): string | null {
  const chosen = String(env.AWB_BROWSER || '').trim();
  if (chosen) return exists(chosen) ? chosen : null;
  if (platform === 'win32') {
    const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter((root): root is string => !!root);
    const candidates = [
      ...roots.map((root) => join(root, 'Google', 'Chrome', 'Application', 'chrome.exe')),
      ...roots.map((root) => join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe')),
    ];
    return candidates.find((path) => exists(path)) ?? null;
  }
  if (platform === 'darwin') {
    const candidates = ['Google Chrome', 'Chromium', 'Microsoft Edge']
      .map((app) => `/Applications/${app}.app/Contents/MacOS/${app}`);
    return candidates.find((path) => exists(path)) ?? null;
  }
  return onPath(['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge'], env, exists);
}

/**
 * Chrome flags for a window a person signs in through. The cookie store must
 * be readable by the login program's browser afterwards: Playwright and
 * Puppeteer start Chrome with `--password-store=basic` on Linux and
 * `--use-mock-keychain` on macOS, so the window uses the same.
 */
export function browserArgs(dir: string, url: string | null, platform: NodeJS.Platform = process.platform): string[] {
  return [
    `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check',
    ...(platform === 'linux' ? ['--password-store=basic'] : []),
    ...(platform === 'darwin' ? ['--use-mock-keychain'] : []),
    ...(url ? [url] : []),
  ];
}

export function desktopProblem(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  if (platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) return 'this host has no desktop display (DISPLAY/WAYLAND_DISPLAY not set)';
  return null;
}

/** An https URL without credentials, or null. */
export function browserUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

/** Opens a visible browser window on the profile. */
export function launchBrowser(dir: string, url: string | null, env: NodeJS.ProcessEnv = process.env): ChildProcess {
  const problem = desktopProblem(env);
  if (problem) throw new BrowserProfileError(problem);
  const browser = findBrowser(env);
  if (!browser) {
    throw new BrowserProfileError(env.AWB_BROWSER
      ? `AWB_BROWSER (${env.AWB_BROWSER}) does not exist`
      : 'no Chrome, Chromium or Edge found on this host; install one or set AWB_BROWSER');
  }
  return spawn(browser, browserArgs(dir, url), { stdio: 'ignore', env, windowsHide: false });
}

/**
 * Chrome writes cookies to disk every 30 seconds and when a person closes the
 * window; a signal ends it without the last write. So a window the owner has
 * just signed in through first gets `waitMs` to be closed by them (or to pass
 * a timed write), then it is asked to close and, after `graceMs`, stopped.
 */
export const COOKIE_COMMIT_WAIT_MS = 40_000;

export async function closeBrowser(child: ChildProcess, options: { waitMs?: number; graceMs?: number } = {}): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const within = async (ms: number) => {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ms); });
    const result = await Promise.race([exited.then(() => true), timeout]);
    clearTimeout(timer);
    return result;
  };
  if (options.waitMs && await within(options.waitMs)) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T'], { stdio: 'ignore', windowsHide: true });
  else child.kill('SIGTERM');
  if (await within(options.graceMs ?? 15_000)) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else child.kill('SIGKILL');
  await exited;
}

/**
 * Manager command `open_browser_profile`: the owner asked AWB to open a login's
 * profile on this host. Answers once the window is up; the profile stays
 * locked to that browser until it closes.
 */
export async function openProfileWindow(args: { profile?: unknown; url?: unknown },
  options: { env?: NodeJS.ProcessEnv; open?: (dir: string, url: string | null, env: NodeJS.ProcessEnv) => ChildProcess } = {}): Promise<string> {
  const name = String(args.profile ?? '');
  if (!PROFILE_NAME.test(name)) throw new BrowserProfileError('invalid profile name');
  const url = args.url === undefined || args.url === null || args.url === '' ? null : browserUrl(args.url);
  if (args.url && !url) throw new BrowserProfileError('the sign-in address must be an https URL');
  const env = options.env ?? process.env;
  const lock = await acquireProfileLock(name, { by: 'AWB sign-in window', env });
  let child: ChildProcess;
  try {
    child = (options.open ?? launchBrowser)(lock.dir, url, env);
  } catch (error) {
    lock.release();
    throw error;
  }
  const started = await new Promise<number | Error>((resolve) => {
    child.once('spawn', () => resolve(child.pid ?? 0));
    child.once('error', (error) => resolve(error));
  });
  if (started instanceof Error) {
    lock.release();
    throw new BrowserProfileError(`the browser did not start: ${(started as NodeJS.ErrnoException).code || started.message}`);
  }
  lock.transfer(started);
  child.once('exit', () => lock.release());
  return `opened browser profile ${name} (pid ${started}); it stays locked until the window closes`;
}
