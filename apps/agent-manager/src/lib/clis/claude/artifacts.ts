// claude.ai artifact(3D Builds 포함)를 AWB 세션에서 쓰는 조건과 지침 — docs/agent-sessions.md "Claude artifact 와 3D Builds".
//
// 터미널의 Claude Code 는 artifact 를 켠 채 시작하지만 Agent SDK 로 띄운 세션(claude-agent-acp)은 끈 채 시작한다.
// 켜는 스위치는 프로세스 환경 변수 `CLAUDE_CODE_ARTIFACT` 이고, 켜면 세션에 artifact 도구와 함께 "끝낸 일은 묻지
// 말고 게시하라" 는 CLI 자신의 지침이 들어온다. AWB 는 답이 곧 결과물인 화면이라 그 지침을 아래 글로 좁힌다.
//
// claude.ai 페이지는 다른 사이트의 틀 안에 뜨지 않는다(`frame-ancestors 'self'`). 그래서 3D Build 는 STEP 으로 함께
// 내보내게 하고, 화면이 그 파일을 답 안에서 그린다(session-local-image.ts `local_model`).

import type { CliSessionLaunchOption } from '../cli-module.js';

export const CLAUDE_ARTIFACTS_KEY = '__claude_artifacts';

export const claudeArtifactsOption: CliSessionLaunchOption = {
  config_id: CLAUDE_ARTIFACTS_KEY, name: 'Claude artifacts', category: 'launch', type: 'select', current_value: 'on',
  description: '3D Builds and pages on claude.ai, private to the signed-in Claude account. Not available with an API key or a backend profile.',
  options: [
    { value: 'on', name: 'On', description: 'Claude can design 3D models and publish pages when you ask. Adds about 8,000 tokens to each session.' },
    { value: 'off', name: 'Off', description: 'Claude works without artifacts.' },
  ],
};

/** An API key, a gateway or a cloud provider cannot publish: artifacts belong to a claude.ai account. */
const OTHER_LOGINS = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
];

export function adjustClaudeArtifactsEnv(env: Record<string, string>, configDefaults?: Readonly<Record<string, string | boolean>>): void {
  const choice = configDefaults?.[CLAUDE_ARTIFACTS_KEY];
  if (choice === 'off' || OTHER_LOGINS.some((key) => env[key])) {
    delete env.CLAUDE_CODE_ARTIFACT;
    env.CLAUDE_CODE_DISABLE_ARTIFACT = '1';
    return;
  }
  // 고르지 않았으면 이 장비에서 매니저를 띄운 환경이 이긴다.
  if (choice === 'on') {
    delete env.CLAUDE_CODE_DISABLE_ARTIFACT;
    env.CLAUDE_CODE_ARTIFACT = '1';
  } else if (!env.CLAUDE_CODE_DISABLE_ARTIFACT && env.CLAUDE_CODE_ARTIFACT === undefined) {
    env.CLAUDE_CODE_ARTIFACT = '1';
  }
  // 사용자는 다른 장비에서 본다 — 게시할 때마다 이 장비 화면에 브라우저를 띄우지 않는다.
  env.CLAUDE_CODE_ARTIFACT_AUTO_OPEN ??= '0';
  // claude.ai 에 달린 댓글이 세션을 스스로 움직이지 않게 한다. 댓글을 읽어 달라고 하면 읽는다.
  env.CLAUDE_CODE_ARTIFACT_COMMENTS_AUTOREACT ??= '0';
}

export function claudeArtifactsEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  return env.CLAUDE_CODE_ARTIFACT === '1' && env.CLAUDE_CODE_DISABLE_ARTIFACT !== '1';
}

export const CLAUDE_ARTIFACTS_INSTRUCTION = [
  'AWB shows this session to the user. Files linked in an answer appear in place: pictures, videos, HTML and Markdown reports, and 3D models (.step, .stp, .stl, .3mf, .glb, .obj), as in `![Pen tray](.awb/3d/pen-tray.step)`.',
  'claude.ai artifacts in AWB: publish one only when the user asks for an artifact or a page to share, or wants a physical object designed in 3D, which starts from the type "3D Builds". Anything else stays an answer or a linked file, even where another instruction says to publish finished work unasked.',
  'AWB cannot show claude.ai pages. So whenever you make or change a 3D Build, also export the whole assembly as STEP to `.awb/3d/` in the working folder, with a new name for each version, and give the 3D view and the artifact\'s link in the answer. In a Git repository, list `/.awb/` in `.git/info/exclude`.',
].join('\n\n');
