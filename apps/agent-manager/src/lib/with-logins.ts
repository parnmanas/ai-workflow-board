/**
 * `awb-agent-manager with-logins -- <command> [args...]`
 *
 * Runs one login program with the password-manager logins granted to this
 * Runtime Host *right now*. An agent process gets PERSONAL_VAULT_* at spawn
 * (agent-env-credentials.ts) and a running process cannot be handed new env,
 * so a login added, edited or revoked after the session started used to stay
 * invisible until the session restarted. This asks the server again at run
 * time, with the same key and the same grant check as a spawn, and puts the
 * result only on the child's env.
 *
 * - Key: the caller's AWB_URL / AWB_API_KEY (every session kind gets a
 *   host-bound write/full key), else the manager config for a local console.
 * - Every inherited PERSONAL_VAULT_* is dropped first, so a revoked login is
 *   gone from the child even though the session still holds the old value.
 * - Values never reach stdout/stderr or argv. Only counts are reported.
 * - Fails closed: if the server cannot be asked, the program does not run on
 *   launch-time values that may be stale or revoked.
 */
import crossSpawn from 'cross-spawn';
import { applyPersonalLoginEnv, fetchAgentEnv } from './agent-env-credentials.js';
import { loadConfig } from './config.js';
import type { AwbConfig } from './rest.js';

const PERSONAL_LOGIN_PREFIX = /^PERSONAL_VAULT_[A-F0-9]{32}_USERNAME$/i;

export interface WithLoginsOptions {
  env?: NodeJS.ProcessEnv;
  configPath?: string;
  stderr?: (line: string) => void;
}

export function withLoginsConfig(env: NodeJS.ProcessEnv, configPath?: string): AwbConfig | null {
  const url = String(env.AWB_URL || '').trim();
  const apiKey = String(env.AWB_API_KEY || '').trim();
  if (url && apiKey) return { url, apiKey };
  return loadConfig(configPath) ?? null;
}

/** Fresh env for the child: inherited env with PERSONAL_VAULT_* replaced by the current grants. */
export async function currentLoginEnv(config: AwbConfig, env: NodeJS.ProcessEnv): Promise<{ env: NodeJS.ProcessEnv; logins: number }> {
  const response = await fetchAgentEnv(config, String(config.account_id || '').trim());
  if (!response) throw new Error('this AWB server cannot return current logins; update the server');
  const next: NodeJS.ProcessEnv = { ...env };
  applyPersonalLoginEnv(next, response.env);
  const logins = Object.keys(next).filter((key) => PERSONAL_LOGIN_PREFIX.test(key)).length;
  return { env: next, logins };
}

export async function runWithLogins(argv: string[], options: WithLoginsOptions = {}): Promise<number> {
  const stderr = options.stderr ?? ((line: string) => { process.stderr.write(line + '\n'); });
  const args = argv[0] === '--' ? argv.slice(1) : argv;
  if (!args.length || !args[0]) {
    stderr('Usage: awb-agent-manager with-logins -- <command> [args...]');
    return 2;
  }
  const baseEnv = options.env ?? process.env;
  const config = withLoginsConfig(baseEnv, options.configPath);
  if (!config?.url || !config.apiKey) {
    stderr('with-logins: no AWB_URL/AWB_API_KEY and no paired manager config.');
    return 1;
  }
  let prepared: { env: NodeJS.ProcessEnv; logins: number };
  try {
    prepared = await currentLoginEnv(config, baseEnv);
  } catch (error: any) {
    const reason = String(error?.message || error).replace(/[\r\n]+/g, ' ').slice(0, 200);
    stderr(`with-logins: could not read current logins (${reason}). The command was not run.`);
    return 1;
  }
  stderr(`with-logins: ${prepared.logins} current login(s)`);
  return new Promise<number>((resolve) => {
    const child = crossSpawn(args[0], args.slice(1), { stdio: 'inherit', env: prepared.env, windowsHide: true });
    const forward = (signal: NodeJS.Signals) => { try { child.kill(signal); } catch { /* already gone */ } };
    const signals: NodeJS.Signals[] = process.platform === 'win32' ? ['SIGINT', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
    for (const signal of signals) process.on(signal, forward);
    const done = (code: number) => {
      for (const signal of signals) process.off(signal, forward);
      resolve(code);
    };
    child.once('error', (error: NodeJS.ErrnoException) => {
      stderr(`with-logins: could not start ${args[0]}: ${error.code || error.message}`);
      done(127);
    });
    child.once('exit', (code, signal) => done(code ?? (signal ? 128 + signalNumber(signal) : 1)));
  });
}

function signalNumber(signal: NodeJS.Signals): number {
  return ({ SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 } as Record<string, number>)[signal] ?? 1;
}
