/**
 * A browser test that boots the server inside the Playwright process must run
 * without Playwright's module loader.
 *
 * Playwright registers a loader hook so test files can import TypeScript. On
 * Node 22 — the version CI runs — a CommonJS module loaded under that hook
 * cannot require() an ES-module-only package: it throws "request for … is from
 * a module not been linked". The server build is CommonJS and its dependency
 * tree has such packages (the mail parser reaches an ESM-only domutils), so the
 * whole server fails to boot there. Node 24 does not have the problem, which is
 * why it passes on a developer host and fails only in CI.
 *
 * `PW_DISABLE_TS_ESM=1` is Playwright's switch for not registering the hook.
 * It has to be in the environment before Playwright starts, so it lives in the
 * npm script. Without the hook a test cannot import TypeScript, so those two
 * kinds of test stay in separate scripts.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_DIR = path.resolve(TEST_DIR, '..');
const CONFIG = path.join(TEST_DIR, 'playwright.config.mjs');
const SWITCH = 'PW_DISABLE_TS_ESM';

const BOOTS_SERVER = /server\/test\/helpers\/boot\.mjs/;
const IMPORT_SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|^\s*import\s+)(['"])([^'"]+)\1/gm;

/** `A=1 B=2 playwright test …` → { A: '1', B: '2' } */
export function scriptEnv(command) {
  const env = {};
  for (const word of command.trim().split(/\s+/)) {
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(word);
    if (!assignment) break;
    env[assignment[1]] = assignment[2];
  }
  return env;
}

export function typescriptImports(source) {
  const found = [];
  for (const match of source.matchAll(IMPORT_SPECIFIER)) {
    if (/\.[cm]?tsx?$/.test(match[2])) found.push(match[2]);
  }
  return found;
}

/** The files each script runs, asked of the real config in one child process. */
function filesPerScript(scripts) {
  const probe = `
    const [config, groups] = [process.argv[1], JSON.parse(process.argv[2])];
    const out = {};
    for (const [name, match] of Object.entries(groups)) {
      if (match === null) delete process.env.PLAYWRIGHT_TEST_MATCH; else process.env.PLAYWRIGHT_TEST_MATCH = match;
      const loaded = await import(config + '?script=' + encodeURIComponent(name));
      out[name] = [loaded.default.testMatch].flat().map(String);
    }
    console.log(JSON.stringify(out));
  `;
  const groups = Object.fromEntries(
    Object.entries(scripts).map(([name, command]) => [name, scriptEnv(command).PLAYWRIGHT_TEST_MATCH ?? null]),
  );
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const stdout = execFileSync(
    process.execPath,
    ['--input-type=module', '-e', probe, pathToFileURL(CONFIG).href, JSON.stringify(groups)],
    { cwd: CLIENT_DIR, env, encoding: 'utf8' },
  );
  return JSON.parse(stdout.trim().split('\n').pop());
}

const pkg = JSON.parse(fs.readFileSync(path.join(CLIENT_DIR, 'package.json'), 'utf8'));
const e2eScripts = Object.fromEntries(
  Object.entries(pkg.scripts).filter(([, command]) => /\bplaywright test\b/.test(command)),
);

test('scriptEnv reads only the leading assignments of a command', () => {
  assert.deepEqual(scriptEnv('A=1 B=two playwright test --grep C=3'), { A: '1', B: 'two' });
  assert.deepEqual(scriptEnv('playwright test'), {});
});

test('typescriptImports finds static and dynamic TypeScript imports only', () => {
  const source = [
    "import { a } from '../src/a.ts';",
    "import b from './b.mjs';",
    "import './side-effect.tsx';",
    "const c = await import('../../server/src/c.ts');",
    "const d = await import('../../server/dist/d.js');",
    "const note = 'see notes.ts';",
  ].join('\n');
  assert.deepEqual(typescriptImports(source), ['../src/a.ts', './side-effect.tsx', '../../server/src/c.ts']);
});

test('a script whose tests boot the server in-process runs without the Playwright loader, and imports no TypeScript', () => {
  assert.ok(Object.keys(e2eScripts).length > 0, 'no Playwright script found in apps/client/package.json');
  const files = filesPerScript(e2eScripts);
  const problems = [];
  let booting = 0;

  for (const [name, command] of Object.entries(e2eScripts)) {
    const sources = files[name].map((file) => {
      const full = path.join(TEST_DIR, file);
      assert.ok(
        fs.existsSync(full),
        `${name} matches "${file}", which is not a file in apps/client/test — teach this guard about patterns before using one`,
      );
      return { file, source: fs.readFileSync(full, 'utf8') };
    });
    const bootsServer = sources.filter(({ source }) => BOOTS_SERVER.test(source)).map(({ file }) => file);
    const loaderOff = scriptEnv(command)[SWITCH] === '1';
    if (bootsServer.length) booting += 1;

    if (bootsServer.length && !loaderOff) {
      problems.push(`${name}: ${bootsServer.join(', ')} boot the server in-process, so the script must start with ${SWITCH}=1`);
    }
    if (loaderOff) {
      for (const { file, source } of sources) {
        const typescript = typescriptImports(source);
        if (typescript.length) {
          problems.push(`${name}: ${file} imports TypeScript (${typescript.join(', ')}), which needs the loader this script turns off`);
        }
      }
    }
  }

  assert.deepEqual(problems, [], 'see the header of this file for why');
  assert.ok(booting > 0, 'no script runs a test that boots the server in-process — has the boot helper moved?');
});
