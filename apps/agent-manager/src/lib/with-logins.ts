/**
 * Personal vault logins are requested when a login program runs, never put in
 * an agent's environment at spawn, so the owner sees every use.
 *
 * `awb-agent-manager with-logins --login <id> [--login <id>] [--reason <text>] -- <command> [args...]`
 *   Asks the server for exactly these logins with the caller's AWB_URL /
 *   AWB_API_KEY (every session kind gets a host-bound write/full key; a local
 *   console falls back to the manager config). The server records each issue,
 *   or the refusal, before any value leaves. The values go only on the child's
 *   env as PERSONAL_VAULT_<ID>_USERNAME/_PASSWORD, together with AWB_VAULT_GRANT,
 *   a short-lived token for one-time codes of these logins.
 *
 * `awb-agent-manager vault-otp --login <id>`
 *   Run by that login program when the site asks for its second factor. Prints
 *   the current code to stdout; the program reads it and types it. The server
 *   generates the code from the stored setup key and logs it.
 *
 * Values and codes never reach this wrapper's own stderr or argv. Both fail
 * closed: when the server cannot be asked, nothing runs on stale values.
 */
import crossSpawn from 'cross-spawn';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig } from './config.js';
import type { AwbConfig } from './rest.js';

const VAULT_ENV = /^PERSONAL_VAULT_[A-F0-9]{32}_(?:USERNAME|PASSWORD)$/i;
const GRANT_ENV = 'AWB_VAULT_GRANT';
const REQUEST_TIMEOUT_MS = 15_000;

export interface VaultCommandOptions {
  env?: NodeJS.ProcessEnv;
  configPath?: string;
  stderr?: (line: string) => void;
  stdout?: (text: string) => void;
}

export function vaultConfig(env: NodeJS.ProcessEnv, configPath?: string): AwbConfig | null {
  const url = String(env.AWB_URL || '').trim();
  const apiKey = String(env.AWB_API_KEY || '').trim();
  if (url && apiKey) return { url, apiKey };
  return loadConfig(configPath) ?? null;
}

class VaultRequestError extends Error {}

async function post(config: AwbConfig, path: string, body: object): Promise<any> {
  let response: Response;
  try {
    response = await fetch(`${config.url.replace(/\/$/, '')}/api/agent-manager/vault/${path}`, {
      method: 'POST', redirect: 'error',
      headers: { 'X-Agent-Key': config.apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error: any) {
    throw new VaultRequestError(String(error?.cause?.code || error?.name || error?.message || error));
  }
  if (response.status === 404) throw new VaultRequestError('this AWB server has no on-demand vault route; update the server');
  const payload: any = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = [payload?.error, payload?.reason, Array.isArray(payload?.denied) ? 'login(s) ' + payload.denied.join(', ') : '']
      .filter((part) => typeof part === 'string' && part).join(': ');
    throw new VaultRequestError(`HTTP ${response.status}${detail ? ' ' + detail : ''}`);
  }
  return payload;
}

// The executable and the script it runs, never the remaining arguments.
export function describeCommand(args: readonly string[]): string {
  const script = args.slice(1).find((arg) => !arg.startsWith('-') && /\.[cm]?[jt]s$|\.py$|\.sh$|\.ps1$|\.rb$/i.test(arg));
  return [basename(args[0] || ''), script ? basename(script) : ''].filter(Boolean).join(' ').slice(0, 300);
}

function oneLine(value: unknown): string {
  return String((value as any)?.message ?? value).replace(/[\r\n]+/g, ' ').slice(0, 300);
}

export async function runWithLogins(argv: string[], options: VaultCommandOptions = {}): Promise<number> {
  const stderr = options.stderr ?? ((line: string) => { process.stderr.write(line + '\n'); });
  const usage = 'Usage: awb-agent-manager with-logins --login <id> [--login <id>] [--reason <text>] -- <command> [args...]';
  const split = argv.indexOf('--');
  const own = split >= 0 ? argv.slice(0, split) : argv;
  const command = split >= 0 ? argv.slice(split + 1) : [];
  let logins: string[];
  let reason: string | undefined;
  try {
    const { values } = parseArgs({ args: own, options: { login: { type: 'string', multiple: true }, reason: { type: 'string' } }, strict: true });
    logins = (values.login as string[] | undefined) ?? [];
    reason = values.reason as string | undefined;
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
  let issued: { env: Record<string, string>; token: string; logins: Array<{ id: string; otp?: boolean }> };
  try {
    issued = await post(config, 'logins', {
      logins, reason,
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
  for (const key of Object.keys(env)) if (VAULT_ENV.test(key) || key.toUpperCase() === GRANT_ENV) delete env[key];
  for (const [key, value] of Object.entries(issued.env ?? {})) if (VAULT_ENV.test(key)) env[key] = value;
  env[GRANT_ENV] = issued.token;
  const withOtp = (issued.logins ?? []).filter((login) => login.otp).length;
  stderr(`with-logins: ${(issued.logins ?? []).length} login(s) issued and logged${withOtp ? `; ${withOtp} with one-time codes via vault-otp` : ''}`);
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

function signalNumber(signal: NodeJS.Signals): number {
  return ({ SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 } as Record<string, number>)[signal] ?? 1;
}
