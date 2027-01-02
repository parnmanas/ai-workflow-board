// Rules for the MCP servers an account adds to its sessions and runs (docs/session-mcp-servers.md): what may be saved,
// what its owner sees again, and how a value that stayed hidden in the form is kept.
//
// Run: node --test test/account-mcp-servers.test.mjs (needs dist)

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MCP_LIMITS,
  mcpServerDefinition,
  mcpServerDefinitionView,
  mcpServerName,
  parseMcpServerDefinition,
} from '../dist/common/account-mcp-servers.js';

const TOKEN = 'Bearer abcdefghijkl';
const http = (over = {}) => ({ transport: 'http', url: 'https://mcp.example.test/mcp', headers: [{ name: 'Authorization', value: TOKEN }], ...over });
const stdio = (over = {}) => ({ transport: 'stdio', command: 'uv', args: ['run', 'server.py'], env: [{ name: 'API_TOKEN', value: 'secret-value-1' }], ...over });
const refused = (code, field = null) => (error) => {
  assert.equal(error.code, code, error.message);
  assert.equal(error.field, field);
  return true;
};
const codeOf = (fn) => { try { fn(); return null; } catch (error) { return error.code; } };

describe('the name', () => {
  it('is what every CLI can put into a tool name', () => {
    assert.equal(mcpServerName('  My-Server '), 'my-server');
    for (const name of ['a', 'a-b', 'a_b-2', 'x'.repeat(MCP_LIMITS.name)]) assert.equal(mcpServerName(name), name);
    for (const name of ['', ' ', '-a', 'a-', 'a__b', 'a.b', 'a b', '한글', 'x'.repeat(MCP_LIMITS.name + 1), null, 3]) {
      assert.equal(codeOf(() => mcpServerName(name)), 'name_invalid', String(name));
    }
  });

  it('is not one a session already has', () => {
    for (const name of ['awb', 'host', 'Workspace', 'computer-use', 'claude-in-chrome']) {
      assert.equal(codeOf(() => mcpServerName(name)), 'name_reserved', name);
    }
  });
});

describe('an address', () => {
  it('is saved with its headers, from the form or from an MCP settings file', () => {
    const wanted = { transport: 'http', url: 'https://mcp.example.test/mcp', headers: { Authorization: TOKEN } };
    assert.deepEqual(mcpServerDefinition(http()), wanted);
    assert.deepEqual(mcpServerDefinition(http({ url: ' https://mcp.example.test/mcp#part ', headers: { Authorization: ` ${TOKEN} ` } })), wanted);
    assert.deepEqual(mcpServerDefinition({ transport: 'sse', url: 'http://10.0.0.5:8080/sse?a=1' }),
      { transport: 'sse', url: 'http://10.0.0.5:8080/sse?a=1', headers: {} });
  });

  it('has to lead somewhere, without a login in it', () => {
    for (const url of ['', 'mcp.example.test', 'ftp://x/y', 'file:///etc/passwd', `https://x/${'a'.repeat(MCP_LIMITS.url)}`, 5]) {
      assert.equal(codeOf(() => mcpServerDefinition(http({ url }))), 'url_invalid', String(url).slice(0, 40));
    }
    assert.equal(codeOf(() => mcpServerDefinition(http({ url: 'https://me:pw@x.test/mcp' }))), 'url_has_login');
    assert.equal(codeOf(() => mcpServerDefinition({ transport: 'websocket', url: 'https://x.test' })), 'transport_invalid');
  });

  it('takes header names and values that can be sent, each once', () => {
    const header = (name, value = 'v') => () => mcpServerDefinition(http({ headers: [{ name, value }] }));
    assert.throws(header('X Key'), refused('header_invalid', 'X Key'));
    assert.throws(header(''), refused('header_invalid', ''));
    assert.throws(header('Content-Type'), refused('header_reserved', 'Content-Type'));
    assert.throws(header('X-Key', ''), refused('value_required', 'X-Key'));
    assert.throws(header('X-Key', 'a\nX-Other: b'), refused('value_invalid', 'X-Key'));
    assert.throws(header('X-Key', '비밀'), refused('value_invalid', 'X-Key'));
    assert.throws(header('X-Key', 'x'.repeat(MCP_LIMITS.value + 1)), refused('value_invalid', 'X-Key'));
    assert.throws(() => mcpServerDefinition(http({ headers: [{ name: 'X-Key', value: 'a' }, { name: 'x-key', value: 'b' }] })), refused('name_twice', 'x-key'));
    assert.equal(codeOf(() => mcpServerDefinition(http({ headers: 'Authorization: x' }))), 'header_invalid');
    assert.equal(codeOf(() => mcpServerDefinition(http({ headers: [{ name: 'X-Key' }] }))), 'header_invalid');
    assert.equal(codeOf(() => mcpServerDefinition(http({ headers: Array.from({ length: MCP_LIMITS.pairs + 1 }, (_, i) => ({ name: `X-${i}`, value: 'v' })) }))), 'too_many');
  });
});

describe('a command', () => {
  it('is saved with its arguments and variables', () => {
    assert.deepEqual(mcpServerDefinition(stdio()), { transport: 'stdio', command: 'uv', args: ['run', 'server.py'], env: { API_TOKEN: 'secret-value-1' } });
    assert.deepEqual(mcpServerDefinition({ transport: 'stdio', command: ' ~/bin/tool ' }), { transport: 'stdio', command: '~/bin/tool', args: [], env: {} });
  });

  it('is one line with text arguments and real variable names', () => {
    assert.equal(codeOf(() => mcpServerDefinition(stdio({ command: '  ' }))), 'command_required');
    assert.equal(codeOf(() => mcpServerDefinition(stdio({ command: 'a\nb' }))), 'command_invalid');
    assert.equal(codeOf(() => mcpServerDefinition(stdio({ args: 'run x' }))), 'command_invalid');
    assert.equal(codeOf(() => mcpServerDefinition(stdio({ args: [1] }))), 'command_invalid');
    assert.equal(codeOf(() => mcpServerDefinition(stdio({ args: Array(MCP_LIMITS.args + 1).fill('a') }))), 'command_invalid');
    assert.throws(() => mcpServerDefinition(stdio({ env: [{ name: 'A-B', value: 'x' }] })), refused('env_invalid', 'A-B'));
    assert.throws(() => mcpServerDefinition(stdio({ env: [{ name: 'A', value: 'x' }, { name: 'A', value: 'y' }] })), refused('name_twice', 'A'));
  });
});

it('placeholders are refused: each CLI would read them differently', () => {
  const headers = (value) => [{ name: 'Authorization', value }];
  assert.throws(() => mcpServerDefinition(http({ headers: headers('Bearer ${TOKEN}') })), refused('placeholder', 'Authorization'));
  assert.throws(() => mcpServerDefinition(http({ headers: headers('Bearer {env:TOKEN}') })), refused('placeholder', 'Authorization'));
  for (const input of [
    http({ url: 'https://${HOST}/mcp' }), stdio({ command: '${HOME}/tool' }), stdio({ args: ['--key', '${input:key}'] }),
    stdio({ args: ['{file:./key}'] }),
  ]) assert.equal(codeOf(() => mcpServerDefinition(input)), 'placeholder');
  // What only looks like one.
  assert.deepEqual(mcpServerDefinition(stdio({ args: ['-c', 'echo $HOME {a}'] })).args, ['-c', 'echo $HOME {a}']);
});

describe('values that are hidden in the form', () => {
  it('are shown in part only', () => {
    const view = mcpServerDefinitionView(mcpServerDefinition(http({ headers: [{ name: 'Authorization', value: TOKEN }, { name: 'X-Pin', value: '1234' }] })));
    assert.deepEqual(view.headers, [{ name: 'Authorization', value: 'Bear••••ijkl' }, { name: 'X-Pin', value: '••••••••' }]);
    assert.deepEqual([view.command, view.args, view.env], ['', [], []]);
    assert.ok(!JSON.stringify(mcpServerDefinitionView(mcpServerDefinition(stdio()))).includes('secret-value-1'));
  });

  it('stay as they were when they come back hidden', () => {
    const stored = mcpServerDefinition(http());
    const [header] = mcpServerDefinitionView(stored).headers;
    assert.deepEqual(mcpServerDefinition(http({ url: 'https://mcp.example.test/v2', headers: [{ ...header, name: 'authorization' }] }), stored).headers, { authorization: TOKEN });
    assert.deepEqual(mcpServerDefinition(http({ headers: [] }), stored).headers, {});
    assert.throws(() => mcpServerDefinition(http({ headers: [{ name: 'X-New', value: header.value }] }), stored), refused('value_required', 'X-New'));
    const command = mcpServerDefinition(stdio());
    assert.deepEqual(mcpServerDefinition(stdio({ args: ['x'], env: mcpServerDefinitionView(command).env }), command).env, { API_TOKEN: 'secret-value-1' });
  });

  it('do not follow the address to another site', () => {
    const stored = mcpServerDefinition(http());
    const { headers } = mcpServerDefinitionView(stored);
    for (const url of ['https://other.example.test/mcp', 'http://mcp.example.test/mcp', 'https://mcp.example.test:8443/mcp']) {
      assert.throws(() => mcpServerDefinition(http({ url, headers }), stored), refused('value_moved', 'Authorization'), url);
    }
    assert.deepEqual(mcpServerDefinition(http({ url: 'https://other.example.test/mcp' }), stored).headers, { Authorization: TOKEN }, 'typed again');
    // From a command to an address there is nothing to keep.
    assert.throws(() => mcpServerDefinition(http({ headers }), mcpServerDefinition(stdio())), refused('value_required', 'Authorization'));
  });
});

it('a stored definition is read back, and a damaged one is recognised', () => {
  for (const definition of [mcpServerDefinition(http()), mcpServerDefinition(stdio())]) {
    assert.deepEqual(parseMcpServerDefinition(JSON.stringify(definition)), definition);
  }
  for (const text of ['', 'null', '{}', '{"transport":"http","url":"x","headers":{}}', '{"transport":"http","url":"https://x","headers":{"a":1}}', '{"transport":"stdio","command":"x","args":"y","env":{}}']) {
    assert.equal(parseMcpServerDefinition(text), null, text);
  }
});
