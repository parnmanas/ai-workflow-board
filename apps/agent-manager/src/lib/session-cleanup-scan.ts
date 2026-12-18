import { execFile } from 'node:child_process';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { AgentSessionStore, AwbSessionIndexEntry } from './agent-session-store.js';
import { claudeMeta } from './clis/claude/sessions.js';
import { codexMeta } from './clis/codex/sessions.js';
import { scanDatabase, type DbCli, type DbRecord } from './session-cleanup-db.js';
import { findLockHolders } from './file-lock-holders.js';

export interface SessionFiles {
  cli: string;
  session_id: string;
  title: string;
  used: number;
  files: Array<{ parts: string[]; size: number; mtime: number }>;
  index?: AwbSessionIndexEntry;
  db?: DbRecord;
  blocked?: string;
}

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const nativeId = new RegExp('^' + uuid + '$', 'i');
export const validId = (id: string) => /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/.test(id) && !/^(con|aux|prn|nul|com\d|lpt\d)$/i.test(id);
const rollout = new RegExp('^rollout-[0-9T_.Z-]+-(' + uuid + ')\\.jsonl$', 'i');
const image = /^[0-9a-f]{32}$/;
const project = (s: string) => !!s && !/[\\/:\0]|[. ]$/.test(s) && !/^(memory|skills|credentials?|auth|\.git)$/i.test(s);

// Only components emitted by our enumerator are valid, even on restore.
// In particular, never resolve a path supplied in a request or a cwd.
export function validSessionPath(cli: string, id: string, parts: string[]) {
  if (!validId(id) || !['claude','codex','opencode','hermes'].includes(cli)) return false;
  if (parts[0] === 'session-images') return parts.length === 4 && parts[1] === cli && parts[2] === id && image.test(parts[3]);
  if (cli === 'claude') return nativeId.test(id) && parts.length === 3 && parts[0] === 'projects' && project(parts[1]) && parts[2] === id + '.jsonl';
  return cli === 'codex' && parts[0] === 'sessions' && parts.length <= 6 &&
    parts.slice(1, -1).every(s => /^\d{1,4}$/.test(s)) && rollout.exec(parts.at(-1)!)?.[1] === id;
}

// Reject links and Windows junctions at every untrusted level. The configured
// root itself may be on a relocated volume; never traverse credential homes.
export function checkedPath(root: string, parts: string[]) {
  let path = resolve(root);
  for (const part of parts) {
    if (!part || /[\\/:\0]|[. ]$/.test(part)) throw new Error('Invalid path');
    path = join(path, part);
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) throw new Error('Unsafe link');
  }
  return path;
}

async function children(path: string) {
  try { return await readdir(path, { withFileTypes: true }); }
  catch (e: any) { if (e.code === 'ENOENT') return []; throw e; }
}

async function fileMeta(root: string, parts: string[]) {
  const st = await lstat(checkedPath(root, parts));
  if (!st.isFile() || st.nlink !== 1) throw new Error('Not an exclusive file');
  return { parts, size: st.size, mtime: st.mtimeMs };
}

export type CleanupRoots = { manager: string; store: AgentSessionStore; databases: Record<DbCli, string> };
export function originalPath(roots: CleanupRoots, row: SessionFiles, parts: string[]) {
  const fileId = row.cli === 'codex' && parts[0] === 'sessions' ? row.index?.codex_thread_id ?? row.session_id : row.session_id;
  if (!validSessionPath(row.cli, fileId, parts)) throw new Error('Invalid session path');
  return checkedPath(parts[0] === 'session-images' ? roots.manager :
    row.cli === 'claude' ? roots.store.claudeHome : roots.store.codexHome, parts);
}

export async function inventory(roots: CleanupRoots, skip: (reason: string) => void) {
  const { store, manager, databases } = roots;
  const map = new Map<string, SessionFiles>();
  const entry = (cli: string, id: string) => {
    const key = cli + ':' + id;
    if (!map.has(key)) map.set(key, { cli, session_id: id, title: '', used: 0, files: [] });
    return map.get(key)!;
  };
  const codexAddresses = new Map<string, string>();
  for (const row of await store.cleanupIndex()) {
    if (row.cli === 'codex' && row.codex_thread_id) codexAddresses.set(row.codex_thread_id, row.session_id);
    if (!validId(row.session_id) || !['codex','claude','opencode','hermes'].includes(row.cli)) continue;
    const session = entry(row.cli, row.session_id);
    if (session.index) session.blocked = 'ambiguous';
    session.index = row;
    session.title = row.title;
    session.used = Date.parse(row.updated_at) || 0;
  }

  async function scan(cli: 'codex' | 'claude', home: string, parts: string[]) {
    for (const dirent of await children(checkedPath(home, parts))) {
      const name = dirent.name;
      const next = [...parts, name];
      if (dirent.isSymbolicLink()) {
        const linked = cli === 'codex' ? rollout.exec(name)?.[1] : name.endsWith('.jsonl') ? name.slice(0,-6) : null;
        if (linked && validId(linked)) entry(cli, linked).blocked = 'unsafe';
        else skip('unsafe');
        continue;
      }
      if (dirent.isDirectory()) {
        if (cli === 'claude' ? parts.length === 1 && project(name) : parts.length < 5 && /^\d{1,4}$/.test(name)) await scan(cli, home, next);
        continue;
      }
      const id = cli === 'codex' ? rollout.exec(name)?.[1] : name.endsWith('.jsonl') ? name.slice(0,-6) : null;
      if (!id || !validSessionPath(cli, id, next)) continue;
      const row = entry(cli, cli === 'codex' ? codexAddresses.get(id) ?? id : id);
      if (row.files.length) row.blocked = 'ambiguous';
      try {
        const file = await fileMeta(home, next);
        const meta = await (cli === 'codex' ? codexMeta : claudeMeta)(join(home, ...next), file.size);
        if ((!meta && !row.index) || (meta && meta.sessionId !== id)) row.blocked = 'unknown';
        row.files.push(file);
        row.used = Math.max(row.used, file.mtime);
        row.title ||= meta?.title || id;
      } catch { row.blocked = 'unsafe'; }
    }
  }
  for (const cli of ['claude', 'codex'] as const) {
    try { await scan(cli, cli === 'claude' ? store.claudeHome : store.codexHome, [cli === 'claude' ? 'projects' : 'sessions']); }
    catch {
      skip('unreadable');
      for (const row of map.values()) if (row.cli === cli) row.blocked = 'unsafe';
    }
  }
  for (const cli of ['opencode', 'hermes'] as const) {
    try {
      for (const db of await scanDatabase(databases[cli], cli)) {
        if (!validId(db.id)) { skip('unsafe'); continue; }
        // Hermes ACP does not reliably set ended_at on disconnect. Only AWB
        // can confirm that one of its own indexed ACP sessions is stopped.
        if (cli === 'hermes' && !map.has(cli + ':' + db.id)) { skip('unknown'); continue; }
        const row = entry(cli, db.id);
        row.title ||= db.title;
        row.used = Math.max(row.used, db.used);
        row.db = db;
        row.blocked ||= db.blocked;
      }
    } catch (e: any) { if (e.code !== 'ENOENT') skip('unreadable'); }
    for (const row of map.values()) if (row.cli === cli && !row.db) row.blocked = 'unknown';
  }
  for (const row of map.values()) {
    const parts = ['session-images', row.cli, row.session_id];
    try {
      for (const dirent of await children(checkedPath(manager, parts))) {
        if (image.test(dirent.name)) row.files.push(await fileMeta(manager, [...parts, dirent.name]));
      }
    } catch { row.blocked = 'unsafe'; }
  }
  return [...map.values()];
}

/** Include CLI instances outside AWB and the writer locks in credential homes. */
export async function externalSessions({ store, manager }: CleanupRoots, candidates: SessionFiles[]) {
  const active = new Set<string>();
  for (const cli of ['claude', 'codex']) {
    const homes = [cli === 'claude' ? store.claudeHome : store.codexHome];
    const base = checkedPath(manager, ['session-homes', cli]);
    for (const d of await children(base)) if (d.isDirectory() && validId(d.name)) homes.push(join(base, d.name));
    for (const home of homes) {
      const dir = checkedPath(home, [cli === 'claude' ? 'sessions' : 'thread-writer-locks']);
      for (const d of await children(dir)) {
        if (!d.isFile()) continue;
        if (cli === 'claude' && /^\d+\.json$/.test(d.name)) {
          try {
            const r = JSON.parse(await readFile(join(dir, d.name), 'utf8'));
            if (r.pid + '.json' === d.name && nativeId.test(r.sessionId)) {
              try { process.kill(r.pid, 0); } catch (e: any) { if (e.code === 'ESRCH') continue; }
              active.add(r.sessionId);
            }
          } catch { /* stale registration */ }
        } else if (cli === 'codex' && process.platform === 'win32' && d.name.endsWith('.lock')) {
          const id = d.name.slice(0, -5);
          if (!candidates.some(c => c.session_id === id || c.index?.codex_thread_id === id)) continue;
          let failed = false;
          const holders = await findLockHolders(join(dir, d.name), { log: () => { failed = true; } });
          if (failed || holders.length) active.add(id);
        }
      }
    }
  }
  if (process.platform !== 'win32') {
    let output: string;
    if (process.platform === 'linux') {
      const paths: string[] = [];
      const { readlink } = await import('node:fs/promises');
      for (const dir of await children('/proc')) {
        if (!/^\d+$/.test(dir.name)) continue;
        const name = await readFile('/proc/' + dir.name + '/comm', 'utf8').catch(() => '');
        if (!/codex|claude/i.test(name)) continue;
        const fd = '/proc/' + dir.name + '/fd';
        for (const f of await children(fd).catch(() => [])) paths.push(await readlink(join(fd, f.name)).catch(() => ''));
      }
      output = paths.join('\n');
    } else {
      output = await promisify(execFile)('/usr/sbin/lsof', ['-n', '-Fn', '-c', 'codex', '-c', 'claude'], { timeout: 12000, maxBuffer: 8 << 20 })
        .then(r => r.stdout).catch(e => { if (e.code === 1 && !e.stderr) return e.stdout || ''; throw e; });
    }
    for (const match of output.matchAll(new RegExp('(' + uuid + ')\\.(?:jsonl|lock)', 'ig'))) active.add(match[1]);
  }
  for (const row of candidates) {
    if (row.cli === 'codex' && row.index?.codex_thread_id && active.has(row.index.codex_thread_id)) active.add(row.session_id);
  }
  return active;
}
