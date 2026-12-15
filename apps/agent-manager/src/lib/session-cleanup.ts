import { createHash, randomUUID } from 'node:crypto';
import { linkSync, lstatSync, unlinkSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { resolveClaudeSessionId } from './cli-adapters/claude.js';
import { changeDatabase } from './session-cleanup-db.js';
import { checkedPath, externalSessions, inventory, originalPath, validId, type CleanupRoots, type SessionFiles } from './session-cleanup-scan.js';

const DAY = 86_400_000;
const requestSchema = z.object({
  action: z.enum(['preview', 'run', 'scheduled', 'trash', 'restore']),
  enabled: z.boolean(), days: z.number().int().min(1).max(365), trash_days: z.number().int().min(0).max(365),
  protected: z.array(z.object({ cli: z.string(), session_id: z.string(), reason: z.enum(['owner','operator','pending','pinned','work','running']) })),
  candidates: z.array(z.string()).optional(), trash_id: z.string().uuid().optional(), issued_at: z.number(),
});
export type CleanupRequest = z.infer<typeof requestSchema>;
type Manifest = SessionFiles & { trash_id: string; moved: number; expires: number; state: 'moving' | 'ready' | 'restoring' | 'purging' };
type Stats = { at: string; count: number; size_bytes: number; purged: number; purged_bytes: number; skipped: Record<string, number> };
type History = { first?: Stats; last?: Stats };
const bytes = (row: SessionFiles) => row.files.reduce((sum, f) => sum + f.size, row.db?.bytes || 0);
const summary = (row: SessionFiles) => ({
  cli: row.cli, session_id: row.session_id, title: (row.title || row.session_id).slice(0, 180),
  last_used_at: new Date(row.used).toISOString(), size_bytes: bytes(row),
});

async function save(file: string, value: unknown) {
  const temp = file + '.' + randomUUID();
  await writeFile(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
  try { await rename(temp, file); } finally { await unlink(temp).catch(() => undefined); }
}

// Atomic no-replace destination, including Windows. Cross-device transfers
// and unexpected hard links fail closed. No recursive removal, even on purge.
function transfer(from: string, to: string, size: number, mtime: number) {
  const st = lstatSync(from);
  if (!st.isFile() || st.nlink !== 1 || st.size !== size || st.mtimeMs !== mtime) throw new Error('Session changed');
  linkSync(from, to);
  try { unlinkSync(from); } catch (e) { unlinkSync(to); throw e; }
}

export class SessionCleanup {
  private active = false;
  private readonly locked = new Set<string>();
  constructor(private roots: CleanupRoots, private busy: (cli: string, id: string) => boolean,
    private now: () => number = Date.now, private external = externalSessions) {}

  isLocked(cli: string, id: string) { return this.locked.has(cli + ':' + id); }

  async execute(scope: string, input: unknown) {
    if (this.active) throw new Error('Cleanup already running');
    const request = requestSchema.parse(input);
    if (!scope || Math.abs(this.now() - request.issued_at) > 120_000) throw new Error('Expired cleanup request');
    this.active = true;
    try {
      const dir = checkedPath(this.roots.manager, ['session-trash', createHash('sha256').update(scope).digest('hex')]);
      return await this.run(dir, request);
    } finally { this.active = false; }
  }

  private async manifests(dir: string) {
    const entries: Manifest[] = [];
    for (const name of await readdir(dir).catch(e => { if (e.code === 'ENOENT') return []; throw e; })) {
      if (!z.string().uuid().safeParse(name).success) continue;
      const file = checkedPath(dir, [name, 'manifest.json']);
      const item: Manifest = JSON.parse(await readFile(file, 'utf8'));
      if (item.trash_id !== name || !validId(item.session_id) || !['claude','codex','hermes','opencode'].includes(item.cli)
        || (item.db && (item.db.id !== item.session_id || item.db.cli !== item.cli))
        || (item.index && (item.index.cli !== item.cli || item.index.session_id !== item.session_id))
        || !Number.isFinite(item.expires) || item.expires < item.moved) throw new Error('Invalid trash entry');
      for (const f of item.files) originalPath(this.roots, item, f.parts);
      entries.push(item);
    }
    return entries;
  }

  private async run(dir: string, req: CleanupRequest) {
    const now = this.now();
    const historyFile = checkedPath(dir, ['history.json']);
    const history: History = await readFile(historyFile, 'utf8').then(JSON.parse).catch(e => {
      if (e.code === 'ENOENT') return {};
      throw e;
    });
    if (req.action === 'scheduled' && (!req.enabled || (history.last && Date.parse(history.last.at) > now - DAY))) return history;
    const stats: Stats = { at: new Date(now).toISOString(), count: 0, size_bytes: 0, purged: 0, purged_bytes: 0, skipped: {} };
    const skip = (reason: string) => { stats.skipped[reason] = (stats.skipped[reason] || 0) + 1; };
    const guards = new Map<string, string>();
    for (const r of req.protected) {
      if (guards.get(r.cli + ':' + r.session_id) === 'owner') continue;
      guards.set(r.cli + ':' + r.session_id, r.reason);
      if (r.cli === '*') guards.set('claude:' + resolveClaudeSessionId(r.session_id), r.reason);
    }
    const reason = (r: SessionFiles) => guards.get(r.cli + ':' + r.session_id) || guards.get('*:' + r.session_id);
    const existing = (await this.manifests(dir)).filter(r => reason(r) !== 'owner');
    if (req.action === 'trash') {
      return { ...history, items: existing.map(r => ({ ...summary(r), trash_id: r.trash_id, state: r.state,
        moved_at: new Date(r.moved).toISOString(), expires_at: new Date(r.expires).toISOString() })) };
    }
    if (req.action === 'restore') {
      const item = existing.find(r => r.trash_id === req.trash_id);
      if (!item || item.state === 'purging') throw new Error('Trash entry unavailable');
      if (this.busy(item.cli, item.session_id)) throw new Error('Session in use');
      await this.withLock(item, () => this.restore(dir, item));
      return { restored: summary(item) };
    }

    const rows = await inventory(this.roots, skip);
    const external = await this.external(this.roots, [...rows, ...existing]);
    const blocked = (r: SessionFiles) => reason(r) || (this.busy(r.cli, r.session_id) || external.has(r.session_id) ? 'running' : r.blocked);
    const items: ReturnType<typeof summary>[] = [];
    const write = req.action !== 'preview';
    if (write) await mkdir(dir, { recursive: true, mode: 0o700 });
    const first = !history.first;
    const trashDays = first && !req.trash_days ? 7 : req.trash_days;
    const approved = req.candidates ? new Set(req.candidates) : null;
    for (const row of rows) {
      const why = blocked(row);
      if (why) { skip(why); continue; }
      if (!(row.used > 0)) { skip('unknown'); continue; }
      if (row.used > now - req.days * DAY) { skip('recent'); continue; }
      if (approved && !approved.has(row.cli + ':' + row.session_id)) { skip('stale'); continue; }
      if (existing.some(e => e.cli === row.cli && e.session_id === row.session_id)) { skip('conflict'); continue; }
      if (write) {
        if (this.now() - req.issued_at > 120_000) { skip('stale'); continue; }
        const item: Manifest = { ...row, moved: now, expires: now + trashDays * DAY, trash_id: randomUUID(), state: 'moving' };
        try {
          await this.withLock(item, () => this.move(dir, item));
          if (!trashDays) existing.push(item);
        } catch { skip('failed'); continue; }
      }
      stats.count++;
      stats.size_bytes += bytes(row);
      items.push(summary(row));
    }
    if (!write) return { ...stats, items, first_run: first };
    if (!first) for (const item of existing) {
      if (item.expires > now || (item.state !== 'ready' && item.state !== 'purging')) continue;
      const why = blocked(item);
      if (why) { skip(why); continue; }
      if (this.now() - req.issued_at > 120_000) { skip('stale'); continue; }
      try {
        await this.withLock(item, () => this.purge(dir, item));
        stats.purged++;
        stats.purged_bytes += bytes(item);
      } catch { skip('failed'); }
    }
    history.first ??= stats;
    history.last = stats;
    await save(historyFile, history);
    return { ...stats, first_run: first };
  }

  private async withLock(item: Manifest, fn: () => Promise<void>) {
    const key = item.cli + ':' + item.session_id;
    this.locked.add(key);
    try { await fn(); } finally { this.locked.delete(key); }
  }

  private async move(dir: string, item: Manifest) {
    const folder = checkedPath(dir, [item.trash_id]);
    await mkdir(folder, { mode: 0o700 });
    await save(join(folder, 'manifest.json'), item);
    try {
      for (const [i, f] of item.files.entries()) {
        transfer(originalPath(this.roots, item, f.parts), join(folder, String(i)), f.size, f.mtime);
      }
      if (item.db) await changeDatabase(this.roots.databases[item.db.cli], item.db, item.moved, 'trash');
      if (item.index) await this.roots.store.changeCleanupIndex(item.index, false);
      item.state = 'ready';
      await save(join(folder, 'manifest.json'), item);
    } catch (e) {
      if (item.index && item.state === 'ready') item.state = 'moving';
      await this.restore(dir, item).catch(() => undefined); // A partial manifest remains recoverable, never expires.
      throw e;
    }
  }

  private async restore(dir: string, item: Manifest) {
    const folder = checkedPath(dir, [item.trash_id]);
    const index = (await this.roots.store.cleanupIndex()).find(r => r.cli === item.cli && r.session_id === item.session_id);
    if (item.state === 'ready' && index) throw new Error('Session already exists');
    const files = item.files.map((f,i) => {
      const to = originalPath(this.roots, item, f.parts);
      const from = checkedPath(folder, [String(i)]);
      const moved = !!lstatSync(from, { throwIfNoEntry: false });
      const target = lstatSync(to, { throwIfNoEntry: false });
      if (moved ? target : item.state === 'ready' || !target || target.size !== f.size || target.mtimeMs !== f.mtime) throw new Error('Restore conflict');
      return { ...f, from, to, moved };
    });
    item.state = 'restoring';
    await save(join(folder, 'manifest.json'), item);
    for (const f of files) if (f.moved) {
      await mkdir(dirname(f.to), { recursive: true, mode: 0o700 });
      transfer(f.from, originalPath(this.roots, item, f.parts), f.size, f.mtime);
    }
    if (item.db) await changeDatabase(this.roots.databases[item.db.cli], item.db, item.moved, 'restore');
    // Refresh last use without touching the transcript. A restored terminal
    // session gets an index entry too so tomorrow's sweep leaves it alone.
    if (!index) await this.roots.store.changeCleanupIndex(item.index || {
      cli: item.cli, session_id: item.session_id, cwd: '', title: item.title,
      created_at: new Date(item.used).toISOString(), updated_at: new Date(this.now()).toISOString(),
    }, true);
    await this.finish(folder);
  }

  private async purge(dir: string, item: Manifest) {
    const folder = checkedPath(dir, [item.trash_id]);
    if ((await this.roots.store.cleanupIndex()).some(row => row.cli === item.cli && row.session_id === item.session_id)) throw new Error('Session reappeared');
    for (const f of item.files) {
      if (lstatSync(originalPath(this.roots, item, f.parts), { throwIfNoEntry: false })) throw new Error('Session reappeared');
    }
    item.state = 'purging';
    await save(join(folder, 'manifest.json'), item);
    if (item.db) {
      try {
        await changeDatabase(this.roots.databases[item.db.cli], item.db, item.moved, 'purge');
      } catch (error) {
        // A refused transaction left the record intact. Keep restore available.
        item.state = 'ready';
        await save(join(folder, 'manifest.json'), item);
        throw error;
      }
    }
    for (let i = 0; i < item.files.length; i++) {
      const path = checkedPath(folder, [String(i)]);
      await unlink(path).catch(e => { if (e.code !== 'ENOENT') throw e; });
    }
    await this.finish(folder);
  }

  private async finish(folder: string) {
    await unlink(join(folder, 'manifest.json'));
    await rmdir(folder);
  }
}
