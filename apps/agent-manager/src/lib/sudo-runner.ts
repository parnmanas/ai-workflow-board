// 호스트에서 **권한 상승이 필요한 명령 하나**를 돌린다.
//
// 이 파일의 계약은 짧고, 그 짧음이 전부다:
//
//   1. argv 는 **호출자가 만든 것만** 받는다. 와이어에서 온 문자열을 여기로 흘려
//      보내면 커맨드 하나가 호스트에서 root 로 무엇이든 돌리는 통로가 된다.
//      (update_cli 는 cli-install-method 가 만든 argv 를, 승인형 경로는 서버가
//      보관한 **승인된 바로 그 argv** 를 다시 받아 와서 넘긴다.)
//   2. 비밀번호는 **stdin 으로만** 간다. argv 에도, env 에도, 디스크에도, 로그에도
//      절대 넣지 않는다 — argv/env 는 같은 호스트의 다른 프로세스가 /proc 로 읽는다.
//   3. 비밀번호는 **sudo 가 물을 때만** 쓴다. NOPASSWD 규칙이 있으면 sudo 는 묻지
//      않고 명령을 바로 띄우는데, 미리 써 둔 비밀번호는 그 명령의 stdin 으로 들어가
//      `tee` 면 파일에, `cat` 이면 출력에 그대로 남는다(sudo 1.9 · sudo-rs 0.2.13 실측).
//   4. 쓰고 나면 버퍼를 0으로 덮는다. (JS 문자열 자체는 V8 힙에 남아 GC 전까지
//      지울 수 없다 — 그래서 호출자는 문자열이 아니라 Buffer 를 넘기는 쪽이 낫고,
//      서버에서 받아 온 원문은 여기 들어오는 즉시 Buffer 로 바꾼다.)
//
// 묻는 순간은 프롬프트로 안다. `-p` 에 실행마다 새로 만든 표식을 넣고 stderr 에서
// 찾는다. sudo 1.9 는 표식만, sudo-rs 는 `[sudo: 표식] Password: ` 를 찍는다. 표식이
// **두 번째** 나오면 방금 쓴 비밀번호가 거절된 것이다 — 문구나 언어와 상관없이 맞는
// 판정이라, 명령이 우연히 "authentication failure" 를 출력해도 헷갈리지 않는다.
//
// `-k` 를 항상 붙인다: sudo 의 타임스탬프 캐시가 살아 있으면 **틀린 비밀번호로도**
// 명령이 성공해 버려서, "이 비밀번호가 맞는가" 를 이 함수가 판정할 수 없게 된다.
// 매번 실제로 인증하게 만들어야 결과가 정직하다.

import { randomBytes } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import crossSpawn from 'cross-spawn';

/** 권한 상승 명령의 상한. npm 재설치·snap refresh 가 들어오므로 넉넉히 잡되,
 *  무한정 기다려 커맨드 ack 를 붙잡아 두지는 않는다. */
export const SUDO_TIMEOUT_MS = 10 * 60 * 1000;
/** 이만큼 지나도 묻지 않으면 비밀번호가 필요 없는 명령으로 보고 stdin 을 닫는다. 안
 *  닫으면 stdin 을 읽는 명령이 상한까지 멈춰 있는다. 지문 인식 등이 먼저 시도되는
 *  장비에서는 프롬프트가 늦으므로 넉넉히 둔다. */
export const SUDO_PROMPT_WAIT_MS = 45 * 1000;
/** 남기는 출력의 상한. 앞뒤를 남긴다 — 왜 실패했는지는 보통 끝에 있다. */
export const SUDO_OUTPUT_CHARS = 200_000;

export type SudoFailure =
  /** 비밀번호가 틀렸다. 운영자에게 다시 묻는 것 외에 할 일이 없다. */
  | 'bad_password'
  /** 비밀번호는 맞지만 이 사용자가 그 명령을 sudo 로 돌릴 권한이 없다. */
  | 'not_permitted'
  /** 이 호스트에 sudo 가 없다(Windows 포함). */
  | 'no_sudo'
  | 'timeout'
  /** 인증은 통과했고 명령 자체가 0 이 아닌 코드로 끝났다. */
  | 'command_failed';

export interface SudoRunResult {
  ok: boolean;
  /** 합쳐진 stdout+stderr. sudo 의 프롬프트는 뺀다. */
  output: string;
  reason: SudoFailure | null;
}

export interface SudoRunDeps {
  /** 테스트가 갈아끼운다. 실제 구현은 cross-spawn. */
  spawn?: typeof crossSpawn;
  timeoutMs?: number;
  promptWaitMs?: number;
  platform?: NodeJS.Platform;
}

/** sudo 가 stderr 에 남기는 말. 두 번 묻기 전에 끝난 거절(재시도 1회로 설정된 sudo)과
 *  권한 없음은 이것으로만 안다. sudo 1.9 의 영어·한국어와 sudo-rs 의 실제 문구다. */
const BAD_PASSWORD_RE =
  /^sudo: .*(incorrect password attempt|no password was provided|a password is required|Authentication failed|Authentication required but not attempted|incorrect authentication attempts|잘못된 암호 입력 시도|암호가 필요합니다|인증 실패)/im;
const NOT_PERMITTED_RE =
  /^(Sorry, user \S+ (is not allowed to execute|may not run)|\S+ is not in the sudoers file|sudo: I'm sorry |죄송하지만,? \S+ 사용자는 |\S+은\(는\) sudoers 파일에 없습니다)/im;
/** PAM 모듈이 자기 프롬프트를 고집하면 우리 표식이 나오지 않는다. 비밀번호를 묻다 멈춘 줄로 안다. */
const OTHER_PROMPT_RE = /(password|passphrase|passcode|암호|비밀번호|パスワード|密码|口令)[^\n]*[:：]\s*$/i;

function classify(code: number | null, prompts: number, stderr: string): SudoFailure | null {
  if (code === 0) return null;
  if (prompts > 1 || BAD_PASSWORD_RE.test(stderr)) return 'bad_password';
  return NOT_PERMITTED_RE.test(stderr) ? 'not_permitted' : 'command_failed';
}

/** 앞뒤 절반씩만 남기는 출력. root 로 로그를 통째로 뽑아도 매니저 메모리와 결과 보고가 버틴다. */
function clippedOutput() {
  const half = SUDO_OUTPUT_CHARS / 2;
  let head = '';
  let tail = '';
  let dropped = 0;
  const trim = (keep: number) => {
    dropped += tail.length - keep;
    tail = tail.slice(-keep);
  };
  return {
    add(text: string) {
      const room = half - head.length;
      head += text.slice(0, room);
      tail += text.slice(room);
      if (tail.length > 2 * half) trim(half);
    },
    toString() {
      if (tail.length > half) trim(half);
      return dropped ? `${head}\n[… ${dropped} characters left out …]\n${tail}` : head + tail;
    },
  };
}

/**
 * `sudo -S -k -p <표식> -- <cmd> <args...>` 를 돌린다. 절대 throw 하지 않는다.
 *
 * `password` 는 sudo 가 물을 때 Buffer 로 stdin 에 쓰고 0으로 덮는다. 호출자는
 * 이 함수가 돌아온 뒤 자기 쪽 참조도 버려야 한다.
 */
export async function runWithSudo(
  argv: { cmd: string; args: string[] },
  password: string,
  deps: SudoRunDeps = {},
): Promise<SudoRunResult> {
  const platform = deps.platform ?? process.platform;
  if (platform === 'win32') {
    return {
      ok: false,
      output: '',
      reason: 'no_sudo',
    };
  }

  const spawn = deps.spawn ?? crossSpawn;
  const timeoutMs = deps.timeoutMs ?? SUDO_TIMEOUT_MS;
  // `%` 는 sudo 가 프롬프트에서 치환하므로 쓰지 않는다.
  const mark = `awb-${randomBytes(8).toString('hex')}:`;
  const promptText = new RegExp(`\\[sudo: ${mark}\\][^\\n]*\\n?|${mark}`, 'g');

  return new Promise<SudoRunResult>((resolve) => {
    // `--` 뒤부터가 실행할 명령이다. 이게 없으면 argv 의 선행 `-x` 가 sudo 자신의
    // 옵션으로 먹혀서, 호출자가 만든 명령과 실제로 도는 명령이 달라진다.
    const child = spawn('sudo', ['-S', '-k', '-p', mark, '--', argv.cmd, ...argv.args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: process.env,
    });

    const output = clippedOutput();
    // 묻고 거절하는 말은 명령이 시작되기 전에 나오므로 stderr 의 앞부분만 보면 된다.
    let stderr = '';
    let prompts = 0;
    let stdinOpen = true;
    let settled = false;
    const finish = (result: SudoRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(promptTimer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      finish({ ok: false, output: `${output}\n[timeout after ${timeoutMs}ms]`.replace(promptText, '').trim(), reason: 'timeout' });
    }, timeoutMs);

    // 비밀번호는 여기서만 프로세스 밖으로 나간다. 쓰고 즉시 덮는다.
    const endStdin = (secret?: Buffer) => {
      if (!stdinOpen) return;
      stdinOpen = false;
      clearTimeout(promptTimer);
      try {
        child.stdin?.end(secret, () => secret?.fill(0));
      } catch {
        secret?.fill(0);
        /* stdin 이 이미 닫혔으면 sudo 가 인증 실패로 끝낼 것이고 아래에서 분류된다. */
      }
    };
    const promptTimer = setTimeout(() => endStdin(), deps.promptWaitMs ?? SUDO_PROMPT_WAIT_MS);

    const read = (stream: NodeJS.ReadableStream | null, onText: (text: string) => void) => {
      const decoder = new StringDecoder('utf8');
      stream?.on('data', (chunk) => onText(decoder.write(Buffer.from(chunk))));
    };
    read(child.stdout, (text) => output.add(text));
    read(child.stderr, (text) => {
      output.add(text);
      if (stderr.length > 64 * 1024) return;
      stderr += text;
      prompts = stderr.split(mark).length - 1;
      if (stdinOpen && (prompts > 0 || OTHER_PROMPT_RE.test(stderr))) endStdin(Buffer.from(`${password}\n`, 'utf8'));
    });
    // sudo 가 묻지 않고 끝나면 쓰는 도중에 파이프가 닫힐 수 있다. 결과는 'close' 가 말한다.
    child.stdin?.on('error', () => {});
    child.on('error', (err: any) => {
      finish({
        ok: false,
        output: `[spawn error: ${err?.message ?? err}]`,
        reason: err?.code === 'ENOENT' ? 'no_sudo' : 'command_failed',
      });
    });
    child.on('close', (code) => {
      const reason = classify(code, prompts, stderr.replace(promptText, ''));
      finish({ ok: reason === null, output: output.toString().replace(promptText, '').trim(), reason });
    });
  });
}
