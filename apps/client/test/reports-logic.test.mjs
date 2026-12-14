// Reports (docs/reports.md) — the pure helpers behind the Assistant's Reports menu and screens.
//
// Pinned here: the sidebar group order and marking, who may change a topic, what the schedule form sends,
// the cadence text, which report opens, and how a refreshed first page keeps older rows.
//
// Run: node --import tsx --test test/reports-logic.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { setLocale } from '../src/i18n/core.ts';
import {
  buildReportNavGroup, canEditTopic, defaultScheduleForm, describeSchedule, isTopicOwner, mergeFirstPage, pickReport,
  reportErrorText, reportTitle, reportTopicPath, scheduleFormFrom, scheduleFormProblem, scheduleInput, timezoneOptions, topicStatusView, writingTimeLabel,
} from '../src/reports/logic.ts';

await setLocale('en', false);

const owner = { id: 'u1', name: 'Mina' };
const other = { id: 'u2', name: 'Joon' };
const navTopic = (id, name, access, extra = {}) => ({ id, name, access, owner: access === 'owner' ? owner : other, last_status: null, enabled: true, ...extra });

test('the Reports group lists own topics by name, then shared ones, and marks only the shared ones', () => {
  const group = buildReportNavGroup({
    pathname: '/assistant/reports/t-b',
    loading: false,
    topics: [navTopic('t-z', 'Zeta', 'view'), navTopic('t-b', 'beta', 'owner'), navTopic('t-a', 'Alpha', 'owner'), navTopic('t-e', 'Eta', 'edit')],
  });
  assert.equal(group.path, '/assistant/reports');
  assert.equal(group.active, true);
  assert.deepEqual(group.children.map((c) => c.label), ['Alpha', 'beta', 'Eta', 'Zeta']);
  assert.deepEqual(group.children.map((c) => c.shared), [false, false, true, true]);
  assert.deepEqual(group.children.map((c) => c.active), [false, true, false, false]);
  assert.equal(group.children[2].title, 'Eta — Shared by Joon');
  assert.equal(group.children[0].title, 'Alpha');
  assert.equal(group.children[1].path, reportTopicPath('t-b'));
});

test('row activity: writing beats paused, paused beats a failed run, a healthy topic shows nothing', () => {
  const group = buildReportNavGroup({
    pathname: '/assistant',
    loading: false,
    topics: [
      navTopic('1', 'A', 'owner', { last_status: 'running', enabled: false }),
      navTopic('2', 'B', 'owner', { last_status: 'failed', enabled: false }),
      navTopic('3', 'C', 'owner', { last_status: 'failed' }),
      navTopic('4', 'D', 'owner', { last_status: 'succeeded' }),
    ],
  });
  assert.equal(group.active, false);
  assert.deepEqual(group.children.map((c) => c.activity?.label ?? null), ['Writing a report', 'Paused', 'Last run failed', null]);
  assert.equal(buildReportNavGroup({ pathname: '/', loading: false, topics: [] }).emptyLabel, 'No report topics yet');
});

test('only the owner and editors may change a topic; only the owner owns it', () => {
  assert.deepEqual(['owner', 'edit', 'view', null].map(canEditTopic), [true, true, false, false]);
  assert.deepEqual(['owner', 'edit', 'view', null].map(isTopicOwner), [true, false, false, false]);
});

test('the schedule form sends only the chosen kind, and catches what it can before the server', () => {
  const form = defaultScheduleForm();
  assert.deepEqual(scheduleInput(form), { kind: 'daily', time: '09:00', timezone: 'Asia/Seoul' });
  assert.deepEqual(scheduleInput({ ...form, kind: 'weekly', weekdays: [4, 1] }), { kind: 'weekly', time: '09:00', weekdays: [1, 4], timezone: 'Asia/Seoul' });
  assert.deepEqual(scheduleInput({ ...form, kind: 'monthly', monthDay: 15, time: '08:30' }), { kind: 'monthly', time: '08:30', month_day: 15, timezone: 'Asia/Seoul' });
  assert.deepEqual(scheduleInput({ ...form, kind: 'cron', cron: '  0  7 * *   1-5 ', timezone: ' ' }), { kind: 'cron', cron: '0 7 * * 1-5', timezone: 'Asia/Seoul' });

  assert.equal(scheduleFormProblem(form), null);
  assert.match(scheduleFormProblem({ ...form, time: '' }), /time/i);
  assert.match(scheduleFormProblem({ ...form, kind: 'weekly', weekdays: [] }), /at least one day/);
  assert.match(scheduleFormProblem({ ...form, kind: 'monthly', monthDay: 31 }), /between 1 and 28/);
  assert.match(scheduleFormProblem({ ...form, kind: 'cron', cron: '0 9 * *' }), /5 cron fields/);
  assert.equal(scheduleFormProblem({ ...form, kind: 'cron', cron: '0 9 * * 1-5' }), null);
});

test('a saved schedule opens in the form as it was saved', () => {
  const weekly = { kind: 'weekly', cron: '5 9 * * 1,4', timezone: 'Europe/Berlin', time: '09:05', weekdays: [1, 4], month_day: null };
  assert.deepEqual(scheduleInput(scheduleFormFrom(weekly)), { kind: 'weekly', time: '09:05', weekdays: [1, 4], timezone: 'Europe/Berlin' });
  const cron = { kind: 'cron', cron: '0 */6 * * *', timezone: 'UTC', time: null, weekdays: null, month_day: null };
  assert.deepEqual(scheduleInput(scheduleFormFrom(cron)), { kind: 'cron', cron: '0 */6 * * *', timezone: 'UTC' });
});

test('the cadence reads naturally and names the zone only when it is not the reader’s', () => {
  const daily = { kind: 'daily', cron: '0 9 * * *', timezone: 'Asia/Seoul', time: '09:00', weekdays: null, month_day: null };
  assert.equal(describeSchedule(daily, 'Asia/Seoul'), 'Every day at 09:00');
  assert.equal(describeSchedule(daily, 'Europe/Berlin'), 'Every day at 09:00 (Asia/Seoul)');
  assert.equal(describeSchedule({ ...daily, kind: 'weekly', weekdays: [1, 4] }, 'Asia/Seoul'), 'Every Mon, Thu at 09:00');
  assert.equal(describeSchedule({ ...daily, kind: 'monthly', month_day: 1, time: '08:30' }, 'Asia/Seoul'), 'Monthly on day 1 at 08:30');
  assert.equal(describeSchedule({ ...daily, kind: 'cron', cron: '0 9 * * 1-5', time: null }, 'Asia/Seoul'), 'Custom (cron 0 9 * * 1-5)');
});

test('the zone list always holds the current zone and the Seoul default', () => {
  const zones = timezoneOptions('Mars/Olympus_Mons');
  assert.ok(zones.includes('Mars/Olympus_Mons'), 'an unusual saved zone is never dropped from the select');
  assert.ok(zones.includes('Asia/Seoul'));
  assert.ok(zones.includes('UTC'));
});

test('which report opens: the requested one if listed, else the newest written one, else the newest', () => {
  const rows = [{ id: 'r3', status: 'running' }, { id: 'r2', status: 'failed' }, { id: 'r1', status: 'succeeded' }];
  assert.equal(pickReport(rows, 'r2'), 'r2');
  assert.equal(pickReport(rows, 'gone'), 'r1');
  assert.equal(pickReport(rows, null), 'r1');
  assert.equal(pickReport([{ id: 'r9', status: 'failed' }], null), 'r9');
  assert.equal(pickReport([], null), null);
});

test('titles and states a reader sees', () => {
  assert.equal(reportTitle({ title: '', status: 'cancelled' }), 'Report stopped');
  assert.equal(topicStatusView({ enabled: true, last_status: 'cancelled' }).label, 'Stopped');
  assert.equal(reportTitle({ title: 'Week 12', status: 'succeeded' }), 'Week 12');
  assert.equal(reportTitle({ title: '', status: 'running' }), 'Report being written…');
  assert.equal(reportTitle({ title: '', status: 'failed' }), 'Run failed');
  assert.deepEqual(topicStatusView({ enabled: false, last_status: 'running' }), { tone: 'run', label: 'Writing' });
  assert.deepEqual(topicStatusView({ enabled: false, last_status: 'succeeded' }), { tone: 'wait', label: 'Paused' });
  assert.deepEqual(topicStatusView({ enabled: true, last_status: 'succeeded' }), { tone: 'done', label: 'Written' });
  assert.deepEqual(topicStatusView({ enabled: true, last_status: null }), { tone: 'plan', label: 'No reports yet' });
});

test('a refreshed first page replaces the newest rows and keeps older rows the reader paged in', () => {
  const row = (id, at) => ({ id, created_at: `2026-12-${at}T00:00:00.000Z` });
  const loaded = [row('r5', 10), row('r4', 9), row('r3', 8), row('r2', 7), row('r1', 6)];
  const fresh = [{ ...row('r6', 11) }, { ...row('r5', 10), title: 'updated' }, row('r4', 9)];
  const merged = mergeFirstPage(loaded, fresh);
  assert.deepEqual(merged.map((r) => r.id), ['r6', 'r5', 'r4', 'r3', 'r2', 'r1']);
  assert.equal(merged[1].title, 'updated', 'the fresh copy wins');
  assert.deepEqual(mergeFirstPage(null, fresh).map((r) => r.id), ['r6', 'r5', 'r4']);
  assert.deepEqual(mergeFirstPage(loaded, []), [], 'an empty topic is empty');
});

test('refusals the server names by code are said in the reader’s language; others keep the server’s words', async () => {
  await setLocale('ko', false);
  try {
    assert.equal(reportErrorText({ code: 'host_offline', message: "the agent's Runtime Host is offline" }), '에이전트의 Runtime Host가 꺼져 있습니다. 연결된 뒤 다시 시도하세요.');
    assert.equal(reportErrorText({ code: 'already_running', message: 'x' }), '이 주제의 레포트를 이미 작성하고 있습니다.');
    assert.match(reportErrorText({ code: 'agent_without_mcp', message: 'x' }), /AWB MCP/);
    assert.match(reportErrorText({ code: 'run_budget_exceeded', message: 'x' }), /예산/);
    assert.equal(reportErrorText({ message: 'name is required' }), 'name is required');
    assert.equal(reportErrorText(null), '문제가 발생했습니다');
  } finally {
    await setLocale('en', false);
  }
});

test('writing limits distinguish an inherited timeout from explicit durations', () => {
  assert.deepEqual([null, 30, 60, 120, 240, 480, 75].map(writingTimeLabel),
    ['Server default', '30 minutes', '1 hour', '2 hours', '4 hours', '8 hours', '75 minutes']);
});
