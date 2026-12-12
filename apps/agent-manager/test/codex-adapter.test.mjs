import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';

import {
  CodexCliAdapter,
  validateCodexMcpServers,
  InvalidMcpTransportError,
  CODEX_MCP_TRANSPORTS,
} from '../dist/lib/cli-adapters/codex.js';
import { ADAPTER_CAPABILITIES } from '../dist/lib/cli-adapters/base.js';

const tempDirs = [];

async function freshDir(prefix = 'awb-codex-adapter-') {
  const dir = await fsp.mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function readConfig(home) {
  const text = await fsp.readFile(join(home, 'config.toml'), 'utf8');
  return { text, config: parse(text) };
}

afterEach(async () => {
  delete process.env.CODEX_HOME;
  await Promise.all(tempDirs.splice(0).map((dir) => fsp.rm(dir, { recursive: true, force: true })));
});

test('Codex declares native MCP without claiming persistent-session support', () => {
  const adapter = new CodexCliAdapter();
  assert.equal(adapter.has(ADAPTER_CAPABILITIES.NATIVE_MCP), true);
  assert.equal(adapter.has(ADAPTER_CAPABILITIES.PERSISTENT_SESSION), false);
});

// Without app-server (here: no codex binary) listModels falls back to the cache.
// codex-model-list.test.mjs covers app-server model/list itself.
function withoutAppServer(adapter) {
  adapter.resolveBin = () => join(tmpdir(), 'awb-no-codex-binary');
  return adapter;
}

test('listModels falls back to the visible account-aware Codex model cache', async () => {
  const home = await freshDir();
  process.env.CODEX_HOME = home;
  await fsp.writeFile(join(home, 'models_cache.json'), JSON.stringify({
    models: [
      { slug: 'gpt-5.6-sol', visibility: 'list' },
      { slug: 'gpt-5.6-terra', visibility: 'list' },
      { slug: 'codex-auto-review', visibility: 'hide' },
      { slug: 'gpt-5.6-sol', visibility: 'list' },
    ],
  }));

  assert.deepEqual(await withoutAppServer(new CodexCliAdapter()).listModels(), [
    'gpt-5.6-sol',
    'gpt-5.6-terra',
  ]);
});

test('listModels degrades to free-text mode when Codex has no cache yet', async () => {
  const home = await freshDir();
  process.env.CODEX_HOME = home;
  assert.deepEqual(await withoutAppServer(new CodexCliAdapter()).listModels(), []);
});

test('buildOneshotSpawn adds ticket attribution as a self-contained TOML config override (ticket 702d0ebe)', async () => {
  const cliHomeDir = await freshDir();
  await fsp.writeFile(
    join(cliHomeDir, 'config.toml'),
    '[mcp_servers.awb]\nurl = "https://awb.example/mcp"\n',
  );
  const adapter = new CodexCliAdapter();
  const descriptor = adapter.buildOneshotSpawn({
    rolePrompt: 'role',
    taskText: 'task',
    mcpConfigPath: null,
    cliHomeDir,
    mcpAttribution: {
      ticketId: 'ticket-123',
      role: 'reviewer',
      triggerSource: 'ticket_done_review',
    },
  });
  const configIndex = descriptor.args.indexOf('-c');
  assert.ok(configIndex >= 0);
  const override = descriptor.args[configIndex + 1];
  // 이제 오버라이드는 (`.http_headers` 만이 아니라) `mcp_servers.awb`
  // 테이블 전체를 할당한다 — CLI 가 `-c` 로 테이블을 병합하든 치환하든
  // 유효하도록. 아래 wholesale-replace 회귀 테스트 참고.
  const prefix = 'mcp_servers.awb=';
  assert.ok(override.startsWith(prefix));
  const table = parse(`awb = ${override.slice(prefix.length)}`).awb;
  assert.equal(table.url, 'https://awb.example/mcp');
  // smol-toml >=1.9 returns null-prototype tables; compare the contents, not the prototype.
  assert.deepEqual({ ...table.http_headers }, {
    'X-AWB-Client-Type': 'managed-subagent',
    'X-AWB-Subagent-Ticket-Id': 'ticket-123',
    'X-AWB-Subagent-Role': 'reviewer',
    'X-AWB-Subagent-Trigger-Source': 'ticket_done_review',
  });
});

test('buildOneshotSpawn override survives CLI wholesale-replace semantics, not just merge (ticket 702d0ebe: snap codex-cli 0.114.0 regression)', async () => {
  // 인시던트 재현: `-c mcp_servers.awb.http_headers=…` (dotted-path
  // 오버라이드)는 Codex 가 오버라이드를 파일의 `awb` 엔트리에 *병합*한다고
  // 가정한다. codex-cli 0.146.0 은 그렇지만, 라이브 호스트에서 PATH
  // lookup 을 이긴 구버전 snap 0.114.0 은 대신 `mcp_servers.awb` 를
  // 통째로 *치환*해 `url` 이 사라지고 `invalid transport in
  // mcp_servers.awb` 로 config 로드가 중단된다. 오버라이드는 병합/치환
  // 어느 시맨틱에서도 유효하도록 완전하고 자기충족적인 테이블이어야 한다.
  const cliHomeDir = await freshDir();
  await fsp.writeFile(
    join(cliHomeDir, 'config.toml'),
    [
      '[mcp_servers.awb]',
      'url = "https://awb.example/mcp"',
      'bearer_token_env_var = "AWB_API_KEY"',
      'required = true',
      '',
    ].join('\n'),
  );
  const adapter = new CodexCliAdapter();
  const descriptor = adapter.buildOneshotSpawn({
    rolePrompt: 'role',
    taskText: 'task',
    mcpConfigPath: null,
    cliHomeDir,
    mcpAttribution: { ticketId: 'ticket-123', role: 'reviewer' },
  });
  const configIndex = descriptor.args.indexOf('-c');
  const override = descriptor.args[configIndex + 1];
  const value = override.slice(override.indexOf('=') + 1);

  // -c 오버라이드가 담은 내용만으로 mcp_servers.awb 를 통째로 *치환*하는
  // CLI 를 시뮬레이션한다 — 파일에서 병합되는 내용은 없다.
  const wholesaleConfig = parse(`[mcp_servers]\nawb = ${value}\n`);
  assert.doesNotThrow(() =>
    validateCodexMcpServers(wholesaleConfig, join(cliHomeDir, 'config.toml')),
  );
  assert.equal(wholesaleConfig.mcp_servers.awb.url, 'https://awb.example/mcp');
  assert.equal(wholesaleConfig.mcp_servers.awb.bearer_token_env_var, 'AWB_API_KEY');
  assert.equal(wholesaleConfig.mcp_servers.awb.required, true);
});

test('buildOneshotSpawn rejects attribution before spawn when effective awb is headers-only', async () => {
  const cliHomeDir = await freshDir();
  await assert.rejects(
    async () => new CodexCliAdapter().buildOneshotSpawn({
      rolePrompt: 'role',
      taskText: 'task',
      mcpConfigPath: null,
      cliHomeDir,
      mcpAttribution: { ticketId: 'ticket-123', role: 'reviewer' },
    }),
    (err) => {
      assert.ok(err instanceof InvalidMcpTransportError);
      assert.match(err.message, /mcp_servers\.awb/);
      assert.ok(err.message.includes(join(cliHomeDir, 'config.toml')));
      assert.match(err.message, /stdio, streamable_http/);
      assert.equal(err.serverKey, 'awb', 'structured serverKey lets a notification name this table without parsing message text');
      return true;
    },
  );
});

test('buildOneshotSpawn omits per-run MCP override for unattributed chat runs', () => {
  const adapter = new CodexCliAdapter();
  const descriptor = adapter.buildOneshotSpawn({
    rolePrompt: 'role',
    taskText: 'task',
    mcpConfigPath: null,
  });
  assert.equal(descriptor.args.includes('-c'), false);
});

test('buildOneshotSpawn pins Codex account root to the manager-selected cwd', () => {
  const adapter = new CodexCliAdapter();
  const cwd = '/repo/.awb/wt/12345678';
  const descriptor = adapter.buildOneshotSpawn({
    rolePrompt: 'role',
    taskText: 'task',
    mcpConfigPath: null,
    cwd,
  });
  const cdIndex = descriptor.args.indexOf('--cd');
  assert.ok(cdIndex >= 0, 'Codex must receive an explicit account root');
  assert.equal(descriptor.args[cdIndex + 1], cwd);
});

test('buildOneshotSpawn omits --cd when no cwd was resolved', () => {
  const adapter = new CodexCliAdapter();
  const descriptor = adapter.buildOneshotSpawn({
    rolePrompt: 'role',
    taskText: 'task',
    mcpConfigPath: null,
  });
  assert.equal(descriptor.args.includes('--cd'), false);
});

test('buildOneshotSpawn puts the resolved harness policy before role and task text', () => {
  const descriptor = new CodexCliAdapter().buildOneshotSpawn({
    rolePrompt: 'You are the assignee.',
    taskText: 'Implement this ticket.',
    mcpConfigPath: null,
    harness: { system_prompt_append: 'Stay within the current column.' },
  });
  let prompt = '';
  descriptor.writePrompt({
    stdin: {
      write(value) { prompt += value; },
      end() {},
    },
  });

  assert.match(prompt, /^AWB managed policy:\nStay within the current column\.\nEnd AWB managed policy\./);
  assert.ok(prompt.indexOf('AWB managed policy:') < prompt.indexOf('You are the assignee.'));
  assert.ok(prompt.indexOf('You are the assignee.') < prompt.indexOf('Implement this ticket.'));
});

test('buildOneshotSpawn maps Codex permission modes without interactive approvals', () => {
  const plan = new CodexCliAdapter().buildOneshotSpawn({
    rolePrompt: '', taskText: 'task', mcpConfigPath: null,
    harness: { permission_mode: 'plan' },
  }).args;
  assert.deepEqual(plan.slice(plan.indexOf('--sandbox'), plan.indexOf('--sandbox') + 2), ['--sandbox', 'read-only']);
  assert.ok(plan.includes('approval_policy="never"'));
  assert.equal(plan.includes('--dangerously-bypass-approvals-and-sandbox'), false);

  const edits = new CodexCliAdapter().buildOneshotSpawn({
    rolePrompt: '', taskText: 'task', mcpConfigPath: null,
    harness: { permission_mode: 'acceptEdits' },
  }).args;
  assert.deepEqual(edits.slice(edits.indexOf('--sandbox'), edits.indexOf('--sandbox') + 2), ['--sandbox', 'workspace-write']);
  assert.ok(edits.includes('approval_policy="never"'));

  const bypass = new CodexCliAdapter().buildOneshotSpawn({
    rolePrompt: '', taskText: 'task', mcpConfigPath: null,
    harness: { permission_mode: 'bypassPermissions' },
  }).args;
  assert.ok(bypass.includes('--dangerously-bypass-approvals-and-sandbox'));
});

test('prepareCliHome writes required AWB and optional host MCP without persisting the API key', async () => {
  const adapter = new CodexCliAdapter();
  const home = await freshDir();

  await adapter.prepareCliHome(home, null, {
    url: 'https://awb.example.com/',
    apiKey: 'sk-agent-123',
  });

  const { text, config } = await readConfig(home);
  assert.equal(config.mcp_servers.awb.url, 'https://awb.example.com/mcp');
  assert.equal(config.mcp_servers.awb.bearer_token_env_var, 'AWB_API_KEY');
  assert.equal(config.mcp_servers.awb.required, true);
  assert.equal(config.mcp_servers.awb.http_headers['X-AWB-Client-Type'], 'managed-subagent');
  assert.equal(config.mcp_servers.host.required, undefined);
  assert.equal(typeof config.mcp_servers.host.command, 'string');
  assert.ok(config.mcp_servers.host.args.includes('mcp-host'));
  assert.equal(config.mcp_servers.host.args.at(-1), 'mcp-host');
  assert.ok(!text.includes('sk-agent-123'));
  assert.equal((await fsp.stat(join(home, 'config.toml'))).isFile(), true);
});

test('prepareCliHome preserves unrelated Codex settings and MCP servers while refreshing managed entries', async () => {
  const adapter = new CodexCliAdapter();
  const home = await freshDir();
  await fsp.writeFile(
    join(home, 'config.toml'),
    [
      'model = "gpt-5.4"',
      '[mcp_servers.existing]',
      'command = "/bin/existing"',
      '[mcp_servers.awb]',
      'url = "https://stale.example/mcp"',
      'bearer_token_env_var = "PERSONAL_AWB_TOKEN"',
      '[apps.personal_connector]',
      'enabled = true',
      '',
    ].join('\n'),
  );

  await adapter.prepareCliHome(home, null, {
    url: 'http://localhost:7701',
    apiKey: 'secret-not-for-toml',
  });
  await adapter.prepareCliHome(home, null, {
    url: 'https://new.example/',
    apiKey: 'rotated-secret',
  });

  const { text, config } = await readConfig(home);
  assert.equal(config.model, 'gpt-5.4');
  assert.equal(config.mcp_servers.existing.command, '/bin/existing');
  assert.equal(config.mcp_servers.awb.url, 'https://new.example/mcp');
  assert.equal(config.mcp_servers.awb.bearer_token_env_var, 'AWB_API_KEY');
  assert.equal(config.mcp_servers.awb.required, true);
  assert.equal(config.apps.personal_connector.enabled, true);
  assert.equal((text.match(/\[mcp_servers\.awb\]/g) ?? []).length, 1);
  assert.ok(!text.includes('secret-not-for-toml'));
  assert.ok(!text.includes('rotated-secret'));
});

test('prepareCliHome rejects invalid TOML without overwriting it', async () => {
  const adapter = new CodexCliAdapter();
  const home = await freshDir();
  const configPath = join(home, 'config.toml');
  const invalid = '[mcp_servers.awb\nurl = "broken"';
  await fsp.writeFile(configPath, invalid);

  await assert.rejects(
    adapter.prepareCliHome(home, null, { url: 'https://awb.example.com', apiKey: 'key' }),
  );
  assert.equal(await fsp.readFile(configPath, 'utf8'), invalid);
});

// ── parseProgressEvent — chat one-shot heartbeats (ticket c47194d9) ─────────
// Real `codex exec --json` thread events → normalized {kind,label,detail,status}.

test('parseProgressEvent maps command_execution start → 작업 중 (start)', () => {
  const ev = new CodexCliAdapter().parseProgressEvent({
    type: 'item.started',
    item: { id: 'i0', type: 'command_execution', command: 'bash -lc ls', status: 'in_progress' },
  });
  assert.deepEqual(ev, { kind: 'command', label: '명령', detail: 'bash -lc ls', status: 'start' });
});

test('parseProgressEvent maps a clean command_execution completion → 완료 (success)', () => {
  const ev = new CodexCliAdapter().parseProgressEvent({
    type: 'item.completed',
    item: { id: 'i0', type: 'command_execution', command: 'git status', exit_code: 0, status: 'completed' },
  });
  assert.deepEqual(ev, { kind: 'command', label: '명령', detail: 'git status', status: 'success' });
});

test('parseProgressEvent maps a non-zero command_execution completion → 실패 (error)', () => {
  const ev = new CodexCliAdapter().parseProgressEvent({
    type: 'item.completed',
    item: { id: 'i0', type: 'command_execution', command: 'npm test', exit_code: 1, status: 'completed' },
  });
  assert.equal(ev.status, 'error');
  assert.equal(ev.kind, 'command');
  assert.equal(ev.detail, 'npm test');
});

test('parseProgressEvent labels an MCP tool call by server:tool', () => {
  const ev = new CodexCliAdapter().parseProgressEvent({
    type: 'item.started',
    item: { id: 'i1', type: 'mcp_tool_call', server: 'awb', tool: 'add_comment', status: 'in_progress' },
  });
  assert.deepEqual(ev, { kind: 'tool', label: 'awb:add_comment', detail: '', status: 'start' });
});

test('parseProgressEvent marks an MCP tool call with error → 실패', () => {
  const ev = new CodexCliAdapter().parseProgressEvent({
    type: 'item.completed',
    item: { id: 'i1', type: 'mcp_tool_call', server: 'awb', tool: 'get_ticket', error: 'boom' },
  });
  assert.equal(ev.status, 'error');
  assert.equal(ev.label, 'awb:get_ticket');
});

test('parseProgressEvent EXCLUDES send_chat_room_message (the reply itself)', () => {
  const adapter = new CodexCliAdapter();
  for (const type of ['item.started', 'item.completed']) {
    assert.equal(
      adapter.parseProgressEvent({
        type,
        item: { type: 'mcp_tool_call', server: 'awb', tool: 'send_chat_room_message', error: null },
      }),
      null,
    );
  }
});

test('parseProgressEvent EXCLUDES agent_message / reasoning / todo_list noise', () => {
  const adapter = new CodexCliAdapter();
  assert.equal(
    adapter.parseProgressEvent({ type: 'item.completed', item: { type: 'agent_message', text: 'hi' } }),
    null,
  );
  assert.equal(
    adapter.parseProgressEvent({ type: 'item.completed', item: { type: 'reasoning', text: '...' } }),
    null,
  );
  assert.equal(
    adapter.parseProgressEvent({ type: 'item.started', item: { type: 'todo_list', items: [] } }),
    null,
  );
});

test('parseProgressEvent summarizes a file_change with multiple paths', () => {
  const ev = new CodexCliAdapter().parseProgressEvent({
    type: 'item.completed',
    item: {
      type: 'file_change',
      status: 'completed',
      changes: [{ path: 'src/a.ts', kind: 'update' }, { path: 'src/b.ts', kind: 'add' }],
    },
  });
  assert.equal(ev.kind, 'file');
  assert.equal(ev.label, '파일 변경');
  assert.equal(ev.detail, 'src/a.ts 외 1건');
  assert.equal(ev.status, 'success');
});

test('parseProgressEvent maps web_search → 웹 검색 with the query', () => {
  const ev = new CodexCliAdapter().parseProgressEvent({
    type: 'item.started',
    item: { type: 'web_search', query: 'nestjs sse' },
  });
  assert.deepEqual(ev, { kind: 'search', label: '웹 검색', detail: 'nestjs sse', status: 'start' });
});

test('parseProgressEvent maps turn.failed / error → 실패 with the message', () => {
  const adapter = new CodexCliAdapter();
  const a = adapter.parseProgressEvent({ type: 'turn.failed', error: { message: 'usage limit' } });
  assert.equal(a.status, 'error');
  assert.equal(a.detail, 'usage limit');
  const b = adapter.parseProgressEvent({ type: 'error', message: 'stream broke' });
  assert.equal(b.status, 'error');
  assert.equal(b.detail, 'stream broke');
});

test('parseProgressEvent returns null for envelope/noise/garbage events', () => {
  const adapter = new CodexCliAdapter();
  for (const raw of [
    { type: 'thread.started' },
    { type: 'turn.started' },
    { type: 'turn.completed' },
    { type: 'item.completed' }, // no item
    null,
    'not-an-object',
    { type: 'item.started', item: null },
  ]) {
    assert.equal(adapter.parseProgressEvent(raw), null);
  }
});

test('prepareCliHome replaces an inherited config symlink without modifying the operator target', async (t) => {
  const adapter = new CodexCliAdapter();
  const operatorHome = await freshDir('awb-codex-operator-');
  const agentHome = await freshDir('awb-codex-agent-');
  const operatorConfig = join(operatorHome, 'config.toml');
  const agentConfig = join(agentHome, 'config.toml');
  const originalOperatorText = 'model = "gpt-5.4"\n';
  await fsp.writeFile(operatorConfig, originalOperatorText);
  try {
    await fsp.symlink(operatorConfig, agentConfig, 'file');
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EACCES') {
      t.skip(`file symlinks unavailable: ${err.code}`);
      return;
    }
    throw err;
  }

  await adapter.prepareCliHome(agentHome, null, {
    url: 'https://awb.example.com',
    apiKey: 'key',
  });

  assert.equal((await fsp.lstat(agentConfig)).isSymbolicLink(), false);
  assert.equal(await fsp.readFile(operatorConfig, 'utf8'), originalOperatorText);
  const { config } = await readConfig(agentHome);
  assert.equal(config.model, 'gpt-5.4');
  assert.equal(config.mcp_servers.awb.required, true);
});

// ── MCP transport validation (ticket 40d18474) ──────────────────────────────
// codex aborts config loading with `invalid transport in mcp_servers.<name>`
// (exit 1 → silent subagent exit) for any server it can't resolve to a
// transport. Incident 26a92722: a managed codex reviewer died twice this way.

test('CODEX_MCP_TRANSPORTS is the codex-supported allow-list', () => {
  assert.deepEqual([...CODEX_MCP_TRANSPORTS], ['stdio', 'streamable_http']);
});

test('validateCodexMcpServers accepts url (streamable_http), command (stdio) and explicit supported transports', () => {
  assert.doesNotThrow(() =>
    validateCodexMcpServers(
      {
        mcp_servers: {
          awb: { url: 'https://awb.example/mcp', bearer_token_env_var: 'AWB_API_KEY', required: true },
          host: { command: '/usr/bin/node', args: ['main.js', 'mcp-host'] },
          extra: { transport: 'streamable_http', url: 'https://extra.example' },
        },
      },
      '/home/agent/config.toml',
    ),
  );
});

test('validateCodexMcpServers treats a config without mcp_servers as vacuously valid', () => {
  for (const c of [{}, { model: 'gpt-5.4' }, null, undefined, { mcp_servers: null }]) {
    assert.doesNotThrow(() => validateCodexMcpServers(c, '/c'), `vacuous: ${JSON.stringify(c)}`);
  }
});

test('validateCodexMcpServers rejects a transport-less awb (the invalid-transport incident 26a92722)', () => {
  // A headers-only awb — exactly what the always-injected
  // `-c mcp_servers.awb.http_headers` override manufactures when config.toml
  // carries no complete awb — has neither url nor command.
  assert.throws(
    () =>
      validateCodexMcpServers(
        { mcp_servers: { awb: { http_headers: { 'X-AWB-Client-Type': 'managed-subagent' } } } },
        '/home/agent/config.toml',
      ),
    (err) => {
      assert.ok(err instanceof InvalidMcpTransportError, 'InvalidMcpTransportError');
      assert.match(err.message, /mcp_servers\.awb/, 'names the offending server key');
      assert.match(err.message, /\/home\/agent\/config\.toml/, 'names the config path');
      assert.match(err.message, /stdio, streamable_http/, 'lists the allowed transports');
      return true;
    },
  );
});

test('validateCodexMcpServers rejects an explicit transport outside the allow-list', () => {
  for (const bad of ['http', 'sse', 'ws', 'streamablehttp']) {
    assert.throws(
      () => validateCodexMcpServers({ mcp_servers: { awb: { transport: bad, url: 'https://x' } } }, '/c'),
      (err) => {
        assert.ok(err instanceof InvalidMcpTransportError, `InvalidMcpTransportError for ${bad}`);
        assert.ok(err.message.includes(`transport = "${bad}"`), `echoes the bad value ${bad}`);
        assert.match(err.message, /stdio, streamable_http/, 'lists the allowed transports');
        return true;
      },
    );
  }
});

test('validateCodexMcpServers rejects an explicit transport inconsistent with its fields', () => {
  assert.throws(
    () => validateCodexMcpServers({ mcp_servers: { awb: { transport: 'streamable_http' } } }, '/c'),
    (err) => err instanceof InvalidMcpTransportError && /requires a "url"/.test(err.message),
  );
  assert.throws(
    () => validateCodexMcpServers({ mcp_servers: { host: { transport: 'stdio' } } }, '/c'),
    (err) => err instanceof InvalidMcpTransportError && /requires a "command"/.test(err.message),
  );
  // A non-table entry is rejected too.
  assert.throws(
    () => validateCodexMcpServers({ mcp_servers: { junk: 'nope' } }, '/c'),
    (err) => err instanceof InvalidMcpTransportError
      && /mcp_servers\.junk/.test(err.message)
      && err.serverKey === 'junk', // structured key survives for a NON-awb server too (ticket da4358ee review round 2)
  );
});

test('prepareCliHome writes a valid awb transport even when the per-agent apiKey is absent (root cause of 26a92722)', async () => {
  // The awb block never embeds the key (bearer comes from the AWB_API_KEY env
  // var), so an absent apiKey must NOT drop awb — otherwise the spawn-time
  // `-c mcp_servers.awb.http_headers` override manufactures a transport-less
  // awb and codex aborts config loading. Isolate CODEX_HOME so no operator
  // config is inherited.
  const adapter = new CodexCliAdapter();
  const home = await freshDir();
  process.env.CODEX_HOME = await freshDir('awb-codex-emptymain-');

  await adapter.prepareCliHome(home, null, { url: 'https://awb.example.com', apiKey: '' });

  const { config } = await readConfig(home);
  assert.equal(config.mcp_servers.awb.url, 'https://awb.example.com/mcp');
  assert.equal(config.mcp_servers.awb.required, true);
  assert.equal(typeof config.mcp_servers.host.command, 'string');
});

test('prepareCliHome refuses (without overwriting) when an inherited MCP server has no resolvable transport', async () => {
  // A preserved operator server with neither url nor command must be caught
  // before codex is handed the config — as a clear InvalidMcpTransportError,
  // and the original file must stay intact (validation precedes the write).
  const adapter = new CodexCliAdapter();
  const home = await freshDir();
  process.env.CODEX_HOME = await freshDir('awb-codex-emptymain-');
  const configPath = join(home, 'config.toml');
  const broken = ['[mcp_servers.legacy]', 'http_headers = { "X-Trace" = "1" }', ''].join('\n');
  await fsp.writeFile(configPath, broken);

  await assert.rejects(
    adapter.prepareCliHome(home, null, { url: 'https://awb.example.com', apiKey: 'k' }),
    (err) => err instanceof InvalidMcpTransportError && /mcp_servers\.legacy/.test(err.message),
  );
  assert.equal(await fsp.readFile(configPath, 'utf8'), broken);
});


test('runtime template effort is passed as a quoted Codex config override', () => {
  const adapter = new CodexCliAdapter();
  const descriptor = adapter.buildOneshotSpawn({ rolePrompt: '', taskText: 'test', mcpConfigPath: null, effort: 'xhigh' });
  assert.ok(descriptor.args.includes('model_reasoning_effort="xhigh"'));
  const defaultRun = adapter.buildOneshotSpawn({ rolePrompt: '', taskText: 'test', mcpConfigPath: null });
  assert.equal(defaultRun.args.some((a) => a.startsWith('model_reasoning_effort=')), false);
});

test('subscription preparation preserves Codex token rotation until the AWB credential changes', async () => {
  const home = await freshDir();
  const adapter = new CodexCliAdapter();
  const source = JSON.stringify({ tokens: { account_id: 'account-a', refresh_token: 'original' }, last_refresh: '2026-09-01T00:00:00Z' });
  const credential = { provider: 'codex_subscription', fields: { auth_json: source } };
  await adapter.prepareCliHome(home, credential);
  const refreshed = JSON.stringify({ tokens: { account_id: 'account-a', refresh_token: 'rotated' }, last_refresh: '2026-09-02T00:00:00Z' });
  await fsp.writeFile(join(home, 'auth.json'), refreshed);
  // A new adapter instance models a manager restart as well as a new session.
  await new CodexCliAdapter().prepareCliHome(home, credential);
  assert.equal(await fsp.readFile(join(home, 'auth.json'), 'utf8'), refreshed);

  const replacement = JSON.stringify({ tokens: { account_id: 'account-a', refresh_token: 'new-login' }, last_refresh: '2026-09-03T00:00:00Z' });
  await adapter.prepareCliHome(home, { ...credential, fields: { auth_json: replacement } });
  assert.equal(await fsp.readFile(join(home, 'auth.json'), 'utf8'), replacement);
  await fsp.unlink(join(home, 'auth.json'));
  await adapter.prepareCliHome(home, { ...credential, fields: { auth_json: replacement } });
  assert.equal(await fsp.readFile(join(home, 'auth.json'), 'utf8'), replacement, 'a missing file is seeded again');

  await adapter.prepareCliHome(home, { provider: 'codex_api_key', fields: { api_key: 'api-key' } });
  await assert.rejects(fsp.stat(join(home, 'auth.json')), { code: 'ENOENT' });
  await assert.rejects(fsp.stat(join(home, 'awb-auth-source.sha256')), { code: 'ENOENT' });
});

test('subscription preparation adopts a newer private auth file only for the same account', async () => {
  const adapter = new CodexCliAdapter();
  const source = JSON.stringify({ tokens: { account_id: 'account-a', refresh_token: 'original' }, last_refresh: '2026-09-01T00:00:00Z' });
  for (const accountId of ['account-a', 'account-b']) {
    const home = await freshDir();
    const local = JSON.stringify({ tokens: { account_id: accountId, refresh_token: 'rotated' }, last_refresh: '2026-09-02T00:00:00Z' });
    await fsp.writeFile(join(home, 'auth.json'), local);
    await adapter.prepareCliHome(home, { provider: 'codex_subscription', fields: { auth_json: source } });
    assert.equal(await fsp.readFile(join(home, 'auth.json'), 'utf8'), accountId === 'account-a' ? local : source);
  }
});

// 회전한 사본과 AWB 사본 중 최신이 이긴다(rotating-login-sync.ts). 예전에는 AWB 사본이 바뀌기만 하면
// 무조건 덮었고, 바뀌지 않으면 죽은 사본도 영원히 지켰다 — 다른 호스트의 회전을 받을 길이 없었다.
test('subscription preparation takes the newest login whichever side holds it', async () => {
  const adapter = new CodexCliAdapter();
  const login = (lastRefresh, refresh) => JSON.stringify({ tokens: { account_id: 'account-a', refresh_token: refresh }, last_refresh: lastRefresh });
  const original = login('2026-11-25T03:08:45Z', 'original');
  const credential = (auth) => ({ credential_id: 'cred-1', provider: 'codex_subscription', fields: { auth_json: auth } });
  const sha = (text) => createHash('sha256').update(text).digest('hex');

  // 이 호스트는 원본 그대로인데 다른 호스트가 회전해 AWB 에 올렸다 → AWB 것을 받는다.
  const stale = await freshDir();
  await adapter.prepareCliHome(stale, credential(original));
  const elsewhere = login('2026-12-05T03:04:14.376811800Z', 'rotated-elsewhere');
  await adapter.prepareCliHome(stale, credential(elsewhere));
  assert.equal(await fsp.readFile(join(stale, 'auth.json'), 'utf8'), elsewhere);
  assert.equal(await fsp.readFile(join(stale, 'awb-auth-source.sha256'), 'utf8'), sha(elsewhere));

  // 이 호스트가 더 최근에 회전했고 AWB 는 그보다 오래된 다른 호스트의 회전을 들고 있다 → 내 것을 지킨다.
  const ahead = await freshDir();
  await adapter.prepareCliHome(ahead, credential(original));
  const mine = login('2026-12-05T03:05:31Z', 'rotated-here');
  await fsp.writeFile(join(ahead, 'auth.json'), mine);
  await adapter.prepareCliHome(ahead, credential(login('2026-12-05T03:05:10Z', 'rotated-elsewhere')));
  assert.equal(await fsp.readFile(join(ahead, 'auth.json'), 'utf8'), mine);
  // stamp 는 AWB 가 지금 들고 있는 사본이다 — 다르므로 동기화가 내 사본을 올린다.
  assert.equal(await fsp.readFile(join(ahead, 'awb-auth-source.sha256'), 'utf8'), sha(login('2026-12-05T03:05:10Z', 'rotated-elsewhere')));

  // 반쯤 쓰인(읽을 수 없는) 사본은 AWB 것으로 바꾼다.
  const torn = await freshDir();
  await adapter.prepareCliHome(torn, credential(original));
  await fsp.writeFile(join(torn, 'auth.json'), '{"tokens":');
  await adapter.prepareCliHome(torn, credential(original));
  assert.equal(await fsp.readFile(join(torn, 'auth.json'), 'utf8'), original);
});

test('discardRejectedLogin removes only a subscription login AWB placed', async () => {
  const adapter = new CodexCliAdapter();
  const home = await freshDir();
  await adapter.prepareCliHome(home, { credential_id: 'cred-1', provider: 'codex_subscription', fields: { auth_json: '{"tokens":{}}' } });
  assert.equal(await adapter.discardRejectedLogin(home), true);
  await assert.rejects(fsp.stat(join(home, 'auth.json')), { code: 'ENOENT' });
  assert.equal(await adapter.discardRejectedLogin(home), false, 'nothing left to drop');

  // 운영자 홈에서 물려받은 링크(credential 없는 모드)는 건드리지 않는다.
  const operator = await freshDir();
  const inherited = await freshDir();
  await fsp.writeFile(join(operator, 'auth.json'), 'operator auth');
  await fsp.symlink(join(operator, 'auth.json'), join(inherited, 'auth.json'));
  assert.equal(await adapter.discardRejectedLogin(inherited), false);
  assert.equal(await fsp.readFile(join(operator, 'auth.json'), 'utf8'), 'operator auth');
});

test('subscription preparation replaces an inherited auth symlink without touching operator auth', async () => {
  const operator = await freshDir();
  const home = await freshDir();
  const authPath = join(operator, 'auth.json');
  await fsp.writeFile(authPath, 'operator auth');
  await fsp.symlink(authPath, join(home, 'auth.json'));
  await new CodexCliAdapter().prepareCliHome(home, { provider: 'codex_subscription', fields: { auth_json: 'credential auth' } });
  assert.equal(await fsp.readFile(authPath, 'utf8'), 'operator auth');
  assert.equal((await fsp.lstat(join(home, 'auth.json'))).isSymbolicLink(), false);
});
