#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import {
  AGENT_MANAGER_HOME,
  CONFIG_PATH,
  MAIN_CLONES_PATH,
  MANAGED_AGENTS_DIR,
  OUTBOX_PATH,
  SESSION_DEFER_PATH,
} from './lib/constants.js';
import { loadConfig, resolveAgentId } from './lib/config.js';
import { installCrashHandlers, log } from './lib/logging.js';
import { acquireAgentLock, type LockHandle } from './lib/agent-lockfile.js';
import {
  consumeUpdateHandoff,
  isSystemdReExecPending,
  markBootVerified,
  pendingRestartReason,
  restartManager,
  runBootVerification,
  runBootVerificationTimeout,
  runSelfUpdate,
  setPlannedRestartHook,
  setRunningVersion,
  UpdateChecker,
  watchArmedBootStops,
} from './lib/self-update.js';
import { deliverRestartResume, readRestartResume, writeRestartResume, type InterruptedTicket } from './lib/restart-resume.js';
import { effectivePlatform, insideAgentSession, restartHint } from './lib/supervisor.js';
import { BOOT_VERIFY_TIMEOUT_MS } from './lib/self-update-rollback.js';
import { runSetup, type SetupOptions } from './lib/setup.js';
import { installService, uninstallService, type ServicePlatform } from './lib/service-install.js';
import { PresenceHeartbeat } from './lib/presence-heartbeat.js';
import { InstanceHeartbeat } from './lib/instance-heartbeat.js';
import type { WorktreeStatusEntry, RunWorkspaceStatusEntry } from './lib/instance-heartbeat.js';
import { computeAgentLaunchSpecs } from './lib/launch-spec.js';
import type { AgentLaunchSpecEntry } from './lib/launch-spec.js';
import { spawnFailureTracker } from './lib/spawn-failure-tracker.js';
import { EventStream } from './lib/event-stream.js';
import { SubagentManager } from './lib/subagent-manager.js';
import { ChatSessionManager } from './lib/chat-session-manager.js';
import { TicketSessionManager } from './lib/ticket-session-manager.js';
import { CircuitBreaker } from './lib/circuit-breaker.js';
import { InflightDispatchTracker, DispatchBlockTracker } from './lib/dispatch-preflight.js';
import { SessionLimitDeferStore } from './lib/session-limit-defer.js';
import { uploadIfNewErrors } from './lib/error-log-uploader.js';
import { onFlushThreshold } from './lib/event-log-recorder.js';
import {
  cleanupOrphanHermesProcesses,
  cleanupOrphanSubagents,
} from './lib/orphan-cleanup.js';
import { FsBrowser } from './lib/fs-browser.js';
import { SubagentMonitor } from './lib/subagent-monitor.js';
import { createAdapter, KNOWN_ADAPTER_CLI_TYPES } from './lib/cli-adapters/index.js';
import { cliDispatch, cliModulesWith, findCliModule } from './lib/clis/index.js';
// ticket 40110b64 — CLI별 모델 열거. main.ts 는 자기 자신을 즉시 실행하는
// 진입점이라 테스트에서 import 할 수 없어서, 재사용·검증 가능하도록 lib 로 뺐다.
import { AVAILABLE_MODELS_REFRESH_MS, gatherAvailableModels, gatheredModelEfforts } from './lib/available-models.js';
import { candidateKeyFor, listCliInstalls, npmLatestApplies, runCliUpdate } from './lib/cli-update.js';
import { CLI_LATEST_REFRESH_MS, fetchCliLatestVersions, fetchLatestVersionsForSpecs } from './lib/cli-latest.js';
import { acpAdapterClis, acpAdapterPackages, acpAdapterSpec, collectAcpAdapters } from './lib/clis/acp-adapter-info.js';
import { compareVersions, managedAdapterRoot } from './lib/clis/bundled-acp.js';
import { type AcpAdapterUpdateResult, updateManagedAcpAdapter } from './lib/clis/acp-adapter-update.js';
import { findOnPath } from './lib/find-on-path.js';
import { runWithSudo } from './lib/sudo-runner.js';
import { describeInstallMethod, detectInstallMethod, type InstallMethod } from './lib/cli-install-method.js';
import { readSnapChannelLatest } from './lib/snap-channel.js';
import { canonicalPathKey } from './lib/cli-resolver.js';
import {
  HostStampWatcher,
  bumpHostStamp,
  defaultHostDir,
  describeHostSharing,
  liveHostLockHolder,
  managerInstallLockName,
  withHostLock,
} from './lib/host-shared.js';
import { runServiceHandbackIfStray } from './lib/service-handback.js';
import type { CliInstallEntry } from './lib/instance-heartbeat.js';
import {
  checkAuxiliaryCli,
  discoverRuntimeCapabilities,
  formatCliResolutionSummary,
} from './lib/runtime/runtime-health.js';
import { promptComposer } from './lib/prompts.js';
import { ManagedAgentRegistry } from './lib/managed-agents.js';
import { ManagedAgentContextRegistry } from './lib/managed-agent-context.js';
import { WorktreeManager, worktreeSlug } from './lib/worktree-manager.js';
import { AgentManagerCommandHandler, credentialKind } from './lib/agent-manager-commands.js';
import {
  listManagedAgentDirs,
  readManagedAgentConfig,
  readApiKeyForRehydrate,
  readAgentCredential,
  mcpConfigPathFor,
  subagentLogPathFor,
  cliHomeDirFor,
  ensureCliHomeDir,
} from './lib/managed-agent-store.js';
import type { SessionAwareConfig } from './lib/base-session-manager.js';
import type { SubagentAwareConfig } from './lib/subagent-manager.js';
import { MANAGER_CAPABILITIES, shutdownRuntimeProfiles } from './lib/runtime-profiles.js';
import { AgentSessionRunner, detectAcpSessionClis } from './lib/agent-session-runner.js';
import { TerminalRunner } from './lib/terminal-runner.js';
import { MemoryRunner } from './lib/cli-memory-runner.js';
import { CHAT_WORKDIR_ROOT } from './lib/chat-workdirs.js';
import { loadAgentInfo } from './lib/config.js';
import { MessageOutbox } from './lib/outbox.js';
import { startRotatingLoginSync } from './lib/rotating-login-sync.js';
import {
  setRestOutbox,
  postChatRoomMessageRaw,
  postSilentExitSystemCommentRaw,
  postDispatchAckRaw,
  postCommandAckRaw,
  postCliLoginProgressRaw,
  fetchSudoTicket,
  claimPrivilegedCommand,
  postPrivilegedCommandResult,
} from './lib/rest.js';
import { RuntimeSupervisor } from './lib/runtime/runtime-supervisor.js';
import { postRuntimeChildEvent } from './lib/rest.js';
import { CliLoginManager } from './lib/cli-login.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

interface CliFlags {
  config?: string;
  account?: string;
  workspace?: string;
  runtimeProfile?: string;
  dryRun: boolean;
  help: boolean;
  version: boolean;
  force: boolean;
}

function readPkgVersion(): string {
  try {
    const pkgPath = resolve(__dirname, '..', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function parseFlags(argv: string[]): CliFlags {
  let values: Record<string, unknown>;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        config: { type: 'string', short: 'c' },
        account: { type: 'string' },
        workspace: { type: 'string', short: 'w' },
        'runtime-profile': { type: 'string' },
        'dry-run': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
        force: { type: 'boolean', short: 'f' },
      },
      allowPositionals: false,
      strict: true,
    }));
  } catch (err: any) {
    process.stderr.write(`\n  ✗ ${err?.message ?? err}\n\n`);
    process.stderr.write(`  Run \`awb-agent-manager --help\` for usage.\n\n`);
    process.exit(2);
  }

  return {
    config: values.config as string | undefined,
    account: values.account as string | undefined,
    workspace: values.workspace as string | undefined,
    runtimeProfile: values['runtime-profile'] as string | undefined,
    dryRun: Boolean(values['dry-run']),
    help: Boolean(values.help),
    version: Boolean(values.version),
    force: Boolean(values.force),
  };
}

function printHelp(): void {
  process.stdout.write(`awb-agent-manager — AWB Runtime Host

Usage:
  awb-agent-manager                       start the manager (uses saved config)
  awb-agent-manager setup [opts]          first-run pairing wizard
  awb-agent-manager with-logins --login ID [--login ID] [--payment REQUEST] [--reason TEXT] [--profile-wait SEC] -- CMD
                                          request these password-manager logins (logged)
                                          and run CMD with them in its environment; a card,
                                          a bank account or an approve-each-use login also
                                          needs --payment, a request its owner approved
  awb-agent-manager vault-pay request --login ID --amount N --currency CODE --merchant TEXT
                            [--purpose TEXT] [--url URL] [--timeout MIN] [--wait]
                                          ask the owner to approve one payment in AWB; nothing
                                          is released until they do, and an agent cannot approve
  awb-agent-manager vault-pay status|cancel --request ID
                                          look at a payment request (--wait waits for the
                                          owner's answer), or withdraw it
  awb-agent-manager vault-pay result --request ID --outcome paid|failed|unknown [--reference TEXT]
                                          report what came of an approved payment
  awb-agent-manager vault-otp --login ID  print the login's current one-time code
                                          (run by CMD inside with-logins; logged)
  awb-agent-manager vault-handoff --login ID [--message TEXT] [--url URL] [--timeout MIN]
                                          ask the owner to finish a sign-in in the login's
                                          browser profile here; waits (run by CMD; logged)
  awb-agent-manager vault-propose-otp --login ID (--qr IMAGE | --uri-file FILE | < link on stdin)
                                          hand the owner a one-time code key to approve in
                                          the password manager; prints a confirmation code,
                                          never the key ([--issuer|--account|--index] picks one
                                          account of an export, --list shows them, --wait waits)
  awb-agent-manager browser-profile list | path NAME | open NAME [--url URL]
                                          sign in to a login's browser profile by hand
  awb-agent-manager project-check [--json] [--all] [--offline] [--folder PATH]
                                          show unfinished work left in this host's project
                                          repositories (uncommitted, unpushed, stashes, worktrees)
  awb-agent-manager service install [..]  register as a background service (auto-detects host)
  awb-agent-manager service uninstall     remove the registered service
  awb-agent-manager mcp-host              run the host-tools MCP server over stdio
                                          (spawned by managed agents; not for direct use)
  awb-agent-manager [options]             start with overrides

Options:
  -c, --config <path>     Path to config.json (default: ${CONFIG_PATH})
      --account <id>      Override account_id from config
  -w, --workspace <id>    Deprecated alias for --account
      --runtime-profile <path|none> (deprecated; ignored)
                            Select backends explicitly per execution; default is Anthropic
  -f, --force             Take over the lockfile from a stale or running owner
      --dry-run           Load config and exit without starting runtime
  -h, --help              Show this help text
  -v, --version           Print version

Setup options (\`awb-agent-manager setup ...\`):
      --url <url>            AWB server base URL (skip prompt)
      --token <token>        Pairing token from AWB Hosts
      --instance-id <id>     Stable id reported on heartbeats (default <hostname>-<rand>)
      --non-interactive      Fail fast on missing fields instead of prompting
      --force                Overwrite an existing config.json

Service options (\`awb-agent-manager service install ...\`):
      --system               Install at system scope (sudo / admin, runs at boot)
                             Default: user scope (no admin, runs at logon)
      --platform <p>         Force a specific service backend instead of auto-detect:
                             auto (default) | systemd | sysvinit | synology | launchd | windows
      --exec-path <path>     Override path to dist/main.js (default: this binary's location)
      --dry-run              Print the unit/plist/script without writing or running registrar
      --unit-only            Write the unit file but skip daemon-reload / load / register

Platform mapping (auto):
  linux + systemd        → ~/.config/systemd/user/ (user) | /etc/systemd/system/ (--system)
  linux + Synology DSM   → /usr/local/etc/rc.d/awb-agent-manager.sh (always system)
  linux without systemd  → /etc/init.d/awb-agent-manager (always system, sysvinit)
  darwin (macOS)         → ~/Library/LaunchAgents/ (user) | /Library/LaunchDaemons/ (--system)
  win32                  → Task Scheduler task 'awb-agent-manager' (logon | --system boot)

Config search order:
  1. --config flag
  2. $AWB_AGENT_MANAGER_HOME/config.json
  3. $XDG_CONFIG_HOME/awb-agent-manager/config.json (or %APPDATA% on Windows)
  4. ~/.config/awb-agent-manager/config.json

Signals:
  SIGTERM/SIGINT  graceful drain + exit
  SIGHUP          re-read config.json (delegation tunables hot-reload)
  SIGUSR1         self-update: install the latest npm package and re-exec its
                  global binary. Git checkout update is fallback-only when npm
                  is unavailable.
  SIGUSR2         unconditional restart: re-exec the running binary in place
                  (no version check, no npm install/build). Use this to pick
                  up on-disk config changes that are only read at startup
                  (e.g. service configuration), where self-update would no-op
                  because the package version hasn't changed.

  Signal the manager process only (under systemd: kill --kill-whom=main).
  Signalling every process in the service also hits the agent sessions
  it runs, and they die from SIGUSR1/SIGUSR2.
`);
}

/**
 * Parse `setup` subcommand argv. Distinct from parseFlags so the runtime
 * flag set stays narrow (no setup-only flags polluting -h output).
 */
function parseSetupArgs(argv: string[]): SetupOptions {
  let values: Record<string, unknown>;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        config: { type: 'string', short: 'c' },
        url: { type: 'string' },
        token: { type: 'string' },
        'instance-id': { type: 'string' },
        'non-interactive': { type: 'boolean' },
        force: { type: 'boolean', short: 'f' },
      },
      allowPositionals: false,
      strict: true,
    }));
  } catch (err: any) {
    process.stderr.write(`\n  ✗ setup: ${err?.message ?? err}\n\n`);
    process.stderr.write(`  Run \`awb-agent-manager --help\` for setup options.\n\n`);
    process.exit(2);
  }
  return {
    configPath: (values.config as string | undefined) || undefined,
    url: (values.url as string | undefined) || undefined,
    token: (values.token as string | undefined) || undefined,
    instanceId: (values['instance-id'] as string | undefined) || undefined,
    nonInteractive: Boolean(values['non-interactive']) || !process.stdin.isTTY,
    force: Boolean(values.force),
  };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  // Personal vault logins are requested per use (and logged by the server);
  // agent processes do not receive them at spawn.
  if (argv[0] === 'vault-propose-otp') {
    const { runVaultProposeOtp } = await import('./lib/vault-propose-otp.js');
    process.exitCode = await runVaultProposeOtp(argv.slice(1));
    return;
  }
  if (argv[0] === 'vault-pay') {
    const { runVaultPay } = await import('./lib/vault-pay.js');
    process.exitCode = await runVaultPay(argv.slice(1));
    return;
  }
  const vaultCommands = ['with-logins', 'vault-otp', 'vault-handoff', 'browser-profile'];
  if (vaultCommands.includes(argv[0])) {
    const vault = await import('./lib/with-logins.js');
    const run = { 'with-logins': vault.runWithLogins, 'vault-otp': vault.runVaultOtp,
      'vault-handoff': vault.runVaultHandoff, 'browser-profile': vault.runBrowserProfile }[argv[0] as 'with-logins'];
    process.exitCode = await run(argv.slice(1));
    return;
  }

  // `awb-agent-manager project-check` prints what is left unfinished in this host's project
  // repositories and exits (docs/project-check.md). Never starts the runtime or takes the lockfile.
  if (argv[0] === 'project-check') {
    const { runProjectCheckCli } = await import('./lib/project-check-cli.js');
    process.exitCode = await runProjectCheckCli(argv.slice(1));
    return;
  }

  // ── Subcommand dispatch ───────────────────────────────────────────
  // `awb-agent-manager mcp-host` runs the stdio MCP host-tools server and
  // exits when the parent CLI closes the pipe. Must be FIRST in the
  // dispatch chain because (a) it's the only path that intentionally
  // takes over stdio for JSON-RPC, and (b) it must avoid every heavyweight
  // boot step below (no logging to stdout, no lockfile, no SSE, no config
  // reads). Spawned per-subagent by claude/antigravity via the mcpServers.host
  // entry the manager writes into each managed agent's mcp-config.json.
  if (argv[0] === 'mcp-host') {
    try {
      const { runHostMcpServerOverStdio } = await import('./lib/host-mcp/server.js');
      await runHostMcpServerOverStdio();
      process.exit(0);
    } catch (err: any) {
      process.stderr.write(`\n  ✗ mcp-host failed: ${err?.stack ?? err?.message ?? err}\n\n`);
      process.exit(1);
    }
  }

  // `awb-agent-manager setup [opts]` runs the pairing wizard and exits;
  // never starts the runtime. Skipping help/version checks for setup
  // because runSetup has its own argv parsing (and no `setup --help` UX
  // ambiguity to resolve yet).
  if (argv[0] === 'setup') {
    try {
      await runSetup(parseSetupArgs(argv.slice(1)));
      process.exit(0);
    } catch (err: any) {
      process.stderr.write(`\n  ✗ setup failed: ${err?.message ?? err}\n\n`);
      process.exit(1);
    }
  }

  // ─ service install / uninstall ─────────────────────────────────────
  // `awb-agent-manager service install [--system] [--platform <p>] [--exec-path <p>] [--dry-run]`
  // Auto-detects the host's service manager (systemd/sysvinit/synology/
  // launchd/windows) and dispatches to the matching installer. User mode
  // by default (no sudo/admin). --system requires sudo (Linux/macOS) or
  // an elevated shell (Windows). See lib/service-install.ts.
  if (argv[0] === 'service') {
    const sub = argv[1] || '';
    if (sub !== 'install' && sub !== 'uninstall') {
      process.stderr.write(
        `\n  ✗ service: unknown subcommand '${sub}' (expected: install | uninstall)\n\n` +
          `  Usage: awb-agent-manager service <install|uninstall> [--system] [--platform <p>] [--exec-path <p>] [--dry-run] [--unit-only]\n\n`,
      );
      process.exit(2);
    }
    let serviceValues: Record<string, unknown>;
    try {
      ({ values: serviceValues } = parseArgs({
        args: argv.slice(2),
        options: {
          system: { type: 'boolean' },
          'dry-run': { type: 'boolean' },
          'unit-only': { type: 'boolean' },
          'exec-path': { type: 'string' },
          platform: { type: 'string' },
        },
        allowPositionals: false,
        strict: true,
      }));
    } catch (err: any) {
      process.stderr.write(`\n  ✗ service ${sub}: ${err?.message ?? err}\n\n`);
      process.exit(2);
    }
    const isSystem = Boolean(serviceValues.system);
    const dryRun = Boolean(serviceValues['dry-run']);
    const unitOnly = Boolean(serviceValues['unit-only']);
    const execPath = serviceValues['exec-path'] as string | undefined;
    const platformRaw = serviceValues.platform as string | undefined;
    const validPlatforms = ['auto', 'systemd', 'sysvinit', 'synology', 'launchd', 'windows'] as const;
    if (platformRaw && !(validPlatforms as readonly string[]).includes(platformRaw)) {
      process.stderr.write(
        `\n  ✗ service ${sub}: invalid --platform '${platformRaw}' ` +
          `(expected: ${validPlatforms.join(' | ')})\n\n`,
      );
      process.exit(2);
    }
    const platform = (platformRaw || 'auto') as 'auto' | ServicePlatform;
    try {
      if (sub === 'install') {
        await installService({ system: isSystem, execPath, dryRun, unitOnly, platform });
      } else {
        await uninstallService({ system: isSystem, platform });
      }
      process.exit(0);
    } catch (err: any) {
      process.stderr.write(`\n  ✗ service ${sub} failed: ${err?.message ?? err}\n\n`);
      process.exit(1);
    }
  }

  const flags = parseFlags(argv);

  if (flags.help) {
    printHelp();
    return;
  }
  if (flags.version) {
    process.stdout.write(`${readPkgVersion()}\n`);
    return;
  }

  installCrashHandlers();

  // Accept old service command lines without inheriting their backend settings.
  if (flags.runtimeProfile) {
    log('--runtime-profile is ignored: select a Claude backend explicitly for each execution; the default is Anthropic.');
  }

  const version = readPkgVersion();
  // 자체 업데이트/하트비트의 "현재 버전" 은 이 값이다 — 디스크가 나중에 갈려도 바뀌지 않는다.
  setRunningVersion(version);
  process.stdout.write(`awb-agent-manager v${version}\n`);
  process.stdout.write(`  home:        ${AGENT_MANAGER_HOME}\n`);

  const configPath = flags.config ?? CONFIG_PATH;
  let config = loadConfig(configPath);
  if (!config) {
    process.stdout.write(`  config:      not found at ${configPath}\n`);
    process.stdout.write(
      `\n  No config yet. Run the pairing wizard to set one up:\n\n` +
        `      awb-agent-manager setup\n\n` +
        `  Or non-interactively (CI / Ansible):\n\n` +
        `      awb-agent-manager setup --url <awb-url> --token <pairing-token>\n\n` +
        `  The token comes from AWB Hosts → "Pair manager…".\n`,
    );
    if (flags.dryRun) {
      log('--dry-run: exiting after config load (config=missing)');
      return;
    }
    log('No config — exiting. Run `awb-agent-manager setup` first.');
    process.exit(1);
  }

  if (flags.workspace) log('--workspace is deprecated; use --account instead.');
  const accountOverride = flags.account ?? flags.workspace;
  if (accountOverride) config.account_id = accountOverride;

  process.stdout.write(`  config:      ${configPath}\n`);
  process.stdout.write(`  url:         ${config.url}\n`);
  process.stdout.write(`  account:     ${config.account_id ?? '(none)'}\n`);
  // ST-7 cli refactor: the manager no longer pins to a single CLI. Each
  // managed agent picks its own (claude/codex/antigravity), set per-row in
  // an AWB runtime specification. Legacy `cli` field on
  // config.json is now ignored at runtime.

  if (flags.dryRun) {
    log('--dry-run: exiting after config load (config=loaded)');
    return;
  }

  await runRuntime(
    config as SessionAwareConfig & SubagentAwareConfig,
    version,
    flags,
    argv,
  );
}

async function runRuntime(
  config: SessionAwareConfig & SubagentAwareConfig,
  version: string,
  flags: CliFlags,
  argv: string[],
): Promise<void> {
  void argv; // reserved for future re-exec hook

  if (insideAgentSession()) {
    // AWB 세션(ACP 어댑터 자식) 안에서 매니저를 직접 띄우면 세션이 끝날 때 함께 죽는다.
    log(
      'agent-manager: started from inside an AWB agent session (AWB_SESSION_ID set) — ' +
        `this process dies with the session. ${restartHint(effectivePlatform())} instead of running it here.`,
    );
  }
  let lock: LockHandle;
  log(describeHostSharing());
  // 같은 설치본을 쓰는 다른 매니저(또는 그 업데이터 헬퍼)가 지금 설치 중이면 부팅하지 않는다 —
  // 디스크의 빌드가 반쯤 바뀌어 있다. 이 프로세스를 띄운 서비스(예약 작업 · launchd · systemd)가
  // 곧 다시 띄우고, 설치를 끝낸 쪽이 서비스로 새 빌드를 띄운다. PC.VX 11-05: 이 틈에 예약 작업이
  // 띄운 프로세스가 부팅 검증을 시작했다가 업데이터의 재기동에 밀려 "부팅 2회" 로 세어졌다.
  {
    const installer = liveHostLockHolder(defaultHostDir(), managerInstallLockName());
    if (installer && installer.pid !== process.pid) {
      const msg =
        `agent-manager: the shared install is being updated by pid=${installer.pid}` +
        `${installer.home ? ` (${installer.home})` : ''} — not starting v${version} now; the service retries shortly`;
      log(msg);
      process.stderr.write(`${msg}\n`);
      process.exit(75);
    }
  }
  // 업데이터의 예약 작업 인계 — 구 매니저가 죽어 락이 풀릴 때까지 기다렸다가 정상
  // 회수한다(강제 인수 없음). 기다려도 안 죽으면 표식을 버리고 정상 획득으로 가서,
  // 살아 있는 owner 면 빨리 실패하고 예약 작업이 1분 뒤 다시 띄운다.
  try {
    const handoff = await consumeUpdateHandoff({ version });
    if (handoff !== 'none') {
      log(`agent-manager: update handoff ${handoff} (v${version})`);
    }
  } catch (err: any) {
    log(`agent-manager: update handoff check failed: ${err?.message ?? err}`);
  }
  try {
    lock = await acquireAgentLock({ role: 'manager', version, force: flags.force });
  } catch (err: any) {
    if (err?.code === 'EAGENTHANDOFF') {
      // 감독 중인 매니저에게 재기동을 넘겼다 — 원하던 효과(새 빌드 실행)는 그쪽에서 난다.
      log(`agent-manager: ${err.message}`);
      process.stdout.write(`${err.message}\n`);
      process.exit(0);
    }
    if (err?.code === 'EAGENTLOCKED' || err?.code === 'EAGENTSUPERVISED') {
      log(`agent-manager: ${err.message}`);
      process.stderr.write(`${err.message}\n`);
      process.exit(2);
    }
    throw err;
  }

  log(
    `agent-manager starting (server=${config.url} version=${version})`,
  );
  log(
    `Delegation: maxConcurrent=${config.delegation.maxConcurrent} ttl=${config.delegation.ttlMinutes}min idle=${config.delegation.idleMinutes}min claudeBin=${config.delegation.claudeBin} codexBin=${config.delegation.codexBin}`,
  );

  const agentIdReady = resolveAgentId(config).then((id) => {
    if (id) log(`Agent identity: ${id.slice(0, 8)}…`);
    else
      log(
        'Agent identity: not resolved — presence + error-log upload disabled until pairing writes agent.json',
      );
    return id;
  });

  // ticket 23753dc7 — 자가 업데이트의 부팅 검증. 이전 프로세스가 남긴 상태
  // 파일을 읽어 "방금 설치한 빌드가 정상 부팅했는가"를 판정하고, 실패면 여기서
  // 곧바로 이전 버전으로 되돌린 뒤 재기동한다. 락을 잡은 직후 — 즉 우리가
  // 유일한 매니저임이 확정된 첫 지점 — 에 두는 이유는 나쁜 빌드가 죽기 전에
  // 이 판정이 돌아야 되돌릴 수 있기 때문이다. 복귀가 재기동을 예약하면 아래
  // 부팅 절차는 더 진행하지 않는다.
  const bootVerification = await runBootVerification({ log });
  if (bootVerification.willReExec) {
    log('agent-manager: rolling back to the previous version — boot aborted');
    // 락을 놓고 나간다. 이 시점에는 SIGTERM 핸들러가 아직 걸려 있지 않아
    // 정상 종료 경로의 해제가 돌지 않는다 — 그냥 두면 되돌아온 프로세스가
    // 죽은 pid 의 락 때문에 기다리게 된다.
    lock.release();
    return;
  }
  if (bootVerification.armed) {
    // systemctl restart/stop·장비 종료의 SIGTERM 으로 끝나는 부팅은 크래시가 아니다 — 다음 부팅이
    // 이 부팅을 실패로 세지 않도록 기록한다. 재시작 명령(restart_manager·SIGUSR2)은 재시작 경로가
    // 같은 기록을 남긴다(self-update.ts runPlannedRestartHook).
    watchArmedBootStops(log);
    // 하트비트 1회 성공이 오지 않으면 상한에서 복귀한다. 앞선 부팅이 재시작으로 끝났으면 그 부팅이
    // 쓴 시간을 뺀 만큼만 기다린다. unref 로 걸어 이 타이머 자체가 프로세스를 붙잡지 않게 한다.
    const windowMs = bootVerification.verifyWindowMs ?? BOOT_VERIFY_TIMEOUT_MS;
    setTimeout(() => {
      // 페어링 전이면 InstanceHeartbeat 가 POST 자체를 하지 않는다 — 그 경우
      // 하트비트 부재는 빌드가 나쁘다는 증거가 아니므로 되돌리지 않는다.
      agentIdReady
        .then((id) =>
          runBootVerificationTimeout({
            log,
            elapsedMs: (bootVerification.priorUnverifiedRunMs ?? 0) + windowMs,
            heartbeatEnabled: Boolean(id),
          }),
        )
        .catch((err: any) =>
          log(`Self-update: boot verification timeout handler failed: ${err?.message ?? err}`),
        );
    }, windowMs).unref?.();
  }

  const presenceHeartbeat: { _real: PresenceHeartbeat | null } = { _real: null };
  const kickPresencePing = (): void => {
    presenceHeartbeat._real?.pingNow().catch(() => {});
  };
  const instanceHeartbeat: { _real: InstanceHeartbeat | null } = { _real: null };

  // Background remote-version checker. Reads the published version from npm on
  // a slow (5min) timer, caching the result so InstanceHeartbeat can attach
  // `latest_version` / `update_available` to every payload without paying the
  // network cost on each tick. Asking npm never blocks the boot, and a host
  // whose npm is slow now is asked again on the next tick.
  const updateChecker = new UpdateChecker({ log });
  updateChecker.start();

  // Codex 구독 로그인처럼 호스트에서 회전하는 credential 을 AWB 로 되돌려 쓴다(rotating-login-sync.ts).
  // cli-home 준비(rehydrate·spawn·세션 open)보다 먼저 켜야 그 홈들이 추적된다.
  await startRotatingLoginSync(() => config);

  // SSE를 열기 전에 이전 manager가 남긴 persistent CLI의 종료를 확인한다.
  // 백그라운드 정리와 첫 chat dispatch가 경합하면 동일 Claude session UUID가
  // 잠시 겹쳐 `already in use`가 다시 발생할 수 있다.
  //
  // 단, 정리 실패가 부팅 전체를 중단시키지는 않는다 — ralf 실측(2026-10-03):
  // 끝나지 않은 CLI 하나 때문에 exit 1 로 죽고, 업데이터가 띄운 프로세스라 재시작
  // 장치도 없어 장시간 다운됐다. 죽이지 못한 프로세스는 격리 파일에 남고, 살아 있는
  // 동안 resume 으로 같은 세션 UUID 를 다시 물지 않으므로(a511b50b 의 충돌도 막는다)
  // 다음 부팅이 새 예산으로 다시 정리한다.
  try {
    const r = await cleanupOrphanSubagents(undefined, false);
    if (r.failed) {
      log(
        `Orphan subagent cleanup: ${r.failed} process(es) could not be terminated — ` +
          `quarantined (${(r.failedPids ?? []).map((f) => `pid=${f.pid}`).join(', ')}) and continuing boot. ` +
          `Resume is forced to fresh sessions until they exit; see subagents/quarantine.json.`,
      );
    }
    if (r.scanned > 0) {
      log(`Orphan subagent cleanup: scanned=${r.scanned} reaped=${r.reaped} skipped=${r.skipped ?? 0}`);
    }
  } catch (err: any) {
    // 디렉터리 읽기 실패 등 정리 자체가 안 돈 경우 — 개별 항목 실패와 달리 여기는
    // 실제로 모르는 상태이므로 기록만 남기고 계속한다. 부팅 중단은 어떤 경우에도 없다.
    log(`Orphan subagent cleanup failed: ${err?.message ?? err}`);
  }
  cleanupOrphanHermesProcesses()
    .then((r) => {
      if (r.scanned > 0) {
        log(`Orphan Hermes cleanup: scanned=${r.scanned} reaped=${r.reaped} skipped=${r.skipped ?? 0}`);
      }
    })
    .catch((err: any) => log(`Orphan Hermes cleanup failed: ${err?.message ?? err}`));

  // Shared circuit-breaker across the one-shot (SubagentManager) and persistent
  // (TicketSessionManager) paths (ticket 27806095). A single (agent,ticket,role)
  // that keeps failing — whichever path spawned it — counts toward one
  // threshold, and restart_agent's resetAgent clears both at once.
  const circuitBreaker = new CircuitBreaker();
  // ticket 3d180f85 — shared provision-spanning single-flight coordinator.
  // Created here (like circuitBreaker) so its suppression-reason metric can ride
  // the instance heartbeat, and injected into the EventDispatcher via deps.
  const inflightDispatchTracker = new InflightDispatchTracker();
  // ticket d34075b5 — cumulative per-reason dispatch-BLOCK counter (worktree /
  // push-credential preflight aborts, incl. shared-pool `pool_exhausted`). Created
  // here (like inflightDispatchTracker) so its counts ride the instance heartbeat
  // as `dispatch_block_counts`, and injected into the EventDispatcher via deps.
  const dispatchBlockTracker = new DispatchBlockTracker();
  // ticket 467f714a — durable harness session-limit defer store. Created here so
  // it is the SAME instance the EventDispatcher gates on and the ticket-session /
  // one-shot exit handlers record into. Disk-backed (SESSION_DEFER_PATH) so a
  // defer window + its coalesced resume intents survive a manager restart. The
  // EventDispatcher wires its resume handler + calls load() (boot rehydrate);
  // main must NOT double-load.
  const sessionLimitDeferStore = new SessionLimitDeferStore({
    persistPath: SESSION_DEFER_PATH,
    log,
  });

  // Durable send outbox — chat replies / silent-exit comments / acks that
  // failed with a retryable transport error while AWB was unreachable are
  // buffered on disk (OUTBOX_PATH) and replayed on SSE (re)connect + a slow
  // periodic backstop. load() BEFORE setRestOutbox so a fresh live failure
  // can never race the boot rehydrate. Senders close over `config`, which is
  // mutated in place on SIGHUP/reload_config — replays always use the
  // current url/apiKey. Replays go through the *Raw senders (no re-enqueue).
  const messageOutbox = new MessageOutbox({ persistPath: OUTBOX_PATH, log });
  messageOutbox.setSenders({
    chat_message: (p) => postChatRoomMessageRaw(config, p.room_id, p.agent_id, p.content, p.opts),
    silent_exit_comment: async (p) =>
      (await postSilentExitSystemCommentRaw(config, p.ticket_id, p.body)).outcome,
    dispatch_ack: (p) => postDispatchAckRaw(config, p.body),
    command_ack: (p) => postCommandAckRaw(config, p.command_id, p.status, p.detail, p.code),
    cli_login_progress: (p) => postCliLoginProgressRaw(config, p.body),
  });
  messageOutbox.load();
  setRestOutbox(messageOutbox);

  const subagentManager = new SubagentManager(config, circuitBreaker);
  // Capture the init promise so the boot-time warm-pool lease reclaim can wait
  // for #reconcileOnStart to revive surviving detached subagents into the
  // snapshot BEFORE it decides which leases are orphaned (ticket 4ed77ad5).
  const subagentReady = subagentManager.init().catch((err: any) =>
    log(`SubagentManager init failed: ${err?.message ?? err}`),
  );

  // ST-5b — managed-agent registry hydrated by agent_manager_command SSE
  // events. Reported back to AWB on every InstanceHeartbeat ping so the
  // admin UI's manager detail panel can render `agent_ids` / `working_dirs`.
  const managedAgents = new ManagedAgentRegistry();
  // ST-6 — per-agent runtime context (cwd / apiKey / mcp-config). Filled by
  // spawn_agent, drained by stop_agent, read by EventDispatcher to route
  // managed-agent-targeted events under the right identity.
  const managedAgentContexts = new ManagedAgentContextRegistry();
  // Agent Session(CLI 직접 세션) — 세션당 ACP 어댑터 프로세스를 소유하고 스트림을
  // 서버 트랜스크립트로 릴레이한다(docs/agent-sessions.md). 기존 chat/ticket
  // 세션 매니저와 독립적이며 `agent_session_request` SSE 만 소비한다.
  // Ticket worktrees (`.awb/wt/<slug>`) that a managed ticket run holds right now. Called only
  // while serving a project check, long after the managers below exist.
  const activeTicketWorktreeSlugs = (): string[] => {
    const slugs = new Set<string>();
    for (const s of ticketSessionManager._snapshot()) if (s.ticketId) slugs.add(worktreeSlug(s.ticketId));
    for (const s of subagentManager._snapshot()) if (s.ticket_id) slugs.add(worktreeSlug(s.ticket_id));
    return [...slugs];
  };
  // Delivery of interrupted turns races the first cleanup heartbeat. Protect
  // those sessions through the first day, including while the operator decides.
  const interrupted = readRestartResume();
  const resumeUntil = Date.now() + 86_400_000;
  const agentSessionRunner = new AgentSessionRunner(config, {
    getManagerId: () => loadAgentInfo()?.agent_id || '',
    idleMinutes: Number((config as any)?.agent_sessions?.idle_minutes) || undefined,
    clientVersion: version,
    // Project check: a ticket run working in its worktree keeps that repository "in use".
    activeWorktreeSlugs: () => activeTicketWorktreeSlugs(),
    activeWorkSessions: () => [
      ...(interrupted && Date.now() < resumeUntil ? interrupted.sessions.map(s => s.session_id) : []),
      ...ticketSessionManager._snapshot().map(s => s.sessionKey),
      ...chatSessionManager._snapshot().flatMap(s => [s.roomId, s.roomId + '|' + (s.agentId || '_')]),
    ],
  });
  // Terminal(Runtime Host 셸) — 이 장비의 PTY 를 소유하고 출력을 서버로 중계한다
  // (docs/terminals.md). `terminal_request` SSE 만 소비하며, 세션 러너와 독립적이다.
  const terminalRunner = new TerminalRunner(config, {
    getManagerId: () => loadAgentInfo()?.agent_id || '',
    idleHours: Number((config as any)?.terminals?.idle_hours) || undefined,
  });
  // 하트비트 `terminal_shells` — 비어 있으면 서버가 이 장비를 터미널 목록에서 뺀다
  // (PTY 모듈이 없거나 쓸 만한 셸이 없는 장비).
  const terminalShells = await terminalRunner.availableShells();
  log(`terminals: shells on this host = ${terminalShells.map((s) => s.id).join(', ') || '(none — terminal support off)'}`);
  // CLI Memory — 이 장비의 LLM CLI 메모리 파일(CLAUDE.md · AGENTS.md · auto memory …)을 읽고 쓴다
  // (docs/cli-memory.md). `cli_memory_request` SSE 만 소비하며 상태가 없다 — 지원 여부는 하트비트
  // `manager_capabilities` 의 `cli_memory` 로 광고한다.
  const memoryRunner = new MemoryRunner(config, {
    getManagerId: () => loadAgentInfo()?.agent_id || '',
  });
  // 하트비트 `acp_session_clis` — 이 장비에서 세션을 열 수 있는 CLI(PATH 만 본다).
  const acpSessionClis = await detectAcpSessionClis();
  log(`agent sessions: ACP-capable CLIs on this host = ${acpSessionClis.join(', ') || '(none)'}`);
  // 어댑터 버전이 세션의 모델 목록·capability 를 정한다(acp-adapter-info.ts). 번들본은
  // 매니저를 올리지 않으면 바뀌지 않으므로 부팅 시 한 번만 읽는다. 로그에도 남겨
  // "그 fix 가 반영됐나" 를 호스트에서 바로 확인할 수 있게 한다.
  let acpAdapters = await collectAcpAdapters(findOnPath);
  log(
    'agent sessions: ACP adapters = ' +
      (acpAdapters
        .filter((a) => a.source !== 'builtin')
        .map((a) => `${a.cli}:${a.version ?? '?'}(${a.source})`)
        .join(', ') || '(none)'),
  );
  const runtimeSupervisor = new RuntimeSupervisor({
    rootDir: MANAGED_AGENTS_DIR,
    awbUrl: config.url,
    onEvent: (context, event) => {
      if (event.type === 'child_started') {
        const input = event.input && typeof event.input === 'object'
          ? event.input as Record<string, unknown>
          : {};
        void postRuntimeChildEvent(config, {
          phase: 'start',
          parent_agent_id: context.agentId,
          parent_run_id: context.runId,
          child_run_id: event.childRunId,
          strategy: context.strategy === 'swarm' ? 'swarm' : 'delegated',
          depth: Number(input.depth ?? input.child_depth ?? 1),
          budget: Number(input.budget ?? 0),
          title: event.title,
          metadata: { kind: event.kind || '' },
        });
      } else if (event.type === 'child_finished') {
        void postRuntimeChildEvent(config, {
          phase: 'finish',
          parent_agent_id: context.agentId,
          parent_run_id: context.runId,
          child_run_id: event.childRunId,
          strategy: context.strategy === 'swarm' ? 'swarm' : 'delegated',
          status: event.status,
          summary: typeof event.output === 'string'
            ? event.output
            : JSON.stringify(event.output ?? ''),
        });
      }
      if (event.type === 'diagnostic') {
        log(
          `[runtime:hermes] diagnostic agent=${context.agentId.slice(0, 8)} ` +
          `run=${context.runId} method=${event.method}`,
        );
      } else if (event.type === 'tool_started' || event.type === 'tool_completed') {
        log(
          `[runtime:hermes] ${event.type} agent=${context.agentId.slice(0, 8)} ` +
          `run=${context.runId} tool=${event.toolCallId}`,
        );
      }
    },
    onStderr: (agentId, line) => {
      log(`[runtime:hermes:${agentId.slice(0, 8)}] ${line}`);
    },
  });
  // Ticket execution always uses an isolated checkout below the storage root
  // (or below a project's main clone folder on this host — remembered on disk).
  const worktreeManager = new WorktreeManager({ mainCloneRegistryPath: MAIN_CLONES_PATH });
  // Construct the session managers BEFORE the command handler so stop_agent /
  // restart_agent can force-kill an agent's live chat / ticket children
  // through them. Without this wiring, a credential rotation only rewrote
  // disk and the still-running child kept dispatching turns under the stale
  // OAuth until idle/maxTurns retired it (10+ minutes).
  const chatSessionManager = new ChatSessionManager(config);
  const ticketSessionManager = new TicketSessionManager(config, circuitBreaker);
  // A planned restart (self-update, restart_manager) does not wait for work to
  // drain: right before it leaves, save what it interrupts — Agent Session turns
  // for the host's operator to continue, ticket turns for AWB to re-send — and
  // hand that to AWB once the new process is connected (restart-resume.ts).
  setPlannedRestartHook((reason) => {
    const tickets = new Map<string, InterruptedTicket>();
    for (const t of [...ticketSessionManager.inFlightTickets(), ...subagentManager.inFlightTickets()]) {
      tickets.set(`${t.ticketId}\0${t.role}`, { ticket_id: t.ticketId, role: t.role, agent_id: t.agentId });
    }
    const sessions = agentSessionRunner.interruptedTurns();
    writeRestartResume({
      version: 1, reason, saved_at: new Date().toISOString(), from_version: version, sessions, tickets: [...tickets.values()],
    });
    log(`Restart resume: saved ${sessions.length} interrupted session(s) and ${tickets.size} ticket(s) before the ${reason}`);
  });
  // What the previous process's planned restart interrupted — handed to AWB on
  // the first connect, kept for the next one while AWB cannot be reached.
  let restartResume = interrupted;
  let restartResumeSending = false;
  const deliverPendingRestartResume = (): void => {
    if (!restartResume || restartResumeSending) return;
    restartResumeSending = true;
    const record = restartResume;
    void deliverRestartResume(config, record, version)
      .then((outcome) => {
        if (outcome !== 'retry') restartResume = null;
      })
      .catch((err: any) => log(`Restart resume: delivery failed: ${err?.message ?? err}`))
      .finally(() => {
        restartResumeSending = false;
      });
  };
  // Late-bound reference to the SSE stream — the EventStream is constructed
  // after this command handler (it depends on commandHandler for dispatch),
  // so the spawn_agent → reconnect hook captures this slot and resolves it
  // at call time. The first spawn always lands after eventStream.start().
  let eventStreamRef: EventStream | null = null;

  // ticket b2e79108 — Codex device-auth login runner. One in-flight session
  // per manager process (enforced by CliLoginManager.isBusy/#startCliLogin).
  const cliLoginManager = new CliLoginManager(config);

  // ticket 40110b64 — 설치된 CLI 별 모델 목록(cliType → 모델 id). 부팅 시 한 번
  // 채우고, `refresh_available_models` 커맨드가 매니저 재시작 없이 통째로
  // 교체한다. 하트비트는 이 값을 생성자에서 스냅샷하지 않고 provider 로 매
  // tick 읽어 가므로(instance-heartbeat.ts `availableModelsProvider`), 교체
  // 즉시 다음 전송분부터 새 목록이 실린다.
  let availableModels: Record<string, string[]> = {};
  let availableModelsAt: string | null = null;

  // 이 장비에 설치된 CLI 들의 버전(cliType → `--version`). 부팅 시 CLI 해석 probe 와
  // 같은 측정으로 채우고, `update_cli` 가 CLI 를 올린 뒤 그 CLI 만 다시 읽어 교체한다.
  // 하트비트는 provider 로 매 tick 읽어 가므로 교체 즉시 다음 전송분에 실린다.
  let cliVersions: Record<string, string> = {};

  // 같은 CLI 들의 최신 배포 버전(npm 레지스트리). 설치 버전과 짝을 이뤄야 UI 가
  // "올릴 게 있는가" 를 알 수 있다 — 이 값이 없으면 Update 버튼은 영원히 활성이고
  // 운영자는 눌러 보기 전엔 최신인지 알 수 없다(실제 신고). 부팅 직후 한 번,
  // 그다음은 느린 타이머로, 그리고 update_cli 직후에 다시 읽는다.
  let cliLatestVersions: Record<string, string> = {};

  // 설치본 단위 목록. 한 CLI 가 여러 벌 깔린 호스트(vLLM 백엔드용 두 번째 claude)
  // 에서는 "cliType → 버전" 하나로는 화면이 무엇을 올릴지 고를 수 없다. 여기에는
  // 경로·버전·설치 방법·지금 해석되는 것인지까지 싣는다. 열거는 설치본마다
  // `--version` 한 번이라 부팅과 update_cli 직후에만 돌린다.
  let cliInstalls: CliInstallEntry[] = [];

  /**
   * 이 **설치본**의 최신 버전. 채널마다 최신이 다르다:
   *   - npm 에서 온 설치본 → npm 레지스트리의 latest
   *   - snap → 그 설치본이 **추적 중인 채널**의 최신(`snap info`). refresh 는 그
   *     채널 안에서만 올리므로, 채널이 멈춰 있으면 그 값이 곧 도달 가능한 최신이다.
   *   - 그 밖(homebrew / native installer / 미상) → 모른다(null)
   *
   * null 은 "최신이다" 가 아니라 "모른다" 이고, 화면은 모를 때 버튼을 잠그지 않는다.
   */
  const latestForInstall = async (
    cli: string,
    installPath: string,
    method: InstallMethod,
  ): Promise<string | null> => {
    if (npmLatestApplies(method)) return cliLatestVersions[cli] ?? null;
    if (method.kind === 'snap') {
      const name = candidateKeyFor(cli, installPath);
      const info = await readSnapChannelLatest(name);
      return info.latest;
    }
    return null;
  };

  const refreshCliInstalls = async (): Promise<void> => {
    const next: CliInstallEntry[] = [];
    // 등록된 어댑터 전부를 훑는다 — 미설치 CLI 는 listCliInstalls 가 빈 목록을
    // 돌려주므로 결과에 들어오지 않는다.
    for (const cli of KNOWN_ADAPTER_CLI_TYPES) {
      let active: string | null = null;
      try {
        active = createAdapter(cli).resolveBin();
      } catch {
        /* 미설치 — 아래 열거가 비면 그대로 건너뛴다. */
      }
      // 다른 CLI 의 바이너리를 빌려 쓰는 어댑터(deepseek → claude)는 건너뛴다.
      // 같은 설치본을 두 이름으로 두 번 싣는 셈이고, 화면에서는 한 번 올리면
      // 둘 다 올라가는 것을 두 줄로 보여주는 꼴이 된다. 빌려주는 쪽(claude)을
      // 어차피 이 루프가 따로 열거한다.
      if (active) {
        const owner = candidateKeyFor(cli, active);
        if (owner !== cli && (KNOWN_ADAPTER_CLI_TYPES as readonly string[]).includes(owner)) continue;
      }
      try {
        for (const install of await listCliInstalls(cli)) {
          next.push({
            cli,
            path: install.path,
            version: install.version,
            method: describeInstallMethod(install.method),
            updatable:
              Boolean(install.method.argv) ||
              Boolean(install.method.elevatedArgv) ||
              Boolean(createAdapter(cli).cliUpdate()),
            needs_sudo: !install.method.argv && Boolean(install.method.elevatedArgv),
            // 최신 버전은 CLI 가 아니라 **설치본**에 속한다. npm 채널에서 온
            // 설치본에만 npm 의 latest 를 붙인다.
            latest_version: await latestForInstall(cli, install.path, install.method),
            active: Boolean(active && canonicalPathKey(active) === canonicalPathKey(install.path)),
          });
        }
      } catch (err: any) {
        log(`cli install enumeration failed for ${cli}: ${err?.message ?? err}`);
      }
    }
    cliInstalls = next;

    // `cli_versions` 는 **지금 해석되는 설치본**의 버전이다(지정 없이 spawn 하면
    // 실행될 그것). 업데이트 결과를 그대로 여기 덮어쓰면, 활성이 아닌 설치본을
    // 올린 뒤 CLI 전체가 그 버전인 것처럼 보인다 — rolf 실측: snap codex(0.114.0)를
    // 건드린 순간 모든 에이전트 상세가 codex 를 0.114.0 으로 표시하고 Update 버튼이
    // 되살아났다(실제 활성 설치본은 npm 의 0.156.1). 그래서 열거 결과의 active 행에서
    // 되짚는다. 여기서 열거하지 않는 키(gh/git 등 부팅 probe 값)는 건드리지 않는다.
    const fromActive: Record<string, string> = {};
    for (const row of next) {
      if (row.active && row.version) fromActive[row.cli] = row.version;
    }
    cliVersions = { ...cliVersions, ...fromActive };
  };

  // 어댑터 패키지의 npm 최신 버전. cliLatestVersions 와 같은 느린 타이머가 채운다 —
  // 설치본과 짝을 이뤄야 UI 가 "뒤처졌다" 를 말할 수 있다.
  let acpAdapterLatestVersions: Record<string, string> = {};
  const refreshAcpAdapterLatestVersions = async (): Promise<void> => {
    const specs = acpAdapterPackages();
    if (specs.length === 0) return;
    try {
      acpAdapterLatestVersions = await fetchLatestVersionsForSpecs(specs, { log });
    } catch (err: any) {
      log(`acp adapter latest-version refresh failed: ${err?.message ?? err}`);
    }
  };

  const refreshCliLatestVersions = async (): Promise<void> => {
    const targets = Object.keys(cliVersions);
    if (targets.length === 0) return;
    try {
      const next = await fetchCliLatestVersions(targets, { log });
      // 통째 교체한다 — 이번 회차에 조회 실패한 CLI 는 키가 빠져야 UI 가
      // "모름" 으로 접힌다(이전 회차 값을 남기면 낡은 최신이 고정된다).
      cliLatestVersions = next;
    } catch (err: any) {
      log(`cli latest-version refresh failed: ${err?.message ?? err}`);
    }
  };

  // ─── CLI 업데이트 직렬화 ────────────────────────────────────────────────
  //
  // 같은 설치 디렉터리(= npm global prefix)를 공유하는 설치본끼리는 동시에 올리면
  // 서로의 설치를 깨뜨린다 — `npm --prefix <P> install -g` 두 개가 한 node_modules
  // 를 두고 경쟁한다. 그래서 직렬화의 단위는 "전역" 도 "CLI" 도 아닌 **공유 자원**,
  // 즉 설치본이 놓인 디렉터리다. 다른 prefix·다른 호스트는 공유하는 것이 없으므로
  // 그대로 병렬로 돈다.
  //
  // 예전에는 클라이언트가 업데이트 중에 Update 버튼을 **전부** 잠가 사실상 전역
  // 직렬화가 됐는데, 그건 UI 의 우연한 부작용이었지 이 레이스를 막는 설계가 아니었다
  // (서버·매니저 어디에도 락이 없었다). UI 를 제 범위로 되돌리는 변경과 짝이다.
  const cliUpdateLocks = new Map<string, Promise<unknown>>();
  /** 설치본 경로 → 공유 자원 키(그 설치본이 놓인 디렉터리). 구분자는 플랫폼마다
   *  다르므로 둘 다 본다 — Windows 경로가 POSIX 매니저에 실려 올 일은 없지만,
   *  경로 조작을 플랫폼 기본 path.* 로 하면 조용히 어긋난다. */
  const installPrefixKey = (binPath: string): string => {
    const cut = Math.max(binPath.lastIndexOf('/'), binPath.lastIndexOf('\\'));
    return canonicalPathKey(cut > 0 ? binPath.slice(0, cut) : binPath);
  };
  // 같은 장비의 다른 매니저도 같은 설치본(전역 prefix · 어댑터 디렉터리)을 올린다 — 프로세스 안의
  // 직렬화만으로는 두 매니저의 동시 설치를 막지 못한다. 그래서 장비 공유 잠금도 함께 쥔다
  // (host-shared.ts). 공유가 꺼진 홈이면 프로세스 안 직렬화만 남는다.
  const sharedHostDir = defaultHostDir();
  const withCliUpdateLock = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = cliUpdateLocks.get(key);
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const composed = (prev ?? Promise.resolve()).then(() => mine);
    cliUpdateLocks.set(key, composed);
    if (prev) await prev.catch(() => {});
    try {
      return await withHostLock(sharedHostDir, `cli-update:${key}`, 'cli-update', fn, {
        waitMs: 15 * 60_000,
        pollMs: 2000,
        onWait: (h) =>
          log(`update: waiting for another manager on this machine to finish updating ${key} (pid=${h.pid}${h.home ? `, ${h.home}` : ''})`),
      });
    } finally {
      release();
      // 체인이 다 빠진 뒤에만 지운다 — 뒤에 줄 선 쪽이 이미 값을 교체했다면 그쪽 것이다.
      if (cliUpdateLocks.get(key) === composed) cliUpdateLocks.delete(key);
    }
  };

  /** 설치본 **하나**를 올린다(해석·검증·실행까지). 하트비트/재열거 같은 뒷정리는
   *  하지 않는다 — 여러 벌을 올릴 때 N 번 반복하지 않도록 호출자가 한 번만 한다. */
  const runOneCliUpdate = async (
    cli: string,
    bin: string | null,
    sudoTicket: string | null,
  ) => {
    let target: string | null = null;
    if (bin) {
      const known = await listCliInstalls(cli);
      const match = known.find((i) => i.path === bin || canonicalPathKey(i.path) === canonicalPathKey(bin));
      if (!match) {
        throw new Error(
          `update_cli: ${bin} is not a known ${cli} install on this host ` +
            `(known: ${known.map((i) => i.path).join(', ') || 'none'})`,
        );
      }
      target = match.path;
    }
    const probeBin = target ?? createAdapter(cli).resolveBin();
    // 이 설치본의 채널 기준 최신. npm 판의 숫자를 snap 설치본에 들이대지 않는다.
    let targetLatest: string | null = null;
    try {
      targetLatest = await latestForInstall(cli, probeBin, detectInstallMethod(probeBin, createAdapter(cli).updatePackage()));
    } catch {
      /* 해석 실패 — 최신을 모른 채로 진행한다(업데이터의 말을 믿되 그렇다고 적는다). */
    }
    return withCliUpdateLock(installPrefixKey(probeBin), () =>
      runCliUpdate(
        cli,
        { log },
        {
          bin: target,
          // 최신 버전을 함께 넘긴다 — "버전이 안 움직였다" 를 *이미 최신* 과
          // *못 올렸다* 로 가르는 유일한 근거다(없으면 업데이터의 종료 코드를
          // 믿는 수밖에 없고, 그게 ragnar 회귀의 뿌리였다).
          latest: targetLatest,
          // 권한 상승이 실제로 필요한 분기에 도달했을 때만 불린다. 티켓이 안 왔으면
          // 아예 배선하지 않아, 비밀번호를 당겨 올 수단 자체가 없는 상태로 돈다.
          getSudoPassword: sudoTicket
            ? async () => (await fetchSudoTicket(config, sudoTicket))?.password ?? null
            : null,
        },
      ),
    );
  };

  /** 업데이트 뒤 캐시를 되짚고 하트비트 1회를 보낸다. 여러 설치본을 올렸어도 한 번만. */
  const afterCliUpdate = async (anyOk: boolean): Promise<boolean> => {
    // 같은 장비의 다른 매니저가 다음 하트비트에 이 설치본들을 다시 읽게 한다.
    if (anyOk) bumpHostStamp(sharedHostDir, 'cli-installs');
    if (anyOk) {
      try {
        availableModels = await gatherAvailableModels();
        availableModelsAt = new Date().toISOString();
      } catch (err: any) {
        log(`update_cli: model re-enumeration failed: ${err?.message ?? err}`);
      }
    }
    // cliVersions 는 여기서 직접 건드리지 않는다 — refreshCliInstalls 가 **활성
    // 설치본** 기준으로 되짚는다. 방금 올린 것이 활성이 아닐 수 있다.
    await refreshCliInstalls();
    // 최신 버전도 다시 읽는다. 방금 올렸다면 설치 == 최신이 되어 UI 의 버튼이
    // 곧바로 비활성으로 접히고, 올리지 못했다면 그대로 활성으로 남는다.
    await refreshCliLatestVersions();
    return (await instanceHeartbeat._real?.postNow()) ?? false;
  };

  // ─── ACP 어댑터 업데이트 ────────────────────────────────────────────────
  //
  // 어댑터 버전이 세션의 모델 목록을 정한다(어댑터가 모델 id 를 번들에 하드코딩한다). 번들본은
  // 매니저 의존성 범위에 묶여 새 어댑터를 따라오지 못하므로, 운영자가 매니저 홈에 최신을 올린다
  // (clis/acp-adapter-update.ts). 모든 어댑터가 한 홈의 node_modules 를 공유하므로 같은 락으로
  // 직렬화한다 — CLI 설치본끼리 prefix 를 공유할 때와 같은 이유다.
  const runAdapterUpdates = async (clis: readonly string[]): Promise<AcpAdapterUpdateResult[]> => {
    const out: AcpAdapterUpdateResult[] = [];
    for (const cli of clis) {
      const spec = acpAdapterSpec(cli);
      if (!spec) continue;
      out.push(await withCliUpdateLock(`acp-adapters:${managedAdapterRoot()}`, () =>
        updateManagedAcpAdapter(spec.pkg, spec.bin, { log })));
    }
    if (out.some((r) => r.ok)) bumpHostStamp(sharedHostDir, 'acp-adapters');
    // 재시작 없이 화면이 바로 따라오게 — 버전·출처를 다시 읽고 최신 버전도 다시 조회한다.
    acpAdapters = await collectAcpAdapters(findOnPath);
    await refreshAcpAdapterLatestVersions();
    return out;
  };
  /** 최신보다 뒤처진 어댑터를 쓰는 CLI 들. 최신을 모르는 것은 넣지 않는다("모름" ≠ "뒤처짐"). */
  const behindAdapterClis = (): string[] =>
    acpAdapters
      .filter((a) => {
        if (!a.package || !a.version) return false;
        if (a.source !== 'managed' && a.source !== 'bundled') return false;
        const latest = acpAdapterLatestVersions[a.package];
        const cmp = latest ? compareVersions(a.version, latest) : null;
        return cmp !== null && cmp < 0;
      })
      .map((a) => a.cli);

  const commandHandler = new AgentManagerCommandHandler(config, {
    restartChatSession: args => {
      if (!eventStreamRef) return Promise.reject(new Error('Event stream is not ready'));
      return eventStreamRef.restartChatSession(args);
    },
    registry: managedAgents,
    contextRegistry: managedAgentContexts,
    chatSessionManager,
    ticketSessionManager,
    // Wired so stop_agent / restart_agent also reap the agent's detached
    // one-shot subagents — without this a restart left zombies running on the
    // rotated-away credential (ticket 86683d12).
    subagentManager,
    // Circuit-breaker: restart_agent resets failure counts so re-pushed
    // triggers aren't blocked by stale breaker state from the old credential.
    // Shared instance covers both the persistent and one-shot paths.
    circuitBreaker,
    runtimeSupervisor,
    cliLoginManager,
    getInstanceId: () => instanceHeartbeat._real?.instanceId ?? null,
    // ticket 40110b64 — 호스트에서 CLI 를 업그레이드한 뒤 매니저를 재시작하지
    // 않고 모델 목록만 갱신하는 경로. 재열거 자체가 best-effort 라 일부 CLI 가
    // 실패해도 나머지는 갱신된다. 재열거 직후 즉시 하트비트 1회를 보내 다음
    // 정기 tick(최대 30초)을 기다리지 않고 서버 레지스트리에 반영한다 —
    // 그 전송이 실패하더라도 다음 정기 tick 이 같은 값을 다시 싣고 가므로
    // 커맨드를 실패시키지 않고 결과에만 표시한다.
    refreshAvailableModels: async () => {
      availableModels = await gatherAvailableModels();
      availableModelsAt = new Date().toISOString();
      const heartbeatPosted = (await instanceHeartbeat._real?.postNow()) ?? false;
      return { models: availableModels, heartbeatPosted };
    },
    // 호스트에 설치된 CLI **한 설치본**을 올린다. 방법은 설치 레이아웃이 정한다
    // (`npm --prefix <prefix> install -g <pkg>@latest` / `bun add -g` / CLI 자체
    // 업데이터 …) — cli-install-method.ts 참고. 끝나면 설치 목록·버전·모델을 다시
    // 읽어 하트비트 캐시를 교체하고 즉시 한 번 보낸다. 모델 재열거는 best-effort
    // 라 실패해도 업데이트를 실패시키지 않는다.
    //
    // `bin` 은 SSE 로 들어온 값이라 **절대 그대로 실행하지 않는다**: 매니저가 스스로
    // 열거한 설치본 목록에 있는 경로만 받아들인다. 임의 경로를 실행하면 커맨드
    // 하나가 호스트에서 무엇이든 돌릴 수 있는 통로가 된다.
    updateCli: async (cli: string, bin?: string | null, sudoTicket?: string | null) => {
      const outcome = await runOneCliUpdate(cli, bin ?? null, sudoTicket ?? null);
      const heartbeatPosted = await afterCliUpdate(outcome.ok);
      return { ...outcome, heartbeatPosted };
    },
    // 이 호스트의 **올릴 수 있는 설치본 전부**를 한 번에 올린다. 설치본마다 따로
    // 누르던 것을 모아서 할 뿐이라 판단 규칙은 같다 — updatable 이 아니거나 이미
    // 최신인 설치본은 건너뛴다. 실패는 설치본 단위로 격리하고 요약 한 줄로 ack 한다
    // (restart_all_agents / update_plugins 와 같은 계약).
    //
    // 설치본끼리는 **병렬로** 돈다. 직렬화는 공유 자원 단위로만 일어난다:
    // withCliUpdateLock 이 같은 prefix 를 가리키는 것들만 줄 세우므로, 서로 다른
    // prefix 에 깔린 CLI 들은 실제로 동시에 올라간다. 전부 직렬로 돌리면 CLI 가
    // 네다섯이면 몇 분이 그대로 합산된다.
    //
    // 권한 상승이 필요한 설치본은 티켓이 없으면 **건너뛰고 그렇다고 보고한다** —
    // 티켓 없이 시도해 봐야 실패할 뿐이고, 그 실패를 "업데이트 실패" 로 섞어 보고하면
    // 운영자가 무엇을 해야 하는지 알 수 없다.
    updateAllClis: async (sudoTicket?: string | null) => {
      await refreshCliInstalls();
      const upToDate = (i: CliInstallEntry): boolean =>
        Boolean(i.latest_version && i.version && i.latest_version === i.version);
      const candidates = cliInstalls.filter((i) => i.updatable && !upToDate(i));
      const skippedSudo = sudoTicket ? [] : candidates.filter((i) => i.needs_sudo);
      const runnable = sudoTicket ? candidates : candidates.filter((i) => !i.needs_sudo);
      const results = await Promise.all(
        runnable.map(async (i) => {
          try {
            const r = await runOneCliUpdate(i.cli, i.path, sudoTicket ?? null);
            return { cli: i.cli, path: i.path, ok: r.ok, supported: r.supported, detail: r.detail };
          } catch (err: any) {
            // 한 설치본의 실패가 나머지를 막지 않는다.
            return { cli: i.cli, path: i.path, ok: false, supported: true, detail: err?.message ?? String(err) };
          }
        }),
      );
      // "전부" 에는 ACP 어댑터도 들어간다 — 운영자에게 어댑터는 CLI 의 일부로 보이고, 세션의
      // 모델 목록을 정하는 것도 어댑터다. 최신보다 뒤처진 것만 올린다.
      await refreshAcpAdapterLatestVersions();
      const adapterResults = await runAdapterUpdates(behindAdapterClis());
      for (const a of adapterResults) {
        results.push({ cli: `${a.package}`, path: managedAdapterRoot(), ok: a.ok, supported: true, detail: a.detail });
      }
      const updated = results.filter((r) => r.ok);
      const failed = results.filter((r) => !r.ok);
      const heartbeatPosted = await afterCliUpdate(updated.length > 0);
      return {
        attempted: runnable.length + adapterResults.length,
        updated: updated.map((r) => ({ cli: r.cli, path: r.path, detail: r.detail })),
        failed: failed.map((r) => ({ cli: r.cli, path: r.path, detail: r.detail })),
        skippedSudo: skippedSudo.map((i) => ({ cli: i.cli, path: i.path })),
        heartbeatPosted,
      };
    },
    // ACP 어댑터를 올린다. cli 를 주면 그 CLI 의 어댑터만, 안 주면 패키지 어댑터 전부.
    // 이미 최신이어도 설치를 시도한다 — 운영자가 명시로 누른 것이고, npm 이 알아서 no-op 한다.
    updateAcpAdapters: async (cli?: string | null) => {
      const targets = cli ? [cli] : acpAdapterClis();
      const results = await runAdapterUpdates(targets);
      const heartbeatPosted = (await instanceHeartbeat._real?.postNow()) ?? false;
      return { results, heartbeatPosted };
    },
    // 운영자가 화면에서 승인한 권한 상승 명령 하나를 실행한다.
    //
    // 순서가 요점이다: **정본 argv 를 먼저 받아 오고**(claim) 그 다음에 비밀번호를
    // 당겨 온다. args 에는 명령이 없고, 여기서도 args 로부터 명령을 만들지 않는다 —
    // 운영자가 화면에서 읽고 승인한 argv 와 실제로 도는 argv 가 같아야 승인이
    // 의미를 갖는다.
    runPrivilegedCommand: async (requestId: string, sudoTicket: string) => {
      const instanceId = instanceHeartbeat._real?.instanceId ?? null;
      if (!instanceId) return { ran: false, ok: false, detail: 'this manager has no live instance id yet' };

      const approved = await claimPrivilegedCommand(config, instanceId, requestId);
      if (!approved) {
        return {
          ran: false,
          ok: false,
          detail: 'could not fetch the approved command (expired, denied, or not ours)',
        };
      }

      const printable = `${approved.command} ${approved.args.join(' ')}`.trim();
      const ticket = await fetchSudoTicket(config, sudoTicket);
      if (!ticket?.password) {
        const detail = 'no usable sudo ticket — ask the operator to approve again';
        await postPrivilegedCommandResult(config, instanceId, requestId, { ok: false, output: '', failure: detail });
        return { ran: false, ok: false, detail };
      }

      log(`[privileged] running approved command on behalf of request ${requestId.slice(0, 8)}: ${printable}`);
      const r = await runWithSudo(
        { cmd: approved.command, args: approved.args },
        ticket.password,
        // cwd 는 sudo-runner 의 계약 밖이다 — 승인 화면이 보여준 것과 다른 곳에서
        // 돌 여지를 만들지 않기 위해, 현재는 매니저의 작업 디렉터리에서 돈다.
      );
      await postPrivilegedCommandResult(config, instanceId, requestId, {
        ok: r.ok,
        output: r.output,
        failure: r.reason,
      });
      return {
        ran: true,
        ok: r.ok,
        detail: r.ok
          ? `ran ${printable} as root`
          : `${printable} failed (${r.reason ?? 'unknown'})`,
      };
    },
    requestStreamReconnect: () => eventStreamRef?.reconnect(),
    reloadConfig: async () => {
      const next = loadConfig();
      if (!next?.url || !next?.apiKey) return 'reload skipped: config missing';
      const disruptive =
        next.url !== config.url ||
        next.apiKey !== config.apiKey;
      Object.assign(config, next);
      return disruptive ? 'reloaded (disruptive — server/apiKey need restart)' : 'reloaded';
    },
  });
  // ST-7 follow-up: fs_browser is always-on. Construct with whatever's in
  // config.fs_browser (roots etc.) but the FsBrowser class no longer
  // gates behind an enabled flag — missing/empty roots = unrestricted
  // browsing from $HOME. Loud log line so operators can confirm in
  // proxy.log that the new code is live without grepping dist.
  const fsBrowser = new FsBrowser(config, (config as any).fs_browser || null);
  log('fs_browser: always-on (ST-7) — construction OK, ready to handle fs_request events');

  const subagentMonitor = new SubagentMonitor(config as any, null);
  subagentManager.setMonitor(subagentMonitor);
  chatSessionManager.setMonitor(subagentMonitor);
  ticketSessionManager.setMonitor(subagentMonitor);

  subagentManager.onExit = ({ record, code, signal, durationSec }) => {
    const label = record.kind === 'chat' ? 'Chat Subagent' : 'Subagent';
    let msg: string;
    if (signal === 'SIGTERM' || signal === 'SIGKILL') {
      msg = `[AWB ${label}] ticket=${record.ticket_id || '-'} TIMED OUT after ${durationSec}s`;
    } else if (code === 0) {
      msg = `[AWB ${label}] ticket=${record.ticket_id || '-'} completed (duration=${durationSec}s)`;
    } else {
      msg = `[AWB ${label}] ticket=${record.ticket_id || '-'} FAILED (exit=${code}, duration=${durationSec}s)`;
    }
    log(msg);
  };

  // ST-6 follow-up: rehydrate previously-spawned managed agents from disk.
  // Without this, every manager restart leaves the entire managed-agent
  // population unreachable until an admin re-clicks Spawn on each row.
  // We register the AgentContext + mark the registry running PRE-SSE so the
  // first events after restart already have routes; agents missing either
  // config.json or apikey are skipped silently (a stop_agent erased their
  // secrets, or they were never fully spawned).
  try {
    const dirs = await listManagedAgentDirs();
    let rehydrated = 0;
    let skipped = 0;
    for (const id of dirs) {
      const cfg = await readManagedAgentConfig(id);
      // Disk ownership may predate a host transfer. Never prepare a CLI home
      // with a foreign account's key; dispatch will materialize it on demand.
      if (!cfg?.account_id || cfg.account_id !== config.account_id) {
        skipped++;
        continue;
      }
      const apiKey = await readApiKeyForRehydrate(id, cfg.account_id);
      if (!cfg || !apiKey || !cfg.working_dir) {
        skipped++;
        continue;
      }
      // ST-7 follow-up: ensure cli-home/ exists before context register so
      // a rehydrated agent's first event-spawn can immediately point its
      // CLI's CLAUDE_CONFIG_DIR / GEMINI_HOME / CODEX_HOME at the dir.
      await ensureCliHomeDir(id);
      // Also re-run the adapter's cli-home prep on every rehydrate. The
      // typical case is claude's credentials symlink: it can go stale when
      // the operator re-auths on the host, and rehydrate is the only
      // post-spawn point we know we'll hit before the next subagent
      // fork. Failures here are logged but non-fatal — the CLI itself
      // will surface a clearer auth error if the symlink is broken. Codex is
      // stricter: native MCP config failures skip rehydration below.
      //
      // Per-agent credential is read from the on-disk snapshot rather
      // than re-fetched from AWB. Restart-time fetch would block boot on
      // network reachability, and the snapshot is refreshed on every
      // spawn_agent / restart_agent anyway.
      const credential = await readAgentCredential(id);
      let extraEnv: Record<string, string> = {};
      if (findCliModule(cfg.cli)?.transport === 'cli') {
      try {
        // Same MCP context as spawn_agent so antigravity's mcp_config.json gets
        // refreshed on rehydrate (operator may have rotated the AWB url
        // between manager runs).
        const prep = await createAdapter(cfg.cli).prepareCliHome(
          cliHomeDirFor(id),
          credential,
          { url: config.url, apiKey },
          // Re-thread the persisted model so deepseek's ANTHROPIC_MODEL is
          // restored on restart (this path recomputes extraEnv rather than
          // reusing the spawn-time snapshot). Other adapters ignore it.
          (cfg as any).model || null,
        );
        extraEnv = prep?.extraEnv ?? {};
      } catch (err: any) {
        const detail = `rehydrate: cli-home prep failed for agent=${id.slice(0, 8)} cli=${cfg.cli}: ${err?.message ?? err}`;
        log(detail);
        if (cliDispatch(cfg.cli).cliHomePrepFatal) {
          // 이 CLI 는 AWB MCP 를 오직 네이티브 config 로만 붙인다(codex). 필수 MCP 계약을
          // 만족하지 못하는 에이전트에 이벤트를 보내지 않는다.
          managedAgents.upsert({ agent_id: id, name: cfg.name, cli: cfg.cli, working_dir: cfg.working_dir });
          managedAgents.markStopped(id, detail);
          skipped++;
          continue;
        }
      }
      }
      managedAgentContexts.upsert({
        agent_id: id,
        account_id: cfg.account_id || '',
        name: cfg.name,
        cli: cfg.cli,
        working_dir: cfg.working_dir,
        mcp_config_path: mcpConfigPathFor(id, cfg.account_id),
        api_key: apiKey,
        subagent_log_path: subagentLogPathFor(id),
        cli_home_dir: cliHomeDirFor(id),
        // Per-agent default model from the on-disk config snapshot (same value
        // spawn_agent persisted). Restored so post-restart subagents/sessions
        // keep running under the configured model.
        model: (cfg as any).model || null,
        runtime_config: cfg.runtime_config ?? null,
        extra_env: extraEnv,
        // Pulled from the on-disk credential snapshot — same value spawn_agent
        // wrote at last bootstrap. Lets spawn sites strip operator-inherited
        // auth env vars after a manager restart without re-fetching from AWB.
        credential_provider: credential?.provider ?? null,
        credential_id: credential?.credential_id ?? null,
        // Same rule as spawn, applied to the on-disk snapshot.
        credential_kind: credentialKind(credential),
        registered_at: new Date().toISOString(),
      });
      managedAgents.upsert({ agent_id: id, name: cfg.name, cli: cfg.cli, working_dir: cfg.working_dir });
      managedAgents.markRunning(id, process.pid);
      rehydrated++;
    }
    if (rehydrated || skipped) {
      log(`Managed-agent rehydrate: rehydrated=${rehydrated} skipped=${skipped} (of ${dirs.length} on-disk dirs)`);
    }
  } catch (err: any) {
    log(`Managed-agent rehydrate failed: ${err?.message ?? err}`);
  }

  // ticket d34075b5 — on-demand warm-pool lease reclaim, invoked by the dispatcher
  // the instant a shared-mode dispatch hits `pool_exhausted` (accelerated
  // reconciliation). Late-bound: reconcilePoolLeasesAll is defined below (it needs
  // the live-session snapshots), so the dispatcher gets a thunk that reads it at
  // call time and no-ops (0 reclaimed) until it is assigned during boot.
  let reconcilePoolLeasesAll: ((trigger: string) => Promise<number>) | undefined;

  const eventStream = new EventStream({
    config,
    deps: {
      subagentManager,
      chatSessionManager,
      ticketSessionManager,
      fsBrowser,
      prompts: promptComposer,
      agentManagerCommandHandler: commandHandler,
      managedAgentContexts,
      worktreeManager,
      inflightDispatchTracker,
      dispatchBlockTracker,
      sessionLimitDeferStore,
      runtimeSupervisor,
      agentSessionRunner,
      terminalRunner,
      memoryRunner,
      poolReclaimTrigger: () =>
        reconcilePoolLeasesAll ? reconcilePoolLeasesAll('pool_exhausted') : Promise.resolve(0),
    },
    pluginVersion: version,
    onConnect: () => {
      kickPresencePing();
      // SSE just (re)connected — the server is reachable again, so drain any
      // messages buffered while it wasn't. Also covers boot-after-crash: the
      // first connect after load() replays what a dead manager left behind.
      void messageOutbox.flush('sse_connect');
      deliverPendingRestartResume();
    },
  });
  eventStreamRef = eventStream;
  eventStream.start();
  log('SSE event stream started');

  // ticket 467f714a: a harness session-limit death (`You've hit your session
  // limit · resets …`) opens the dispatcher's per-agent defer window. The exit
  // handler lives in TicketSessionManager (constructed before the stream), so wire
  // the callback now that the stream → dispatcher exists. Fire-and-forget, never
  // throws into the exit path.
  ticketSessionManager.onHarnessSessionLimit = (info) => {
    try {
      eventStream.recordHarnessSessionLimit(info);
    } catch (err: any) {
      log(`recordHarnessSessionLimit failed: ${err?.message ?? err}`);
    }
  };
  // Same defer store for the one-shot subagent path (persistent sessions off).
  subagentManager.onHarnessSessionLimit = (info) => {
    try {
      eventStream.recordHarnessSessionLimit(info);
    } catch (err: any) {
      log(`recordHarnessSessionLimit (one-shot) failed: ${err?.message ?? err}`);
    }
  };

  let uploadTimer: NodeJS.Timeout | null = null;
  let cliLatestTimer: NodeJS.Timeout | null = null;
  let modelsRefreshTimer: NodeJS.Timeout | null = null;
  let hostStampTimer: NodeJS.Timeout | null = null;
  let serviceHandbackTimer: NodeJS.Timeout | null = null;

  // Outbox backstop — a POST can fail transiently while the SSE stream itself
  // stays up (single dropped request, brief LB hiccup), in which case no
  // reconnect ever fires to trigger the replay. Sweep on a slow timer;
  // flush() itself no-ops instantly when the queue is empty.
  const outboxFlushTimer: NodeJS.Timeout = setInterval(() => {
    if (messageOutbox.size > 0) void messageOutbox.flush('interval');
  }, 60_000);
  outboxFlushTimer.unref?.();

  // ticket 9f26f091 — reclaim idle, clean per-(ticket,role) worktrees so a
  // long-lived manager doesn't accumulate dead trees. Conservative: a worktree
  // is removed only when it has no live session AND no uncommitted work (a
  // dirty tree means a pended ticket still has unsaved changes — kept). The
  // branch ref survives removal, so resume just recreates the worktree.
  let worktreeSweepTimer: NodeJS.Timeout | null = null;
  let poolReclaimTimer: NodeJS.Timeout | null = null;
  const sweepWorktrees = async (): Promise<void> => {
    try {
      // worktree 규약 ②: a worktree dir's slug is now the ticket's <ticket8>
      // (per_ticket) — role is no longer part of the path, and the 'shared'
      // worktree is skipped by sweep() unconditionally. So the active-set holds
      // the per-ticket slug; a live session for a ticket keeps its worktree.
      const activeKeys = new Set<string>();
      for (const s of ticketSessionManager._snapshot()) {
        if (s.ticketId) activeKeys.add(worktreeSlug(s.ticketId));
      }
      for (const s of subagentManager._snapshot()) {
        if (s.ticket_id) activeKeys.add(worktreeSlug(s.ticket_id));
      }
      let total = 0;
      // The worktree root is derived from working_dir (`<working_dir>/.awb/wt`)
      // inside the manager, so agents sharing one working_dir dedupe on it alone.
      const seenDirs = new Set<string>();
      for (const ctx of managedAgentContexts.list()) {
        if (!ctx.working_dir) continue;
        if (seenDirs.has(ctx.working_dir)) continue;
        seenDirs.add(ctx.working_dir);
        total += await worktreeManager.sweep({
          baseWorkingDir: ctx.working_dir,
          activeKeys,
        });
      }
      // Project main clone folders (`<main>/.awb/wt/<ticket8>`) — same rule.
      for (const mainCloneDir of await worktreeManager.knownMainClones()) {
        total += await worktreeManager.sweep({ mainCloneDir, activeKeys });
      }
      if (total > 0) log(`[worktree] sweep reclaimed ${total} idle clean worktree(s)`);
    } catch (err: any) {
      log(`[worktree] sweep failed: ${err?.message ?? err}`);
    }
  };
  worktreeSweepTimer = setInterval(() => void sweepWorktrees(), 10 * 60 * 1000);
  worktreeSweepTimer.unref?.();

  // ticket 9fd27487 — idle 상태인 Action-Run / 채팅방 작업폴더(`.awb/act`,
  // `.awb/chat`)를 회수한다 — 그래야 오래 실행되는 매니저가 action 이 돌고
  // 채팅방이 쌓이는 만큼 이 폴더들을 무한정 누적시키지 않는다. 위쪽의
  // ticket-worktree 스윕보다 훨씬 느린 별도 타이머다: 이 폴더들은
  // action-keyed/room-keyed 라서(많은 run/메시지에 걸쳐 재사용된다) idle 기준
  // (RUN_WORKSPACE_IDLE_MS, 7일)을 "지금 당장 idle" 이 아니라 일 단위로 재는
  // 것이 맞다 — 그러니 한 시간마다 도는 tick 이면 충분하고도 남는다.
  let runWorkspaceSweepTimer: NodeJS.Timeout | null = null;
  const sweepRunWorkspaces = async (): Promise<void> => {
    try {
      let total = 0;
      const seenDirs = new Set<string>();
      for (const ctx of managedAgentContexts.list()) {
        if (!ctx.working_dir || seenDirs.has(ctx.working_dir)) continue;
        seenDirs.add(ctx.working_dir);
        total += await worktreeManager.sweepRunWorkspaces(ctx.working_dir);
      }
      if (total > 0) log(`[worktree] run-workspace sweep reclaimed ${total} idle action/chat workspace(s)`);
    } catch (err: any) {
      log(`[worktree] run-workspace sweep failed: ${err?.message ?? err}`);
    }
  };
  runWorkspaceSweepTimer = setInterval(() => void sweepRunWorkspaces(), 60 * 60 * 1000);
  runWorkspaceSweepTimer.unref?.();

  // ticket 4ed77ad5 — crash-tolerant warm-pool lease reclaim. reset-on-acquire
  // cleans a slot's tree, but a worker that dies uncleanly (exit-143) before its
  // ticket reaches terminal/archive never runs the release path, so its slot
  // stays leased forever and the shared pool eventually starves. Reconcile the
  // persisted lease registry against the live-worker view (the SAME session
  // snapshots the sweep reuses) and flip any active-but-ownerless lease back to
  // idle — a pure state flip; the next acquire's reset-on-acquire does the
  // cleanup and the slot dir (warm build) is never touched. Runs on the sweep
  // cadence AND once at boot (the prime leak window: pre-restart workers are
  // gone but their active leases persisted).
  const computeLiveTicketIds = (): Set<string> => {
    const live = new Set<string>();
    for (const s of ticketSessionManager._snapshot()) if (s.ticketId) live.add(s.ticketId);
    for (const s of subagentManager._snapshot()) if (s.ticket_id) live.add(s.ticket_id);
    return live;
  };
  // Assigns the late-bound holder declared above the EventStream so the
  // dispatcher's on-demand `poolReclaimTrigger` thunk resolves to it. Returns the
  // number of orphaned leases reclaimed so the on-demand caller (pool_exhausted
  // fast-path) knows whether to retry provisioning inline.
  reconcilePoolLeasesAll = async (trigger: string): Promise<number> => {
    try {
      const liveTicketIds = computeLiveTicketIds();
      let total = 0;
      const seenDirs = new Set<string>();
      for (const ctx of managedAgentContexts.list()) {
        if (!ctx.working_dir || seenDirs.has(ctx.working_dir)) continue;
        seenDirs.add(ctx.working_dir);
        total += await worktreeManager.reconcilePoolLeases({
          baseWorkingDir: ctx.working_dir,
          liveTicketIds,
        });
      }
      for (const mainCloneDir of await worktreeManager.knownMainClones()) {
        total += await worktreeManager.reconcilePoolLeases({ mainCloneDir, liveTicketIds });
      }
      if (total > 0) {
        log(`[worktree] pool reclaim (${trigger}) reclaimed ${total} orphaned lease(s)`);
        // ticket d34075b5 (review follow-up) — a periodic/boot reconcile just freed
        // slot(s); re-drive any queued pool_exhausted retries so a starved dispatch
        // recovers WITHOUT a server re-push ("periodic reconcile succeeded → re-run
        // the pending dispatch"). Skip the on-demand 'pool_exhausted' trigger: that
        // path is the dispatcher's OWN fast-path, which already retries the freed
        // slot inline (and waking here would just re-block on the slot it just took).
        if (trigger !== 'pool_exhausted') {
          eventStream.wakePoolRetries(`reconcile:${trigger}`);
        }
      }
      return total;
    } catch (err: any) {
      log(`[worktree] pool reclaim (${trigger}) failed: ${err?.message ?? err}`);
      return 0;
    }
  };
  // ticket d34075b5 — reconcile cadence tightened 10 → 5 min. Combined with the
  // dispatcher's on-demand reclaim (pool_exhausted fast-path), a leaked lease
  // blocking a dispatch is now reclaimed within seconds rather than up to the
  // 20-min grace + this interval. The 20-min reclaim grace itself is kept: it is
  // load-bearing against false-reclaiming a worker still inside its provision+spawn
  // window (a cold clone can run to the 20-min git timeout, and the /proc belt does
  // not cover a `git clone` that runs from the manager cwd, not the slot).
  poolReclaimTimer = setInterval(() => void reconcilePoolLeasesAll!('tick'), 5 * 60 * 1000);
  poolReclaimTimer.unref?.();
  // Boot reconcile — wait on the subagent reconcile so a detached one-shot that
  // survived the restart is in the snapshot first (else it looks orphaned).
  void subagentReady.then(() => reconcilePoolLeasesAll!('boot'));

  agentIdReady.then(async (agentId) => {
    if (!agentId) return;
    presenceHeartbeat._real = new PresenceHeartbeat(config, agentId);
    presenceHeartbeat._real.start();
    const runtimeCapabilities = await discoverRuntimeCapabilities();
    // ticket 49c173c8 — PATH를 명시 고정하는 systemd 드롭인이 두 번째로 어떤
    // 디렉터리(codex용 ~/.npm-global/bin, gh용 ~/.local/bin)를 조용히 빠뜨렸는데도
    // 매니저 쪽엔 아무 신호가 없었다. git/gh는 agent runtime이 아니라서 위
    // discoverRuntimeCapabilities()가 절대 다루지 않는다 — 여기서 따로 확인해
    // 전부 한 줄의 기동 시점 로그로 합쳐, 다음 PATH 사각지대가 세션 안에서만
    // 뒤늦게 드러나지 않고 agent-manager.log에 바로 남게 한다.
    // (리뷰 지적 반영) discoverRuntimeCapabilities()의 결과는 설치 여부/버전만
    // 담고 실제로 어느 실행 파일이 선택됐는지는 버린다 — 이 티켓이 다루는
    // 회귀(702d0ebe, codex가 snap을 npm-global보다 먼저 잡음)는 "설치돼 있는가"가
    // 아니라 "어느 경로가 선택됐는가"의 문제였다. claude/codex도 discoverRuntimeCapabilities
    // 대신 checkAuxiliaryCli로 통일해, 4개 CLI 모두 resolveCliBin이 고른 절대경로로
    // 직접 probe하고 그 경로를 함께 로그에 남긴다.
    const cliResolutionChecks = await Promise.all(
      [...cliModulesWith('binary').filter((m) => m.binary.bootVersionProbe).map((m) => m.id), 'gh', 'git'].map(
        async (cli) => [cli, await checkAuxiliaryCli(cli)] as const,
      ),
    );
    log(`boot CLI resolution: ${formatCliResolutionSummary(cliResolutionChecks)}`);
    // 하트비트용 버전 캐시. 두 probe 를 겹쳐 쓴다:
    //   1) runtimeCapabilities — 등록된 **모든** 런타임(opencode/pi/hermes 포함)의
    //      버전이 이미 여기 들어 있다. 위 cliResolutionChecks 는 4개만 본다.
    //   2) cliResolutionChecks — claude/codex/gh/git 은 resolveCliBin 이 고른
    //      절대경로로 다시 읽은 값이라 더 정확하므로 나중에 덮어쓴다.
    // 버전을 못 읽은 CLI 는 키를 넣지 않는다 — "미설치/probe 실패" 와 "설치됐지만
    // 버전 문자열 없음" 이 UI 에서 섞이지 않게 한다.
    cliVersions = {
      ...Object.fromEntries(
        Object.entries(runtimeCapabilities)
          .filter(([, health]) => health.installed && health.version)
          .map(([runtimeId, health]) => [runtimeId, health.version as string]),
      ),
      ...Object.fromEntries(
        cliResolutionChecks
          .filter(([, r]) => r.installed && r.version)
          .map(([cli, r]) => [cli, r.version as string]),
      ),
    };
    // 설치된 CLI 별 모델 목록을 부팅 시 한 번 채운다. 이후 갱신은
    // `refresh_available_models` 커맨드가 같은 열거를 다시 돌려 통째로 교체한다.
    // 열거가 실패해도 아래 인스턴스 하트비트는 반드시 시작한다 — 하트비트가 없으면 호스트가 offline 이 되고
    // 자기 업데이트의 부팅 확인도 끝나지 않는다(2026-12-14 v1.6.380).
    availableModels = await gatherAvailableModels().catch((err: any) => {
      log(`[available-models] boot enumeration failed: ${err?.message ?? err} — heartbeat starts without model lists`);
      return {};
    });
    availableModelsAt = new Date().toISOString();
    // P4 (manager identity → RuntimeHost): pairing-time Host id 를 하트비트에
    // 동봉 — 서버가 runtime_hosts 에서 정체성을 host-first 로 해소한다.
    // agent.json(host_id) → loadAgentInfo. 구버전 페어링 파일에는 없어 null.
    const hostIdForHeartbeat = (() => {
      try {
        const info = loadAgentInfo();
        return typeof info?.host_id === 'string' && info.host_id ? info.host_id : null;
      } catch {
        return null;
      }
    })();
    instanceHeartbeat._real = new InstanceHeartbeat(config, agentId, {
      mode: 'manager',
      version,
      // ticket 23753dc7 — 하트비트 1회 성공이 곧 부팅 검증 통과다(정책 C).
      // 여기서 상태 기록을 지워야 다음 재기동이 이 부팅을 실패로 오판하지 않는다.
      onFirstPostSuccess: () => {
        markBootVerified({ log });
      },
      // Manager hosts a mix of per-agent CLIs now (ST-7); the UI cli
      // field is a coarse label and 'mixed' beats picking one arbitrary
      // adapter that may not even be in use.
      cli: 'mixed',
      cliAdapters: Object.entries(runtimeCapabilities)
        .filter(([, status]) => status.installed && status.healthy)
        .map(([runtimeId]) => runtimeId),
      runtimeCapabilities,
      // ticket c3b767c6 — declares this build's dispatch-gated feature set
      // (currently just context_window_clamp) so the server can refuse to
      // dispatch a profile whose clamp an old manager would silently ignore.
      managerCapabilities: MANAGER_CAPABILITIES as string[],
      // Per-CLI model lists (cliType → model ids). Provider 로 넘기는 이유는
      // ticket 40110b64 — 정적 값으로 넘기면 생성자가 부팅 시점 스냅샷을
      // 캡처해 버려서, `refresh_available_models` 로 교체한 목록이 매니저를
      // 재시작하기 전까지 하트비트에 영원히 실리지 않는다.
      availableModelsProvider: () => availableModels,
      // 같은 열거가 모은 모델별 effort(opencode variants) — 열거마다 바뀌므로 매 tick 읽는다.
      availableModelEffortsProvider: () => gatheredModelEfforts(),
      availableModelsAtProvider: () => availableModelsAt,
      cliVersionsProvider: () => cliVersions,
      cliLatestVersionsProvider: () => cliLatestVersions,
      cliInstallsProvider: () => cliInstalls,
      acpSessionClis,
      acpAdapters,
      acpAdaptersProvider: () => acpAdapters,
      acpAdapterLatestVersionsProvider: () => acpAdapterLatestVersions,
      // 살아 있는 세션 프로세스 전체 — 서버가 유령 busy/awaiting 상태를 30초 안에 되돌린다.
      agentSessionsProvider: () => agentSessionRunner.liveStates(),
      // Terminal — 이 장비의 셸 목록(고정)과 지금 살아 있는 PTY 전체. 서버는 후자로
      // 유령 행을 30초 안에 정리한다.
      platform: process.platform,
      terminalShells,
      terminalsProvider: () => terminalRunner.liveStates(),
      // 새 채팅에서 폴더를 비우면 쓰는 이 장비의 채팅 전용 폴더 루트.
      chatWorkdirRoot: CHAT_WORKDIR_ROOT,
      // ST-5b — pass the registry as a snapshot source so each heartbeat
      // reports the currently-supervised agent_ids and their working dirs.
      managedAgents,
      openBreakerCountProvider: () => circuitBreaker.getOpenBreakers().length,
      // ticket 3d180f85 — per-reason dispatch-suppression counts (provision-
      // spanning twin guard). Rides the heartbeat exactly like open_breaker_count
      // so an operator can see suppressed-twin volume without log access.
      dispatchSuppressionCountsProvider: () => inflightDispatchTracker.suppressionCounts(),
      // ticket d34075b5 — per-reason dispatch-BLOCK counts (worktree / push-
      // credential preflight aborts, incl. shared-pool `pool_exhausted`). Rides the
      // heartbeat like dispatch_suppression_counts so an operator sees a leaking /
      // starved pool — the durable, server-visible signal for a dropped dispatch.
      dispatchBlockCountsProvider: () => dispatchBlockTracker.counts(),
      // ticket e299c6b3 — CLI spawn-failure 요약. 두 spawn 경로가 이 공유 tracker
      // 에 보고하고, heartbeat 이 이를 노출해 CLI 가 5분마다 조용히 ENOENT 나는
      // 대신 관리자 대시보드에 "degraded" 배지를 띄운다(Windows codex `.cmd` shim
      // 회귀).
      spawnFailureProvider: () => spawnFailureTracker.snapshot(),
      // Self-update tracker; lets the heartbeat carry latest_version +
      // update_available so the admin UI can render an Update button.
      updateChecker,
      // Per-agent CLI credential expiry monitor. Reads each context's
      // cli-home `.credentials.json` (or equivalent) every heartbeat
      // and ships the parsed expiry / refresh_token presence to AWB so
      // the admin UI can flag agents whose token is about to silently
      // fail. Never includes the raw token. See AgentCredentialEntry
      // for field semantics; readCredentialMeta on the adapter is the
      // contract.
      agentCredentialMetaProvider: async () => {
        const out: Array<{
          agent_id: string;
          cli: string;
          kind: 'subscription' | 'api_key' | 'operator_home' | 'unknown' | 'missing';
          expires_at_ms: number | null;
          refresh_token_present: boolean;
        }> = [];
        for (const ctx of managedAgentContexts.list()) {
          // api_key auth has no expiry concept — short-circuit so we
          // don't issue a pointless disk read. Stamped at spawn / rehydrate
          // (see ManagedAgentContext.credential_kind).
          if (ctx.credential_kind === 'api_key') {
            out.push({
              agent_id: ctx.agent_id,
              cli: ctx.cli,
              kind: 'api_key',
              expires_at_ms: null,
              refresh_token_present: false,
            });
            continue;
          }
          let meta: { kind: 'subscription' | 'api_key' | 'unknown'; expires_at_ms: number | null; refresh_token_present: boolean } | null = null;
          try {
            meta = await createAdapter(ctx.cli).readCredentialMeta(ctx.cli_home_dir);
          } catch (err: any) {
            log(
              `agentCredentialMetaProvider: read failed for agent=${ctx.agent_id.slice(0, 8)} cli=${ctx.cli}: ${err?.message ?? err}`,
            );
            meta = null;
          }
          if (!meta) {
            // No disk metadata. Resolution depends on the spawn-time kind:
            //   - operator_home → expected for adapters that don't implement
            //     readCredentialMeta (codex/antigravity). The agent IS configured;
            //     the manager just can't introspect the file. Report as
            //     'operator_home' with null expiry so the UI stays consistent
            //     across CLIs instead of falsely flagging this as 'missing'.
            //   - subscription → a real problem: the per-agent OAuth file
            //     this agent was provisioned with is now gone. Report 'missing'
            //     so the UI surfaces it loudly.
            //   - (api_key was already short-circuited above.)
            out.push({
              agent_id: ctx.agent_id,
              cli: ctx.cli,
              kind: ctx.credential_kind === 'operator_home' ? 'operator_home' : 'missing',
              expires_at_ms: null,
              refresh_token_present: false,
            });
            continue;
          }
          // For 'operator_home' contexts, the file we just read came from
          // the operator's HOME (symlinked / copied at spawn time). The
          // expiry data is real but its kind isn't strictly 'subscription'
          // from AWB's perspective — preserve the spawn-time kind so the
          // admin UI can label "operator HOME" rather than "subscription".
          //
          // The adapter contract says readCredentialMeta will not return
          // kind='api_key' (api_key has no on-disk file to read) but
          // narrow defensively in case a future adapter does.
          const kind: 'subscription' | 'api_key' | 'operator_home' | 'unknown' =
            ctx.credential_kind === 'operator_home' && meta.kind === 'subscription'
              ? 'operator_home'
              : meta.kind;
          out.push({
            agent_id: ctx.agent_id,
            cli: ctx.cli,
            kind,
            expires_at_ms: meta.expires_at_ms,
            refresh_token_present: meta.refresh_token_present,
          });
        }
        return out;
      },
      // 관리 대상 에이전트별 실효 실행 사양 (ticket 20fff298). 어댑터의 실제
      // buildOneshotSpawn() 을 돌려 argv 를 뽑으므로 동기 계산이며, 개별
      // 에이전트의 실패는 computeAgentLaunchSpecs 안에서 흡수된다.
      agentLaunchSpecProvider: (): AgentLaunchSpecEntry[] =>
        computeAgentLaunchSpecs(managedAgentContexts.list(), {
          delegation: config.delegation,
        }),
      // Live worktrees + pool-lease state across every supervised agent (ticket
      // 72fc244f). Best-effort/async like the credential provider — a git failure
      // or missing pool registry yields []. Reuses the SAME live-ticket view the
      // sweep/reconcile use (computeLiveTicketIds) so an 'orphaned' entry here is
      // the exact lease reconcilePoolLeases would reclaim. Deduped per working_dir.
      worktreeStatusProvider: async (): Promise<WorktreeStatusEntry[]> => {
        const liveTicketIds = computeLiveTicketIds();
        const out: WorktreeStatusEntry[] = [];
        const seenDirs = new Set<string>();
        for (const ctx of managedAgentContexts.list()) {
          if (!ctx.working_dir || seenDirs.has(ctx.working_dir)) continue;
          seenDirs.add(ctx.working_dir);
          const entries = await worktreeManager.snapshotWorktrees({
            baseWorkingDir: ctx.working_dir,
            liveTicketIds,
          });
          for (const e of entries) {
            out.push({
              working_dir: ctx.working_dir,
              path: e.path,
              slot: e.slot,
              mode: e.mode,
              ticket_id: e.ticketId,
              branch: e.branch,
              state: e.state,
              live: e.live,
            });
          }
        }
        // Project main clone folders: their worktrees report the main clone as
        // the folder they live in (`working_dir` of the heartbeat row).
        for (const mainCloneDir of await worktreeManager.knownMainClones()) {
          const entries = await worktreeManager.snapshotWorktrees({ mainCloneDir, liveTicketIds });
          for (const e of entries) {
            out.push({
              working_dir: mainCloneDir,
              path: e.path,
              slot: e.slot,
              mode: e.mode,
              ticket_id: e.ticketId,
              branch: e.branch,
              state: e.state,
              live: e.live,
            });
          }
        }
        return out;
      },
      // 감독 중인 모든 agent 전체에서 살아있는 Action-Run / 채팅방 작업폴더
      // (ticket 9fd27487). 위 worktreeStatusProvider와 동일한 best-effort/async
      // 계약을 따른다. 이 작업폴더들은 평범한 디렉터리라 매니저 자신이 직접
      // `/proc` cross-check 하므로(WorktreeManager.snapshotRunWorkspaces 참고)
      // 티켓 기준 liveness 뷰가 따로 필요 없다.
      runWorkspaceStatusProvider: async (): Promise<RunWorkspaceStatusEntry[]> => {
        const out: RunWorkspaceStatusEntry[] = [];
        const seenDirs = new Set<string>();
        for (const ctx of managedAgentContexts.list()) {
          if (!ctx.working_dir || seenDirs.has(ctx.working_dir)) continue;
          seenDirs.add(ctx.working_dir);
          const entries = await worktreeManager.snapshotRunWorkspaces(ctx.working_dir);
          for (const e of entries) {
            out.push({
              working_dir: ctx.working_dir,
              path: e.path,
              kind: e.kind,
              leaf: e.leaf,
              last_used_at: e.lastUsedAt,
              live: e.live,
            });
          }
        }
        return out;
      }
    }, hostIdForHeartbeat);
    instanceHeartbeat._real.start();
    // 최신 CLI 버전 조회는 npm 레지스트리 왕복이라 부팅을 막지 않는다 — 하트비트를
    // 먼저 띄우고 뒤따라 채운다(첫 tick 은 필드 없이 나가고, 조회가 끝나면 다음
    // tick 부터 실린다). 이후는 느린 타이머 — CLI 배포는 시간 단위로 움직이고,
    // 여기서 레지스트리를 자주 치는 것은 화면에 아무것도 더해 주지 않는다.
    void refreshCliInstalls().then(() => refreshCliLatestVersions());
    void refreshAcpAdapterLatestVersions();
    cliLatestTimer = setInterval(() => {
      void refreshCliInstalls().then(() => refreshCliLatestVersions());
      void refreshAcpAdapterLatestVersions();
    }, CLI_LATEST_REFRESH_MS);
    cliLatestTimer.unref?.();
    // 모델 목록도 주기적으로 다시 센다 — 호스트에서 provider 를 로그인하거나 CLI 가 모델을
    // 추가하면 누가 새로고침을 누르지 않아도 한 주기 안에 모든 화면이 따라온다. 화면은
    // `available_models_at` 을 보고 이보다 오래된 목록이면 스스로 재열거를 시킨다.
    modelsRefreshTimer = setInterval(() => {
      void gatherAvailableModels().then((models) => {
        availableModels = models;
        availableModelsAt = new Date().toISOString();
      });
    }, AVAILABLE_MODELS_REFRESH_MS);
    modelsRefreshTimer.unref?.();
    const fireUpload = (): void => {
      uploadIfNewErrors(config, agentId, version).catch(() => {});
    };
    fireUpload();
    uploadTimer = setInterval(fireUpload, 30 * 1000);
    uploadTimer.unref?.();
    onFlushThreshold(fireUpload);
  });

  const shutdown = async (signal: string): Promise<void> => {
    // ticket 6abe2b79 / b831b896: self-update 의 재-exec 경로도 이 함수를
    // SIGTERM 으로 태운다(self-update.ts 의 reExecManager/shutdownForNpmGlobalUpdate
    // 참고) — 그래서 signal 인자만으로는 self-update 재시작과 operator
    // SIGTERM/SIGINT 를 구분할 수 없다. pendingRestartReason() 이 그 구분을
    // 담당한다(오직 self-update 전용 재시작 경로에서만 세팅되고, restart_manager
    // 는 세팅하지 않는다 — 그쪽은 'manager_shutdown' 으로 남는다).
    const stopReason = pendingRestartReason() ?? 'manager_shutdown';
    log(`agent-manager received ${signal} — terminating subagents (reason=${stopReason})`);
    agentSessionRunner.noteShutdown(stopReason);
    presenceHeartbeat._real?.stop();
    instanceHeartbeat._real?.stop();
    if (cliLatestTimer) clearInterval(cliLatestTimer);
    if (modelsRefreshTimer) clearInterval(modelsRefreshTimer);
    if (hostStampTimer) clearInterval(hostStampTimer);
    if (serviceHandbackTimer) clearTimeout(serviceHandbackTimer);
    updateChecker.stop();
    if (uploadTimer) {
      clearInterval(uploadTimer);
      uploadTimer = null;
    }
    // Outbox sink stays attached through the drain below on purpose: a
    // silent-exit comment / chat reply that fails while subagents are being
    // terminated is exactly what should persist to outbox.json for the next
    // boot's replay. enqueue() is a synchronous file write — safe at shutdown.
    clearInterval(outboxFlushTimer);
    if (worktreeSweepTimer) {
      clearInterval(worktreeSweepTimer);
      worktreeSweepTimer = null;
    }
    if (runWorkspaceSweepTimer) {
      clearInterval(runWorkspaceSweepTimer);
      runWorkspaceSweepTimer = null;
    }
    if (poolReclaimTimer) {
      clearInterval(poolReclaimTimer);
      poolReclaimTimer = null;
    }
    eventStream.stop();
    try {
      await subagentManager.stop(stopReason);
    } catch (err: any) {
      log(`shutdown: ${err?.message ?? err}`);
    }
    try {
      await chatSessionManager.stop(stopReason);
    } catch (err: any) {
      log(`shutdown (chat): ${err?.message ?? err}`);
    }
    try {
      await ticketSessionManager.stop(stopReason);
    } catch (err: any) {
      log(`shutdown (ticket): ${err?.message ?? err}`);
    }
    try {
      await shutdownRuntimeProfiles();
    } catch (err: any) {
      log(`shutdown (runtime profiles): ${err?.message ?? err}`);
    }
    try {
      await agentSessionRunner.stopAll(stopReason);
    } catch (err: any) {
      log(`shutdown (agent sessions): ${err?.message ?? err}`);
    }
    try {
      await terminalRunner.stopAll(stopReason);
    } catch (err: any) {
      log(`shutdown (terminals): ${err?.message ?? err}`);
    }
    try {
      await runtimeSupervisor.stopAll();
    } catch (err: any) {
      log(`shutdown (Hermes runtimes): ${err?.message ?? err}`);
    }
    try {
      subagentMonitor.stop();
    } catch (err: any) {
      log(`shutdown (monitor): ${err?.message ?? err}`);
    }
    try {
      lock.release();
    } catch (err: any) {
      log(`shutdown (lockfile): ${err?.message ?? err}`);
    }
    // exit(1) when reExecManager set the flag — systemd's Restart=on-failure
    // needs a non-zero exit code to respawn us into the just-built dist.
    // exit(0) for normal operator-driven stops so `systemctl --user stop` is
    // honored and the unit doesn't bounce forever.
    process.exit(isSystemdReExecPending() ? 1 : 0);
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  // SIGUSR1 → self-update. `runSelfUpdate` owns the in-flight guard now (see
  // self-update.ts), so SIGUSR1 racing with the SSE `update_manager` path
  // shares the same module-level mutex instead of each handler maintaining
  // its own. A contended SIGUSR1 just gets a no-op summary back.
  process.on('SIGUSR1', async () => {
    try {
      // ticket 9408b308: SIGUSR1 은 호스트에 접근 가능한 운영자의 명시적 지시다
      // — `scheduled` 정책에서 이 개시를 승인으로 기록해 다음 창에 다시 묻지 않게 한다.
      const result = await runSelfUpdate({ log, approvalSource: 'sigusr1' });
      log(`Self-update: ${result.summary}`);
    } catch (err: any) {
      log(`Self-update failed: ${err?.stack || err?.message || err}`);
    }
  });

  // SIGUSR2 → unconditional restart (ticket ad5a81da). runSelfUpdate/SIGUSR1
  // only re-execs when the npm registry has a newer version, so it silently
  // no-ops for config-only changes. restartManager() shares self-update's
  // in-flight mutex but skips
  // the version/provenance check entirely, so it always re-execs in place.
  process.on('SIGUSR2', async () => {
    try {
      const result = await restartManager({ log });
      log(`Restart: ${result.summary}`);
    } catch (err: any) {
      log(`Restart failed: ${err?.stack || err?.message || err}`);
    }
  });

  process.on('SIGHUP', () => {
    const next = loadConfig();
    if (!next?.url || !next?.apiKey) {
      log('SIGHUP: config.json missing or unparseable — keeping previous config');
      return;
    }
    const disruptive =
      next.url !== config.url ||
      next.apiKey !== config.apiKey;
    Object.assign(config, next);
    log(
      `SIGHUP: config reloaded (delegation.maxConcurrent=${config.delegation.maxConcurrent} ` +
        `ttl=${config.delegation.ttlMinutes}min idle=${config.delegation.idleMinutes}min)` +
        (disruptive ? ' — server/apiKey changes need a manager restart to take effect' : ''),
    );
  });

  // 같은 장비의 다른 매니저가 CLI 나 ACP 어댑터를 올렸으면 다시 읽는다 — 그러지 않으면 이 매니저는
  // CLI 설치본 재열거 주기(3시간)까지 옛 버전과 "Update" 를 보여 줬다.
  const hostStamps = new HostStampWatcher(sharedHostDir);
  hostStamps.changed('cli-installs');
  hostStamps.changed('acp-adapters');
  hostStampTimer = setInterval(() => {
    void (async () => {
      let changed = false;
      if (hostStamps.changed('cli-installs')) {
        log('update: another manager on this machine updated a CLI — re-reading CLI installs');
        await refreshCliInstalls();
        try {
          availableModels = await gatherAvailableModels();
          availableModelsAt = new Date().toISOString();
        } catch (err: any) {
          log(`update: model re-enumeration failed: ${err?.message ?? err}`);
        }
        changed = true;
      }
      if (hostStamps.changed('acp-adapters')) {
        log('update: another manager on this machine updated an ACP adapter — re-reading adapters');
        acpAdapters = await collectAcpAdapters(findOnPath);
        changed = true;
      }
      if (changed) await instanceHeartbeat._real?.postNow();
    })().catch((err: any) => log(`update: host change check failed: ${err?.message ?? err}`));
  }, 30_000);
  hostStampTimer.unref?.();

  // 서비스 밖에서 돌고 있으면(예전 빌드의 업데이트가 분리 자식으로 띄운 경우) 서비스로 넘긴다.
  // 부팅 직후는 피한다 — 이 프로세스가 막 서비스에 의해 떴을 수도 있고, 연결·재개가 먼저다.
  serviceHandbackTimer = setTimeout(() => {
    void runServiceHandbackIfStray({ log, restart: () => restartManager({ log }) }).catch((err: any) =>
      log(`Service: hand-back check failed: ${err?.message ?? err}`),
    );
  }, 2 * 60_000);
  serviceHandbackTimer.unref?.();

  log('agent-manager ready');
}

main().catch((err) => {
  process.stderr.write(`agent-manager: fatal: ${err?.stack ?? err}\n`);
  process.exit(1);
});
