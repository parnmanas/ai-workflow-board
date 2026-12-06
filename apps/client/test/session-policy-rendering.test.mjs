import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTranscript } from '../src/components/sessions/sessionTranscript.logic.ts';
import { DIRECT_WORK_POLICY } from '../../agent-manager/src/lib/ticket-creation-policy.ts';
import { HOST_AWB_MCP_INSTRUCTION, HOST_AWB_MCP_PREFERENCE } from '../../agent-manager/src/lib/awb-mcp-preference.ts';

const event = (text, id = 'history:1') => ({ id, seq: 1, type: 'user_prompt', turn_id: 't1', payload: { text }, created_at: '' });
test('policy history is invisible; combined and local user input is retained', () => {
  const prefix = `${DIRECT_WORK_POLICY}\n\nSession Git workflow: main. Working directory: /tmp/repo. Base branch: main.`;
  assert.deepEqual(buildTranscript([event(prefix)]), []);
  assert.equal(buildTranscript([event(`${prefix}\n\nFix login`)])[0].text, 'Fix login');
  assert.equal(buildTranscript([event(prefix, 'local:1')])[0].text, prefix);
  for (const instruction of [HOST_AWB_MCP_PREFERENCE, HOST_AWB_MCP_INSTRUCTION]) {
    const withHost = prefix.replace(DIRECT_WORK_POLICY, DIRECT_WORK_POLICY + '\n\n' + instruction);
    assert.deepEqual(buildTranscript([event(withHost)]), []);
    assert.equal(buildTranscript([event(withHost + '\n\nFix login')])[0].text, 'Fix login');
  }
});
