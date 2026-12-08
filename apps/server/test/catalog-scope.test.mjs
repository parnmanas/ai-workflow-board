import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  catalogListAccountIds,
  catalogScopeOf,
  normalizeCatalogScope,
  canUseCatalogItem,
} from '../dist/common/catalog-scope.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'client', 'src');

test('catalog scope normalizes to the canonical Global/Account nullable account_id', () => {
  assert.deepEqual(normalizeCatalogScope({ scope: 'global', account_id: 'ignored' }), {
    account_id: null,
  });
  assert.deepEqual(normalizeCatalogScope({ scope: 'account', account_id: 'ws' }), {
    account_id: 'ws',
  });
  // Omission never makes an item global.
  assert.deepEqual(normalizeCatalogScope({ account_id: 'ws' }), { account_id: 'ws' });
  assert.throws(() => normalizeCatalogScope({}), /account_id is required/);
  assert.throws(() => normalizeCatalogScope({ account_id: null }), /account_id is required/);
  // The Board layer is gone together with boards — 'board' is just an
  // unknown scope now.
  assert.throws(
    () => normalizeCatalogScope({ scope: 'board', account_id: 'ws' }),
    /scope must be 'global' or 'account'/,
  );
  assert.throws(
    () => normalizeCatalogScope({ scope: 'account', account_id: '  ' }),
    /account_id is required/,
  );
});

test('scope labels and visibility use Global and Account boundaries only', () => {
  assert.equal(catalogScopeOf({ account_id: null }), 'global');
  assert.equal(catalogScopeOf({ account_id: 'ws' }), 'account');
  assert.equal(canUseCatalogItem({ account_id: null }, 'ws'), true);
  assert.equal(canUseCatalogItem({ account_id: 'ws' }, 'ws'), true);
  assert.equal(canUseCatalogItem({ account_id: 'other' }, 'ws'), false);
});

// Catalog lists aggregate accessible Accounts unless an account_id is
// explicit; bindRequest's rewritten query.account_id (the creation default)
// must not count as explicit. Controller coverage: catalog-list-aggregation.
test('catalog lists scope by an explicit account only, never by the default one', () => {
  const bound = (requestedAccountId) => ({ accessibleAccountIds: ['a', 'b'], requestedAccountId });
  assert.deepEqual(catalogListAccountIds(bound(null), 'a'), ['a', 'b']);
  assert.deepEqual(catalogListAccountIds(bound('b'), 'b'), ['b']);
  assert.deepEqual(catalogListAccountIds({ accessibleAccountIds: [], requestedAccountId: null }, undefined), []);
  // Unbound (direct calls): the query value is the only signal.
  assert.deepEqual(catalogListAccountIds(undefined, 'a'), ['a']);
  assert.equal(catalogListAccountIds(undefined, ''), null);
});

test('client exposes direct management routes with Global + accessible-Account catalog ownership', () => {
  const app = fs.readFileSync(path.join(ROOT, 'App.tsx'), 'utf8');
  // Menu rows live in the workspace registry and the common settings map; the sidebar draws
  // them and keeps the docs rows (docs/app-modes.md).
  const sidebar = ['components/Sidebar.tsx', 'modes/registry.ts', 'modes/settingsMap.ts']
    .map((file) => fs.readFileSync(path.join(ROOT, ...file.split('/')), 'utf8')).join('\n');
  const management = fs.readFileSync(path.join(ROOT, 'components', 'AccountManagementPage.tsx'), 'utf8');
  assert.doesNotMatch(app, /AccountCatalogPage|function CatalogRedirect/);
  assert.match(app, /path="catalog" element={<GlobalRedirect to="functions"/);
  for (const kind of ['functions', 'resources', 'actions', 'qa', 'security', 'schedules']) {
    assert.match(app, new RegExp(`path="${kind}" element={<AccountManagementPage kind="${kind}"`));
  }
  assert.match(app, /path="settings\/credentials" element={<AccountManagementPage kind="credentials"/);
  assert.match(app, /path="settings\/claude-profiles" element={<AccountManagementPage kind="claude-backend-profiles"/);
  // The code-inspection screen (kind="security") is "Project security checks" in Dev, apart
  // from Settings › Security (secrets and access).
  for (const label of ['Functions', 'Credentials', 'Resources', 'Actions', 'QA', 'Project security checks', 'Schedules', 'Claude Profiles']) {
    assert.match(sidebar, new RegExp(`(?:label: translate|label: \\(\\) => t|title: \\(\\) => t)\\('${label}'\\)`), label);
  }
  assert.doesNotMatch(sidebar, /label: 'Automation Catalog'/);
  assert.doesNotMatch(sidebar, /label: 'Global Functions'/);
  assert.doesNotMatch(sidebar, /label: 'Global Credentials'/);
  const ownerLogic = fs.readFileSync(path.join(ROOT, 'components', 'admin', 'catalogOwner.logic.ts'), 'utf8');
  assert.match(management, /createGlobal/);
  assert.match(management, /canManageGlobalHere && createGlobal/);
  assert.match(management, /Create new items as Global/);
  assert.match(ownerLogic, /explicitlyGlobal = false/);
  // Account selection stays automatic; Global requires an explicit choice.
  assert.doesNotMatch(management, /Account for new item/);
  assert.doesNotMatch(management, /createOwnerOptions/);
  assert.match(ownerLogic, /export function defaultCreateOwner\(/);
  assert.doesNotMatch(ownerLogic, /label: 'Not set \(Global\)'/);
  assert.doesNotMatch(management, /<option value="account">/);
  assert.doesNotMatch(management, /boardScoped|boardId/);
  // Boards are gone, so no catalog page may hang off a board route.
  assert.doesNotMatch(app, /boards\/:boardId/);
});
