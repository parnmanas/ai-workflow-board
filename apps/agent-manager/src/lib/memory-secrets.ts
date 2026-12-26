// 메모리 파일의 비밀값 검사 — docs/memory.md "비밀값".
//
// AWB 는 호스트의 CLI 메모리를 사람 손을 거치지 않고 저장해 다른 호스트로 복사한다. 그래서 비밀번호·
// 토큰·키가 든 파일은 **이 장비를 떠나기 전에** 걸러야 한다: inventory 는 여기서 걸린 파일의 내용을
// 싣지 않고 종류만 알린다. 서버도 저장 직전에 같은 표로 한 번 더 본다
// (apps/server/src/modules/memory/memory-secrets.ts — 아래 표시 사이는 두 파일이 글자까지 같아야 하고
// test/memory-inventory.test.mjs 가 그것을 확인한다).
//
// 값만 잡는다. "토큰은 vault 에 있다", "`~/.config/x/token` 을 읽는다" 같은 **위치** 설명은 메모리에 흔하고
// 옮겨도 되는 내용이다. 커밋 SHA 같은 긴 16진수도 흔하므로 "길고 무작위해 보인다" 만으로는 잡지 않는다.

// <secret-patterns>
export interface SecretPattern {
  kind: string;
  re: RegExp;
  /** 걸린 문자열이 실제 값인지 한 번 더 본다(경로·자리표시를 뺀다). */
  accept?: (match: RegExpExecArray) => boolean;
}

/** 자리표시(`<token>`, `$TOKEN`, `xxxx`, `***`), 경로, 환경 변수 이름처럼 값이 아닌 것. */
function isStandIn(value: string): boolean {
  const v = value.replace(/[.,;:)\]}]+$/, '');
  if (/^[~/<$({[%]|^\.{1,2}\/|^[A-Za-z]:\\|^--?[a-z]/.test(v)) return true;
  if (/^(?:x+|\*+|\.+|-+|_+|…)$/i.test(v) || /[<>]|\*{2}|…|\(\)?$/.test(v)) return true;
  if (/^(?:redacted|removed|hidden|masked|secret|password|passwd|pass|pw|token|changeme|example|none|null|undefined|unknown|required|optional|true|false|todo|tbd|yes|no)$/i.test(v)) return true;
  // `DB_PASSWORD` 는 값이 담긴 변수의 이름이지 값이 아니다.
  if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(v)) return true;
  // 슬래시가 둘 이상이고 base64 표시(+, =)가 없으면 경로다.
  return (v.match(/\//g)?.length ?? 0) >= 2 && !/[+=]/.test(v);
}

/** 설명이 아니라 값처럼 보이나 — 따옴표도 주소 형식도 없는 자리에서 쓴다. */
function looksLikeValue(value: string): boolean {
  const v = value.replace(/[.,;:)\]}]+$/, '');
  if (v.length < 6 || isStandIn(v)) return false;
  // 글자만 있는 낱말은 값이 아니라 설명이다("password: stored in the vault").
  return /[0-9]/.test(v) || /[!@#%^&*+=]/.test(v);
}

/** 비밀번호를 가리키는 말. 낱말 경계를 두지 않는다 — `PGPASSWORD` · `DB_PASSWORD` · `adminPassword` 도 같은 말이다. */
const PASSWORD_WORD = '(?:password|passwd|passphrase|passcode|(?<![A-Za-z])(?:pwd|pw)|비밀번호|비번|암호)';
/** 키 · 토큰을 가리키는 말. `GITHUB_TOKEN` · `AWB_API_KEY` 도 같다. */
const KEY_WORD = '(?:api[_-]?key|access[_-]?key|secret[_-]?key|token|secret)';
/** 말과 값 사이에 낀 낱말 셋까지("password is the shared `…`"). 어디에 있다는 말이 끼면 뒤의 따옴표는 값이 아니라 장소다. */
const BETWEEN = '(?:\\s+(?!(?:in|at|on|from|by|via|with|under|inside|not|stored|kept|saved|read|set|named|called)\\b)(?:[A-Za-z]+|[가-힣]+(?<![에서의로를을]))){0,3}';

export const SECRET_PATTERNS: readonly SecretPattern[] = [
  { kind: 'anthropic_api_key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { kind: 'openai_api_key', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/g },
  { kind: 'awb_api_key', re: /\bawb_[A-Za-z0-9]{24,}\b/g },
  { kind: 'github_token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{40,}/g },
  { kind: 'gitlab_token', re: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  { kind: 'npm_token', re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { kind: 'aws_access_key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: 'slack_token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { kind: 'telegram_bot_token', re: /\b[0-9]{8,10}:AA[A-Za-z0-9_-]{30,}/g },
  { kind: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'private_key', re: /-----BEGIN (?:RSA |OPENSSH |EC |DSA |PGP |ENCRYPTED )?PRIVATE KEY-----/g },
  { kind: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { kind: 'bearer_token', re: /\bBearer\s+([A-Za-z0-9._~+/-]{24,}=*)/g, accept: (m) => looksLikeValue(m[1]) },
  { kind: 'otp_secret', re: /\botpauth:\/\/[^\s"'`<>]+secret=[A-Za-z2-7]{16,}/gi },
  // 주소에 든 비밀번호는 낱말 하나여도 값이다(`postgres://app:orange@…`).
  { kind: 'url_credentials', re: /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:@/"'`<>]{1,64}:([^\s:@/"'`<>]{3,})@[A-Za-z0-9.-]+/gi, accept: (m) => !isStandIn(m[1]) },
  {
    kind: 'password',
    re: new RegExp(`${PASSWORD_WORD}["'\`*]{0,3}\\s*(?:is|는|은)?\\s*[:=][*]{0,2}\\s*["'\`*]{0,3}([^\\s"'\`]{6,})`, 'gi'),
    accept: (m) => looksLikeValue(m[1]),
  },
  {
    // 콜론 없이 따옴표로 적은 값 — `password \`…\``, "비밀번호는 '…'". 따옴표가 값이라고 말해 주므로 낱말 하나여도 잡는다.
    kind: 'password',
    re: new RegExp(`${PASSWORD_WORD}(?:(?:\\s+(?:is|was|of)|는|은|가|이|\\s*[:=])${BETWEEN})?\\s*[:=]?\\s*["'\`]([^\\s"'\`]{4,})["'\`]`, 'gi'),
    accept: (m) => !isStandIn(m[1]),
  },
  { kind: 'password', re: /\bsshpass\s+-p\s*["'`]?([^\s"'`]{4,})/g, accept: (m) => !isStandIn(m[1]) },
  {
    kind: 'api_key',
    re: new RegExp(`${KEY_WORD}["'\`*]{0,3}\\s*[:=][*]{0,2}\\s*["'\`*]{0,3}([A-Za-z0-9_\\-./+=]{20,})`, 'gi'),
    accept: (m) => looksLikeValue(m[1]) && /[A-Za-z]/.test(m[1]),
  },
];

/** 이 글에 든 비밀값의 종류(중복 없이). 값은 돌려주지 않는다. */
export function secretKinds(text: string): string[] {
  const kinds: string[] = [];
  for (const pattern of SECRET_PATTERNS) {
    if (kinds.includes(pattern.kind)) continue;
    const re = new RegExp(pattern.re.source, pattern.re.flags);
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (!pattern.accept || pattern.accept(m)) {
        kinds.push(pattern.kind);
        break;
      }
      if (m[0].length === 0) re.lastIndex += 1;
    }
  }
  return kinds;
}
// </secret-patterns>
