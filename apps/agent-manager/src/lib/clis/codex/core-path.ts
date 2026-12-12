// Which Codex core a codex-acp session runs.
//
// codex-acp starts `codex app-server` from its own `@openai/codex` dependency,
// unless CODEX_PATH names another codex. OpenAI's model list depends on the client
// version. codex-acp 2.14.0 depends on `@openai/codex ^0.176.0`, which npm keeps
// below 0.177, so its core 0.176.1 never got `gpt-6.3-astra`. The installed codex
// 0.177.1 did, from the same account (2026-12-12, every host). The session's model
// choices are what the server shows everywhere (host-models.service.ts), so astra
// was missing from every picker until codex-acp published a newer core.
//
// When the installed codex is newer than the core bundled with the codex-acp we
// are about to run, point CODEX_PATH at the installed one. An older or unreadable
// installed codex leaves the bundled core in place. An explicit CODEX_PATH in the
// manager's environment always wins.

import crossSpawn from 'cross-spawn';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { resolveCliBin } from '../../cli-resolver.js';
import { compareVersions, resolveAcpAdapter } from '../bundled-acp.js';

const VERSION_TIMEOUT_MS = 5_000;

export interface CodexCoreDeps {
  /** codex-acp entry script (`.../codex-acp/dist/index.js`) or null when it is not resolvable. */
  adapterEntry?: () => string | null;
  /** Absolute path of the installed codex, or null when there is none. */
  installedBin?: () => string | null;
  /** `codex --version` output of that binary, or null. */
  versionOf?: (bin: string) => string | null;
}

/** `@openai/codex` version that codex-acp at `adapterEntry` would run, or null. */
export function bundledCodexVersion(adapterEntry: string): string | null {
  try {
    const bin = createRequire(adapterEntry).resolve('@openai/codex/bin/codex.js');
    const manifest = JSON.parse(readFileSync(join(dirname(dirname(bin)), 'package.json'), 'utf8'));
    return typeof manifest?.version === 'string' ? manifest.version : null;
  } catch {
    return null;
  }
}

const versionCache = new Map<string, { stamp: string; version: string | null }>();

/** `codex --version`, cached until the binary changes (update_cli replaces it). */
function installedVersion(bin: string): string | null {
  let stamp = '';
  try {
    const real = realpathSync(bin);
    const stat = statSync(real);
    stamp = `${real}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return null;
  }
  const cached = versionCache.get(bin);
  if (cached && cached.stamp === stamp) return cached.version;
  let version: string | null = null;
  try {
    const result = crossSpawn.sync(bin, ['--version'], { encoding: 'utf8', timeout: VERSION_TIMEOUT_MS, windowsHide: true });
    version = result.status === 0 ? (/(\d+\.\d+\.\d+)/.exec(String(result.stdout ?? ''))?.[1] ?? null) : null;
  } catch {
    version = null;
  }
  versionCache.set(bin, { stamp, version });
  return version;
}

function defaultAdapterEntry(): string | null {
  return resolveAcpAdapter('@agentclientprotocol/codex-acp', 'codex-acp')?.args[0] ?? null;
}

function defaultInstalledBin(): string | null {
  const bin = resolveCliBin('codex');
  // resolveCliBin falls back to the bare name when nothing is installed.
  return bin && bin !== 'codex' ? bin : null;
}

/**
 * The codex that a codex-acp session should run instead of codex-acp's bundled
 * core, or null to keep the bundled one. Never throws.
 */
export function codexCoreOverride(deps: CodexCoreDeps = {}): string | null {
  try {
    const entry = (deps.adapterEntry ?? defaultAdapterEntry)();
    if (!entry) return null;
    const bundled = bundledCodexVersion(entry);
    const bin = (deps.installedBin ?? defaultInstalledBin)();
    if (!bundled || !bin) return null;
    const installed = (deps.versionOf ?? installedVersion)(bin);
    const cmp = compareVersions(installed, bundled);
    return cmp !== null && cmp > 0 ? bin : null;
  } catch {
    return null;
  }
}
