// 자동 실행 화면의 문장과 계산(docs/auto-runs.md). 서버는 코드만 보내므로, 서버가 아는 코드마다 네 언어의 문장이 있어야 한다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setLocale } from '../src/i18n/core.ts';
import {
  agentStateLine, agentsOf, canWork, choseOnly, chosenLabel, clock, daysOf, enabledProjects, errorText, factsOf, hoursOf, kindLabel, leftAlone, manualLine, mergeRuns, missingFoldersLine, namesOf, onlyFor, optionsLabel, placeLine,
  problemText, projectState, projectTurnsLine, runDuration, runErrorText, runProblem, runState, skipLine, turnsLine,
} from '../src/auto-runs/autoRuns.logic.ts';

const NOW = Date.parse('2026-05-10T03:00:00.000Z');
const later = (hours) => new Date(NOW + hours * 3_600_000).toISOString();
const run = (over = {}) => ({
  id: 'r1', project_id: 'p1', project_name: 'Notes', agent_name: 'Night', kind: 'both', trigger: 'schedule', status: 'done', outcome: 'committed', summary: '', decisions: [], proposals: [],
  host_name: 'box', error_code: null, error: null, session_path: null, resume_at: null, stopping: false, created_at: later(-2), started_at: later(-2), finished_at: later(-1), ...over,
});
const working = (over = {}) => run({ status: 'running', outcome: null, finished_at: null, ...over });
const project = (over = {}) => ({
  project_id: 'p1', name: 'Notes', auto_improve: true, auto_qa: false, min_interval_hours: 72, own_interval_hours: null, agents: null, folder_hosts: ['h1'], last_commit: null, last_run: null, running: null, skip: null,
  checked_at: null, manual: null, ...over,
});

/** `auto-run-text.ts` 의 영어 표에 있는 코드들 — 서버가 보낼 수 있는 것의 목록이다. */
function serverCodes(table) {
  const source = readFileSync(new URL('../../server/src/modules/auto-runs/auto-run-text.ts', import.meta.url), 'utf8');
  const start = source.indexOf(`const ${table}:`);
  const body = source.slice(source.indexOf('\n  en: {', start), source.indexOf('\n};', start));
  return [...body.matchAll(/(?:\{|,|\n)\s*(\w+): (?:\(|['"])/g)].map((match) => match[1]);
}

const LOCALES = ['en', 'ko', 'ja', 'zh-CN'];

/** 네 언어 모두에 문장이 있고, 채우지 못한 자리나 코드가 그대로 나오지 않는다. */
async function eachLanguage(codes, write) {
  try {
    for (const code of codes) {
      const seen = [];
      for (const locale of LOCALES) {
        await setLocale(locale, false);
        const text = write(code);
        assert.ok(text && text !== code, `${locale} has no text for ${code}`);
        assert.doesNotMatch(text, /\{\d\}|undefined|null/, `${locale} ${code}: ${text}`);
        seen.push(text);
      }
      assert.equal(new Set(seen).size, LOCALES.length, `${code} is not translated: ${seen.join(' | ')}`);
    }
  } finally { await setLocale('en', false); }
}

test('every reason the server can give for skipping has a sentence in the four languages', async () => {
  const facts = { until: later(20), host: 'box', agent: 'Night', what: 'session', title: 'A title', branch: 'topic', count: 3, files: ['a.txt'], detail: 'missing' };
  const codes = serverCodes('SKIP');
  assert.ok(codes.length >= 21 && ['host_silent', 'low_disk', 'host_full', 'chosen_off', 'chosen_gone'].every((code) => codes.includes(code)), codes.join(' '));
  await eachLanguage(['no_folder'], (code) => skipLine({ code }, NOW).text);
  await eachLanguage(codes, (code) => skipLine({ code, ...facts }, NOW).text);
  await eachLanguage(['session', 'recent_session', ...serverCodes('IN_USE')], (what) => skipLine({ code: 'in_use', ...facts, what }, NOW).text);
  await eachLanguage(serverCodes('REPO_STATE'), (detail) => skipLine({ code: 'repo_state', ...facts, detail }, NOW).text);
  await eachLanguage(serverCodes('REST'), (what) => skipLine({ code: 'agent_resting', ...facts, what }, NOW).text);
});

test('every reason an agent or a template cannot be used has a sentence in the four languages', async () => {
  const codes = serverCodes('UNUSABLE');
  assert.deepEqual(codes.sort(), ['cli_not_on_host', 'cli_not_unattended', 'manager_too_old']);
  await eachLanguage(codes, problemText);
  await eachLanguage(codes, (what) => skipLine({ code: 'agent_unusable', agent: 'Night', host: 'box', what }, NOW).hint);
  await eachLanguage([...codes, 'no_project_folder'], (code) => errorText(Object.assign(new Error('server words'), { code })));
  assert.deepEqual([problemText(null), problemText('something_new')], ['', '']);
});

test('every way a run can go wrong has a text in the four languages', async () => {
  const codes = serverCodes('ERROR');
  assert.ok(codes.length >= 22 && codes.includes('server_restarted') && codes.includes('agent_changed'), codes.join(' '));
  await eachLanguage(codes, runErrorText);
});

test('a reason for skipping says what to do next: where to look, which files, how long', () => {
  assert.deepEqual(skipLine({ code: 'dirty', host: 'box', count: 2, files: ['a.txt', 'b.txt'] }, NOW), { tone: 'alert', text: 'Uncommitted changes on box: 2', hint: 'a.txt, b.txt' });
  assert.deepEqual(skipLine({ code: 'in_use', what: 'ticket', title: 'Fix login', path: '/tickets?ticket=t1' }, NOW), { tone: 'wait', text: 'Ticket in progress: Fix login', path: '/tickets?ticket=t1' });
  assert.equal(skipLine({ code: 'in_use', what: 'session', title: 'Draft', host: 'box' }, NOW).text, 'In use by a session: Draft · box');
  assert.equal(skipLine({ code: 'remote_unreadable', detail: 'Permission denied' }, NOW).hint, 'Permission denied');
  assert.deepEqual(skipLine({ code: 'host_full', host: 'box', count: 1 }, NOW), { tone: 'plan', text: 'Waiting for another run on box to finish' });
  assert.equal(skipLine({ code: 'run_waiting', host: 'box' }, NOW).text, 'Waiting for another run on box to finish');
  assert.deepEqual(skipLine({ code: 'agent_unusable', agent: 'Night', host: 'box', what: 'cli_not_on_host' }, NOW), { tone: 'alert', text: 'Night cannot do it', hint: 'This host cannot open sessions with that CLI right now.' });
  assert.match(skipLine({ code: 'run_waiting', until: later(30) }, NOW).text, /^Waiting · goes on at \w+ \d+, \d\d:\d\d$/);
  assert.equal(skipLine(null, NOW).text, 'Starts at the next check');
  assert.match(skipLine({ code: 'recent_commit', until: later(30) }, NOW).text, /^Waiting after the last commit · until \w+ \d+, \d\d:\d\d$/);
  assert.equal(skipLine({ code: 'something_new' }, NOW).text, 'something_new', 'a code from a newer server is shown rather than hidden');
});

test('today is shown as a time, other days with their date', () => {
  const noon = new Date(2026, 4, 10, 12, 0).getTime();
  assert.equal(clock(new Date(2026, 4, 10, 18, 5).toISOString(), noon), '18:05');
  assert.equal(clock(new Date(2026, 4, 11, 18, 5).toISOString(), noon), 'May 11, 18:05');
  assert.equal(clock(null, noon), '');
  assert.equal(clock('not a time', noon), '');
});

test('the interval is written in days and kept in hours', () => {
  assert.deepEqual(['3', '0.5', '0,5', ' 1 ', '365', '0.001'].map(hoursOf), [72, 12, 12, 24, 8760, 1]);
  assert.deepEqual(['', ' ', '0', '-1', '366', 'three', '1 day'].map(hoursOf), Array(7).fill(null));
  assert.deepEqual([72, 12, 1, 8760, 100].map(daysOf), ['3', '0.5', '0.04', '365', '4.17']);
  for (const hours of [1, 5, 7, 12, 36, 72, 100, 8760]) assert.equal(hoursOf(daysOf(hours)), hours, `${hours} h survives being shown and saved again`);
});

test('the state of a run: working, waiting, stopping and how it ended', () => {
  const text = (over) => runState(run(over)).text;
  assert.deepEqual(['starting', 'running', 'waiting'].map((status) => runState(working({ status })).text), ['Starting', 'Running', 'Waiting']);
  assert.equal(runState(working({ stopping: true })).text, 'Stopping');
  assert.deepEqual([text({}), text({ outcome: 'no_change' }), text({ outcome: 'blocked' }), text({ status: 'failed', outcome: 'blocked' }), text({ status: 'stopped', outcome: null })],
    ['Committed', 'Nothing to change', 'Blocked', 'Failed', 'Stopped']);
  assert.equal(runDuration(run()), 3_600_000);
  assert.equal(runDuration(working(), NOW), 7_200_000, 'a working run counts up to now');
  assert.equal(runDuration(run({ started_at: null })), null, 'a run that never started took no time');
  assert.equal(runProblem(run()), '');
  assert.equal(runProblem(run({ error_code: 'login', error: 'token expired' })), 'Login problem: token expired');
});

test('now: the run comes before the reason to skip, and a project that is off says nothing', () => {
  assert.equal(projectState(project({ running: working(), skip: { code: 'running' } }), NOW).text, 'Running');
  const waiting = projectState(project({ running: working({ status: 'waiting', resume_at: later(48), error_code: 'limit', error: 'resets later' }) }), NOW);
  assert.match(waiting.text, /^Waiting · goes on at May 1\d, \d\d:\d\d$/);
  assert.equal(waiting.hint, 'Usage limit reached: resets later');
  const due = { status: 'waiting', resume_at: later(-1), error_code: 'limit', error: 'resets later', waits_for_host: true };
  assert.deepEqual(projectState(project({ running: working(due) }), NOW), { tone: 'wait', text: 'Waiting for another run on box to finish' }, 'the limit is over, so it is no longer the reason');
  assert.equal(projectState(project({ running: working({ ...due, stopping: true }) }), NOW).text, 'Stopping');
  assert.equal(projectState(project({ skip: { code: 'no_agent' } }), NOW).text, 'No agent yet');
  assert.equal(projectState(project({ auto_improve: false }), NOW), null);
});

test('the answer to "run now" stays until the run is there', () => {
  const manual = { checking: false, run_id: null, skip: null, error: null, at: later(0) };
  assert.equal(manualLine(project({ manual: { ...manual, checking: true } }), NOW).text, 'Checking the hosts');
  assert.equal(manualLine(project({ manual: { ...manual, skip: { code: 'dirty', host: 'box', count: 1 } } }), NOW).text, 'Not started: Uncommitted changes on box: 1');
  assert.deepEqual(manualLine(project({ manual: { ...manual, error: 'boom' } }), NOW), { tone: 'fail', text: 'Not started', hint: 'boom' });
  assert.equal(manualLine(project({ manual: { ...manual, run_id: 'r1' }, running: working() }), NOW), null);
  assert.equal(manualLine(project(), NOW), null);
});

test('enabled projects: working first, then the ones a person has to fix, then by name', () => {
  const rows = [
    project({ project_id: 'a', name: 'Alpha', skip: { code: 'recent_commit', until: later(5) } }),
    project({ project_id: 'b', name: 'Beta', skip: { code: 'dirty', host: 'box', count: 1 } }),
    project({ project_id: 'c', name: 'Gamma', auto_improve: false }),
    project({ project_id: 'd', name: 'Delta', auto_improve: false, running: working() }),
    project({ project_id: 'e', name: 'Aardvark', auto_improve: false, auto_qa: true, skip: { code: 'no_slot' } }),
  ];
  assert.deepEqual(enabledProjects(rows, NOW).map((row) => row.name), ['Delta', 'Beta', 'Aardvark', 'Alpha'], 'Delta was turned off but its run is still working');
});

const agent = (over = {}) => ({
  id: 'a1', template_id: null, name: 'Night', host_id: 'h1', host_name: 'box', host_online: true, cli: 'claude', model: 'opus', effort: 'max', enabled: true, common: true, projects: [], active: 0, waiting: 0, max_concurrent: 2,
  rest: null, problem: null, ...over,
});

test('an agent says whether it works, rests, or cannot be reached', () => {
  assert.equal(agentStateLine(agent(), NOW).text, 'Working on 0 of 2');
  assert.equal(agentStateLine(agent({ active: 1 }), NOW).tone, 'run');
  assert.deepEqual(agentStateLine(agent({ active: 1, waiting: 1 }), NOW), { tone: 'wait', text: 'Waiting on 1 of 2' }, 'nothing runs at the agent now');
  assert.deepEqual(agentStateLine(agent({ active: 2, waiting: 1 }), NOW), { tone: 'run', text: 'Working on 2 of 2' });
  assert.deepEqual(agentStateLine(agent({ enabled: false, rest: { until: later(1), code: 'limit', reason: '' } }), NOW), { tone: 'plan', text: 'Off' });
  assert.equal(agentStateLine(agent({ host_online: false }), NOW).text, 'box is off');
  assert.equal(agentStateLine(agent({ host_name: '', host_online: false }), NOW).text, 'Its host was removed');
  const resting = agentStateLine(agent({ rest: { until: later(48), code: 'login', reason: 'token expired' } }), NOW);
  assert.match(resting.text, /^Resting until May 1\d, \d\d:\d\d: login problem$/);
  assert.equal(resting.hint, 'token expired');
});

test('an agent that cannot be given work says why first: it will not help when the rest ends or the host comes back', () => {
  const rest = { until: later(1), code: 'limit', reason: '' };
  const reason = 'This CLI has no mode that works without asking.';
  assert.deepEqual(agentStateLine(agent({ problem: 'cli_not_unattended', rest, host_online: false }), NOW), { tone: 'alert', text: reason });
  assert.deepEqual(agentStateLine(agent({ problem: 'cli_not_unattended', enabled: false }), NOW), { tone: 'plan', text: 'Off', hint: reason });
  assert.deepEqual(agentStateLine(agent({ host_online: false, enabled: false }), NOW), { tone: 'plan', text: 'Off' }, 'a host that is off comes back by itself');
  assert.equal(agentStateLine(agent({ rest, host_online: false }), NOW).tone, 'wait');
  assert.match(agentStateLine(agent({ rest, host_online: false }), NOW).text, /^Resting until/);
  assert.deepEqual(placeLine(agent({ problem: 'something_new' })), { tone: 'alert', text: 'something_new' }, 'a code from a newer server is shown rather than hidden');
  assert.equal(placeLine(agent()), null);
});

test('what an agent is: CLI and host, model, effort; a name that already says it is not repeated', () => {
  assert.deepEqual(factsOf(agent()), ['Claude Code · box', 'opus', 'max']);
  assert.deepEqual(factsOf(agent({ name: 'Claude Code · box', model: '' })), ['max']);
  assert.deepEqual(factsOf(agent({ host_name: '', model: '', effort: '' })), ['Claude Code'], 'without the host that was removed');
});

test('who takes the work: nobody, one, or several common agents that take turns', () => {
  const day = agent({ id: 'a2', name: 'Day' });
  const several = (text) => ({ tone: 'info', icon: '⇄', text });
  const nobody = { tone: 'alert', text: 'No agent can take work, so nothing starts.' };
  assert.equal(turnsLine([], 1), null);
  assert.deepEqual(turnsLine([agent({ enabled: false })], 1), nobody);
  assert.equal(turnsLine([agent({ problem: 'cli_not_on_host' }), day], 1).tone, 'plan', 'one that cannot work takes no turn');
  assert.equal(turnsLine([agent({ host_name: '' }), day], 1).tone, 'plan');
  assert.deepEqual(turnsLine([agent(), day, agent({ id: 'a3', enabled: false })], null), several('2 common agents take turns'));
  assert.deepEqual(turnsLine([agent(), day], 1), several('2 common agents take turns · at most 1 at once per host'));
  assert.deepEqual(turnsLine([agent({ host_online: false, rest: { until: later(1), code: 'limit', reason: '' } }), day], null), several('2 common agents take turns'), 'one that rests or is off for now still has its turn');
  const only = agent({ id: 'a3', common: false, projects: [{ id: 'p1', name: 'Notes' }] });
  assert.deepEqual(turnsLine([agent(), day, only], null), several('2 common agents take turns'), 'one that works for a single project takes no turn of the others');
  assert.deepEqual(turnsLine([only, agent({ enabled: false })], 1), { tone: 'plan', text: 'No common agent is on. Only projects with agents of their own start.' });
  assert.deepEqual(turnsLine([{ ...only, problem: 'cli_not_on_host' }], 1), nobody);
});

test('who takes one project: its own agents, or the common ones', () => {
  const agents = [agent(), agent({ id: 'a2', name: 'Day', enabled: false }), agent({ id: 'a3', name: 'Far', common: false, projects: [{ id: 'p1', name: 'Notes' }] })];
  const chosen = (...ids) => project({ agents: ids.map((id) => agents.find((agent) => agent.id === id)).map(({ id, name, enabled }) => ({ id, name, enabled })) });
  assert.deepEqual(agentsOf(project(), agents).map(({ id }) => id), ['a1', 'a2'], 'the common ones, also those that are off');
  assert.deepEqual(agentsOf(chosen('a3', 'a2'), agents).map(({ id }) => id), ['a3', 'a2'], 'in the order they were chosen');
  assert.deepEqual(agentsOf(project({ agents: [] }), agents), [], 'all of them were deleted: nobody steps in');
  assert.deepEqual([project(), chosen('a3'), chosen('a1', 'a3'), project({ agents: [] })].map(chosenLabel), ['Common agents', 'Far', 'Night, Far', 'Choose agents']);
  assert.deepEqual([0, 1, 2].map((able) => projectTurnsLine(able)), [
    { tone: 'alert', text: 'No agent can take this project, so nothing starts.' }, { tone: 'plan', text: 'One agent takes this project every time.' }, { tone: 'info', icon: '⇄', text: '2 agents take turns' },
  ]);
  assert.deepEqual([agents[2], agents[0], agent({ common: false }), agent({ projects: [{ id: 'p1', name: 'Notes' }] })].map(onlyFor), ['Only for Notes', '', '', ''], 'a common agent takes the others too');
  const named = (...names) => names.map((name) => ({ name }));
  assert.deepEqual([namesOf([]), namesOf(named('A', 'B', 'C')), namesOf(named('A', 'B', 'C', 'D'))], ['', 'A, B, C', 'A, B and 2 more'], 'never "and 1 more"');
  const projects = [chosen('a1'), { ...chosen('a1', 'a2'), name: 'Both' }, project({ name: 'Common' })];
  assert.deepEqual([choseOnly('a1', projects), choseOnly('a2', projects)], [['Notes'], []]);
  assert.deepEqual([leftAlone(['Notes', 'Zebra']), leftAlone([])], ['Projects that chose only this agent will not start until you choose again: Notes, Zebra', '']);
});

test('a host without a folder of the project is named before anything is chosen', () => {
  const missing = { tone: 'alert', text: 'No folder of this project on box' };
  assert.deepEqual([placeLine(agent(), ['h2']), placeLine(agent(), ['h1']), placeLine(agent({ host_online: false }), ['h2'])], [missing, null, missing]);
  assert.equal(placeLine(agent({ problem: 'cli_not_unattended' }), []).text, 'This CLI has no mode that works without asking.', 'a folder would not help');
  assert.deepEqual([canWork(agent()), canWork(agent({ host_online: false }), ['h1']), canWork(agent(), ['h2']), canWork(agent({ host_name: '' }))], [true, true, false, false]);
  const far = agent({ id: 'a2', host_id: 'h2', host_name: 'attic' });
  assert.equal(missingFoldersLine([agent(), far], ['h1', 'h2']), null);
  assert.equal(missingFoldersLine([], []), null);
  assert.deepEqual(missingFoldersLine([agent(), far], ['h1']), { tone: 'plan', text: 'No folder of this project on attic' }, 'the other one still takes it');
  assert.deepEqual(missingFoldersLine([agent(), agent(), far], []), { tone: 'alert', text: 'No folder of this project on box, attic' });
});

test('newer answers replace older ones without losing what was already read', () => {
  const fresh = [run({ id: 'r3' }), run({ id: 'r2', summary: 'new' })];
  assert.deepEqual(mergeRuns(fresh, [run({ id: 'r2', summary: 'old' }), run({ id: 'r1' })]).map((item) => `${item.id}:${item.summary}`), ['r3:', 'r2:new', 'r1:']);
});

test('labels and errors', () => {
  assert.deepEqual(['improve', 'qa', 'both'].map(kindLabel), ['Improvement', 'QA', 'QA and improvement']);
  assert.deepEqual([optionsLabel({ auto_improve: true, auto_qa: true }), optionsLabel({ auto_improve: true }), optionsLabel({ auto_qa: true }), optionsLabel({})],
    ['Auto improvement and QA', 'Auto improvement', 'Auto QA', '']);
  assert.equal(errorText(Object.assign(new Error('agent busy (server text)'), { code: 'agent_busy' })), 'This agent is working. Stop its runs first.');
  assert.equal(errorText(Object.assign(new Error('server words'), { code: 'template_changed' })), 'The template was just changed. Try again.');
  assert.equal(errorText(new Error('a sentence from the server')), 'a sentence from the server', 'an unknown error keeps the words of the server');
  assert.equal(errorText(null), 'Something went wrong. Try again.');
});
