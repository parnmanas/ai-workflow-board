// gpt-6.3-astra was missing from every Codex model picker. codex-acp 2.14.0 runs its
// bundled core (@openai/codex ^0.176.0, i.e. 0.176.x), and OpenAI lists astra only
// to clients from 0.177. The installed codex was 0.177.1. A codex-acp session now
// runs the installed codex (CODEX_PATH) when it is newer than that bundled core.
//
// The adapter tree is a real on-disk package layout, so bundledCodexVersion resolves
// `@openai/codex` the way codex-acp itself does (require from its entry script).

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { bundledCodexVersion, codexCoreOverride } from '../dist/lib/clis/codex/core-path.js';
import { cliSessions } from '../dist/lib/clis/index.js';

const root = mkdtempSync(join(tmpdir(), 'awb-codex-core-'));
test.after(() => rmSync(root, { recursive: true, force: true }));

function adapterTree(name, coreVersion) {
  const modules = join(root, name, 'node_modules');
  const acp = join(modules, '@agentclientprotocol', 'codex-acp');
  mkdirSync(join(acp, 'dist'), { recursive: true });
  writeFileSync(join(acp, 'package.json'), JSON.stringify({ name: '@agentclientprotocol/codex-acp', version: '2.14.0', bin: { 'codex-acp': 'dist/index.js' } }));
  writeFileSync(join(acp, 'dist', 'index.js'), '');
  if (coreVersion) {
    const core = join(modules, '@openai', 'codex');
    mkdirSync(join(core, 'bin'), { recursive: true });
    writeFileSync(join(core, 'package.json'), JSON.stringify({ name: '@openai/codex', version: coreVersion, bin: { codex: 'bin/codex.js' } }));
    writeFileSync(join(core, 'bin', 'codex.js'), '');
  }
  return join(acp, 'dist', 'index.js');
}

const entry = adapterTree('acp-176', '0.176.1');
const installed = '/opt/codex/bin/codex';

test('bundledCodexVersion reads the @openai/codex that codex-acp would require', () => {
  assert.equal(bundledCodexVersion(entry), '0.176.1');
  assert.equal(bundledCodexVersion(adapterTree('acp-no-core', null)), null);
});

test('a newer installed codex replaces the bundled core; same, older or unknown keeps it', () => {
  const pick = (version) => codexCoreOverride({ adapterEntry: () => entry, installedBin: () => installed, versionOf: () => version });
  assert.equal(pick('0.177.1'), installed);
  assert.equal(pick('1.0.0'), installed);
  assert.equal(pick('0.176.1'), null);
  assert.equal(pick('0.150.0'), null);
  assert.equal(pick(null), null);
  assert.equal(codexCoreOverride({ adapterEntry: () => null, installedBin: () => installed, versionOf: () => '0.177.1' }), null);
  assert.equal(codexCoreOverride({ adapterEntry: () => entry, installedBin: () => null, versionOf: () => '0.177.1' }), null);
  assert.equal(codexCoreOverride({ adapterEntry: () => { throw new Error('boom'); } }), null);
});

test('codex session env keeps an operator CODEX_PATH', () => {
  const env = { CODEX_PATH: '/operator/codex' };
  cliSessions('codex').adjustEnv(env, {});
  assert.equal(env.CODEX_PATH, '/operator/codex');
  assert.equal(env.NO_BROWSER, '1');
});
