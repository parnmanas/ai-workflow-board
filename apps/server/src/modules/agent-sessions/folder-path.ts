/**
 * 폴더 비교 키 — 끝 구분자를 떼고, Windows 경로(`E:\repo`)는 구분자를 `/` 로 맞춰 대소문자를 무시한다.
 * 화면에 내는 값은 원문 그대로다.
 */
export function folderKey(path: string): string {
  const windows = /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\');
  const unified = windows ? path.replace(/\\/g, '/').toLowerCase() : path;
  return unified.length > 1 ? unified.replace(/\/+$/, '') : unified;
}

/** `cwd` 가 `folder` 이거나 그 아래인가(작업 트리 `.awb/wt/…` 같은 하위 폴더의 세션도 그 폴더의 세션이다). */
export function inFolder(cwd: string, folder: string): boolean {
  const c = folderKey(cwd);
  const f = folderKey(folder);
  if (!c || !f) return false;
  return c === f || c.startsWith(f.endsWith('/') ? f : `${f}/`);
}
