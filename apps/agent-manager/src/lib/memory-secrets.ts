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

/** 자리표시(`<token>`, `$TOKEN`, `xxxx`, `***`)나 경로가 아닌가. */
function looksLikeValue(value: string): boolean {
  const v = value.replace(/[.,;:)\]}]+$/, '');
  if (v.length < 6) return false;
  if (/^[~/<$({[%]|^\.{1,2}\//.test(v)) return false;
  if (/^(?:x+|\*+|\.+|-+|_+)$/i.test(v)) return false;
  if (/^(?:redacted|removed|hidden|secret|password|changeme|example|none|null|unknown|todo|tbd)$/i.test(v)) return false;
  // 글자만 있는 낱말은 값이 아니라 설명이다("password: stored in the vault").
  if (!/[0-9]/.test(v) && !/[!@#%^&*+=]/.test(v)) return false;
  // 슬래시가 둘 이상이고 base64 표시(+, =)가 없으면 경로다.
  if ((v.match(/\//g)?.length ?? 0) >= 2 && !/[+=]/.test(v)) return false;
  return true;
}

export const SECRET_PATTERNS: readonly SecretPattern[] = [
  { kind: 'anthropic_api_key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { kind: 'openai_api_key', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/g },
  { kind: 'github_token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{40,}/g },
  { kind: 'gitlab_token', re: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  { kind: 'npm_token', re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { kind: 'aws_access_key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: 'slack_token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { kind: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'private_key', re: /-----BEGIN (?:RSA |OPENSSH |EC |DSA |PGP |ENCRYPTED )?PRIVATE KEY-----/g },
  { kind: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { kind: 'bearer_token', re: /\bBearer\s+([A-Za-z0-9._~+/-]{24,}=*)/g, accept: (m) => looksLikeValue(m[1]) },
  { kind: 'otp_secret', re: /\botpauth:\/\/[^\s"'`<>]+secret=[A-Za-z2-7]{16,}/gi },
  { kind: 'url_credentials', re: /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:@/"'`<>]{1,64}:([^\s:@/"'`<>]{3,})@[A-Za-z0-9.-]+/gi, accept: (m) => looksLikeValue(m[1]) },
  {
    kind: 'password',
    re: /(?:\b(?:password|passwd|passphrase|pwd)|비밀번호|암호)\s*(?:is|는|은)?\s*[:=]\s*["'`]?([^\s"'`]{6,})/gi,
    accept: (m) => looksLikeValue(m[1]),
  },
  {
    kind: 'api_key',
    re: /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|secret[_-]?key|client[_-]?secret|token|secret)\s*[:=]\s*["'`]?([A-Za-z0-9_\-./+=]{20,})/gi,
    accept: (m) => looksLikeValue(m[1]) && /[A-Za-z]/.test(m[1]),
  },
];

/** 이 글에 든 비밀값의 종류(중복 없이). 값은 돌려주지 않는다. */
export function secretKinds(text: string): string[] {
  const kinds: string[] = [];
  for (const pattern of SECRET_PATTERNS) {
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
