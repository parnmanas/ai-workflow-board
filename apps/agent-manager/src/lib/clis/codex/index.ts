// Codex CLI 모듈. 어댑터는 `cli-adapters/codex.ts`.

import { homedir } from 'node:os';
import { join } from 'node:path';

import { CodexCliAdapter } from '../../cli-adapters/codex.js';
import { TIER_FLAG_PERMISSION_CAPABILITIES } from '../../permission-policy.js';
import { requestCapabilities } from '../../runtime/domain/capabilities.js';
import { defineCliModule } from '../cli-module.js';
import { codexMemory } from './memory.js';
import { oneshotCapabilities } from '../shared-capabilities.js';
import { codexLogin } from './login.js';
import { codexSessionStore } from './sessions.js';
import { resolveAcpAdapter } from '../bundled-acp.js';
import { codexCoreOverride } from './core-path.js';
import { log } from '../../logging.js';

export function resolveCodexHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME?.trim() || join(homedir(), '.codex');
}

function unixCandidates(home: string): string[] {
  return [
    join(home, '.npm-global/bin/codex'),
    join(home, '.bun/bin/codex'),
    join(home, '.local/bin/codex'),
    join(home, '.volta/bin/codex'),
    join(home, '.npm-packages/bin/codex'),
    join(home, 'node_modules/.bin/codex'),
    '/usr/local/bin/codex',
    '/opt/homebrew/bin/codex',
    '/usr/bin/codex',
  ];
}

function windowsCandidates(home: string): string[] {
  const appdata = process.env.APPDATA || join(home, 'AppData', 'Roaming');
  const localAppData = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local');
  const pkgBin = join(appdata, 'npm', 'node_modules', '@openai', 'codex', 'bin');
  return [
    join(pkgBin, 'codex.exe'),
    join(appdata, 'npm', 'codex.exe'),
    join(localAppData, 'Programs', 'openai', 'codex', 'codex.exe'),
    // npm 글로벌 설치는 형제 .exe 없이 이 배치 shim 만 ship 한다 — ticket e299c6b3
    // 의 대표 repro. .exe 가 없으면 selectBinary 가 이걸로 fallback 하고 cross-spawn
    // 이 인자를 escape 해 cmd.exe 로 실행한다.
    join(appdata, 'npm', 'codex.cmd'),
  ];
}

export const codexModule = defineCliModule({
  id: 'codex',
  label: 'Codex',
  transport: 'cli',
  capabilities: requestCapabilities(oneshotCapabilities(true, 'tokens', TIER_FLAG_PERMISSION_CAPABILITIES.tiers), { streaming: true }),
  createCliAdapter: () => new CodexCliAdapter(),

  binary: {
    name: 'codex',
    unixCandidates,
    windowsCandidates,
    delegationKey: 'codexBin',
    bootVersionProbe: true,
  },

  credentials: {
    prefix: 'codex_',
    providers: [
      { id: 'codex_subscription', label: 'Codex (Subscription)', fields: ['auth_json', 'config_toml'], required: ['auth_json'] },
      { id: 'codex_api_key', label: 'Codex (API Key)', fields: ['api_key'], required: ['api_key'] },
    ],
  },

  login: codexLogin,

  sessions: {
    launchOptions: [{
      config_id: '__permission_mode', name: 'Permissions and sandbox', category: 'launch', type: 'select', current_value: '',
      description: 'Applied through the Codex ACP approval mode before the first prompt.',
      options: [
        { value: 'read-only', name: 'Read only', description: 'Read files; changes and commands requiring additional access need approval.' },
        { value: 'agent', name: 'Agent (sandboxed)', description: 'Use the workspace sandbox with approval for additional access.' },
        { value: 'agent-full-access', name: '--dangerously-bypass-approvals-and-sandbox', description: 'Full access: disable approval prompts and sandbox restrictions for this session.' },
      ],
    }],
    async detect(_env, findOnPath) {
      return !!(await findOnPath('codex-acp')) || !!(await findOnPath('codex'));
    },
    async resolveAcpCommand(findOnPath) {
      // `@agentclientprotocol/codex-acp` 가 유지되는 어댑터다 — 설치된 codex CLI 와 같은
      // 세대의 코어를 번들해 최신 모델을 쓴다. zed-industries 것은 2026-07 에 archive 됐고
      // 옛 코어라 새 모델을 "requires a newer version of Codex" 로 거부한다.
      // 번들본 우선 — claude 와 같은 이유(bundled-acp.ts).
      // managed(운영자가 올린 것) / bundled 중 더 새 것 — bundled-acp.ts.
      const adapter = resolveAcpAdapter('@agentclientprotocol/codex-acp', 'codex-acp');
      if (adapter) return { command: adapter.command, args: adapter.args };
      const found = await findOnPath('codex-acp');
      return found ? { command: found, args: [] } : { command: 'npx', args: ['--yes', '@agentclientprotocol/codex-acp'] };
    },
    operatorHome: resolveCodexHome,
    storeSubdir: 'sessions',
    adjustEnv(env, configDefaults) {
      // codex-acp: 매니저 프로세스에는 브라우저가 없다 — ChatGPT 브라우저 로그인 auth
      // method 를 숨겨 어댑터가 장비의 codex 로그인(auth.json)이나 API 키만 쓰게 한다.
      if (env.NO_BROWSER === undefined) env.NO_BROWSER = '1';
      // Run the installed codex when it is newer than codex-acp's bundled core: OpenAI
      // lists new models (gpt-6.3-astra) only to newer clients. See core-path.ts.
      if (!env.CODEX_PATH) {
        const core = codexCoreOverride();
        if (core) {
          env.CODEX_PATH = core;
          log(`[codex-acp] using the installed codex ${core}: newer than the adapter's bundled core`);
        }
      }
      // codex-acp otherwise discards ACP MCP entries already present in config.toml.
      // The shared credential home contains an `awb` entry for managed runtimes;
      // each native session must override it with its own X-AWB-Session-Id headers.
      // Keep attribution in the process/session config, never in the shared home.
      env.DISABLE_MCP_CONFIG_FILTERING = 'true';
      // thread/resume chooses a model before ACP set_config_option can run.
      // Starting with the CLI default queues a misleading model-switch warning
      // (and switch instructions) even if we restore the saved model immediately.
      // CODEX_CONFIG is merged into both thread/start and thread/resume by the
      // adapter. Keep this per process: credential homes can serve many sessions.
      const overrides: Record<string, string> = {};
      const model = configDefaults?.model;
      const effort = configDefaults?.reasoning_effort;
      if (typeof model === 'string' && model.trim()) overrides.model = model;
      if (typeof effort === 'string' && effort.trim()) overrides.model_reasoning_effort = effort;
      if (Object.keys(overrides).length) {
        let config: unknown;
        try { config = env.CODEX_CONFIG ? JSON.parse(env.CODEX_CONFIG) : {}; }
        catch { throw new Error('CODEX_CONFIG must be a JSON object to apply saved Codex session settings.'); }
        if (!config || typeof config !== 'object' || Array.isArray(config)) {
          throw new Error('CODEX_CONFIG must be a JSON object to apply saved Codex session settings.');
        }
        env.CODEX_CONFIG = JSON.stringify({ ...config, ...overrides });
      }
    },
    // `systemInstructions` 를 선언하지 않는다. codex 의 `developer_instructions`(env `CODEX_CONFIG` 로 넣을 수 있다)는
    // **새 스레드에만** 적용되고 재개한 스레드는 처음 뜰 때의 지침을 그대로 쓴다(0.174 실측: resume 에 다른 값을 줘도
    // rollout 에 남지 않는다). operator 는 이미 있는 세션을 등록하는 것이라 언제나 재개 경로다 — 그래서 codex 는
    // 프로세스가 뜬 뒤 첫 턴 앞에 지침 전문을 붙인다(operator-instructions.ts).
    store: codexSessionStore,
    // codex 는 스레드마다 writer 잠금을 건다. 파일은 0바이트라 안에 주인 정보가 없고,
    // 그 스레드가 터미널이나 Codex 앱에서 열려 있으면 재개가
    // `thread … already has an active writer` 로 거절된다.
    lockRelativePath: (sessionId) => `thread-writer-locks/${sessionId}.lock`,
  },

  effort: { keys: ['model', 'effort'] },

  dispatch: {
    // codex 는 AWB MCP 를 오직 네이티브 config.toml 로만 붙인다 — 그 파일을 못 만들면
    // 조용히 망가지므로 등록 실패로 승격한다.
    cliHomePrepFatal: true,
  },

  memory: codexMemory,
});
