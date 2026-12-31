import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const require = createRequire(import.meta.url);
const pluginRequire = createRequire(require.resolve('fork-ts-checker-webpack-plugin'));
const patchedMinimatch = '11.0.31';

test('Nest webpack loads YAML settings through cosmiconfig', () => {
  const configRequire = createRequire(pluginRequire.resolve('cosmiconfig'));
  assert.equal(configRequire('js-yaml/package.json').version, '4.3.3');
  const { defaultLoadersSync } = pluginRequire('cosmiconfig');
  const settings = defaultLoadersSync['.yaml'](
    '.fork-ts-checkerrc.yaml',
    'async: false\ntypescript:\n  configFile: tsconfig.json',
  );
  assert.deepEqual(settings, { async: false, typescript: { configFile: 'tsconfig.json' } });
});

test('Nest webpack issue filters retain the callable minimatch API', () => {
  const match = pluginRequire('minimatch');
  assert.equal(pluginRequire('minimatch/package.json').name, '@awb/minimatch-compat');
  const adapterRequire = createRequire(pluginRequire.resolve('minimatch'));
  assert.equal(adapterRequire('minimatch/package.json').version, patchedMinimatch);
  assert.equal(typeof match, 'function');
  assert.equal(match('src/example.ts', '**/*.ts'), true);
  assert.equal(match('src/example.js', '**/*.ts'), false);
  assert.equal(match('src/.hidden.ts', '**/*.ts'), false);
  const { createIssuePredicateFromIssueMatch } = pluginRequire('./issue/issue-match');
  const matches = createIssuePredicateFromIssueMatch('/project', { file: 'src/**/*.ts' });
  assert.equal(matches({ file: '/project/src/example.ts' }), true);
  assert.equal(matches({ file: '/project/test/example.ts' }), false);
});

test('TypeORM glob supports class discovery with the patched version', async () => {
  const typeormRequire = createRequire(require.resolve('typeorm'));
  const globRequire = createRequire(typeormRequire.resolve('glob'));
  assert.equal(typeormRequire('glob/package.json').version, '15.0.20');
  assert.equal(globRequire('minimatch/package.json').version, patchedMinimatch);
  const { glob, sync } = typeormRequire('glob');
  // Exercise the migration glob from src/db.ts, including brace expansion.
  const cwd = fileURLToPath(new URL('../src/database/migrations/', import.meta.url));
  const migrations = readdirSync(cwd).filter(name => /\.(js|ts)$/.test(name)).sort();
  assert.ok(migrations.length > 0);
  assert.deepEqual(sync('*.{js,ts}', { cwd }).sort(), migrations);
  assert.deepEqual(glob.sync('*.{js,ts}', { cwd }).sort(), migrations);
  assert.deepEqual((await glob('*.{js,ts}', { cwd })).sort(), migrations);
  assert.deepEqual(sync('*.{js,ts}', { cwd, ignore: migrations[0] }).sort(), migrations.slice(1));
});
