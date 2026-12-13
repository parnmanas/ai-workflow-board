// 모델마다 받는 effort 단계 — 매니저가 어댑터·CLI 에서 받아 서버로 올리는 길(docs/agent-sessions.md "Effort 선택지").
// 고정하는 것:
//   - `session_options` probe 는 AIR 클라이언트로 묻고, 어댑터가 model 선택지마다 실은 effort 단계를 그대로 올린다
//     (claude-agent-acp · codex-acp 는 AIR 클라이언트에게만 `_meta.jetbrains.air.reasoningEfforts` 를 싣는다).
//   - opencode 는 `opencode models --verbose` 의 variants 가 모델별 effort 다(하트비트 `available_model_efforts`).
//   - claude `--effort` 는 설치된 CLI 의 `--help` 가 나열한 단계만 넘긴다 — 손으로 적은 목록이 `xhigh` 를 `max` 로 바꾸던 문제.
// 실행: npm run build -w awb-agent-manager && node --test apps/agent-manager/test/model-effort-levels.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { AgentSessionRunner, parseConfigOptions, modelEffortsFromMeta } from '../dist/lib/agent-session-runner.js';
import { AgentSessionStore } from '../dist/lib/agent-session-store.js';
import { gatherAvailableModels, gatheredModelEfforts } from '../dist/lib/available-models.js';
import { parseOpencodeModelVariants } from '../dist/lib/cli-adapters/opencode.js';
import { ClaudeCliAdapter, normalizeEffort, parseClaudeEffortLevels, setClaudeEffortLevelsForTest } from '../dist/lib/cli-adapters/claude.js';

const fixture = fileURLToPath(new URL('./fixtures/fake-acp-server.mjs', import.meta.url));
const MANAGER = 'manager-efforts';

/** claude-agent-acp 0.117.1 이 AIR 클라이언트에게 보내는 model 선택지 모양(dist/session-model.js buildModelConfigOption). */
const air = (values) => ({ jetbrains: { air: { version: 1, reasoningEfforts: { values, recommended: values.includes('medium') ? 'medium' : values[0] } } } });

test('parseConfigOptions keeps each model choice\'s effort levels from the adapter\'s AIR metadata', () => {
  const [model, effort] = parseConfigOptions([
    {
      id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'default',
      options: [
        { value: 'default', name: 'Default (recommended)', description: 'Opus 5.5', _meta: air(['low', 'medium', 'high', 'xhigh', 'max']) },
        { value: 'sonnet', name: 'Sonnet', _meta: air(['low', 'medium', 'high']) },
        { value: 'haiku', name: 'Haiku' },
      ],
    },
    {
      id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'default',
      options: [{ value: 'default', name: 'Default' }, { value: 'low', name: 'Low' }, { value: 'xhigh', name: 'Xhigh' }],
    },
  ]);
  assert.deepEqual(model.options.map((o) => [o.value, o.efforts]), [
    ['default', ['low', 'medium', 'high', 'xhigh', 'max']],
    ['sonnet', ['low', 'medium', 'high']],
    ['haiku', undefined],
  ], 'levels stay per model and in the adapter\'s order; a model without metadata carries none');
  assert.equal(effort.options.some((o) => 'efforts' in o), false, 'only model choices carry levels');
});

test('modelEffortsFromMeta ignores malformed metadata and caps the list', () => {
  assert.equal(modelEffortsFromMeta(undefined), undefined);
  assert.equal(modelEffortsFromMeta({ jetbrains: { air: { reasoningEfforts: { values: 'high' } } } }), undefined);
  assert.deepEqual(modelEffortsFromMeta({ jetbrains: { air: { reasoningEfforts: { values: ['low', 'low', '', 7, 'high'] } } } }), ['low', 'high']);
  assert.equal(modelEffortsFromMeta({ jetbrains: { air: { reasoningEfforts: { values: Array.from({ length: 50 }, (_, i) => `l${i}`) } } } }).length, 32);
});

async function harness(t, adapterEnv = {}) {
  const root = await mkdtemp(join(tmpdir(), 'awb-model-efforts-'));
  await mkdir(join(root, 'claude'), { recursive: true });
  const capture = join(root, 'options-capture.jsonl');
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null });
    return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const store = new AgentSessionStore({ claudeHome: join(root, 'claude'), codexHome: join(root, 'codex'), indexPath: join(root, 'index.json') });
  const runner = new AgentSessionRunner(
    { url: 'http://127.0.0.1:0', apiKey: 'manager-key' },
    {
      getManagerId: () => MANAGER,
      store,
      sessionHomesDir: join(root, 'session-homes'),
      commandResolver: async () => ({ command: process.execPath, args: [fixture] }),
      baseEnv: { ...process.env, FAKE_ACP_OPTIONS_CAPTURE_FILE: capture, ...adapterEnv },
      flushIntervalMs: 10,
      idleMinutes: 0,
      requestTimeoutMs: 10_000,
    },
  );
  t.after(async () => {
    await runner.stopAll('test').catch(() => undefined);
    globalThis.fetch = originalFetch;
    await rm(root, { recursive: true, force: true });
  });
  const reply = (requestId) => calls.find((c) => c.url.endsWith(`/api/agent/sessions/rpc/${requestId}`))?.body ?? null;
  const captured = () => (existsSync(capture) ? readFileSync(capture, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
  const ask = (requestId) => runner.handle({
    manager_id: MANAGER, cli: 'claude', op: 'session_options', request_id: requestId, account_id: '',
    config_defaults: {}, runtime_profile: null, driver_user_id: '',
  });
  return { reply, captured, ask };
}

test('session_options asks as an AIR client and reports every model\'s effort levels in one answer', async (t) => {
  const { reply, captured, ask } = await harness(t, {
    FAKE_ACP_SESSION_OPTIONS: '1',
    FAKE_ACP_OPTIONS_MODELS: 'default,opus,sonnet,haiku',
    FAKE_ACP_OPTIONS_EFFORTS: JSON.stringify({ default: ['low', 'medium', 'high', 'xhigh', 'max'], opus: ['low', 'medium', 'high', 'xhigh', 'max'], sonnet: ['low', 'medium', 'high'] }),
  });
  await ask('efforts-1');
  const body = reply('efforts-1');
  assert.equal(body?.ok, true, JSON.stringify(body));
  const model = body.result.config_options.find((o) => o.category === 'model');
  assert.deepEqual(Object.fromEntries(model.options.map((o) => [o.value, o.efforts ?? null])), {
    default: ['low', 'medium', 'high', 'xhigh', 'max'],
    opus: ['low', 'medium', 'high', 'xhigh', 'max'],
    sonnet: ['low', 'medium', 'high'],
    haiku: null,
  });
  const [probe] = captured();
  assert.equal(typeof probe.clientCapabilities?._meta?.jetbrains?.air, 'object', 'the probe declares the AIR extension');
  assert.deepEqual(probe.clientCapabilities._meta.jetbrains.air.capabilities, [],
    'no AIR capability is declared — recommendedValue would drop the adapter\'s `default` model row');
});

/** `opencode models --verbose` 1.19.6 출력(rolf 실측의 일부). */
const OPENCODE_VERBOSE = `opencode/big-pickle
{
  "id": "big-pickle",
  "providerID": "opencode",
  "name": "Big Pickle",
  "api": {
    "id": "big-pickle",
    "url": "https://opencode.ai/inference/openai/v1",
    "npm": "@ai-sdk/openai-compatible"
  },
  "capabilities": { "reasoning": true },
  "variants": {}
}
opencode/deepseek-v4.1-flash-free
{
  "id": "deepseek-v4.1-flash-free",
  "providerID": "opencode",
  "variants": {
    "low": {
      "reasoningEffort": "low"
    },
    "high": {
      "reasoningEffort": "high"
    },
    "max": {
      "reasoningEffort": "max"
    }
  }
}
openai/gpt-6.1
{
  "id": "gpt-6.1",
  "variants": { "default": {}, "minimal": {}, "low": {}, "xhigh": {} }
}
broken/model
{ "id": "broken",
`;

test('opencode: models --verbose variants are each model\'s effort levels', () => {
  assert.deepEqual(parseOpencodeModelVariants(OPENCODE_VERBOSE), {
    'opencode/big-pickle': [],
    'opencode/deepseek-v4.1-flash-free': ['low', 'high', 'max'],
    'openai/gpt-6.1': ['minimal', 'low', 'xhigh'],
  }, 'a model without variants has none; `default` is the picker\'s own row; an unreadable block is left out');
  assert.deepEqual(parseOpencodeModelVariants(''), {});
});

test('gatherAvailableModels also gathers model efforts for the heartbeat', async () => {
  const logs = [];
  const models = await gatherAvailableModels({
    cliTypes: ['opencode', 'claude', 'codex'],
    logger: (line) => logs.push(line),
    adapterFor: (cli) => ({
      opencode: { listModels: async () => ['opencode/a', 'opencode/b'], listModelEfforts: async () => ({ 'opencode/a': ['low', 'high'], 'opencode/b': [] }) },
      claude: { listModels: async () => ['opus'] },
      codex: { listModels: async () => ['gpt-6'], listModelEfforts: async () => { throw new Error('boom'); } },
    })[cli],
  });
  assert.deepEqual(models, { opencode: ['opencode/a', 'opencode/b'], claude: ['opus'], codex: ['gpt-6'] });
  assert.deepEqual(gatheredModelEfforts(), { opencode: { 'opencode/a': ['low', 'high'], 'opencode/b': [] } });
  assert.ok(logs.some((line) => /listModelEfforts failed for cli=codex: boom/.test(line)), 'a failed effort listing is logged, not silent');
  assert.ok(logs.some((line) => /listModelEfforts listed no models for cli=codex/.test(line)));
});

/** `claude --help` 2.1.341 의 해당 부분. */
const CLAUDE_HELP = `Usage: claude [options] [command] [prompt]

Options:
  --disallowedTools <tools...>          Comma or space-separated list of tool
                                        names to deny (e.g. "Bash(git:*) Edit")
  --effort <level>                      Effort level for the current session
                                        (low, medium, high, xhigh, max)
  --environment <environment_id>        Create a new cloud session that runs on
                                        the given environment (e.g. "env_abc")
`;

test('claude: the accepted --effort levels are read from the installed CLI\'s help', () => {
  assert.deepEqual(parseClaudeEffortLevels(CLAUDE_HELP), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(parseClaudeEffortLevels('Options:\n  --model <model>  Model (sonnet, opus)\n'), null, 'no --effort option');
  assert.equal(parseClaudeEffortLevels('  --effort <level>   Effort level\n  --model <m>  (a, b)\n'), null,
    'another option\'s list is never taken for --effort');
});

test('claude: --effort passes the CLI\'s own levels through, xhigh included, and omits what it does not list', (t) => {
  t.after(() => setClaudeEffortLevelsForTest(null));
  setClaudeEffortLevelsForTest({ bin: '/usr/bin/claude', levels: ['low', 'medium', 'high', 'xhigh', 'max'] });
  assert.equal(normalizeEffort('xhigh'), 'xhigh', 'xhigh is no longer folded into max');
  assert.equal(normalizeEffort(' MAX '), 'max');
  assert.equal(normalizeEffort('ultra'), null, 'a level this CLI does not list runs with the CLI default');
  assert.equal(normalizeEffort('default'), null, 'the pickers\' "default" row means no flag');
  const argv = new ClaudeCliAdapter().buildOneshotSpawn({ rolePrompt: '', taskText: 'hi', mcpConfigPath: null, effort: 'xhigh' }).args;
  assert.equal(argv[argv.indexOf('--effort') + 1], 'xhigh');

  setClaudeEffortLevelsForTest({ bin: '/usr/bin/claude', levels: ['low', 'medium', 'high', 'max'] });
  assert.equal(normalizeEffort('xhigh'), null, 'a CLI without xhigh gets no flag instead of a hard failure');

  setClaudeEffortLevelsForTest(null);
  assert.equal(normalizeEffort('xhigh'), 'xhigh', 'before the help is read, a level-shaped value passes through');
  assert.equal(normalizeEffort('--dangerously-skip-permissions'), null, 'never anything flag-shaped');
  assert.equal(normalizeEffort('high; rm -rf /'), null);
});
