import { ui, uiPattern } from './helpers/i18n.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setupDom, mount, click, typeInto, run, React, act } from './helpers/jsdom.mjs';
import { MemoryRouter, Routes, Route, useSearchParams } from 'react-router-dom';
import { api } from '../src/api.ts';
import { AuthProvider } from '../src/contexts/AuthContext.tsx';
import { ToastProvider } from '../src/contexts/ToastContext.tsx';
import BusinessPage from '../src/components/business/BusinessPage.tsx';
import BusinessLayout from '../src/components/business/BusinessLayout.tsx';
import { money, nextTasks, operationalOrder, overdue, showFormation } from '../src/components/business/business.logic.ts';
import { emptyTrademark } from '../src/components/business/trademark.logic.ts';
// Client CI runs with tsx and does not build server/dist first.
import { TRADEMARK_CONNECTORS } from '../../server/src/modules/business/connectors/trademark-registry.ts';
import { SELF_SERVICE_CONNECTORS, assessSelfService } from '../../server/src/modules/business/business-self-service.ts';
import { cashbookCsv, parseCashAmount } from '../src/components/business/cashbook.logic.ts';

const h = React.createElement;
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const company = { id: 'company-1', account_id: 'account-1', name: 'Example LLC', entity_type: 'LLC', country: 'US', jurisdiction: 'DE', description: 'Build useful things', campaign_ids: [], revision: 0 };
const task = (patch = {}) => ({ id: 'task-1', account_id: 'account-1', company_id: company.id, title: '설립 계획 정하기', stage: 'formation', status: 'todo', description: '', owner: '', notes: '', due_on: null, depends_on: [], blocked_by: [], ticket_id: null, ticket: null, position: 0, ...patch });
const detail = (patch = {}) => ({ company: { ...company }, tasks: [task(), task({ id: 'task-2', title: '설립 신청', position: 1, depends_on: ['task-1'], blocked_by: ['task-1'] })], connections: [], events: [], campaigns: [], ...patch });
const connector = { id: 'stripe', name: 'Stripe', stage: 'payments', color: '#a5b4fc', monogram: 'S', mode: 'api', summary: '결제 잔액과 정산 거래', capabilities: ['잔액 조회'], setup_note: '조회용 키를 연결하세요.', docs_url: 'https://docs.stripe.com/api/balance', portal_url: 'https://dashboard.stripe.com', credential_provider: 'stripe', secret_fields: ['secret_key'], fields: [], environments: ['sandbox', 'live'] };
function TicketRoute() { const [params] = useSearchParams(); return h('div', null, `Execution ticket ${params.get('ticket')}`); }

async function render(t, { entry = '/business', permissions = ['business.manage'], stubs = {} } = {}) {
  const dom = setupDom();
  globalThis.localStorage = dom.window.localStorage;
  globalThis.sessionStorage = dom.window.sessionStorage;
  globalThis.Audio = class { play() { return Promise.resolve(); } pause() {} };
  localStorage.setItem('auth_token', 'test-token');
  const calls = [];
  const original = {};
  for (const [key, fn] of Object.entries({
    listTemplateHosts: async () => [], listAgentTemplates: async () => [], listCredentials: async () => [],
    getMe: async () => ({ id: 'u1', name: 'Owner', status: 'active', resolved_permissions: permissions, accounts: [{ id: 'account-1', name: 'Personal' }] }),
    getBusinessSelection: async () => ({ company_id: null }), selectBusinessCompany: async () => ({}),
    listBusinessCompanies: async () => [{ ...company }], listBusinessConnectors: async () => [connector], getBusinessCompany: async () => detail(),
    getBusinessCashbook: async (_id, month) => ({ month, company_revision: 0, currency: 'USD', entries: [], period: null, summary: { active_count: 0, unreconciled_count: 0, inflow_minor: 0, outflow_minor: 0, net_minor: 0, operating_in_minor: 0, operating_out_minor: 0 } }),
    listTrademarkIntegrations: async () => ({ connectors: TRADEMARK_CONNECTORS.map(c => c.descriptor), connections: [], records: [], actions: [] }),
    listBusinessCredentials: async () => [{ id: 'cred-1', name: 'Stripe read key', provider: 'stripe' }], listBusinessMcp: async () => [], ...stubs,
  })) {
    original[key] = api[key]; api[key] = async (...args) => { calls.push([key, ...args]); return fn(...args); };
  }
  const view = mount(h(MemoryRouter, { initialEntries: [entry] }, h(ToastProvider, null, h(AuthProvider, null,
    h(Routes, null, h(Route, { element: h(BusinessLayout) },
      h(Route, { path: '/business', element: h(BusinessPage, { view: 'overview' }) }),
      h(Route, { path: '/business/operations', element: h(BusinessPage, { view: 'operations' }) }),
      h(Route, { path: '/business/connectors', element: h(BusinessPage, { view: 'connectors' }) }),
      h(Route, { path: '/marketing', element: h('div', null, 'Existing Marketing') })),
      h(Route, { path: '/tickets', element: h(TicketRoute) }))))));
  t.after(() => { view.unmount(); Object.assign(api, original); dom.cleanup(); });
  await flush(); await flush(); await flush();
  return { ...view, calls };
}
function button(root, label) {
  const element = [...root.querySelectorAll('button')].find(b => b.textContent.includes(ui(label)));
  assert.ok(element, `button ${label} exists`); return element;
}
function field(root, label) {
  const element = root.querySelector(`[aria-label="${ui(label)}"]`);
  assert.ok(element, `field ${label} exists`); return element;
}

test('company deletion confirms the selected name, opens the next company and clears the last selection', async t => {
  const second = { ...company, id: 'company-2', name: 'Keep this company', revision: 7 };
  const rows = [company, second];
  const { container, calls } = await render(t, { entry: '/business?company=company-1', stubs: {
    listBusinessCompanies: async () => [...rows],
    getBusinessCompany: async id => detail({ company: rows.find(row => row.id === id) }),
    deleteBusinessCompany: async id => { rows.splice(rows.findIndex(row => row.id === id), 1); return { success: true }; },
  } });
  const dialog = () => container.querySelector('[role="dialog"]');
  const openMenu = () => click(container.querySelector('.awb-session-menu-trigger'));
  openMenu(); click(button(container, 'Delete company'));
  assert.match(dialog().textContent, /Example LLC/);
  click(button(dialog(), 'Cancel'));
  assert.equal(calls.filter(([name]) => name === 'deleteBusinessCompany').length, 0);
  click(button(container, '회사 정보 · 캠페인 연결')); click(button(dialog(), 'Delete company'));
  click(button(dialog(), 'Delete company')); await flush(); await flush();
  assert.equal(container.querySelector('.business-hero h2')?.textContent, second.name);
  assert.deepEqual(calls.find(([name]) => name === 'deleteBusinessCompany'), ['deleteBusinessCompany', company.id, company.revision]);
  assert.equal(sessionStorage.getItem('business.company.u1'), second.id);
  openMenu(); click(button(container, 'Delete company'));
  assert.match(dialog().textContent, /Keep this company/);
  click(button(dialog(), 'Delete company')); await flush();
  assert.deepEqual(calls.filter(([name]) => name === 'deleteBusinessCompany').at(-1), ['deleteBusinessCompany', second.id, 7]);
  assert.equal(sessionStorage.getItem('business.company.u1'), null);
  assert.ok(button(container, '새 회사 설립'));
  assert.equal(container.querySelectorAll('.business-hero').length, 0);
});

test('a rejected delete keeps the company and reloads its revision for retry', async t => {
  let revision = 0;
  const { container, calls } = await render(t, { stubs: {
    getBusinessCompany: async () => detail({ company: { ...company, revision } }),
    deleteBusinessCompany: async () => { revision++; throw new Error('Company changed'); },
  } });
  const remove = async () => {
    click(container.querySelector('.awb-session-menu-trigger'));
    click(button(container, 'Delete company'));
    click(button(container.querySelector('[role="dialog"]'), 'Delete company')); await flush(); await flush();
  };
  await remove();
  assert.match(container.textContent, /Company changed/);
  assert.equal(container.querySelector('.business-hero h2')?.textContent, company.name);
  await remove();
  assert.deepEqual(calls.filter(([name]) => name === 'deleteBusinessCompany').map(([, , rev]) => rev), [0, 1]);
});

test('a company already deleted in another tab is cleared from the overview', async t => {
  let present = true;
  const { container } = await render(t, { stubs: {
    listBusinessCompanies: async () => present ? [company] : [],
    deleteBusinessCompany: async () => { present = false; throw Object.assign(new Error('Missing company'), { status: 404 }); },
  } });
  click(container.querySelector('.awb-session-menu-trigger'));
  click(button(container, 'Delete company'));
  click(button(container.querySelector('[role="dialog"]'), 'Delete company')); await flush(); await flush();
  assert.ok(button(container, '새 회사 설립'));
  assert.equal(sessionStorage.getItem('business.company.u1'), null);
});

test('without business permission the page makes no business requests, and marketing navigation remains usable', async t => {
  const { container, calls } = await render(t, { permissions: ['marketing.manage'] });
  assert.match(container.textContent, uiPattern("Business 권한이 필요합니다"));
  assert.equal(calls.some(([name]) => name.startsWith('listBusiness') || name === 'getBusinessCompany'), false);
  const link = container.querySelector('a[href="/marketing"]'); assert.ok(link); click(link);
  await flush();
  assert.match(container.textContent, /Existing Marketing/);
});

test('empty state creates a persistent workflow and opens the new company without inventing metrics', async t => {
  let created = false;
  let saved;
  const { container } = await render(t, { stubs: {
    listBusinessCompanies: async () => created ? [{ ...company, name: saved.name }] : [],
    createBusinessCompany: async input => { saved = input; created = true; return { ...company, name: input.name }; },
    getBusinessCompany: async () => detail({ company: { ...company, name: saved.name } }),
  } });
  assert.match(container.textContent, uiPattern("새 회사 설립"));
  assert.equal(container.querySelectorAll('[role="progressbar"]').length, 0);
  click(button(container, ui("새 회사 설립")));
  typeInto(field(container, ui("회사 이름")), 'New Company LLC');
  click(button(container, ui("워크플로 만들기")));
  await flush(); await flush(); await flush();
  assert.equal(saved.name, 'New Company LLC');
  assert.equal(Object.hasOwn(saved, 'account_id'), false);
  assert.match(container.textContent, /New Company LLC/);
  assert.equal(container.querySelectorAll('[role="progressbar"]').length, 7);
  assert.equal(Boolean(container.querySelector('[role="dialog"]')), false);
});

test('blocked tasks cannot complete; completing a prerequisite unlocks the next task after reload', async t => {
  let current = detail();
  const { container, calls } = await render(t, { entry: '/business/operations?company=company-1&stage=formation', stubs: {
    getBusinessCompany: async () => structuredClone(current),
    saveBusinessTask: async (companyId, taskId, input) => {
      current.tasks[0].status = input.status; current.tasks[1].blocked_by = []; current.company.revision++;
      return current.tasks[0];
    },
  } });
  assert.equal(field(container, `설립 신청 ${ui('완료로 표시')}`).disabled, true);
  click(field(container, `설립 계획 정하기 ${ui('완료로 표시')}`));
  await flush(); await flush();
  assert.equal(field(container, `설립 신청 ${ui('완료로 표시')}`).disabled, false);
  const sent = calls.find(([name]) => name === 'saveBusinessTask');
  assert.deepEqual(sent.slice(1), ['company-1', 'task-1', { revision: 0, status: 'done' }]);
});

test('connector setup saves a reference, triggers a read and renders a persisted connection error', async t => {
  let current = detail();
  const { container, calls } = await render(t, { entry: '/business/connectors?company=company-1', stubs: {
    getBusinessCompany: async () => structuredClone(current),
    connectBusiness: async (id, provider, input) => { current.connections = [{ id: 'conn-1', provider, ...input, status: 'configured', snapshot: null, synced_at: null, last_error: '' }]; current.company.revision++; return current.connections[0]; },
    syncBusiness: async () => { current.connections[0].status = 'error'; current.connections[0].last_error = '키의 조회 권한을 확인하세요.'; return current.connections[0]; },
  } });
  click(button(container, ui("조회 연결"))); await flush();
  const select = field(container, ui("연결 키"));
  run(() => { select.value = 'cred-1'; select.dispatchEvent(new window.Event('change', { bubbles: true })); });
  click(button(container, ui("저장하고 조회"))); await flush(); await flush();
  assert.match(container.textContent, /키의 조회 권한을 확인하세요/);
  const sent = calls.find(([name]) => name === 'connectBusiness');
  assert.deepEqual(sent.slice(1), ['company-1', 'stripe', { credential_id: 'cred-1', environment: 'sandbox', config: {}, revision: 0 }]);
  assert.ok(calls.some(([name]) => name === 'syncBusiness'));
  assert.equal(Boolean(container.querySelector('input[type="password"]')), false);
});

test('work opens its own history; explicit ticket creation stays in that work item', async t => {
  let linked = false;
  const currentTask = () => task(linked ? { ticket_id: 'new-ticket', ticket: { id: 'new-ticket', title: 'Company task', status: 'backlog' } } : {});
  const { container, calls } = await render(t, { entry: '/business/operations', permissions: ['business.manage', 'tickets.create'], stubs: {
    getBusinessTask: async () => ({ task: currentTask(), company_revision: 0, entries: [], next_before: null, result: null, decision: null, open_requests: [] }),
    getTicketComments: async () => [],
    createBusinessTaskTicket: async () => { linked = true; return { ticket: currentTask().ticket }; },
  } });
  assert.equal(calls.some(([name]) => name === 'createBusinessTaskTicket'), false);
  click(button(container, '설립 계획 정하기')); await flush(); await flush();
  assert.match(container.textContent, uiPattern('진행 과정과 변경 내역'));
  click(button(container, '티켓 만들기')); await flush(); await flush();
  assert.deepEqual(calls.find(([name]) => name === 'createBusinessTaskTicket').slice(1), ['company-1', 'task-1', 0]);
  assert.ok(container.querySelector('.business-task-workspace'));
  assert.match(container.textContent, uiPattern('Backlog'));
});

test('blocked work and missing ticket permission cannot create execution tickets', async t => {
  const blocked = task({ blocked_by: ['task-2'] });
  const { container } = await render(t, { entry: '/business/operations?task=task-1', permissions: ['business.manage', 'tickets.create'], stubs: {
    getBusinessTask: async () => ({ task: blocked, company_revision: 0, entries: [], next_before: null, result: null, decision: null, open_requests: [] }),
  } });
  assert.equal(button(container, '티켓 만들기').disabled, true);
});

test('existing ticket comments are readable inside business without ticket creation permission', async t => {
  const linked = task({ ticket_id: 'linked-ticket', ticket: { id: 'linked-ticket', title: 'Existing ticket', status: 'review' } });
  const { container } = await render(t, { entry: '/business/operations?task=task-1', stubs: {
    getBusinessTask: async () => ({ task: linked, company_revision: 0, entries: [], next_before: null, result: null, decision: null, open_requests: [] }),
    getTicketComments: async () => [{ id: 'comment', content: 'Evidence and formation research from the agent', author: 'Runtime', author_type: 'agent', created_at: '2026-10-27T00:00:00Z', attachments: [] }],
  } });
  await flush();
  assert.match(container.textContent, /Evidence and formation research/);
  assert.equal([...container.querySelectorAll('button')].some(b => b.textContent === ui('티켓 만들기')), false);
  click(button(container, '이 답변으로 결과 정리'));
  assert.equal(field(container, '업무 기록 내용').value, 'Evidence and formation research from the agent');
});

test('a late response for the previous company cannot overwrite the selected company', async t => {
  let release;
  const { container } = await render(t, { stubs: {
    listBusinessCompanies: async () => [company, { ...company, id: 'company-2', name: 'Second company' }],
    getBusinessCompany: async id => id === 'company-1' ? new Promise(resolve => { release = resolve; }) : detail({ company: { ...company, id: 'company-2', name: 'Second company' } }),
  } });
  const select = field(container, ui("관리할 회사"));
  run(() => { select.value = 'company-2'; select.dispatchEvent(new window.Event('change', { bubbles: true })); });
  await flush();
  await act(async () => release(detail()));
  const heading = container.querySelector('.business-hero h2'); assert.ok(heading);
  assert.equal(heading.textContent, 'Second company');
});

test('next work excludes blocked/completed tasks and money respects zero-decimal currencies', () => {
  const items = [task({ id: 'done', status: 'done' }), task({ id: 'blocked', blocked_by: ['x'] }), task({ id: 'late', due_on: '2000-01-01' }), task({ id: 'ready' })];
  assert.deepEqual(nextTasks(items).map(t => t.id), ['late', 'ready']);
  assert.equal(overdue(items[0], '2026-10-23'), false);
  assert.match(money(1234, 'USD'), /12\.34/);
  assert.match(money(1234, 'JPY'), /1,234/);
});

const offering = (price = '$297 / 년') => ({ best_for: '설립과 운영', features: ['LLC 설립', '등록 대리인'], api_access: 'partner', api_note: '파트너 키 필요', external_steps: ['본인 서명'], pricing: { plans: [{ id: 'starter', name: 'Starter', price, detail: '기본 설립' }], extra: '주정부 수수료 별도', url: 'https://example.invalid/pricing', checked_at: '2026-10-23' } });
const doola = { ...connector, id: 'doola', name: 'doola', stage: 'formation', mode: 'mcp', credential_provider: undefined, secret_fields: [], environments: [], mcp: { url: 'https://mcp.doola.com', client: { kind: 'dynamic' }, owner_only_tools: [] }, offering: { ...offering(), api_access: 'mcp' } };
const northwest = { ...doola, id: 'northwest', name: 'Northwest Registered Agent', mcp: { url: 'https://mcp.northwestregisteredagent.com/', client: { kind: 'public', client_id: 'mcp-connector', loopback_only: true }, owner_only_tools: ['checkout_cart_tool'] }, offering: { ...offering('$39 + 주정부 수수료'), api_access: 'mcp' } };
const atlas = { ...connector, id: 'atlas', name: 'Stripe Atlas', stage: 'formation', mode: 'handoff', offering: offering('$500 / 1회') };

test('service comparison separates prices and API availability; choosing persists a plan without connecting or submitting', async t => {
  let current = detail({ company: { ...company, service_choices: {} } });
  const { container, calls } = await render(t, { entry: '/business/connectors', stubs: {
    listBusinessConnectors: async () => [doola, atlas, connector], getBusinessCompany: async () => structuredClone(current),
    chooseBusinessService: async (id, stage, choice) => { current.company.service_choices[stage] = { provider: choice.provider, plan: choice.plan }; current.company.revision++; return current.company; },
  } });
  click(field(container, 'doola 비교')); click(field(container, 'Stripe Atlas 비교'));
  click(button(container, ui("가격 · 기능 비교")));
  const dialog = document.querySelector('[role="dialog"]'); assert.ok(dialog);
  assert.match(dialog.textContent, /\$297 \/ 년/); assert.match(dialog.textContent, /\$500 \/ 1회/);
  assert.match(dialog.textContent, /주정부 수수료 별도/); assert.match(dialog.textContent, uiPattern("AWB 진행 방식"));
  click(button(dialog, ui("비교를 마치고 선택하기")));
  const card = field(container, 'doola 서비스'); click(button(card, ui("이 서비스 선택")));
  await flush(); await flush();
  assert.deepEqual(calls.find(([name]) => name === 'chooseBusinessService').slice(1), ['company-1', 'formation', { provider: 'doola', plan: 'starter', revision: 0 }]);
  assert.equal(calls.some(([name]) => ['connectBusiness', 'authorizeBusinessMcp', 'completeBusinessMcp'].includes(name)), false);
  assert.match(field(container, 'doola 서비스').textContent, uiPattern("우리 회사 선택"));
  click(field(container, 'Stripe 비교')); assert.match(container.textContent, uiPattern("같은 업무 영역의 서비스를 비교하세요. 비교 목록을 비우면 다른 영역을 선택할 수 있습니다."));
});

test('MCP sign-in: paste-back completes only with the loopback address; payment tools are marked owner-only', async t => {
  const loopback = 'http://localhost:47913/awb/oauth/callback';
  let rows = [{ provider: 'doola', status: 'disconnected', connected_at: null, tools_synced_at: null, last_error: '', pending_mode: null, tools: [] },
    { provider: 'northwest', status: 'disconnected', connected_at: null, tools_synced_at: null, last_error: '', pending_mode: null, tools: [] }];
  const { container, calls } = await render(t, { entry: '/business/connectors?company=company-1&mcp=northwest', stubs: {
    listBusinessConnectors: async () => [doola, northwest], listBusinessMcp: async () => structuredClone(rows),
    authorizeBusinessMcp: async () => ({ url: 'https://id.northwestregisteredagent.com/auth?client_id=mcp-connector', mode: 'paste', redirect_uri: loopback }),
    completeBusinessMcp: async () => { rows[1] = { ...rows[1], status: 'connected', connected_at: '2026-10-29T00:00:00Z', tools: [
      { name: 'v2_client__get_companies_tool', title: '', description: 'Companies', read_only: true, owner_only: false },
      { name: 'v2_client__add_formation_to_cart_tool', title: '', description: 'Cart', read_only: false, owner_only: false },
      { name: 'v2_client__checkout_cart_tool', title: '', description: 'Checkout', read_only: false, owner_only: true }] }; return { company_id: 'company-1', provider: 'northwest' }; },
    refreshBusinessMcpTools: async () => ({ count: 3 }),
  } });
  const opened = []; window.open = (...args) => { opened.push(args); return null; };
  await flush();
  const dialog = document.querySelector('[role="dialog"]'); assert.ok(dialog, 'the ?mcp= link opens the provider panel');
  click(button(dialog, ui('{0} 로그인', { 0: 'Northwest Registered Agent' }))); await flush();
  assert.equal(opened[0][0], 'https://id.northwestregisteredagent.com/auth?client_id=mcp-connector');
  const input = field(dialog, '로그인 후 주소');
  typeInto(input, 'https://evil.example/?code=x&state=y');
  assert.equal(button(dialog, ui('연결 완료')).disabled, true, 'only the loopback address can be submitted');
  typeInto(input, `${loopback}?state=s&code=c`);
  click(button(dialog, ui('연결 완료'))); await flush(); await flush();
  assert.deepEqual(calls.find(([name]) => name === 'completeBusinessMcp').slice(1), ['company-1', 'northwest', `${loopback}?state=s&code=c`]);
  assert.match(dialog.textContent, uiPattern('소유자 직접 · 결제'));
  assert.match(dialog.textContent, /v2_client__checkout_cart_tool/);
  assert.match(field(container, 'Northwest Registered Agent 서비스').textContent, uiPattern('계정 연결 관리'));
});

const trademark = { ...emptyTrademark(company.name), id: 'mark-1', company_id: company.id, account_id: company.account_id, revision: 0, mark: 'Orbit', domicile_country: 'KR', classes: [9, 42], attorney_email: 'lawyer@example.invalid', attorney_name: 'Counsel', created_at: '2026-10-23T00:00:00Z' };
const trademarkPayload = { from: 'legal@example.invalid', to: trademark.attorney_email, reply_to: 'owner@example.invalid', subject: 'Trademark inquiry', text: 'Please send an engagement agreement for review.' };
const trademarkMail = { id: 'mail-1', company_id: company.id, trademark_id: trademark.id, provider: 'resend', credential_id: 'resend-1', payload_digest: 'a'.repeat(64), revision: 0, status: 'draft', to: trademark.attorney_email, subject: trademarkPayload.subject, created_at: '2026-10-23T00:00:00Z', first_attempted_at: null, last_error: '' };

test('a trademark connector saves server credentials and polling settings without sending or starting OAuth', async t => {
  const state = { connectors: TRADEMARK_CONNECTORS.map(c => c.descriptor), connections: [], records: [], actions: [] };
  const { container, calls } = await render(t, { entry: '/business/operations?stage=trademark', permissions: ['business.manage', 'admin.credentials'], stubs: {
    listBusinessTrademarks: async () => ({ cases: [trademark], mail: [] }), listTrademarkIntegrations: async () => structuredClone(state),
    createCredential: async () => ({ id: 'tsdr-key', name: 'TSDR key' }),
    configureTrademarkIntegration: async (_company, _mark, input) => { state.connections.push({ ...input, id: 'tsdr-connection', status: 'configured', ready: true, revision: 0 }); },
  } });
  click(button(field(container, 'USPTO · TSDR 커넥터'), ui("연결 설정"))); await flush();
  const dialog = document.querySelector('[role="dialog"]');
  const key = field(dialog, ui("연동 credential")); run(() => { key.value = '__new__'; key.dispatchEvent(new window.Event('change', { bubbles: true })); });
  const secret = field(dialog, '연동 api_key'); assert.equal(secret.type, 'password'); typeInto(secret, 'test-tsdr-secret');
  const interval = field(dialog, ui("자동 수집 간격")); run(() => { interval.value = '60'; interval.dispatchEvent(new window.Event('change', { bubbles: true })); });
  assert.equal(calls.some(([name]) => name === 'createCredential'), false);
  click(button(dialog, ui("연결 설정 저장"))); await flush(); await flush();
  const credentials = calls.find(([name]) => name === 'createCredential')[1];
  assert.equal(credentials.agent_env, false); assert.equal(credentials.account_id, company.account_id); assert.equal(credentials.provider, 'uspto_tsdr');
  assert.deepEqual(calls.find(([name]) => name === 'configureTrademarkIntegration').slice(1), [company.id, trademark.id, { provider: 'uspto_tsdr', credential_id: 'tsdr-key', config: {}, auto_sync: true, interval_minutes: 60, revision: undefined }]);
  assert.equal(calls.some(([name]) => /sendTrademark|authorizeTrademark/.test(name)), false);
  assert.doesNotMatch(container.textContent, /test-tsdr-secret/); assert.match(container.textContent, uiPattern('{0}분마다 자동 수집', { 0: 60 }));
});

test('a lost contract response reloads its durable state and only allows read reconciliation', async t => {
  const connection = { id: 'doc-1', provider: 'docusign', ready: true, status: 'connected', auto_sync: true, interval_minutes: 15, config: {}, identity: { name: 'Contract owner' } };
  let action = { id: 'contract-1', integration_id: connection.id, kind: 'contract', status: 'draft', payload_digest: 'b'.repeat(64), revision: 0, title: 'Orbit agreement', review: { subject: 'Orbit agreement', template_name: 'Approved terms', roles: [{ role: 'Client', name: 'Owner', email: 'owner@example.invalid' }], documents: ['Agreement.pdf'] } };
  const { container, calls } = await render(t, { entry: '/business/operations?stage=trademark', stubs: {
    listBusinessTrademarks: async () => ({ cases: [trademark], mail: [] }),
    listTrademarkIntegrations: async () => ({ connectors: TRADEMARK_CONNECTORS.map(c => c.descriptor), connections: [connection], records: [], actions: [structuredClone(action)] }),
    reviewTrademarkAction: async () => structuredClone(action),
    sendTrademarkAction: async () => { action = { ...action, status: 'uncertain', revision: 2 }; throw new Error('HTTP response lost'); },
    reconcileTrademarkAction: async () => { action = { ...action, status: 'sent', revision: 3, external_id: 'confirmed-envelope', external_status: 'completed' }; return structuredClone(action); },
  } });
  click(button(field(container, 'DocuSign 커넥터'), ui("검토·발송 이어가기"))); await flush(); await flush();
  const dialog = document.querySelector('[role="dialog"]');
  assert.match(dialog.textContent, /Approved terms/); assert.match(dialog.textContent, /owner@example.invalid/); assert.match(dialog.textContent, /Agreement.pdf/);
  assert.equal(button(dialog, ui("검토한 요청 실제 발송")).disabled, true);
  click(dialog.querySelector('input[type="checkbox"]')); click(button(dialog, ui("검토한 요청 실제 발송"))); await flush(); await flush();
  assert.match(dialog.textContent, /HTTP response lost/);
  assert.equal([...dialog.querySelectorAll('button')].some(el => el.textContent.includes(ui("검토한 요청 실제 발송"))), false);
  assert.equal(button(dialog, ui("기존 발송 원문 대조")).disabled, true);
  click(dialog.querySelector('input[type="checkbox"]')); click(button(dialog, ui("기존 발송 원문 대조"))); await flush(); await flush();
  assert.equal(calls.filter(([name]) => name === 'sendTrademarkAction').length, 1);
  assert.equal(calls.filter(([name]) => name === 'reconcileTrademarkAction').length, 1);
  assert.equal(button(dialog, ui("완료된 서명본 다운로드")).disabled, false);
});

test('existing companies can add a trademark checklist and configure each implemented integration', async t => {
  let current = detail();
  const { container, calls } = await render(t, { entry: '/business/operations?stage=trademark', stubs: {
    getBusinessCompany: async () => structuredClone(current), listBusinessTrademarks: async () => ({ cases: [trademark], mail: [] }),
    initializeTrademarkTasks: async () => { current.tasks.push(task({ id: 'tm-task', stage: 'trademark', title: '상표 자료 정리' })); current.company.revision++; return { created: 8 }; },
  } });
  assert.match(container.textContent, uiPattern("미국 변호사 대리 필요")); assert.match(container.textContent, /\$700\.00/);
  for (const { descriptor } of TRADEMARK_CONNECTORS) assert.ok(field(container, `${descriptor.name} 커넥터`));
  assert.match(container.textContent, new RegExp('0' + ui('개 사용 가능')));
  assert.match(container.textContent, uiPattern("메일·계약·로펌·공식 상태를 기능별 커넥터로 연결합니다. 자동 수집은 서버에서 계속되며 외부 발송은 원문을 검토한 뒤 실행합니다. 읽어 온 기한·회신은 담당자 확인 자료입니다."));
  click(button(container, ui("상표 출원 절차 추가"))); await flush(); await flush();
  assert.deepEqual(calls.find(([name]) => name === 'initializeTrademarkTasks').slice(1), [company.id, 0]);
  assert.equal([...container.querySelectorAll('button')].some(el => el.textContent.includes(ui("상표 출원 절차 추가"))), false);
  assert.match(container.textContent, /상표 자료 정리/);
});

test('a US territory domicile is not shown as requiring counsel under the foreign domicile rule', async t => {
  const { container } = await render(t, { entry: '/business/operations?stage=trademark', stubs: {
    listBusinessTrademarks: async () => ({ cases: [{ ...trademark, domicile_country: 'PR' }], mail: [] }),
  } });
  const facts = container.querySelector('.business-trademark-facts');
  assert.match(facts.textContent, /PR/);
  assert.doesNotMatch(facts.textContent, uiPattern("미국 변호사 대리 필요"));
  assert.match(facts.textContent, uiPattern("설립 주소와 별도로 확인"));
});

test('trademark form keeps actual domicile separate from incorporation and persists attorney, contract and deadlines', async t => {
  let saved;
  const { container } = await render(t, { entry: '/business/operations?stage=trademark', stubs: {
    listBusinessTrademarks: async () => ({ cases: saved ? [{ ...trademark, ...saved }] : [], mail: [] }),
    saveBusinessTrademark: async (_companyId, _id, input) => { saved = input; return { ...trademark, ...input }; },
  } });
  click(button(container, ui("상표 추가")));
  const dialog = container.querySelector('[role="dialog"]'); assert.ok(dialog);
  assert.equal(field(dialog, ui("실제 본점 국가 코드")).value, '', 'incorporating in the US does not infer US domicile');
  typeInto(field(dialog, ui("상표명 · 로고 식별명")), 'New Brand'); typeInto(field(dialog, ui("실제 본점 국가 코드")), 'KR'); typeInto(field(dialog, ui("검토할 상품류")), '9, 42');
  click(button(dialog, '2. 변호사 · 계약'));
  typeInto(field(dialog, ui("변호사 이메일")), 'lawyer@example.invalid'); typeInto(field(dialog, ui("계약 · 서명 서비스 링크")), 'https://sign.example.invalid/agreement');
  click(button(dialog, '3. 진행 · 회신')); typeInto(field(dialog, ui("기한 출처 · 확인 내용")), 'Counsel confirmation'); typeInto(field(dialog, ui("변호사 회신 · 진행 메모")), 'Awaiting agreement');
  click(button(dialog, ui("상표 기록 저장"))); await flush(); await flush();
  assert.equal(saved.domicile_country, 'KR'); assert.deepEqual(saved.classes, [9, 42]); assert.equal(saved.attorney_email, 'lawyer@example.invalid');
  assert.equal(saved.phase, 'preparing'); assert.equal(saved.notes, 'Awaiting agreement');
  assert.ok(container.querySelector('a[href="https://sign.example.invalid/agreement"]'));
});

test('trademark mail needs explicit review consent and never automatically retries an ambiguous send', async t => {
  let resolveSend;
  const { container, calls } = await render(t, { entry: '/business/operations?stage=trademark', stubs: {
    listBusinessTrademarks: async () => ({ cases: [trademark], mail: [trademarkMail] }),
    reviewTrademarkMail: async () => ({ mail: trademarkMail, payload: trademarkPayload }),
    sendTrademarkMail: () => new Promise(resolve => { resolveSend = resolve; }),
  } });
  click(button(container, ui("검토·발송 기록 이어가기"))); await flush();
  const dialog = container.querySelector('[role="dialog"]'); assert.ok(dialog);
  assert.match(dialog.textContent, /lawyer@example.invalid/); assert.equal(button(dialog, ui("확인한 메일 실제 발송")).disabled, true);
  const checkbox = dialog.querySelector('input[type="checkbox"]'); assert.ok(checkbox); click(checkbox);
  click(button(dialog, ui("확인한 메일 실제 발송"))); assert.equal(button(dialog, ui("닫기")).disabled, true);
  await act(async () => resolveSend({ ...trademarkMail, status: 'uncertain', revision: 2, first_attempted_at: new Date().toISOString(), last_error: '접수 결과 확인 필요' })); await flush();
  assert.equal(button(dialog, ui("같은 요청으로 접수 재확인")).disabled, true); assert.equal(checkbox.checked, false);
  assert.equal(calls.filter(([name]) => name === 'sendTrademarkMail').length, 1);
  assert.match(dialog.textContent, uiPattern("발송 원문 대조"));
});

test('failed server review retrieval blocks mail sending after a draft was persisted', async t => {
  const { container, calls } = await render(t, { entry: '/business/operations?stage=trademark', stubs: {
    listBusinessTrademarks: async () => ({ cases: [trademark], mail: [] }),
    listBusinessCredentials: async () => [{ id: 'resend-1', provider: 'resend', name: 'Legal mail' }],
    draftTrademarkMail: async () => trademarkPayload,
    prepareTrademarkMail: async () => trademarkMail,
    reviewTrademarkMail: async () => { throw new Error('Review unavailable'); },
  } });
  click(button(container, ui("변호사 메일 작성"))); await flush();
  const dialog = container.querySelector('[role="dialog"]'); assert.ok(dialog);
  const key = field(dialog, ui("Resend 연결 키")); run(() => { key.value = 'resend-1'; key.dispatchEvent(new window.Event('change', { bubbles: true })); });
  click(button(dialog, ui("발송 전 검토"))); await flush(); await flush();
  assert.equal(calls.filter(([name]) => name === 'prepareTrademarkMail').length, 1);
  assert.match(dialog.textContent, uiPattern("저장된 발송 원문을 다시 확인해야 합니다. 창을 닫고 기존 검토 기록을 다시 열어 주세요. 발송은 차단되어 있습니다."));
  const checkbox = dialog.querySelector('input[type="checkbox"]'); assert.ok(checkbox); click(checkbox);
  assert.equal(button(dialog, ui("확인한 메일 실제 발송")).disabled, true);
  assert.equal(calls.some(([name]) => name === 'sendTrademarkMail'), false);
});

test('cashbook decimal entry and CSV preserve cents and neutralize formula fields', () => {
  assert.equal(parseCashAmount('0.29'), 29);
  assert.equal(parseCashAmount('-100.05', true), -10005);
  for (const value of ['1.001', '1e3', 'NaN', '-1', '0', '20000000.01']) assert.throws(() => parseCashAmount(value));
  const csv = cashbookCsv({ entries: [{ id: 'row', date: '2020-01-01', kind: 'capital_in', amount_minor: 29, currency: 'USD', description: '=HYPERLINK("bad")', evidence: '+command', reconciled: true, voided: true, void_reason: 'duplicate' }] });
  assert.ok(csv.includes('"29"')); assert.ok(csv.includes("'=HYPERLINK")); assert.ok(csv.includes("'+command")); assert.ok(csv.includes('"true","true"'));
});

test('DIY formation checks every condition, explains overseas routes and saves confirmed facts', async t => {
  let current = detail();
  const manual = SELF_SERVICE_CONNECTORS[0].descriptor;
  const { container, calls } = await render(t, { entry: '/business/connectors?company=company-1', stubs: {
    listBusinessConnectors: async () => [manual], getBusinessCompany: async () => structuredClone(current),
    assessBusinessSelfService: async (_id, provider, plan, answers) => ({ ...assessSelfService(current.company, provider, plan, answers ?? current.company.self_service?.[provider]?.answers ?? {}), company_revision: current.company.revision, stale: false }),
    chooseBusinessService: async (_id, stage, input) => { current.company.service_choices = { [stage]: { provider: input.provider, plan: input.plan } }; current.company.self_service = { [input.provider]: { answers: input.self_service_answers } }; current.company.revision++; return current.company; },
  } });
  const select = field(container, '직접 LLC 설립 가격 플랜'); run(() => { select.value = 'DE'; select.dispatchEvent(new window.Event('change', { bubbles: true })); });
  click(button(container, ui("조건 확인 · 직접 선택"))); await flush(); await flush();
  const dialog = container.querySelector('[role="dialog"]'); assert.ok(dialog);
  assert.equal(button(dialog, ui("조건을 확인하고 직접 처리 선택")).disabled, true);
  assert.match(dialog.textContent, uiPattern("해외에서 운영해도 직접 처리할 수 있나요?"));
  const answer = async (key, yes) => {
    const inputs = dialog.querySelectorAll(`input[name="${key}"]`); assert.ok(inputs.length); click(inputs[yes ? 0 : 1]); await flush(); await flush();
  };
  await answer('operator_abroad', true);
  assert.ok(dialog.querySelector('input[name="residence_reviewed"]'));
  for (const key of ['standard_llc', 'name_checked', 'registered_agent', 'authorized_filer', 'compliance_plan', 'residence_reviewed']) await answer(key, true);
  for (const key of ['principal_us', 'responsible_tax_id']) await answer(key, false);
  await answer('foreign_owned', true);
  assert.match(dialog.textContent, /IRS 전화·팩스·우편/);
  assert.match(dialog.textContent, /5472/);
  assert.equal(button(dialog, ui("조건을 확인하고 직접 처리 선택")).disabled, false);
  click(button(dialog, ui("조건을 확인하고 직접 처리 선택"))); await flush(); await flush(); await flush();
  const saved = calls.find(([name]) => name === 'chooseBusinessService');
  assert.equal(saved[3].self_service_answers.operator_abroad, true); assert.equal(saved[3].self_service_answers.responsible_tax_id, false);
  assert.match(container.textContent, uiPattern("직접 처리 진행 안내"));
  assert.equal(Boolean(container.querySelector('[role="dialog"]')), false, '직접 처리 선택 후 조건 확인 대화상자가 닫힌다');
});

test('a failed work journal save preserves the draft and reuses the same request ID on retry', async t => {
  let attempts = 0;
  const sent = [];
  const state = { task: task(), company_revision: 0, entries: [], next_before: null, result: null, decision: null, open_requests: [] };
  const { container, calls } = await render(t, { entry: '/business/operations?task=task-1', stubs: {
    getBusinessTask: async () => structuredClone(state),
    addBusinessTaskEntry: async (_company, _task, input) => {
      sent.push(input); attempts++;
      if (attempts === 1) throw new Error('Connection interrupted; retry the saved request');
      const record = { ...input, id: input.request_id, task_id: 'task-1', revision: 1, created_at: '2026-10-27T00:00:00Z', author: 'Owner', author_type: 'user', changes: null };
      state.entries = [record]; state.open_requests = [record]; state.company_revision = 1;
      return record;
    },
  } });
  click(container.querySelector('.business-task-compose input[type=checkbox]'));
  typeInto(field(container, '업무 기록 내용'), 'Revise the costs in the formation plan');
  click(button(container, '기록 남기기')); await flush(); await flush();
  assert.equal(field(container, '업무 기록 내용').value, 'Revise the costs in the formation plan');
  assert.match(container.textContent, /Connection interrupted/);
  click(button(container, '기록 남기기')); await flush(); await flush();
  assert.equal(sent.length, 2);
  assert.equal(sent[0].request_id, sent[1].request_id);
  assert.equal(field(container, '업무 기록 내용').value, '');
  assert.match(container.textContent, /Revise the costs/);
  assert.equal(calls.some(([name]) => name === 'createBusinessTaskTicket' || name === 'addComment'), false);
});

test('a task server failure explains the failed read and retry recovers without exposing SQL as setup guidance', async t => {
  let failed = true;
  const { container } = await render(t, { entry: '/business/operations?task=task-1', stubs: {
    getBusinessTask: async () => {
      if (failed) throw Object.assign(new Error('operator does not exist: character varying = uuid'), { status: 500 });
      return { task: task(), company_revision: 0, entries: [], next_before: null, result: null, decision: null, open_requests: [] };
    },
  } });
  assert.match(container.textContent, uiPattern('업무 기록을 불러오지 못했습니다. 서버 오류입니다. 잠시 후 다시 시도해 주세요.'));
  assert.doesNotMatch(container.textContent, /operator does not exist|character varying/);
  failed = false;
  click(container.querySelector('[role="alert"] button')); await flush(); await flush();
  assert.equal(Boolean(container.querySelector('[role="alert"]')), false, 'retry clears the failed-read alert');
  assert.equal(button(container, '에이전트에게 보내기').disabled, true, 'the recovered composer waits for content');
  typeInto(field(container, '업무 기록 내용'), 'Continue the formation work');
  assert.equal(button(container, '에이전트에게 보내기').disabled, false);
});


test('the default composer dispatches revisions with the company runtime and preserves a retry ID', async t => {
  const runtime = { manager_agent_id: 'host-1', cli: 'codex', working_dir: '/work/company', label: 'Formation assistant', model: null, runtime_config: { strategy: 'single' } };
  const row = { id: 'run-1', task_id: 'task-1', status: 'needs_input', agent_runtime: runtime, question: 'Confirm the business purpose.', summary: 'Prepared the draft.', created_at: '2026-10-27T00:00:00Z' };
  const state = { task: task(), runs: [row], company_revision: 0, entries: [], next_before: null, result: null, decision: null, open_requests: [] };
  let attempts = 0;
  const sent = [];
  const { container, calls } = await render(t, { entry: '/business/operations?task=task-1', stubs: {
    getBusinessCompany: async () => detail({ company: { ...company, agent_runtime: runtime } }),
    getBusinessTask: async () => structuredClone(state),
    startBusinessWork: async (_company, _task, input) => {
      sent.push(input);
      if (++attempts === 1) throw new Error('Connection interrupted');
      state.runs = [{ ...row, id: input.request_id, status: 'queued', question: '' }];
      return state.runs[0];
    },
  } });
  assert.match(container.textContent, /Confirm the business purpose/);
  click(button(container, '답변하고 이어서 진행'));
  typeInto(field(container, '업무 기록 내용'), 'The purpose is software development. Please update the draft.');
  click(button(container, '에이전트에게 보내기')); await flush(); await flush();
  assert.equal(field(container, '업무 기록 내용').value, sent[0].content);
  click(button(container, '에이전트에게 보내기')); await flush(); await flush();
  assert.equal(sent.length, 2); assert.equal(sent[0].request_id, sent[1].request_id);
  assert.equal(field(container, '업무 기록 내용').value, '');
  assert.match(container.textContent, uiPattern('실행 대기'));
  assert.equal(calls.some(([name]) => ['addBusinessTaskEntry', 'createBusinessTaskTicket', 'addComment'].includes(name)), false);
});

test('work sections fold and unfold; the agent conversation starts folded and folds persist across reopen', async t => {
  const { parseBusinessFold, withBusinessFold, DEFAULT_FOLDED, BUSINESS_FOLD_STORAGE_KEY } = await import('../src/components/business/businessFold.logic.ts');
  // 순수 로직: 깨진 저장본은 빈 스냅샷, 기본값으로 되돌리면 키가 사라진다.
  assert.deepEqual(parseBusinessFold('nope'), {});
  assert.deepEqual(parseBusinessFold(JSON.stringify({ history: true, bogus: true, result: 'yes' })), { history: true });
  assert.deepEqual(withBusinessFold({ history: true }, 'history', DEFAULT_FOLDED.history), {});
  assert.equal(DEFAULT_FOLDED.conversation, true, 'the longest section starts folded');

  const messages = [{ id: 'm1', content: 'Tool progress line', type: 'progress', created_at: '2026-11-10T01:00:00.000Z' }, { id: 'm2', content: 'Agent final answer text', type: 'reply', created_at: '2026-11-10T01:05:00.000Z' }];
  const journal = () => ({ task: task(), company_revision: 0, entries: [], next_before: null, result: null, decision: null, open_requests: [], execution_messages: messages });
  const { container } = await render(t, { entry: '/business/operations', stubs: { getBusinessTask: async () => journal(), getTicketComments: async () => [] } });
  click(button(container, '설립 계획 정하기')); await flush(); await flush();
  // 속성 선택자는 "&" 가 든 번역(Progress & change history)에서 jsdom 이 못 찾는다 — 직접 비교한다.
  const panel = label => [...container.querySelectorAll('.business-fold')].find(e => e.getAttribute('aria-label') === ui(label)) || null;
  const toggle = label => panel(label).querySelector('.business-fold-toggle');

  // 에이전트 작업 대화: 접힌 채 시작 — 메시지는 없고 수만 보인다.
  assert.ok(panel('에이전트 작업 대화'), 'conversation panel rendered');
  assert.equal(toggle('에이전트 작업 대화').getAttribute('aria-expanded'), 'false');
  assert.doesNotMatch(container.textContent, /Agent final answer text/);
  assert.match(panel('에이전트 작업 대화').textContent, /2/);
  click(toggle('에이전트 작업 대화')); await flush();
  assert.equal(toggle('에이전트 작업 대화').getAttribute('aria-expanded'), 'true');
  assert.match(container.textContent, /Agent final answer text/);
  assert.deepEqual(JSON.parse(localStorage.getItem(BUSINESS_FOLD_STORAGE_KEY)), { conversation: false }, 'unfolding the default-folded section is what gets stored');

  // 진행 과정: 펼친 채 시작, 접으면 필터와 본문이 사라지고 저장된다.
  assert.ok(panel('진행 과정과 변경 내역').querySelector('select'), 'filter visible while open');
  click(toggle('진행 과정과 변경 내역')); await flush();
  assert.equal(Boolean(panel('진행 과정과 변경 내역').querySelector('select')), false, '접으면 필터가 숨겨진다');
  assert.equal(Boolean(panel('진행 과정과 변경 내역').querySelector('.business-fold-body')), false);
  assert.deepEqual(JSON.parse(localStorage.getItem(BUSINESS_FOLD_STORAGE_KEY)), { conversation: false, history: true });

  // 다른 업무를 열어도(다시 마운트) 같은 접힘이 복원된다.
  click(button(container, '업무 목록으로')); await flush(); await flush();
  click(button(container, '설립 계획 정하기')); await flush(); await flush();
  assert.equal(toggle('에이전트 작업 대화').getAttribute('aria-expanded'), 'true');
  assert.equal(toggle('진행 과정과 변경 내역').getAttribute('aria-expanded'), 'false');
  // 작성란도 접힌다 — 접혀도 페이지 헤더의 주요 작업 버튼은 그대로라 에이전트에게 맡기는 경로가 막히지 않는다.
  click(toggle('에이전트에게 요청')); await flush();
  assert.equal(Boolean(panel('에이전트에게 요청').querySelector('textarea')), false);
  assert.ok(button(container, '에이전트에게 맡기기'));
});

test('a work item that runs in an Agent Session shows that session beside the curated results — only with session permission', async t => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/components/business/BusinessTaskWorkspace.tsx', import.meta.url), 'utf8');
  // 세션 화면은 Sessions 페이지의 것을 그대로 쓴다(표면마다 따로 만들지 않는다) — 권한과 저널의 session 으로만 켜진다.
  const embed = await readFile(new URL('../src/components/business/BusinessTaskSession.tsx', import.meta.url), 'utf8');
  assert.match(embed, /import \{ SessionView \} from '\.\.\/sessions\/SessionsPage'/);
  assert.match(embed, /className="business-task-session"[\s\S]{0,200}<SessionView key=\{`\$\{session\.manager_id\}\/\$\{session\.cli\}\/\$\{session\.session_id\}`\} accountId=\{accountId\}/);
  assert.match(source, /const session = canUseSessions \? journal\?\.session \|\| null : null;/);
  assert.match(source, /\{session && <BusinessTaskSession accountId=\{company\.account_id\} session=\{session\} \/>\}/);

  // 세션 권한이 없는 사용자: 세션을 띄우지 않고(호스트 조회도 없다) 정리된 기록만 본다.
  const session = { manager_id: 'host-1', cli: 'claude', session_id: '11111111-2222-4333-8444-555555555555' };
  const { container, calls } = await render(t, { entry: '/business/operations', stubs: {
    getBusinessTask: async () => ({ task: task(), company_revision: 0, entries: [], next_before: null, result: null, decision: null, open_requests: [], session }),
    getTicketComments: async () => [],
  } });
  click(button(container, '설립 계획 정하기')); await flush(); await flush();
  assert.ok(container.querySelector('.business-task-workspace'));
  assert.equal(Boolean(container.querySelector('.business-task-session')), false);
  assert.equal(Boolean(container.querySelector('.business-task-split')), false);
  assert.ok(container.querySelector('.business-task-flow > .business-panel'), 'panels keep their spacing wrapper');
  assert.equal(calls.some(([name]) => /AgentSession/i.test(name)), false);
});

test('entering a previously delegated work item without a session asks the server to open one, once', async t => {
  const run = { id: 'run-1', task_id: 'task-1', status: 'needs_input', agent_runtime: { manager_agent_id: 'host-1', cli: 'claude', label: '', working_dir: '/w' }, question: 'q', summary: '', last_error: '', created_at: '2026-11-10T00:00:00.000Z', started_at: null };
  const { container, calls } = await render(t, { entry: '/business/operations', permissions: ['business.manage', 'agent_sessions.use'], stubs: {
    getBusinessTask: async () => ({ task: task(), company_revision: 0, entries: [], next_before: null, result: null, decision: null, open_requests: [], runs: [run], session: null }),
    getTicketComments: async () => [],
    // 서버가 세션을 만들지 못한 경우(Host 가 세션을 못 여는 등) — 화면은 예전 배치 그대로 남는다.
    ensureBusinessTaskSession: async () => ({ session: null }),
  } });
  click(button(container, '설립 계획 정하기')); await flush(); await flush(); await flush();
  const ensures = calls.filter(([name]) => name === 'ensureBusinessTaskSession');
  assert.deepEqual(ensures.map(call => call.slice(1)), [['company-1', 'task-1']]);
  assert.equal(Boolean(container.querySelector('.business-task-session')), false);
  assert.ok(container.querySelector('.business-task-workspace'));
});

test('adding a company offers founding or registering an operating company; registering sends only the name and opens operations', async t => {
  const operating = { ...company, id: 'company-op', name: 'Running Co', origin: 'operating', entity_type: '', country: '', jurisdiction: '', description: '' };
  let created = null;
  const opTasks = [task({ id: 'op-1', company_id: 'company-op', title: '상표 범위 정리', stage: 'trademark' }), task({ id: 'op-2', company_id: 'company-op', title: '사업자 계좌 신청', stage: 'banking', position: 1 })];
  const { container, calls } = await render(t, { entry: '/business?company=company-1', stubs: {
    listBusinessCompanies: async () => created ? [{ ...company }, { ...operating }] : [{ ...company }],
    createBusinessCompany: async input => { created = input; return { ...operating }; },
    getBusinessCompany: async id => id === 'company-op' ? detail({ company: { ...operating }, tasks: opTasks }) : detail(),
  } });
  click(button(container, '회사 추가'));
  const dialog = () => document.querySelector('[role="dialog"]');
  assert.ok(button(dialog(), '새 회사 설립'));
  click(button(dialog(), '이미 운영 중인 회사 등록'));
  // Only the name is asked for; the founding profile fields and their LLC/US defaults are not shown.
  assert.equal(Boolean(dialog().querySelector(`[aria-label="${ui('회사 형태')}"]`)), false, 'no entity type field');
  assert.equal(Boolean(dialog().querySelector(`[aria-label="${ui('설립 국가')}"]`)), false, 'no country field');
  assert.equal(button(dialog(), '등록하고 운영 열기').disabled, true);
  typeInto(field(dialog(), '회사 이름'), 'Running Co');
  click(button(dialog(), '등록하고 운영 열기'));
  await flush(); await flush(); await flush();
  assert.deepEqual(created, { origin: 'operating', name: 'Running Co' });
  assert.equal(Boolean(document.querySelector('[role="dialog"]')), false, 'the form closed');
  // Operations open on all tasks. The formation tab is hidden. Unfilled details read "not entered".
  assert.match(container.textContent, uiPattern('모든 업무'));
  assert.ok(calls.some(([name, id]) => name === 'getBusinessCompany' && id === 'company-op'));
  assert.equal(container.querySelector('.business-stage-tabs [aria-pressed="true"]').textContent.includes(ui('전체')), true);
  const profile = container.querySelector('.business-profile-panel');
  assert.ok(profile, 'company details panel is shown');
  assert.equal(profile.querySelectorAll('dd.is-missing').length, 4);
  assert.match(profile.textContent, uiPattern('미입력'));
  assert.doesNotMatch(container.querySelector('.business-stage-tabs').textContent, uiPattern('회사 설립'));
  assert.equal(Boolean(container.querySelector('.business-guide-steps')), false, 'no formation procedure is offered');
});

test('the founding choice keeps the full formation form and stays on the founding workflow', async t => {
  let created = null;
  const { container } = await render(t, { entry: '/business?company=company-1', stubs: {
    createBusinessCompany: async input => { created = input; return { ...company, id: 'company-new', name: input.name }; },
  } });
  click(button(container, '회사 추가'));
  const dialog = () => document.querySelector('[role="dialog"]');
  click(button(dialog(), '새 회사 설립'));
  assert.equal(field(dialog(), '회사 형태').value, 'LLC');
  assert.equal(field(dialog(), '설립 국가').value, 'US');
  // The founding form has no "not entered" option; that only exists for operating companies.
  assert.equal([...field(dialog(), '회사 형태').options].some(o => o.value === ''), false);
  click(button(dialog(), '← 다른 방식 선택'));
  assert.ok(button(dialog(), '이미 운영 중인 회사 등록'));
  click(button(dialog(), '새 회사 설립'));
  typeInto(field(dialog(), '회사 이름'), 'Founding LLC');
  click(button(dialog(), '워크플로 만들기'));
  await flush(); await flush();
  assert.equal(created.name, 'Founding LLC');
  assert.equal(Object.hasOwn(created, 'origin'), false, 'the founding request is unchanged');
  assert.equal(created.entity_type, 'LLC');
  assert.equal(created.country, 'US');
});

test('an operating company overview offers operations instead of formation work', async t => {
  const operating = { ...company, origin: 'operating', entity_type: '', country: '', jurisdiction: '' };
  const { container } = await render(t, { entry: '/business?company=company-1', stubs: {
    listBusinessCompanies: async () => [{ ...operating }],
    getBusinessCompany: async () => detail({ company: { ...operating }, tasks: [task({ stage: 'banking', title: '사업자 계좌 신청' })] }),
  } });
  assert.match(container.textContent, uiPattern('운영 중인 회사'));
  assert.match(container.textContent, uiPattern('사업자 정보 미입력'));
  assert.ok(button(container, '운영 화면 열기'));
  assert.equal([...container.querySelectorAll('button')].some(b => b.textContent.includes(ui('회사 설립 맡기기'))), false);
  const formationCard = container.querySelector('.business-stage-card.not-applicable');
  assert.equal(Boolean(formationCard), false);
  assert.equal(container.querySelectorAll('.business-stage-card').length, 6);
});

test('the add-company form opened before the company list loads stays open with what was typed', async t => {
  let release;
  const listed = new Promise(resolve => { release = resolve; });
  const { container } = await render(t, { stubs: { listBusinessCompanies: async () => { await listed; return [{ ...company }]; } } });
  click(button(container, '회사 추가'));
  click(button(document.querySelector('[role="dialog"]'), '이미 운영 중인 회사 등록'));
  typeInto(field(document.querySelector('[role="dialog"]'), '회사 이름'), 'Typed Before Load');
  release(); await flush(); await flush(); await flush();
  const dialog = document.querySelector('[role="dialog"]');
  assert.ok(dialog, 'the form is still open after the list loaded');
  assert.equal(field(dialog, '회사 이름').value, 'Typed Before Load');
});

test('operations prioritize deadlines and in-progress work, and retire the finished formation section', () => {
  const rows = [
    task({ id: 'filed', status: 'done', due_on: '2024-01-01' }),
    task({ id: 'todo', stage: 'support' }),
    task({ id: 'active', stage: 'growth', status: 'in_progress' }),
    task({ id: 'due', stage: 'accounting', due_on: '2026-12-01' }),
  ];
  assert.deepEqual(rows.slice().sort(operationalOrder).map(r => r.id), ['due', 'active', 'todo', 'filed']);
  assert.equal(showFormation(company, rows), false);
  assert.equal(showFormation(company, [...rows, task()]), true);
  assert.equal(showFormation({ ...company, origin: 'operating' }, []), false);
});
