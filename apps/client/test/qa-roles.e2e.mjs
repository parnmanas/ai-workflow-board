// Coordinated multi-role QA in the browser (docs/qa-multi-role.md): a scenario
// with roles lists its roles, its detail shows one column per role with the
// latest run's results (a server-blocked step reads `blocked`), the run detail
// shows each role's host, result and room plus the values the roles shared,
// a running run can be cancelled, and the editor checks the plan before saving
// and sends the roles with the scenario-level runtime cleared.
import { test, expect } from '@playwright/test';

const account = { id: 'qa-account', name: 'QA account', owner_user_id: 'owner' };
const projects = [
  { id: 'p-api', name: 'api-server', account_id: account.id, host_folders: [] },
  { id: 'p-web', name: 'web-app', account_id: account.id, host_folders: [] },
];
const hosts = [{ id: 'host-a', name: 'rolf', clis: ['claude'] }, { id: 'host-b', name: 'ralf', clis: ['claude'] }];
const runtime = (host, dir) => ({ manager_agent_id: host, cli: 'claude', working_dir: dir, label: `${dir.split('/').pop()}/claude`, runtime_config: { strategy: 'single', permission_mode: 'approve' } });
const role = (key, label, project, host, driver) => ({
  key, label, project_id: project, runtime: runtime(host, `/srv/${key}`), qa_driver: driver, qa_driver_config: null, environment: '',
  workspace_folder: '', repo_ref: null, checkout_mode: 'reuse', build_mode: 'cold_then_warm', build_target: '', instructions: '',
});
const steps = [
  { idx: 0, role: 'api', action: 'Start the API server', outputs: ['base_url'] },
  { idx: 1, role: 'web', action: 'Log in at {{api.base_url}}', depends_on: [0] },
  { idx: 2, role: 'web', action: 'Open the dashboard', depends_on: [1] },
  { idx: 3, role: 'api', action: 'Stop the API server', depends_on: [2], always: true },
];
const scenario = {
  id: 'flow', name: 'Checkout flow', account_id: account.id, project_id: 'p-web', enabled: true, description: '', steps, tags: [],
  qa_driver: '', qa_driver_config: null, target_runtime: null, target_agent_id: '', on_failure_ticket: null, result_delivery: null,
  roles: [role('api', 'API server', 'p-api', 'host-a', 'http-api'), role('web', 'Web', 'p-web', 'host-b', 'browser')],
  last_run_status: 'running', run_count: 1, workspace_folder: '', repo_ref: null, checkout_mode: 'reuse', build_mode: 'cold_then_warm',
  target_environment: '', max_runs: 20,
};
const run = {
  id: 'run-1', scenario_id: 'flow', account_id: account.id, status: 'running', room_id: '', artifact_resource_ids: [], summary: '',
  rerun_generation: 0, auto_ticket_id: null, triggered_by_type: 'user', triggered_by_id: 'owner', started_at: new Date().toISOString(),
  finished_at: null, created_at: new Date().toISOString(),
  step_results: [
    { idx: 0, role: 'api', status: 'passed', log: 'up on 10.0.0.5', outputs: { base_url: 'http://10.0.0.5:8080' } },
    { idx: 1, role: 'web', status: 'failed', log: 'login returned 500' },
    { idx: 2, role: 'web', status: 'skipped', log: 'blocked — #1 (web) did not pass', blocked_by: [1] },
  ],
  context: { 'api.base_url': 'http://10.0.0.5:8080' },
  plan_snapshot: {
    roles: [
      { key: 'api', label: 'API server', project_id: 'p-api', project_name: 'api-server', host_id: 'host-a', host_name: 'rolf', cli: 'claude', model: null, qa_driver: 'http-api', environment: '', agent_id: 'rt-a', run_id: 'lane-api' },
      { key: 'web', label: 'Web', project_id: 'p-web', project_name: 'web-app', host_id: 'host-b', host_name: 'ralf', cli: 'claude', model: 'opus', qa_driver: 'browser', environment: '', agent_id: 'rt-b', run_id: 'lane-web' },
    ],
    steps: steps.map((s, i) => ({ ...s, depends_on: s.depends_on ?? (i ? [steps[i - 1].idx] : []), always: !!s.always, outputs: s.outputs ?? [] })),
  },
  lanes: [
    { role: 'api', run_id: 'lane-api', status: 'running', room_id: 'room-api', agent_id: 'rt-a', summary: '', built_commit: '', tested_commit: '', tested_environment: '', current_phase: null, last_seen_at: new Date().toISOString(), started_at: null, finished_at: null },
    { role: 'web', run_id: 'lane-web', status: 'failed', room_id: 'room-web', agent_id: 'rt-b', summary: 'login broke on the API', built_commit: 'abcdef1234', tested_commit: '', tested_environment: '', current_phase: null, last_seen_at: null, started_at: null, finished_at: null },
  ],
};

async function fixture(page) {
  const writes = []; const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript((account) => {
    localStorage.setItem('awb.locale', 'en'); localStorage.setItem('auth_token', 'qa-test'); localStorage.setItem('currentAccountId', account.id);
    window.EventSource = class extends EventTarget { readyState = 1; close() {} };
  }, account);
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname.replace(/^\/api/, '');
    const method = route.request().method(); let body = [];
    if (method === 'POST' || method === 'PATCH') {
      const input = route.request().postDataJSON(); writes.push({ path, method, input });
      body = path === '/qa/runs/run-1/cancel' ? { ...run, status: 'cancelled', lanes: run.lanes.map((l) => ({ ...l, status: l.status === 'running' ? 'cancelled' : l.status })) }
        : { ...scenario, ...input };
    } else if (path === '/auth/me') body = { id: 'owner', name: 'Owner', status: 'active', role: 'admin', resolved_permissions: ['actions.manage'], accounts: [account] };
    else if (path === '/auth/setup-status') body = { needs_setup: false };
    else if (path === '/accounts') body = [account];
    else if (path === `/accounts/${account.id}`) body = account;
    else if (path === '/projects') body = projects;
    else if (path === '/agent-templates/hosts') body = hosts;
    else if (path === '/qa/scenarios') body = [scenario];
    else if (path === '/qa/scenarios/flow/runs') body = [run];
    else if (path === '/voice/config') body = { stt: { ready: false }, tts: { ready: false }, wake: { ready: false } };
    else if (path === '/voice/operators') body = { operators: [] };
    else if (path === '/cli-catalog') body = { clis: [] };
    else if (path.includes('/unread') || path.endsWith('counts') || path.includes('/mentions')) body = { count: 0, total: 0, items: [], perRoom: {}, perTicket: {} };
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.goto('/qa');
  await expect(page.getByText('Checkout flow', { exact: true })).toBeVisible();
  return { writes, errors };
}

test('a coordinated scenario shows its roles, per-role lanes, the run\'s hosts and shared values, and can be cancelled', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { writes, errors } = await fixture(page);
  const row = page.getByRole('row').filter({ hasText: 'Checkout flow' });
  await expect(row.getByText('2 roles', { exact: true })).toBeVisible();
  await expect(row.getByText('api · web', { exact: true })).toBeVisible();

  await row.getByText('Checkout flow', { exact: true }).click();
  await expect(page.getByText('Coordinated QA — 2 roles on their own hosts')).toBeVisible();
  const lanes = page.getByTestId('qa-role-lane');
  await expect(lanes).toHaveCount(4, { timeout: 10_000 }); // 2 columns in the scenario view + 2 in the run detail
  const webLane = lanes.filter({ hasText: 'Open the dashboard' }).first();
  await expect(webLane.getByText('blocked', { exact: true })).toBeVisible();
  await expect(webLane.getByText('after #1', { exact: true })).toBeVisible();
  await expect(lanes.first().getByText('teardown', { exact: true })).toBeVisible();

  // Run detail: each role's host, result and room; the values they shared.
  const table = page.getByRole('table').filter({ hasText: 'Agent room' });
  await expect(table.getByRole('row').filter({ hasText: 'rolf' }).getByText('running', { exact: true })).toBeVisible();
  const webRow = table.getByRole('row').filter({ hasText: 'ralf' });
  await expect(webRow.getByText('failed', { exact: true })).toBeVisible();
  await expect(webRow.getByText('login broke on the API')).toBeVisible();
  await expect(webRow.getByText('abcdef12', { exact: true })).toBeVisible();
  await expect(webRow.getByRole('link', { name: 'Open room' })).toHaveAttribute('href', '/chat/room-web');
  const shared = page.getByTestId('qa-run-context');
  await expect(shared.getByText('api.base_url', { exact: true })).toBeVisible();
  await expect(shared.getByText('http://10.0.0.5:8080', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Cancel run', exact: true }).click();
  const confirm = page.getByRole('dialog');
  await expect(confirm.getByText(/Stop this run on every host\?/)).toBeVisible();
  await confirm.getByRole('button', { name: 'Cancel run', exact: true }).click();
  await expect.poll(() => writes.find((w) => w.path === '/qa/runs/run-1/cancel')?.input).toEqual({ account_id: account.id });
  expect(errors).toEqual([]);
});

test('the scenario editor checks the role plan before saving and sends roles with the scenario runtime cleared', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { writes, errors } = await fixture(page);
  await page.getByRole('row').filter({ hasText: 'Checkout flow' }).getByRole('button', { name: 'Edit', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('Coordinated QA across projects and hosts (roles)')).toBeChecked();
  await expect(dialog.getByTestId('qa-role-card')).toHaveCount(2);
  await expect(dialog.getByText('Runs on: rolf/claude @api')).toBeVisible();
  await expect(dialog.getByTestId('qa-role-lane')).toHaveCount(2);

  // A step naming an undeclared role is caught before Save.
  const stepsBox = dialog.getByTestId('qa-steps-json');
  const broken = steps.map((s) => (s.idx === 2 ? { ...s, role: 'app' } : s));
  await stepsBox.fill(JSON.stringify(broken, null, 2));
  await expect(dialog.getByTestId('qa-plan-problems')).toContainText('Step #2 names role "app", which is not declared');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Step #2 names role "app", which is not declared').last()).toBeVisible();
  expect(writes.filter((w) => w.path === '/qa/scenarios/flow')).toEqual([]);

  await stepsBox.fill(JSON.stringify(steps, null, 2));
  await expect(dialog.getByTestId('qa-plan-problems')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => writes.find((w) => w.path === '/qa/scenarios/flow')?.input.roles?.map((r) => r.key)).toEqual(['api', 'web']);
  const saved = writes.find((w) => w.path === '/qa/scenarios/flow').input;
  expect(saved.target_runtime).toBeNull();
  expect(saved.roles[0]).toMatchObject({ key: 'api', label: 'API server', project_id: 'p-api', qa_driver: 'http-api' });
  expect(saved.steps[3]).toMatchObject({ role: 'api', depends_on: [2], always: true });
  expect(errors).toEqual([]);
});

for (const width of [320, 390, 768]) {
test(`a coordinated scenario stays usable at ${width}px`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width, height: 844 });
  const { errors } = await fixture(page);
  await page.getByRole('row').filter({ hasText: 'Checkout flow' }).getByText('Checkout flow', { exact: true }).click();
  await expect(page.getByText('Coordinated QA — 2 roles on their own hosts')).toBeVisible();
  const lane = page.getByTestId('qa-role-lane').first();
  await lane.scrollIntoViewIfNeeded();
  await expect(lane).toBeVisible();
  await expect(page.getByRole('button', { name: 'Cancel run', exact: true })).toBeVisible();
  const table = page.getByRole('table');
  const links = table.getByRole('link', { name: 'Open room', exact: true });
  await expect(links).toHaveCount(2);
  for (const link of await links.all()) {
    await link.scrollIntoViewIfNeeded();
    await expect(link).toBeInViewport();
    expect((await link.boundingBox()).height).toBeGreaterThanOrEqual(44);
  }
  expect(await table.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: testInfo.outputPath('qa-role-results.png') });
  await page.locator('.awb-inspection-detail-heading').getByRole('button', { name: 'Edit', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByTestId('qa-steps-json').fill(JSON.stringify(steps));
  await dialog.getByRole('button', { name: 'Save', exact: true }).scrollIntoViewIfNeeded();
  await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeInViewport();
  expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(errors).toEqual([]);
});
}
