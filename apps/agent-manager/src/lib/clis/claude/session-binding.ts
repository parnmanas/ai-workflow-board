import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { collectNonBenignDescendants, listAllProcesses } from '../../process-tree.js';

const NATIVE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

async function readRegistration(dir: string, pid: number): Promise<{ id: string; startedAt: number; procStart?: string } | null> {
  try {
    const record = JSON.parse(await readFile(join(dir, `${pid}.json`), 'utf8'));
    if (record?.pid !== pid || typeof record.sessionId !== 'string' || !NATIVE_ID.test(record.sessionId)
        || !Number.isFinite(record.startedAt)) return null;
    return { id: record.sessionId, startedAt: record.startedAt, procStart: typeof record.procStart === 'string' ? record.procStart : undefined };
  } catch {
    return null;
  }
}

/** Claude may rotate its native ID while continuing to accept the original ACP ID.
 * Bind only to the registered worker of this adapter. Two sessions can share both
 * their working directory and their Claude home. Registry status is not turn state. */
export async function watchClaudeSessionBinding(home: string, adapterPid: number, sessionId: string) {
  if (!NATIVE_ID.test(sessionId)) return null;
  const dir = join(home, 'sessions');
  const files = new Set((await readdir(dir).catch((): string[] => [])).filter(name => /^\d+\.json$/.test(name)));
  if (!files.size) return null;
  const tree = await listAllProcesses();
  const pids = [adapterPid, ...collectNonBenignDescendants(tree, adapterPid).map(p => p.pid)]
    .filter(pid => files.has(`${pid}.json`));
  const matches = (await Promise.all(pids.map(async pid => ({ pid, row: await readRegistration(dir, pid) }))))
    .filter(({ row }) => row?.id === sessionId);
  if (matches.length !== 1 || !matches[0].row) return null;
  const { pid, row } = matches[0];
  let changed = false;
  return async () => {
    if (changed) return true;
    const current = await readRegistration(dir, pid);
    if (current && current.startedAt === row.startedAt && current.procStart === row.procStart && current.id !== sessionId) changed = true;
    return changed;
  };
}
