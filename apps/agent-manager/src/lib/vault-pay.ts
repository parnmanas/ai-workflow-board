/**
 * `awb-agent-manager vault-pay request --login <id> --amount <number> --currency <ISO code> --merchant <who is paid>
 *     [--purpose <what for>] [--url <https checkout page>] [--timeout <minutes>] [--wait] [--json]`
 * `awb-agent-manager vault-pay status --request <id> [--wait] [--json]`
 * `awb-agent-manager vault-pay cancel --request <id> [--json]`
 * `awb-agent-manager vault-pay result --request <id> --outcome paid|failed|unknown
 *     [--reference <order number>] [--amount <number charged>] [--note <text>] [--json]`
 *
 * A card, a bank account and a login its owner marked "approve each use" are
 * never released on a Runtime Host's grant alone. The agent states one payment
 * here; the owner approves it on AWB's password manager screen, and no agent or
 * MCP route can. An approved request is then presented once to
 * `with-logins --login <id> --payment <request id> -- <command>`, which gives
 * the values to that command only. Afterwards the agent reports what came of
 * it; a payment nobody reported on is shown to the owner as "unknown".
 *
 * What is stated here is what the owner sees and what is recorded. It does not
 * limit the card: the merchant charges what the program submits.
 *
 * Nothing secret passes through these commands: the output is the request ID
 * and its state.
 */
import { parseArgs } from 'node:util';
import { browserUrl } from './browser-profiles.js';
import type { VaultCommandOptions } from './with-logins.js';
import { oneLine, post, signalNumber, vaultConfig, VaultRequestError } from './with-logins.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AMOUNT = /^\d{1,13}(?:\.\d{1,6})?$/;
const PAYMENT_ENV = 'AWB_VAULT_PAYMENT';
const MAX_MINUTES = 24 * 60;

interface PaymentState {
  id: string; status: string; login: string; amount: string; currency: string; merchant: string;
  expires_at: string; resolved_at?: string | null; issued_at?: string | null; settled_at?: string | null;
}

// Why the server would not take a request or a result, in words an agent can act on.
const REFUSALS: Record<string, string> = {
  not_granted: 'this Runtime Host may not use that card, account or login; its owner grants it in AWB → Settings → Password manager',
  no_approval_needed: 'that login needs no approval; run `awb-agent-manager with-logins --login <id> -- <command>` directly',
  invalid_payment: 'the amount does not fit the currency (for example 12.99 USD or 15000 KRW), or the currency or merchant is not valid',
  too_many_requests: 'this Runtime Host asked too often in the last hour',
  too_many_pending: 'too many requests are already waiting for the owner',
  payment_not_used: 'the values of this payment were never released, so there is nothing to report; withdraw it with `vault-pay cancel`',
  already_settled: 'the outcome of this payment is already recorded',
};

const USAGE = [
  'Usage: awb-agent-manager vault-pay request --login <id> --amount <number> --currency <ISO code> --merchant <who is paid> [--purpose <what for>] [--url <https checkout page>] [--timeout <minutes>] [--wait] [--json]',
  '       awb-agent-manager vault-pay status --request <id> [--wait] [--json]',
  '       awb-agent-manager vault-pay cancel --request <id> [--json]',
  '       awb-agent-manager vault-pay result --request <id> --outcome paid|failed|unknown [--reference <order number>] [--amount <number charged>] [--note <text>] [--json]',
].join('\n');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function isState(value: any): value is PaymentState {
  return !!value && typeof value.id === 'string' && typeof value.status === 'string' && typeof value.expires_at === 'string';
}

/** What the state means for the agent and what it does next. */
function explain(state: PaymentState): string {
  switch (state.status) {
    case 'pending': return `waiting for the owner until ${state.expires_at}`;
    case 'approved': return `the owner approved. Run the payment before ${state.expires_at}: awb-agent-manager with-logins --login ${state.login} --payment ${state.id} -- <command>`;
    case 'declined': return 'the owner declined';
    case 'cancelled': return 'the request was withdrawn, or this Runtime Host no longer has the item';
    case 'expired': return 'it ran out of time: nobody approved, or the approval was not used in time. Ask again if it is still needed';
    case 'issued': return `the values were released. Report what came of it: awb-agent-manager vault-pay result --request ${state.id} --outcome paid|failed|unknown`;
    case 'paid': return 'recorded as paid';
    case 'failed': return 'recorded as not paid';
    case 'unknown': return `the outcome is not known. Report it when you know (awb-agent-manager vault-pay result --request ${state.id} --outcome paid|failed); otherwise the owner settles it`;
    default: return state.status;
  }
}

function report(state: PaymentState, json: boolean): string {
  if (json) {
    return JSON.stringify({
      request: state.id, status: state.status, login: state.login, amount: state.amount, currency: state.currency, merchant: state.merchant,
      expires_at: state.expires_at, resolved_at: state.resolved_at ?? null, issued_at: state.issued_at ?? null, settled_at: state.settled_at ?? null,
    }) + '\n';
  }
  return [
    `request: ${state.id}`, `status: ${state.status}`, `login: ${state.login}`, `amount: ${state.amount} ${state.currency}`,
    `merchant: ${state.merchant}`, `expires: ${state.expires_at}`,
  ].join('\n') + '\n';
}

/** The server's refusal in words, or the plain request error. */
function problem(error: unknown): string {
  const reason = error instanceof VaultRequestError ? error.reason : undefined;
  return (reason && REFUSALS[reason]) || oneLine(error);
}

export async function runVaultPay(argv: string[], options: VaultCommandOptions = {}): Promise<number> {
  const stderr = options.stderr ?? ((line: string) => { process.stderr.write(line + '\n'); });
  const stdout = options.stdout ?? ((text: string) => { process.stdout.write(text); });
  const env = options.env ?? process.env;
  const [action, ...rest] = argv;
  let values: {
    login?: string; amount?: string; currency?: string; merchant?: string; purpose?: string; url?: string; timeout?: string;
    request?: string; outcome?: string; reference?: string; note?: string; wait?: boolean; json?: boolean;
  };
  try {
    ({ values } = parseArgs({ args: rest, strict: true, options: {
      login: { type: 'string' }, amount: { type: 'string' }, currency: { type: 'string' }, merchant: { type: 'string' }, purpose: { type: 'string' },
      url: { type: 'string' }, timeout: { type: 'string' }, request: { type: 'string' }, outcome: { type: 'string' }, reference: { type: 'string' },
      note: { type: 'string' }, wait: { type: 'boolean' }, json: { type: 'boolean' },
    } }) as any);
  } catch {
    stderr(USAGE);
    return 2;
  }
  const json = !!values.json;
  const minutes = values.timeout === undefined ? undefined : Number(values.timeout);
  // Inside the with-logins command the request is known: the one approval that run used.
  const inherited = String(env[PAYMENT_ENV] || '').split(',').map((id) => id.trim()).filter(Boolean);
  const request = values.request ?? (inherited.length === 1 ? inherited[0] : undefined);
  const valid = action === 'request'
    ? UUID.test(values.login ?? '') && AMOUNT.test(values.amount ?? '') && /^[A-Za-z]{3}$/.test(values.currency ?? '')
      && !!values.merchant?.trim() && values.merchant.trim().length <= 200 && (values.purpose ?? '').length <= 300
      && (values.url === undefined || !!browserUrl(values.url))
      && (minutes === undefined || (Number.isInteger(minutes) && minutes >= 1 && minutes <= MAX_MINUTES))
    : action === 'status' || action === 'cancel' ? UUID.test(request ?? '')
      : action === 'result' ? UUID.test(request ?? '') && ['paid', 'failed', 'unknown'].includes(values.outcome ?? '')
        && (values.amount === undefined || AMOUNT.test(values.amount)) && (values.reference ?? '').length <= 200 && (values.note ?? '').length <= 300
        : false;
  if (!valid) {
    stderr(USAGE);
    if (action === 'request') stderr(`  --amount is a plain number such as 12.99 or 15000; --currency a three-letter code; --url an https URL; --timeout 1-${MAX_MINUTES} minutes (default 30).`);
    return 2;
  }
  const config = vaultConfig(env, options.configPath);
  if (!config?.url || !config.apiKey) {
    stderr('vault-pay: no AWB_URL/AWB_API_KEY and no paired manager config.');
    return 1;
  }

  // Waits while the owner has not answered. Exit 0 only for an approval that can still be used.
  const wait = async (first: PaymentState): Promise<number> => {
    let interrupted = null as NodeJS.Signals | null;
    const signals: NodeJS.Signals[] = process.platform === 'win32' ? ['SIGINT', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
    const stop = (signal: NodeJS.Signals) => { interrupted = signal; };
    for (const signal of signals) process.on(signal, stop);
    const started = Date.now();
    const deadline = new Date(first.expires_at).getTime() + 60_000;
    let state = first;
    let lost = false;
    try {
      while (state.status === 'pending' && !interrupted && !lost) {
        await sleep(options.pollMs ?? (Date.now() - started < 60_000 ? 2_000 : 5_000));
        if (interrupted) break;
        try {
          const next = await post(config, 'payments/' + first.id);
          if (isState(next)) state = next;
        } catch (error) {
          if ((error instanceof VaultRequestError && error.reason) || Date.now() > deadline) {
            stderr(`vault-pay: lost the request (${oneLine(error)}).`);
            lost = true;
          }
        }
      }
    } finally {
      for (const signal of signals) process.off(signal, stop);
    }
    if (interrupted) {
      // The owner may still answer: the request stays. A tool's time limit must not make the agent ask twice.
      stderr(`vault-pay: stopped waiting; the request is still open. Look again with \`awb-agent-manager vault-pay status --request ${first.id} --wait\`, or withdraw it with \`awb-agent-manager vault-pay cancel --request ${first.id}\`.`);
      return 128 + signalNumber(interrupted);
    }
    if (lost) return 1;
    if (action === 'status') stdout(report(state, json));
    stderr(`vault-pay: ${explain(state)}.`);
    return state.status === 'approved' ? 0 : 1;
  };

  try {
    if (action === 'request') {
      const state = await post(config, 'payments', {
        login: values.login, amount: values.amount, currency: values.currency!.toUpperCase(), merchant: values.merchant!.trim(),
        purpose: values.purpose?.trim() || undefined, url: values.url === undefined ? undefined : browserUrl(values.url) ?? undefined,
        timeout_seconds: minutes === undefined ? undefined : minutes * 60,
        session_id: env.AWB_SESSION_ID || undefined, cli: env.AWB_SESSION_CLI || undefined,
      });
      if (!isState(state)) throw new VaultRequestError('malformed response');
      stdout(report(state, json));
      stderr(`vault-pay: asked the owner (request ${state.id}); nothing is released yet. The owner approves in AWB → Settings → Password manager; an agent cannot. `
        + `After the approval run the payment within 15 minutes: awb-agent-manager with-logins --login ${state.login} --payment ${state.id} -- <command>. `
        + `Then report it: awb-agent-manager vault-pay result --request ${state.id} --outcome paid|failed|unknown.`);
      return values.wait ? await wait(state) : 0;
    }
    if (action === 'status') {
      const state = await post(config, 'payments/' + request);
      if (!isState(state)) throw new VaultRequestError('malformed response');
      if (values.wait && state.status === 'pending') return await wait(state);
      stdout(report(state, json));
      stderr(`vault-pay: ${explain(state)}.`);
      return !values.wait || state.status === 'approved' ? 0 : 1;
    }
    if (action === 'cancel') {
      const state = await post(config, `payments/${request}/cancel`, {});
      if (!isState(state)) throw new VaultRequestError('malformed response');
      stdout(report(state, json));
      stderr(state.status === 'cancelled' ? 'vault-pay: the request is withdrawn.' : `vault-pay: not withdrawn: ${explain(state)}.`);
      return state.status === 'cancelled' ? 0 : 1;
    }
    const state = await post(config, `payments/${request}/result`, {
      outcome: values.outcome, reference: values.reference?.trim() || undefined, amount: values.amount, note: values.note?.trim() || undefined,
    });
    if (!isState(state)) throw new VaultRequestError('malformed response');
    stdout(report(state, json));
    stderr(`vault-pay: ${explain(state)}.`);
    return 0;
  } catch (error) {
    const what = action === 'request' ? 'the owner was not asked' : action === 'result' ? 'the result was not recorded' : action === 'cancel' ? 'the request was not withdrawn' : 'the request could not be read';
    stderr(`vault-pay: ${what} (${problem(error)}).`);
    return 1;
  }
}
