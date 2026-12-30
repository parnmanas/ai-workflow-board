/**
 * `registerAllTools` orchestrator — called by both the NestJS integrated
 * controller (mcp.controller.ts) and the standalone entry point
 * (mcp-server.ts).
 *
 * Tools are discovered by scanning this directory for `*-tools.{ts,js}`
 * files at startup. Each tool file MUST export a function named
 * `register<Domain>Tools(server, ctx)` — the loader picks it up by
 * convention. Adding a new tool domain is a single drop-in: create
 * `foo-tools.ts`, export `registerFooTools`, done. No edits here needed.
 *
 * Rationale: the prior hand-maintained import/call list grew to 14 lines
 * and had to be edited in lockstep whenever a new domain landed. The
 * registry indirection removes that coupling and reduces the likelihood
 * of "I added the file but forgot to wire it" bugs.
 */

import { readdirSync } from 'fs';
import { join } from 'path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolContext } from './context';
import { installToolAuthzGate } from '../shared/tool-authz-gate';
import { ACCOUNT_APP_HIDDEN_DOMAINS, installToolProfileGate, type ToolProfile } from '../shared/tool-profiles';

export type { ToolContext } from './context';
export { createStandaloneContext } from './context';
export type { ToolProfile } from '../shared/tool-profiles';

type RegisterFn = (server: McpServer, ctx: ToolContext) => void;

interface DiscoveredModule {
  domain: string;
  register: RegisterFn;
}

/**
 * Scan __dirname for `<domain>-tools.{ts,js}` files and resolve their
 * `register<Domain>Tools` exports. Sorted for deterministic order —
 * filesystem enumeration order is not guaranteed.
 *
 * Both .ts (dev via tsx) and .js (prod compiled) are present depending on
 * runtime; dedupe by basename so we never require the same module twice.
 */
function discoverToolModules(): DiscoveredModule[] {
  const entries = readdirSync(__dirname);
  const bases = new Set<string>();
  for (const f of entries) {
    const m = /^(.+-tools)\.(ts|js)$/.exec(f);
    if (!m) continue;
    if (f.endsWith('.d.ts')) continue;
    bases.add(m[1]);
  }

  const modules: DiscoveredModule[] = [];
  for (const base of Array.from(bases).sort()) {
    const mod: Record<string, unknown> = require(join(__dirname, base));
    const register = findRegisterFn(mod, base);
    if (!register) {
      throw new Error(
        `[mcp/tools] ${base} does not export a register*Tools function. ` +
          `Expected something like \`export function registerFooTools(server, ctx)\`.`,
      );
    }
    modules.push({ domain: base.replace(/-tools$/, ''), register });
  }
  return modules;
}

let toolModules: DiscoveredModule[] | null = null;

/**
 * The tool modules, read once and kept. A deploy empties dist while the old
 * server still answers, and a session that opens in that minute would
 * otherwise start, and stay, without any AWB tool. McpController calls this
 * when the server starts.
 */
export function loadToolModules(): DiscoveredModule[] {
  return (toolModules ??= discoverToolModules());
}

function findRegisterFn(mod: Record<string, unknown>, base: string): RegisterFn | null {
  // Convention: exactly one export matching /^register[A-Z].*Tools$/.
  for (const [name, value] of Object.entries(mod)) {
    if (typeof value === 'function' && /^register[A-Z].*Tools$/.test(name)) {
      return value as RegisterFn;
    }
  }
  return null;
}

export function registerAllTools(server: McpServer, ctx: ToolContext, profile: ToolProfile = 'full'): void {
  // Tool profile gate BEFORE the authz gate — an allowlist-omitted tool
  // must never reach registration at all (no server.tool() call survives
  // for it), so the filter has to see each server.tool() call before authz
  // gets a chance to wrap it in its own gatedHandler. See
  // shared/tool-profiles.ts for the omit-vs-stub rationale.
  if (profile === 'compact') {
    installToolProfileGate(server);
  }
  // Central authz gate — every server.tool() call made by every module
  // registered below (and any future *-tools.ts file discovered by name
  // alone) is checked against the destructive-tool table before its own
  // handler runs. See shared/tool-authz-gate.ts for the rationale.
  const registerTool = server.tool;
  for (const mod of loadToolModules()) {
    if (profile === 'account-app' && ACCOUNT_APP_HIDDEN_DOMAINS.has(mod.domain)) continue;
    server.tool = registerTool;
    installToolAuthzGate(server, ctx.dataSource, mod.domain, profile);
    mod.register(server, ctx);
  }
}
