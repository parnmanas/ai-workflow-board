/**
 * Personal vault logins are requested when a login program runs, never put in
 * an agent's environment at spawn, so the owner sees every use.
 *
 * `awb-agent-manager with-logins --login <id> [--login <id>] [--payment <request id>] [--reason <text>] -- <command> [args...]`
 *   Asks the server for exactly these logins with the caller's AWB_URL /
 *   AWB_API_KEY (every session kind gets a host-bound write/full key; a local
 *   console falls back to the manager config). The server records each issue,
 *   or the refusal, before any value leaves. The values go only on the child's
 *   env as PERSONAL_VAULT_<ID>_USERNAME/_PASSWORD, together with AWB_VAULT_GRANT,
 *   a short-lived token for one-time codes of these logins.
 *
 *   A card, a bank account and a login its owner approves each use of come only
 *   with `--payment`: a request made with `vault-pay request` that the owner
 *   approved. One approval releases the values once (a card as _CARD_NUMBER,
 *   _CARD_EXP_MONTH, _CARD_EXP_YEAR, _CARD_CVC …); the request IDs are also
 *   given to the command as AWB_VAULT_PAYMENT. Report the outcome afterwards
 *   with `vault-pay result` (vault-pay.ts).
 *
 *   A login with a browser profile also gets PERSONAL_VAULT_<ID>_PROFILE_DIR,
 *   a Chrome user data dir on this host that keeps the site's signed-in session
 *   (browser-profiles.ts). The profile is locked to this run until the command
 *   exits; a profile another run holds is waited for (--profile-wait, default
 *   60 s) and then the command does not run. A linked sign-in ("Sign in with Google") gets _ACCOUNT and the
 *   profile instead of a password.
 *
 * `awb-agent-manager vault-otp --login <id>`
 *   Run by that login program when the site asks for its second factor. Prints
 *   the current code to stdout; the program reads it and types it. The server
 *   generates the code from the stored setup key and logs it.
 *
 * `awb-agent-manager vault-handoff --login <id> [--message <text>] [--url <https url>] [--timeout <minutes>] [--no-browser]`
 *   Run by that login program when the provider wants a person (a new password
 *   check, a device prompt, a CAPTCHA). The owner is notified in AWB; this
 *   opens the login's profile in a visible browser on this host and waits until
 *   the owner marks the sign-in done (exit 0), cancels it or it expires (1).
 *   The program closes its own browser on the profile first. After "done" the
 *   window gets up to 40 s to be closed by the owner, so Chrome saves the new
 *   cookies, before it is stopped.
 *
 * `awb-agent-manager vault-propose-otp --login <id> --qr <image>` (vault-propose-otp.ts)
 *   Hands the owner a one-time code key to approve; an agent never saves one.
 *
 * `awb-agent-manager vault-pay request|status|cancel|result` (vault-pay.ts)
 *   Asks the owner to approve one payment, and reports what came of it.
 *
 * Values and codes never reach this wrapper's own stderr or argv. Both fail
 * closed: when the server cannot be asked, nothing runs on stale values.
 */
import crossSpawn from 'cross-spawn';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';
import type { ChildProcess } from 'node:child_process';
import {
  acquireProfileLock, browserUrl, browserUsingProfile, closeBrowser, COOKIE_COMMIT_WAIT_MS, launchBrowser, listProfiles, profileDir,
  type ProfileLock,
} from './browser-profiles.js';
import { loadConfig } from './config.js';
import type { AwbConfig } from './rest.js';

// Which fields a login has is the server's to say (a card has more than a password).
const VAULT_ENV = /^PERSONAL_VAULT_[A-F0-9]{32}_[A-Z0-9_]+$/i;
const GRANT_ENV = 'AWB_VAULT_GRANT';
const PAYMENT_ENV = 'AWB_VAULT_PAYMENT';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Why the server gave nothing for a login, in words an agent can act on.
const REFUSALS: Record<string, string> = {
  not_granted: 'this host may not use it',
  not_usable_in_env: 'it cannot be passed to a program',
  payment_required: 'its owner approves each use: ask with `vault-pay request`, then pass --payment <request id>',
  payment_not_approved: 'the owner has not approved that payment yet',
  payment_declined: 'the owner declined that payment',
  payment_cancelled: 'that payment request was withdrawn or ended',
  payment_expired: 'that payment request ran out of time; ask again',
  payment_used: 'that approval was already used; one approval releases the values once',
};
const REQUEST_TIMEOUT_MS = 15_000;
const PROFILE_WAIT_MS = 60_000;

export interface VaultCommandOptions {
  env?: NodeJS.ProcessEnv;
  configPath?: string;
  stderr?: (line: string) => void;
  stdout?: (text: string) => void;
  /** vault-handoff: how often to ask whether the owner finished (tests shorten it). */
  pollMs?: number;
  /** vault-handoff / browser-profile: opens the visible browser (tests replace it). */
  openBrowser?: (dir: string, url: string | null, env: NodeJS.ProcessEnv) => ChildProcess;
  /** vault-handoff: how long the owner gets to close the window after finishing (tests shorten it). */
  closeWaitMs?: number;
  /** vault-handoff: how long the browser gets to close once asked, before it is stopped. */
  closeGraceMs?: number;
}

const profileEnv = (id: string) => 'PERSONAL_VAULT_' + id.replace(/-/g, '').toUpperCase() + '_PROFILE_DIR';

export function vaultConfig(env: NodeJS.ProcessEnv, configPath?: string): AwbConfig | null {
  const url = String(env.AWB_URL || '').trim();
  const apiKey = String(env.AWB_API_KEY || '').trim();
  if (url && apiKey) return { url, apiKey };
  return loadConfig(configPath) ?? null;
}

export class VaultRequestError extends Error {
  /** The server's own word for why it refused, when it gave one. */
  reason?: string;
}

export async function post(config: AwbConfig, path: string, body?: object): Promise<any> {
  let response: Response;
  try {
    response = await fetch(`${config.url.replace(/\/$/, '')}/api/agent-manager/vault/${path}`, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error',
      headers: { 'X-Agent-Key': config.apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error: any) {
    throw new VaultRequestError(String(error?.cause?.code || error?.name || error?.message || error));
  }
  const payload: any = await response.json().catch(() => null);
  if (response.status === 404) {
    // The server names a request it does not know; any other 404 is a server without the route.
    const missing = typeof payload?.error === 'string' && /^vault_[a-z_]+_missing$/.test(payload.error);
    const error = new VaultRequestError(missing ? 'this host key made no such request' : 'this AWB server has no on-demand vault route; update the server');
    if (missing) error.reason = payload.error;
    throw error;
  }
  if (!response.ok) {
    const reasons: Record<string, unknown> = payload?.reasons && typeof payload.reasons === 'object' ? payload.reasons : {};
    const denied = Array.isArray(payload?.denied) && payload.denied.length
      ? 'login(s) ' + payload.denied.map((id: unknown) => {
        const why = REFUSALS[String(reasons[String(id)])];
        return why ? `${id} (${why})` : String(id);
      }).join(', ') : '';
    const stray = Array.isArray(payload?.payments) && payload.payments.length
      ? 'payment(s) ' + payload.payments.join(', ') + ' belong to none of these logins' : '';
    const detail = [payload?.error, payload?.reason, denied, stray].filter((part) => typeof part === 'string' && part).join(': ');
    const error = new VaultRequestError(`HTTP ${response.status}${detail ? ' ' + detail : ''}`);
    if (typeof payload?.reason === 'string') error.reason = payload.reason;
    throw error;
  }
  return payload;
}

// The executable and the script it runs, never the remaining arguments.
export function describeCommand(args: readonly string[]): string {
  const script = args.slice(1).find((arg) => !arg.startsWith('-') && /\.[cm]?[jt]s$|\.py$|\.sh$|\.ps1$|\.rb$/i.test(arg));
  return [basename(args[0] || ''), script ? basename(script) : ''].filter(Boolean).join(' ').slice(0, 300);
}

export function oneLine(value: unknown): string {
  return String((value as any)?.message ?? value).replace(/[\r\n]+/g, ' ').slice(0, 300);
}

export async function runWithLogins(argv: string[], options: VaultCommandOptions = {}): Promise<number> {
  const stderr = options.stderr ?? ((line: string) => { process.stderr.write(line + '\n'); });
  const usage = 'Usage: awb-agent-manager with-logins --login <id> [--login <id>] [--payment <request id>] [--reason <text>] [--profile-wait <seconds>] -- <command> [args...]';
  const split = argv.indexOf('--');
  const own = split >= 0 ? argv.slice(0, split) : argv;
  const command = split >= 0 ? argv.slice(split + 1) : [];
  let logins: string[];
  let payments: string[];
  let reason: string | undefined;
  let profileWaitMs = PROFILE_WAIT_MS;
  try {
    const { values } = parseArgs({ args: own, strict: true, options: {
      login: { type: 'string', multiple: true }, payment: { type: 'string', multiple: true }, reason: { type: 'string' }, 'profile-wait': { type: 'string' },
    } });
    logins = (values.login as string[] | undefined) ?? [];
    payments = (values.payment as string[] | undefined) ?? [];
    if (!payments.every((id) => UUID.test(id))) throw new Error('payment');
    reason = values.reason as string | undefined;
    if (values['profile-wait'] !== undefined) {
      const seconds = Number(values['profile-wait']);
      if (!Number.isInteger(seconds) || seconds < 0 || seconds > 3600) throw new Error('profile-wait');
      profileWaitMs = seconds * 1000;
    }
  } catch {
    stderr(usage);
    return 2;
  }
  if (!logins.length || !command.length || !command[0]) {
    stderr(usage);
    return 2;
  }
  const baseEnv = options.env ?? process.env;
  const config = vaultConfig(baseEnv, options.configPath);
  if (!config?.url || !config.apiKey) {
    stderr('with-logins: no AWB_URL/AWB_API_KEY and no paired manager config.');
    return 1;
  }
  let issued: { env: Record<string, string>; token: string; logins: Array<{ id: string; otp?: boolean; profile?: string }> };
  try {
    issued = await post(config, 'logins', {
      logins, reason, ...(payments.length ? { payments } : {}),
      session_id: baseEnv.AWB_SESSION_ID || undefined,
      cli: baseEnv.AWB_SESSION_CLI || undefined,
      command: describeCommand(command) || undefined,
    });
  } catch (error) {
    stderr(`with-logins: the logins were not issued (${oneLine(error)}). The command was not run.`);
    return 1;
  }
  // Inherited copies (an older launch-time grant) never reach the child.
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of Object.keys(env)) if (VAULT_ENV.test(key) || [GRANT_ENV, PAYMENT_ENV].includes(key.toUpperCase())) delete env[key];
  for (const [key, value] of Object.entries(issued.env ?? {})) if (VAULT_ENV.test(key) && !key.endsWith('_PROFILE_DIR')) env[key] = value;
  env[GRANT_ENV] = issued.token;
  // The approvals this run used up, for the program or the agent to report on.
  if (payments.length) env[PAYMENT_ENV] = payments.join(',');
  // Each browser profile is this run's alone until the command exits. Sorted, so
  // two runs that need the same pair never wait on each other in a cycle.
  const locks: ProfileLock[] = [];
  const releaseAll = () => { for (const lock of locks.splice(0)) lock.release(); };
  const profiles = [...new Set((issued.logins ?? []).map((login) => login.profile).filter((name): name is string => !!name))].sort();
  try {
    for (const name of profiles) locks.push(await acquireProfileLock(name, { by: 'with-logins ' + (describeCommand(command) || command[0]), waitMs: profileWaitMs, env: baseEnv }));
  } catch (error) {
    releaseAll();
    stderr(`with-logins: ${oneLine(error)}. The command was not run.`);
    return 1;
  }
  for (const login of issued.logins ?? []) if (login.profile) env[profileEnv(login.id)] = profileDir(login.profile, baseEnv);
  const withOtp = (issued.logins ?? []).filter((login) => login.otp).length;
  stderr(`with-logins: ${(issued.logins ?? []).length} login(s) issued and logged${withOtp ? `; ${withOtp} with one-time codes via vault-otp` : ''}`
    + (profiles.length ? `; browser profile(s) ${profiles.join(', ')}` : '')
    + (payments.length ? `; ${payments.length} approved payment(s) used — report each with \`awb-agent-manager vault-pay result --request <id> --outcome paid|failed|unknown\`` : ''));
  return new Promise<number>((resolve) => {
    const child = crossSpawn(command[0], command.slice(1), { stdio: 'inherit', env, windowsHide: true });
    const forward = (signal: NodeJS.Signals) => { try { child.kill(signal); } catch { /* already gone */ } };
    const signals: NodeJS.Signals[] = process.platform === 'win32' ? ['SIGINT', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
    for (const signal of signals) process.on(signal, forward);
    let settled = false;
    const done = (code: number) => {
      if (settled) return;
      settled = true;
      for (const signal of signals) process.off(signal, forward);
      releaseAll();
      resolve(code);
    };
    child.once('error', (error: NodeJS.ErrnoException) => {
      stderr(`with-logins: could not start ${command[0]}: ${error.code || error.message}`);
      done(127);
    });
    child.once('exit', (code, signal) => done(code ?? (signal ? 128 + signalNumber(signal) : 1)));
  });
}

export async function runVaultOtp(argv: string[], options: VaultCommandOptions = {}): Promise<number> {
  const stderr = options.stderr ?? ((line: string) => { process.stderr.write(line + '\n'); });
  const stdout = options.stdout ?? ((text: string) => { process.stdout.write(text); });
  let login: string | undefined;
  try {
    ({ values: { login } } = parseArgs({ args: argv, options: { login: { type: 'string' } }, strict: true }) as { values: { login?: string } });
  } catch { login = undefined; }
  if (!login) {
    stderr('Usage: awb-agent-manager vault-otp --login <id>   (run inside a with-logins command)');
    return 2;
  }
  const env = options.env ?? process.env;
  const token = String(env[GRANT_ENV] || '').trim();
  if (!token) {
    stderr('vault-otp: no AWB_VAULT_GRANT. Run the login program with `awb-agent-manager with-logins --login <id> -- <command>` and call vault-otp from inside it.');
    return 1;
  }
  const config = vaultConfig(env);
  if (!config?.url || !config.apiKey) {
    stderr('vault-otp: no AWB_URL/AWB_API_KEY and no paired manager config.');
    return 1;
  }
  try {
    const { code } = await post(config, 'otp', { token, login });
    if (typeof code !== 'string' || !/^\d{6,8}$/.test(code)) throw new VaultRequestError('malformed response');
    stdout(code + '\n');
    return 0;
  } catch (error) {
    stderr(`vault-otp: no code (${oneLine(error)}).`);
    return 1;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function runVaultHandoff(argv: string[], options: VaultCommandOptions = {}): Promise<number> {
  const stderr = options.stderr ?? ((line: string) => { process.stderr.write(line + '\n'); });
  const usage = 'Usage: awb-agent-manager vault-handoff --login <id> [--message <text>] [--url <https url>] [--timeout <minutes>] [--no-browser]   (run inside a with-logins command)';
  let values: { login?: string; message?: string; url?: string; timeout?: string; 'no-browser'?: boolean };
  try {
    ({ values } = parseArgs({ args: argv, strict: true, options: {
      login: { type: 'string' }, message: { type: 'string' }, url: { type: 'string' }, timeout: { type: 'string' }, 'no-browser': { type: 'boolean' },
    } }) as any);
  } catch {
    stderr(usage);
    return 2;
  }
  const minutes = values.timeout === undefined ? undefined : Number(values.timeout);
  if (!values.login || (values.url !== undefined && !browserUrl(values.url))
    || (minutes !== undefined && !(Number.isInteger(minutes) && minutes >= 1 && minutes <= 30))) {
    stderr(usage + '\n  --url must be an https URL; --timeout is 1-30 minutes (default 10).');
    return 2;
  }
  const env = options.env ?? process.env;
  const token = String(env[GRANT_ENV] || '').trim();
  if (!token) {
    stderr('vault-handoff: no AWB_VAULT_GRANT. Run the login program with `awb-agent-manager with-logins --login <id> -- <command>` and call vault-handoff from inside it.');
    return 1;
  }
  const config = vaultConfig(env);
  if (!config?.url || !config.apiKey) {
    stderr('vault-handoff: no AWB_URL/AWB_API_KEY and no paired manager config.');
    return 1;
  }
  const dir = values['no-browser'] ? '' : String(env[profileEnv(values.login)] || '');
  if (dir) {
    const open = browserUsingProfile(dir);
    if (open) {
      stderr(`vault-handoff: the browser profile is still open (pid ${open}). Close your browser before asking the owner.`);
      return 1;
    }
  }
  let request: { id: string; url?: string | null; expires_at: string };
  try {
    request = await post(config, 'handoffs', {
      token, login: values.login, url: values.url, message: values.message?.slice(0, 300),
      timeout_seconds: minutes === undefined ? undefined : minutes * 60,
    });
  } catch (error) {
    stderr(`vault-handoff: the owner was not asked (${oneLine(error)}).`);
    return 1;
  }
  stderr(`vault-handoff: asked the owner to finish the sign-in (request ${request.id}); waiting until ${request.expires_at}.`);
  let browser: ChildProcess | null = null;
  if (dir) {
    try {
      browser = (options.openBrowser ?? launchBrowser)(dir, browserUrl(request.url) ?? null, env);
      browser.once('error', (error: NodeJS.ErrnoException) => stderr(`vault-handoff: the browser did not start: ${error.code || error.message}`));
      stderr('vault-handoff: opened the browser profile on this host for the owner.');
    } catch (error) {
      stderr(`vault-handoff: could not open the browser here (${oneLine(error)}); the owner can still answer in AWB.`);
    }
  }
  let interrupted = null as NodeJS.Signals | null;
  const signals: NodeJS.Signals[] = process.platform === 'win32' ? ['SIGINT', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const stop = (signal: NodeJS.Signals) => { interrupted = signal; };
  for (const signal of signals) process.on(signal, stop);
  const deadline = new Date(request.expires_at).getTime() + 60_000;
  let status = 'pending';
  try {
    while (status === 'pending' && !interrupted) {
      await sleep(options.pollMs ?? 2_000);
      if (interrupted) break;
      try {
        status = String((await post(config, 'handoffs/' + request.id))?.status || 'pending');
      } catch (error) {
        if (Date.now() > deadline) { stderr(`vault-handoff: lost the AWB server (${oneLine(error)}).`); status = 'unknown'; }
      }
    }
    if (interrupted) {
      await post(config, `handoffs/${request.id}/cancel`, {}).catch(() => undefined);
      status = 'interrupted';
    }
  } finally {
    for (const signal of signals) process.off(signal, stop);
    if (browser) {
      // After a finished sign-in the window must save it: the owner closes it, or
      // a timed cookie write passes before it is stopped. Otherwise close it now.
      const finished = status === 'done';
      if (finished && browser.exitCode === null && browser.signalCode === null) {
        stderr('vault-handoff: waiting for the owner to close the browser window so it saves the sign-in.');
      }
      await closeBrowser(browser, { waitMs: finished ? options.closeWaitMs ?? COOKIE_COMMIT_WAIT_MS : 0, graceMs: options.closeGraceMs });
    }
  }
  switch (status) {
    case 'done': stderr('vault-handoff: the owner finished the sign-in.'); return 0;
    case 'cancelled': stderr('vault-handoff: the owner declined or the request was replaced.'); return 1;
    case 'expired': stderr('vault-handoff: nobody answered in time.'); return 1;
    case 'interrupted': return 128 + signalNumber(interrupted ?? 'SIGTERM');
    default: return 1;
  }
}

/**
 * `awb-agent-manager browser-profile list | path <name> | open <name> [--url <https url>]`
 * Lets a person on this host sign in to a login's profile directly; AWB's
 * "Open sign-in window" does the same through the manager.
 */
export async function runBrowserProfile(argv: string[], options: VaultCommandOptions = {}): Promise<number> {
  const stderr = options.stderr ?? ((line: string) => { process.stderr.write(line + '\n'); });
  const stdout = options.stdout ?? ((text: string) => { process.stdout.write(text); });
  const env = options.env ?? process.env;
  const usage = 'Usage: awb-agent-manager browser-profile list | path <name> | open <name> [--url <https url>]';
  let positionals: string[];
  let url: string | undefined;
  try {
    const parsed = parseArgs({ args: argv, allowPositionals: true, strict: true, options: { url: { type: 'string' } } });
    positionals = parsed.positionals;
    url = parsed.values.url as string | undefined;
  } catch {
    stderr(usage);
    return 2;
  }
  const [action, name] = positionals;
  try {
    if (action === 'list' && !name) {
      for (const profile of listProfiles(env)) {
        stdout(`${profile.name}\t${profile.holder ? `in use by ${profile.holder.by} (pid ${profile.holder.pid})` : 'free'}\t${profile.dir}\n`);
      }
      return 0;
    }
    if (action === 'path' && name) {
      stdout(profileDir(name, env) + '\n');
      return 0;
    }
    if (action === 'open' && name && (url === undefined || browserUrl(url))) {
      const lock = await acquireProfileLock(name, { by: 'browser-profile open', env });
      try {
        const browser = (options.openBrowser ?? launchBrowser)(lock.dir, url ? browserUrl(url) : null, env);
        stderr(`browser-profile: opened "${name}". Sign in, then close the window.`);
        await new Promise<void>((resolve) => { browser.once('exit', () => resolve()); browser.once('error', () => resolve()); });
      } finally {
        lock.release();
      }
      return 0;
    }
  } catch (error) {
    stderr(`browser-profile: ${oneLine(error)}`);
    return 1;
  }
  stderr(usage);
  return 2;
}

export function signalNumber(signal: NodeJS.Signals): number {
  return ({ SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 } as Record<string, number>)[signal] ?? 1;
}
