import { ui } from './helpers/i18n.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setupDom, mount, act, click, typeInto, React } from './helpers/jsdom.mjs';
import { MemoryRouter } from 'react-router-dom';
import { installFakeEventSource } from './helpers/boardStream.mjs';
import { AuthProvider } from '../src/contexts/AuthContext.tsx';
import { BoardStreamProvider } from '../src/contexts/BoardStreamContext.tsx';
import { ToastProvider } from '../src/contexts/ToastContext.tsx';
import { api } from '../src/api.ts';
import { cliCatalog } from '../src/cli/catalog.ts';
import HostsPage from '../src/components/HostsPage.tsx';
import { useHostNames } from '../src/runtime/useHostNames.ts';

const host = {
  instance_id: 'instance-host', host_id: 'runtime-host', agent_id: 'legacy-manager',
  agent_name: 'Build host', hostname: 'machine', account_id: null,
  mode: 'manager', cli: 'mixed', cli_adapters: ['codex'], pid: 123,
  plugin_version: '1.0.0', started_at: new Date().toISOString(), last_seen_at: new Date().toISOString(),
  working_dirs: ['/legacy/agent-folder'], agent_ids: ['retired-agent'],
};
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const button = label => [...document.querySelectorAll('button')].find(node => node.textContent.trim() === ui(label));

async function renderHosts(t, { width = 1280, admin = true, entry = '/hosts', rows = [host] } = {}) {
  const dom = setupDom({ width });
  const previousStorage = globalThis.localStorage;
  const previousAudio = globalThis.Audio;
  globalThis.Audio = class { play() { return Promise.resolve(); } pause() {} };
  globalThis.localStorage = window.localStorage;
  localStorage.setItem('auth_token', 'hosts-test');
  const { uninstall } = installFakeEventSource();
  t.mock.method(api, 'getMe', async () => ({ id: 'u', status: 'active', resolved_permissions: admin ? ['admin.access'] : [], accounts: [{ id: 'w', name: 'Account' }] }));
  t.mock.method(api, 'getCliCatalog', async () => ({ clis: cliCatalog() }));
  const list = t.mock.method(api, 'listAgentManagerInstances', async () => rows);
  const legacy = t.mock.method(api, 'getAgentManagerInstanceSubagents', async () => []);
  t.mock.method(api, 'getAgentManagerInstanceLogs', async () => []);
  t.mock.method(api, 'listPrivilegedCommands', async () => []);
  t.mock.method(api, 'listAgentTemplates', async () => []);
  t.mock.method(api, 'listTemplateHosts', async () => [{ id: host.host_id, name: host.agent_name, clis: ['codex'] }]);
  t.mock.method(api, 'listAgentManagerPairings', async () => []);
  let view;
  t.after(() => { view?.unmount(); uninstall(); dom.cleanup(); globalThis.localStorage = previousStorage; globalThis.Audio = previousAudio; });
  view = mount(React.createElement(MemoryRouter, { initialEntries: [entry] },
    React.createElement(AuthProvider, null,
      React.createElement(BoardStreamProvider, null,
        React.createElement(ToastProvider, null, React.createElement(HostsPage))))));
  await flush();
  await flush();
  return { view, list, legacy };
}

test('Hosts separates connection management from templates and ignores retired Agent metadata', async (t) => {
  const { view, legacy } = await renderHosts(t);
  assert.equal(document.querySelector('[role="tab"][aria-selected="true"]').textContent, 'Runtime Hosts');
  assert.equal(document.querySelector('[role="tabpanel"]').style.overflow, 'hidden');
  assert.equal(document.querySelector('h2').textContent, 'Build host');
  assert.ok(view.container.textContent.includes('runtime-host'));
  for (const retired of ['Working directories', '/legacy/agent-folder', 'Agent identities supervised', '이름 미확인', 'Status unavailable', 'Restart all agents', 'Agent details']) {
    assert.equal(view.container.textContent.includes(retired), false, retired);
  }
  assert.equal(legacy.mock.callCount(), 0);
  for (const label of ['Host 연결', 'Refresh models', '매니저 재시작']) assert.equal(Boolean(button(label)), true, label);
  click([...document.querySelectorAll('[role="tab"]')].find(node => node.textContent === ui("Agent 템플릿")));
  await flush();
  assert.equal(document.querySelector('[role="tabpanel"]').style.overflow, 'auto');
  assert.equal(Boolean(button(ui("Host 연결"))), false);
  click(button(ui("템플릿 등록")));
  assert.equal(document.querySelector('[role="dialog"] h2').textContent, ui("Agent 템플릿 등록"));
});

for (const width of [390, 768, 1024]) {
test(`narrow Hosts (${width}px) returns from details to the Host list and pairing uses Host terminology`, async (t) => {
  await renderHosts(t, { width });
  assert.equal(document.querySelector('[data-testid="runtime-hosts-list"]').parentElement.style.display, 'flex');
  click([...document.querySelectorAll('button')].find(node => node.textContent.includes('Build host')));
  assert.equal(document.querySelector('[data-testid="runtime-hosts-list"]').parentElement.style.display, 'none');
  click(button(ui("← Host 목록")));
  assert.equal(document.querySelector('[data-testid="runtime-hosts-list"]').parentElement.style.display, 'flex');
  click(button(ui("Host 연결")));
  await flush();
  assert.equal(document.querySelector('[role="dialog"] h2').textContent, ui("Runtime Host 연결"));
  assert.ok(document.querySelector('[role="dialog"]').textContent.includes(ui("Host 이름 (선택 사항)")));
});

}

test('Hosts retains its admin permission boundary even on the template URL', async (t) => {
  const { list } = await renderHosts(t, { admin: false, entry: '/hosts?tab=templates' });
  assert.equal(document.querySelectorAll('[role="tab"]').length, 0);
  assert.ok(document.body.textContent.includes(ui("관리자 권한이 필요합니다")));
  assert.equal(list.mock.callCount(), 0);
});

test('the Dev address (/dev/hosts) shows the same tabs, keeps its address between them and has the same permission boundary', async (t) => {
  const { list } = await renderHosts(t, { entry: '/dev/hosts' });
  assert.deepEqual([...document.querySelectorAll('[role="tab"]')].map(node => node.textContent), [ui('Runtime Hosts'), ui('Session cleanup'), ui('Agent 템플릿')]);
  assert.deepEqual([...document.querySelectorAll('[role="tab"]')].map(node => node.getAttribute('href')), ['/dev/hosts?tab=hosts', '/dev/hosts?tab=cleanup', '/dev/hosts?tab=templates']);
  assert.ok(list.mock.callCount() > 0);
});

test('the Dev address refuses a user without admin.access', async (t) => {
  const { list } = await renderHosts(t, { admin: false, entry: '/dev/hosts' });
  assert.equal(document.querySelectorAll('[role="tab"]').length, 0);
  assert.ok(document.body.textContent.includes(ui("관리자 권한이 필요합니다")));
  assert.equal(list.mock.callCount(), 0);
});

test('a host whose manager is not the newest version has its own colour in the list and in its details', async (t) => {
  const row = (id, extra) => ({ ...host, instance_id: id, host_id: id, agent_id: id, agent_name: id, hostname: id, install_mode: 'npm-global', update_channel: 'latest', ...extra });
  await renderHosts(t, { rows: [
    row('current', { plugin_version: '1.6.402', latest_version: '1.6.402', update_available: false }),
    row('behind', { plugin_version: '1.6.401', latest_version: '1.6.402', update_available: true }),
    row('unchecked', { plugin_version: '1.6.400', latest_version: null, update_available: false, install_mode: 'unknown', update_last_error: 'npm is not reachable' }),
    row('silent', { plugin_version: '1.6.401', latest_version: '1.6.402', update_available: true, last_seen_at: new Date(Date.now() - 70_000).toISOString() }),
  ] });
  const card = id => [...document.querySelectorAll('[data-testid="runtime-hosts-list"] button')].find(node => node.textContent.includes(id));
  const dot = id => card(id).querySelector('[data-testid="host-status-dot"]');
  const version = id => card(id).querySelector('[data-testid="host-manager-version"]');
  assert.match(dot('current').style.background, /--awb-success/);
  assert.match(dot('behind').style.background, /--awb-update/);
  assert.equal(dot('behind').title, ui('Newer version available: v1.6.402'));
  assert.match(dot('unchecked').style.background, /--awb-update/, 'its own check failed, another host knows the newest version');
  assert.match(dot('silent').style.background, /--awb-warning/, 'a lost connection comes first');
  assert.equal(version('current').textContent, 'v1.6.402');
  assert.equal(version('current').style.color, '');
  for (const [id, text] of [['behind', 'v1.6.401 → v1.6.402'], ['unchecked', 'v1.6.400 → v1.6.402'], ['silent', 'v1.6.401 → v1.6.402']]) {
    assert.equal(version(id).textContent, text);
    assert.match(version(id).style.color, /--awb-update/);
  }
  const available = () => document.querySelector('[data-testid="manager-version-available"]');
  click(card('behind'));
  await flush();
  assert.match(available().style.color, /--awb-update/);
  assert.equal(Boolean(button('Update → v1.6.402')), true);
  click(card('unchecked'));
  await flush();
  assert.match(available().textContent, /1\.6\.402/);
  assert.equal(Boolean(button('Try update')), true);
  click(card('current'));
  await flush();
  assert.equal(Boolean(available()), false);
});

test('template tab can be opened directly without mounting the Runtime Hosts console', async (t) => {
  const { list } = await renderHosts(t, { entry: '/hosts?tab=templates' });
  assert.equal(document.querySelector('[role="tab"][aria-selected="true"]').textContent, ui("Agent 템플릿"));
  assert.equal(Boolean(button(ui("템플릿 등록"))), true);
  assert.equal(list.mock.callCount(), 0);
});

test('renaming a Host updates the list and details using host_id without restarting it', async (t) => {
  let catalogName = host.agent_name;
  const rename = t.mock.method(api, 'renameRuntimeHost', async (id, name) => { catalogName = name; return { id, name }; });
  const restart = t.mock.method(api, 'restartAgentManagerInstance', async () => ({}));
  await renderHosts(t);
  api.listTemplateHosts = async () => [{ id: host.host_id, name: catalogName }];
  function HostLabel() {
    const names = useHostNames();
    return React.createElement('span', { 'data-testid': 'cached-host-name' }, names[host.host_id]);
  }
  const labelView = mount(React.createElement(HostLabel));
  try {
    await flush();
    assert.equal(document.querySelector('[data-testid="cached-host-name"]').textContent, 'Build host');
    click(button(ui("이름 변경")));
    typeInto(document.querySelector(`input[aria-label="${ui("Host 이름")}"]`), '  Ralf  ');
    click(button(ui("저장")));
    await flush();
    assert.deepEqual(rename.mock.calls[0].arguments, ['runtime-host', 'Ralf']);
    assert.equal(document.querySelector('h2').textContent, 'Ralf');
    assert.ok(document.querySelector('[data-testid="runtime-hosts-list"]').textContent.includes('Ralf'));
    assert.equal(document.querySelector('[data-testid="cached-host-name"]').textContent, 'Ralf');
    assert.equal(Boolean(document.querySelector(`input[aria-label="${ui("Host 이름")}"]`)), false,
      [...document.querySelectorAll('[role="alert"]')].map((node) => node.textContent).join('\n'));
    assert.equal(restart.mock.callCount(), 0);
  } finally { labelView.unmount(); }
});

test('Host rename can be cancelled and keeps the draft visible when saving fails', async (t) => {
  const rename = t.mock.method(api, 'renameRuntimeHost', async () => { throw new Error('Host rename failed'); });
  await renderHosts(t);
  click(button(ui("이름 변경")));
  typeInto(document.querySelector(`input[aria-label="${ui("Host 이름")}"]`), 'cancelled');
  click(button(ui("취소")));
  assert.equal(rename.mock.callCount(), 0);
  assert.equal(document.querySelector('h2').textContent, 'Build host');
  click(button(ui("이름 변경")));
  typeInto(document.querySelector(`input[aria-label="${ui("Host 이름")}"]`), 'retry me');
  click(button(ui("저장")));
  await flush();
  assert.equal(document.querySelector(`input[aria-label="${ui("Host 이름")}"]`).value, 'retry me');
  assert.ok(document.querySelector('[role="alert"]').textContent.includes('Host rename failed'));
  assert.equal(document.querySelector('h2').textContent, 'Build host');
});
