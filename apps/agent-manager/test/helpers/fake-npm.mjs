// PATH 에 얹는 가짜 npm. 로직은 Node 스크립트 하나에 두고 플랫폼별로는 두 줄짜리 shim 만 만든다 —
// CI 의 agent-manager 잡은 ubuntu 와 windows 양쪽에서 이 테스트를 돌린다.

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';

/** `body` 는 CommonJS 로 도는 npm 본문이다(`args` = npm 뒤의 인자들). */
export function installFakeNpm(t, body, { onlyPath = false } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'awb-fake-npm-'));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const bin = join(base, 'bin');
  mkdirSync(bin);
  const script = join(base, 'npm.cjs');
  writeFileSync(script, `const args = process.argv.slice(2);\n${body}\n`, 'utf8');
  // exec: 한도를 넘긴 npm 을 끊을 때 셸만 죽고 본문이 남지 않게.
  writeFileSync(join(bin, 'npm'), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, 'utf8');
  chmodSync(join(bin, 'npm'), 0o755);
  writeFileSync(join(bin, 'npm.cmd'), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, 'utf8');
  setPath(t, onlyPath ? bin : [bin, process.env.PATH].join(delimiter));
  return { base, bin };
}

/** npm 이 없는 장비: 아무 실행 파일도 없는 폴더만 PATH 에 둔다. */
export function withoutNpm(t) {
  const empty = mkdtempSync(join(tmpdir(), 'awb-no-npm-'));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  setPath(t, empty);
}

function setPath(t, value) {
  const before = process.env.PATH;
  process.env.PATH = value;
  t.after(() => {
    process.env.PATH = before;
  });
}
