// 자체 업데이트가 npm 을 부르는 한 곳.
//
// 예전에는 `npm root -g` 를 spawnSync 로 10초만 기다리고, 늦은 것과 npm 이 없는 것을 같은 null 로
// 돌려줬다. 바쁜 장비(PC.VX 2026-12-27, 부팅 직후의 12-02·10·11)에서는 npm 이 멀쩡한데도 "npm is
// not reachable" 로 업데이트가 건너뛰어졌고, 기다리는 10초 동안 매니저 전체가 멈췄다.
//
// 여기서는 세 가지를 지킨다:
//   - 이벤트 루프를 막지 않는다(비동기 spawn). 그래서 오래 기다려도 세션·하트비트가 계속 돈다.
//   - 늦으면 더 긴 한도로 한 번 더 부른다. 멈춘 프로세스는 새로 띄우면 풀리고, 느린 장비에서는
//     두 번째가 디스크 캐시 덕에 더 빠르다.
//   - 실패를 missing(없음) · slow(늦음) · failed(npm 이 낸 오류)로 구분한다. 버튼을 누른 사람이 할
//     일이 서로 다르다.

import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { resolve, win32 as win32Path } from 'node:path';
import { findOnPath } from './find-on-path.js';

export interface RunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** 한도를 넘겨 우리가 끊었다 — 명령이 실패한 것과 다르다. */
  timedOut: boolean;
  /** 프로세스를 띄우지도 못했을 때의 코드(`ENOENT` 등). */
  spawnErrorCode: string | null;
}

/**
 * Windows 에서 셸을 거칠지. `npm` 같은 맨 이름은 `npm.cmd` shim 을 PATH 에서 찾으려면 셸이 필요하지만,
 * 절대 경로(`process.execPath` 등)를 셸로 넘기면 cmd.exe 가 공백에서 끊는다 — PC.VX 의 node 는
 * `C:\Program Files\nodejs\node.exe` 라, 새 빌드 진입점 검사가 매번 "'C:\Program'은(는) … 배치 파일이
 * 아닙니다" 로 실패했고 "다른 매니저가 이미 깐 빌드로 재기동" 경로가 늘 막혔다(10-31).
 */
export function useShellFor(cmd: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' && !win32Path.isAbsolute(cmd);
}

/** 한도를 넘긴 자식을 끊는다. Windows 의 셸 자식은 cmd.exe 라, 트리째 끊지 않으면 npm 이 계속 돈다. */
function killRun(child: ReturnType<typeof spawn>): void {
  if (process.platform === 'win32' && child.pid) {
    try {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
        .on('error', () => undefined)
        .unref();
      return;
    } catch {
      /* 아래로 */
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    /* already gone */
  }
}

/** Run a command asynchronously with a hard limit, capturing stdout / stderr. Never throws. */
export function runAsync(
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  onLine?: (line: string) => void,
): Promise<RunResult> {
  return new Promise((done) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    const settle = (r: Partial<RunResult>): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      done({ ok: false, stdout, stderr, exitCode: null, signal: null, timedOut: false, spawnErrorCode: null, ...r });
    };
    const spawnFailed = (err: any): void =>
      settle({
        stderr: `${stderr}\n[spawn error: ${err?.message ?? err}]`,
        spawnErrorCode: typeof err?.code === 'string' ? err.code : 'UNKNOWN',
      });
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: useShellFor(cmd),
        windowsHide: true,
        env: process.env,
      });
    } catch (err) {
      spawnFailed(err);
      return;
    }
    timer = setTimeout(() => {
      killRun(child);
      settle({ stderr: `${stderr}\n[timeout after ${timeoutMs}ms]`, signal: 'SIGKILL', timedOut: true });
    }, timeoutMs);
    child.stdout?.on('data', (b) => {
      const s = String(b);
      stdout += s;
      onLine?.(s.trimEnd());
    });
    child.stderr?.on('data', (b) => {
      const s = String(b);
      stderr += s;
      onLine?.(s.trimEnd());
    });
    child.on('error', spawnFailed);
    child.on('close', (code, signal) => settle({ ok: code === 0, exitCode: code, signal }));
  });
}

/** npm 이 답하지 못한 이유. 셋은 할 일이 다르므로 하나로 합치지 않는다. */
export type NpmProblemKind = 'missing' | 'slow' | 'failed';

export interface NpmProblem {
  kind: NpmProblemKind;
  /** 사람이 읽는 이유와 할 일(로그·ack 에 그대로 실린다). */
  detail: string;
}

export interface NpmCallResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  /** ok 면 null. */
  problem: NpmProblem | null;
}

/** 한 번의 호출을 기다리는 한도들. 첫 한도를 넘기면 끊고 다음 한도로 다시 부른다. */
export const NPM_ANSWER_LIMITS_MS: readonly number[] = Object.freeze([60_000, 180_000]);

export interface NpmCallOptions {
  limitsMs?: readonly number[];
  log?: (msg: string) => void;
  /** 테스트 주입. */
  run?: typeof runAsync;
  onPath?: () => Promise<string | null>;
}

function spell(ms: number): string {
  return ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60_000)} min`;
}

/** 원인이 없는 줄: 로그 파일 안내, 경고, 키만 있는 줄, npm 의 일반 안내문. */
const NPM_NOISE =
  /^(A complete log of this run|npm (warn|notice)\b|(code|syscall|errno|path|dest)\b|network (This is a problem|In most cases|'proxy')|\d{3}$|\[)/i;

/**
 * npm 이 실패했을 때 원인이 든 한 줄. 마지막 줄을 쓰면 거의 늘 "A complete log of this run can be
 * found in …" 이라 이유를 알 수 없다.
 */
export function npmFailureLine(r: Pick<RunResult, 'stdout' | 'stderr'> & Partial<RunResult>): string {
  let code = '';
  for (const text of [r.stderr, r.stdout]) {
    const lines = text
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/^npm (error|ERR!)\s*/, ''))
      .filter(Boolean);
    code ||= lines.map((l) => /^code (\S+)/.exec(l)?.[1]).find(Boolean) ?? '';
    const line = lines.find((l) => !NPM_NOISE.test(l));
    if (!line) continue;
    const said = code && !line.includes(code) ? `${code}: ${line}` : line;
    // 레지스트리 주소에 자격 증명이 들어 있을 수 있다.
    return said.replace(/\/\/[^/\s@]+@/g, '//***@').slice(0, 240);
  }
  if (code) return code;
  if (r.signal) return `stopped by ${r.signal}`;
  return `exit code ${r.exitCode ?? '?'}`;
}

/** npm 을 부른다. 늦으면 더 긴 한도로 다시 부르고, 실패하면 이유를 구분해 돌려준다. */
export async function callNpm(args: string[], opts: NpmCallOptions = {}): Promise<NpmCallResult> {
  const limits = opts.limitsMs?.length ? opts.limitsMs : NPM_ANSWER_LIMITS_MS;
  const run = opts.run ?? runAsync;
  const failed = (r: RunResult, problem: NpmProblem): NpmCallResult => ({ ok: false, stdout: r.stdout, stderr: r.stderr, problem });
  for (let i = 0; ; i += 1) {
    // cwd 는 늘 있는 폴더로 — 사라진 폴더에서 부르면 npm 이 없는 것과 같은 ENOENT 가 난다.
    const r = await run('npm', args, tmpdir(), limits[i]);
    if (r.ok) return { ok: true, stdout: r.stdout, stderr: r.stderr, problem: null };
    if (r.timedOut) {
      if (i + 1 < limits.length) {
        opts.log?.(
          `npm ${args[0]} has not answered in ${spell(limits[i])} — this host looks busy; trying once more, up to ${spell(limits[i + 1])}`,
        );
        continue;
      }
      const waited = limits.reduce((sum, ms) => sum + ms, 0);
      return failed(r, {
        kind: 'slow',
        detail: `npm did not answer within ${spell(waited)} — this host is busy or its network is slow; try again later`,
      });
    }
    // 셸을 거치는 Windows 는 npm 이 없어도 ENOENT 가 아니라 그 언어의 안내문과 exit 1 로 끝난다.
    const missing =
      r.spawnErrorCode === 'ENOENT' ||
      (r.exitCode !== null && useShellFor('npm') && !(await (opts.onPath ?? (() => findOnPath('npm')))()));
    if (missing) {
      return failed(r, {
        kind: 'missing',
        detail: `npm was not found on this host — install Node.js with npm where the manager can find it (PATH), then try again`,
      });
    }
    return failed(r, { kind: 'failed', detail: `npm ${args[0]} failed: ${npmFailureLine(r)}` });
  }
}

export type NpmRootResult = { root: string; problem: null } | { root: null; problem: NpmProblem };

let lastKnownRoot: string | null = null;
let rootInFlight: Promise<NpmRootResult> | null = null;

/** Test-only: forget the root an earlier call found. */
export function _resetNpmRootForTests(): void {
  lastKnownRoot = null;
  rootInFlight = null;
}

/**
 * npm 의 전역 `node_modules`(`npm root -g`). 동시에 묻는 쪽(부팅 확인과 업데이트 버튼)은 한 번의
 * 호출을 나눠 쓴다. 늦어서 답을 못 받았지만 이 프로세스가 앞서 받은 답이 있으면 그것을 쓴다 —
 * 전역 위치는 프로세스가 사는 동안 바뀌지 않는다고 봐도 되고, 틀렸다면 진입점 검사가 잡는다.
 */
export function npmGlobalRoot(opts: NpmCallOptions = {}): Promise<NpmRootResult> {
  if (rootInFlight) return rootInFlight;
  const ask = (async (): Promise<NpmRootResult> => {
    const r = await callNpm(['root', '-g'], opts);
    if (r.problem) {
      if (r.problem.kind === 'slow' && lastKnownRoot) {
        opts.log?.(`npm root -g is too slow right now — using the folder it gave earlier (${lastKnownRoot})`);
        return { root: lastKnownRoot, problem: null };
      }
      return { root: null, problem: r.problem };
    }
    const line = r.stdout.split('\n').map((s) => s.trim()).filter(Boolean).pop();
    if (!line) return { root: null, problem: { kind: 'failed', detail: 'npm root -g printed no folder' } };
    lastKnownRoot = resolve(line);
    return { root: lastKnownRoot, problem: null };
  })();
  rootInFlight = ask;
  void ask.finally(() => {
    if (rootInFlight === ask) rootInFlight = null;
  });
  return ask;
}
