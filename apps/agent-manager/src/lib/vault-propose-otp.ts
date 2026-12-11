/**
 * `awb-agent-manager vault-propose-otp --login <id> (--qr <image> | --uri-file <file> | < link on stdin)
 *     [--issuer <text>] [--account <text>] [--index <n>] [--wait] [--json]`
 * `awb-agent-manager vault-propose-otp --list (--qr <image> | --uri-file <file> | < link on stdin)`
 *
 * Only the owner edits a password-manager login. When the owner gives an agent
 * an authenticator QR picture or an otpauth link, the agent runs this to hand
 * the one-time code (TOTP) key to the owner for approval. The login must be
 * granted to this Runtime Host. Nothing changes until the owner approves on the
 * password manager screen, where the same confirmation code is shown next to
 * the code the proposed key produces now.
 *
 * The key is read from a file or stdin only, never from the command line, and
 * goes to the AWB server in the request body. It is never written to stdout,
 * stderr or a log: the output is the request ID, the confirmation code and the
 * key's label and settings.
 *
 * A Google Authenticator export holds several accounts. Pick one with --issuer,
 * --account or --index; --list prints the accounts (labels only) and sends
 * nothing.
 */
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import type { VaultCommandOptions } from './with-logins.js';
import { oneLine, post, signalNumber, vaultConfig, VaultRequestError } from './with-logins.js';
import { OtpQrError, parseOtpQr, type OtpQrAccount } from './otp-qr.js';
import { decodeQrImage, QrImageError } from './qr-image.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_INPUT_BYTES = 40 * 1024 * 1024;

export interface ProposeOtpOptions extends VaultCommandOptions {
  /** The link or picture piped in, when neither --qr nor --uri-file is given (tests replace it). */
  stdin?: () => Promise<Uint8Array>;
}

const QR_PROBLEMS: Record<string, string> = {
  not_otp: 'that is not an authenticator code (it must be an otpauth:// or otpauth-migration:// link, or a QR picture of one)',
  hotp: 'that account uses counter-based codes; the password manager keeps time-based codes only',
  unsupported: 'that account uses an algorithm, digit count, period or key the password manager cannot keep',
  invalid: 'the authenticator code is damaged or incomplete',
  unreadable: 'the file is not a readable PNG or JPEG picture',
  no_qr: 'no QR code was found in the picture; use a sharper or closer picture',
};

async function readStdin(): Promise<Uint8Array> {
  if (process.stdin.isTTY) return new Uint8Array();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_INPUT_BYTES) throw new QrImageError('unreadable');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

const isPicture = (bytes: Uint8Array) =>
  (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) || (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff);

/** A picture is decoded; anything else is the link itself. */
async function accountsIn(bytes: Uint8Array): Promise<OtpQrAccount[]> {
  if (bytes.length > MAX_INPUT_BYTES) throw new QrImageError('unreadable');
  return parseOtpQr(isPicture(bytes) ? await decodeQrImage(bytes) : Buffer.from(bytes).toString('utf8'));
}

const same = (value: string, wanted: string) => value.trim().toLowerCase() === wanted.trim().toLowerCase();

function describe(account: OtpQrAccount, index: number): string {
  const settings = account.totp ? `${account.totp.algorithm}, ${account.totp.digits} digits, ${account.totp.period} s` : `cannot be kept (${account.problem})`;
  return `${index + 1}\t${account.issuer || '-'}\t${account.account || '-'}\t${settings}`;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function runVaultProposeOtp(argv: string[], options: ProposeOtpOptions = {}): Promise<number> {
  const stderr = options.stderr ?? ((line: string) => { process.stderr.write(line + '\n'); });
  const stdout = options.stdout ?? ((text: string) => { process.stdout.write(text); });
  const usage = 'Usage: awb-agent-manager vault-propose-otp --login <id> (--qr <image> | --uri-file <file> | < link on stdin) [--issuer <text>] [--account <text>] [--index <n>] [--wait] [--json]\n'
    + '       awb-agent-manager vault-propose-otp --list (--qr <image> | --uri-file <file> | < link on stdin)';
  let values: { login?: string; qr?: string; 'uri-file'?: string; issuer?: string; account?: string; index?: string; list?: boolean; wait?: boolean; json?: boolean };
  try {
    ({ values } = parseArgs({ args: argv, strict: true, options: {
      login: { type: 'string' }, qr: { type: 'string' }, 'uri-file': { type: 'string' }, issuer: { type: 'string' }, account: { type: 'string' },
      index: { type: 'string' }, list: { type: 'boolean' }, wait: { type: 'boolean' }, json: { type: 'boolean' },
    } }) as any);
  } catch {
    stderr(usage);
    // A key or link typed as an argument is already in the process list and the transcript.
    if (argv.some((arg) => /otpauth/i.test(arg))) stderr('  Never put the link or key on the command line. Save it to a file (--uri-file) or pipe it on stdin.');
    return 2;
  }
  const index = values.index === undefined ? undefined : Number(values.index);
  if ((values.qr !== undefined && values['uri-file'] !== undefined) || (index !== undefined && !(Number.isInteger(index) && index >= 1))
    || (!values.list && !UUID.test(values.login ?? ''))) {
    stderr(usage);
    return 2;
  }
  const path = values.qr ?? values['uri-file'];
  let accounts: OtpQrAccount[];
  try {
    const bytes = path !== undefined ? await readFile(path) : await (options.stdin ?? readStdin)();
    if (!bytes.length) {
      stderr(path !== undefined ? 'vault-propose-otp: the file is empty.' : usage + '\n  Give the QR picture with --qr, or the link with --uri-file or on stdin.');
      return path !== undefined ? 1 : 2;
    }
    accounts = await accountsIn(bytes);
  } catch (error) {
    // Only fixed words and the file system's error code: the input holds the key.
    const problem = error instanceof OtpQrError || error instanceof QrImageError ? QR_PROBLEMS[error.problem] : `could not read the input (${String((error as NodeJS.ErrnoException)?.code || 'error')})`;
    stderr(`vault-propose-otp: ${problem}.`);
    return 1;
  }
  if (values.list) {
    stdout('#\tissuer\taccount\tsettings\n' + accounts.map(describe).join('\n') + '\n');
    return 0;
  }
  const matches = accounts.map((account, at) => ({ account, at }))
    .filter(({ account, at }) => (index === undefined || at === index - 1)
      && (values.issuer === undefined || same(account.issuer, values.issuer))
      && (values.account === undefined || same(account.account, values.account)));
  if (matches.length !== 1) {
    stderr(`vault-propose-otp: ${matches.length ? 'several accounts match' : 'no account matches'}. Choose one with --index, --issuer or --account:`);
    stderr('#\tissuer\taccount\tsettings\n' + accounts.map(describe).join('\n'));
    return 2;
  }
  const chosen = matches[0].account;
  if (!chosen.totp) {
    stderr(`vault-propose-otp: ${QR_PROBLEMS[chosen.problem ?? 'invalid']}.`);
    return 1;
  }
  const env = options.env ?? process.env;
  const config = vaultConfig(env, options.configPath);
  if (!config?.url || !config.apiKey) {
    stderr('vault-propose-otp: no AWB_URL/AWB_API_KEY and no paired manager config.');
    return 1;
  }
  let proposal: { id: string; confirmation_code: string; expires_at: string; issuer: string; account: string; algorithm: string; digits: number; period: number; replaces_existing?: boolean };
  try {
    proposal = await post(config, 'otp-proposals', {
      login: values.login, totp: chosen.totp, issuer: chosen.issuer.slice(0, 200) || undefined, account: chosen.account.slice(0, 320) || undefined,
      session_id: env.AWB_SESSION_ID || undefined, cli: env.AWB_SESSION_CLI || undefined,
    });
    if (typeof proposal?.id !== 'string' || typeof proposal.confirmation_code !== 'string') throw new VaultRequestError('malformed response');
  } catch (error) {
    stderr(`vault-propose-otp: the key was not proposed (${oneLine(error)}).`);
    return 1;
  }
  const report = {
    request: proposal.id, confirmation_code: proposal.confirmation_code, login: values.login, issuer: proposal.issuer || '', account: proposal.account || '',
    algorithm: proposal.algorithm, digits: proposal.digits, period: proposal.period, expires_at: proposal.expires_at, replaces_existing: !!proposal.replaces_existing,
  };
  stdout(values.json ? JSON.stringify(report) + '\n' : [
    `request: ${report.request}`, `confirmation code: ${report.confirmation_code}`, `login: ${report.login}`,
    `issuer: ${report.issuer || '-'}`, `account: ${report.account || '-'}`,
    `algorithm: ${report.algorithm}`, `digits: ${report.digits}`, `period: ${report.period} s`, `expires: ${report.expires_at}`,
  ].join('\n') + '\n');
  stderr('vault-propose-otp: proposed; nothing is saved yet. Tell the owner the confirmation code. The owner opens AWB → Settings → Password manager, '
    + 'checks that it shows the same confirmation code and that the code shown for the key matches their authenticator app, and approves there.'
    + (report.replaces_existing ? ' This login already has one-time codes: approving replaces its key.' : ''));
  if (!values.wait) return 0;

  let interrupted = null as NodeJS.Signals | null;
  const signals: NodeJS.Signals[] = process.platform === 'win32' ? ['SIGINT', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const stop = (signal: NodeJS.Signals) => { interrupted = signal; };
  for (const signal of signals) process.on(signal, stop);
  const deadline = new Date(proposal.expires_at).getTime() + 60_000;
  let status = 'pending';
  try {
    while (status === 'pending' && !interrupted) {
      await sleep(options.pollMs ?? 2_000);
      if (interrupted) break;
      try {
        status = String((await post(config, 'otp-proposals/' + proposal.id))?.status || 'pending');
      } catch (error) {
        if (Date.now() > deadline) { stderr(`vault-propose-otp: lost the AWB server (${oneLine(error)}).`); status = 'unknown'; }
      }
    }
    if (interrupted) {
      await post(config, `otp-proposals/${proposal.id}/cancel`, {}).catch(() => undefined);
      status = 'interrupted';
    }
  } finally {
    for (const signal of signals) process.off(signal, stop);
  }
  switch (status) {
    case 'approved': stderr('vault-propose-otp: the owner approved; the login now has this one-time code key.'); return 0;
    case 'declined': stderr('vault-propose-otp: the owner declined.'); return 1;
    case 'cancelled': stderr('vault-propose-otp: the proposal was withdrawn, replaced, or the host lost the login.'); return 1;
    case 'expired': stderr('vault-propose-otp: nobody approved in time.'); return 1;
    case 'interrupted': return 128 + signalNumber(interrupted ?? 'SIGTERM');
    default: return 1;
  }
}
