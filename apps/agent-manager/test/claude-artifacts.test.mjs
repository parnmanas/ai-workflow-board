// claude.ai artifact(3D Builds 포함)를 AWB 의 Claude 세션에서 쓰는 조건 — docs/agent-sessions.md.
//   1. 고르지 않으면 켜고, 끄면 도구도 지침도 없다. API 키·게이트웨이·클라우드 로그인에서는 켜지 않는다.
//   2. 게시해도 이 장비에 브라우저를 띄우지 않고, claude.ai 의 댓글이 세션을 스스로 움직이지 않는다.
//   3. 실행 옵션으로 알리고, 모르는 값은 거절한다.
import test from 'node:test';
import assert from 'node:assert/strict';

import { cliSessions } from '../dist/lib/clis/index.js';
import { CLAUDE_ARTIFACTS_INSTRUCTION } from '../dist/lib/clis/claude/artifacts.js';
import { sessionLaunchOptions, validateSessionLaunchOptions } from '../dist/lib/session-launch-options.js';

const claude = cliSessions('claude');
const start = (env = {}, defaults = {}) => {
  const next = { ...env };
  claude.adjustEnv(next, defaults);
  return { env: next, instruction: claude.systemInstructions.own(next) };
};

test('a Claude session starts with artifacts unless they are switched off', () => {
  const usual = start({ CLAUDE_CODE_OAUTH_TOKEN: 'fixture' });
  assert.equal(usual.env.CLAUDE_CODE_ARTIFACT, '1');
  assert.equal(usual.env.CLAUDE_CODE_ARTIFACT_AUTO_OPEN, '0', 'no browser window opens on the host');
  assert.equal(usual.env.CLAUDE_CODE_ARTIFACT_COMMENTS_AUTOREACT, '0', 'a comment on claude.ai does not start a turn');
  assert.equal(usual.instruction, CLAUDE_ARTIFACTS_INSTRUCTION);

  const off = start({}, { __claude_artifacts: 'off' });
  assert.deepEqual([off.env.CLAUDE_CODE_ARTIFACT, off.env.CLAUDE_CODE_DISABLE_ARTIFACT, off.instruction], [undefined, '1', '']);
  assert.equal(start({ CLAUDE_CODE_ARTIFACT: '1' }, { __claude_artifacts: 'off' }).env.CLAUDE_CODE_ARTIFACT, undefined, 'the choice wins over the host environment');
});

test('without a claude.ai login there are no artifacts, whatever was chosen', () => {
  for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) {
    const other = start({ [key]: 'fixture' }, { __claude_artifacts: 'on' });
    assert.deepEqual([other.env.CLAUDE_CODE_DISABLE_ARTIFACT, other.instruction], ['1', ''], key);
  }
});

test('the environment of the host decides only while nobody chose', () => {
  const disabled = { CLAUDE_CODE_DISABLE_ARTIFACT: '1' };
  assert.deepEqual([start(disabled).env.CLAUDE_CODE_ARTIFACT, start(disabled).instruction], [undefined, '']);
  assert.equal(start({ CLAUDE_CODE_ARTIFACT: '0' }).instruction, '');
  const chosen = start({ ...disabled, CLAUDE_CODE_ARTIFACT: '0', CLAUDE_CODE_ARTIFACT_AUTO_OPEN: '1' }, { __claude_artifacts: 'on' });
  assert.deepEqual([chosen.env.CLAUDE_CODE_ARTIFACT, chosen.env.CLAUDE_CODE_DISABLE_ARTIFACT, chosen.env.CLAUDE_CODE_ARTIFACT_AUTO_OPEN], ['1', undefined, '1']);
  assert.equal(chosen.instruction, CLAUDE_ARTIFACTS_INSTRUCTION);
});

test('only Claude offers the option, and only its two values are accepted', () => {
  const option = sessionLaunchOptions('claude').find((o) => o.config_id === '__claude_artifacts');
  assert.deepEqual([option.current_value, option.options.map((o) => o.value)], ['on', ['on', 'off']]);
  assert.ok(!sessionLaunchOptions('codex').some((o) => o.config_id === '__claude_artifacts'));
  validateSessionLaunchOptions('claude', { __claude_artifacts: 'off' });
  assert.throws(() => validateSessionLaunchOptions('claude', { __claude_artifacts: true }), /Unsupported/);
  assert.throws(() => validateSessionLaunchOptions('codex', { __claude_artifacts: 'on' }), /Unsupported/);
});
