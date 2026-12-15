// Keep native rows recoverable in place while in the manager's trash. Never
// move, replace, compact or delete a shared CLI database.
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import { hermesMemory } from './clis/hermes/memory.js';

export type DbCli = 'opencode' | 'hermes';
export type DbRecord = { cli: DbCli; id: string; title: string; used: number; bytes: number; blocked?: string };

export function sessionDatabases(env: NodeJS.ProcessEnv): Record<DbCli, string> {
  return {
    opencode: join(env.XDG_DATA_HOME || join(env.HOME || homedir(), '.local', 'share'), 'opencode', 'opencode.db'),
    hermes: join(hermesMemory.root(env), 'state.db'),
  };
}

async function openDb(file: string, readOnly: boolean) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unexpected session database path');
  // Older Node 22 installations may lack node:sqlite. Leave that CLI alone.
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly });
  db.exec('PRAGMA busy_timeout=1000; PRAGMA foreign_keys=ON');
  return db;
}

function rows(db: DatabaseSync, cli: DbCli, id?: string) {
  // octet_length reads sizes from SQLite records without materializing prompts or attachments.
  const sql = cli === 'opencode' ? `
    SELECT s.id, s.title, s.time_archived AS archived,
      max(s.time_updated, coalesce((SELECT max(time_updated) FROM message WHERE session_id=s.id),0),
        coalesce((SELECT max(time_updated) FROM part WHERE session_id=s.id),0)) AS used,
      coalesce((SELECT sum(octet_length(data)) FROM message WHERE session_id=s.id),0)
      + coalesce((SELECT sum(octet_length(data)) FROM part WHERE session_id=s.id),0) AS bytes,
      s.time_compacting IS NOT NULL OR s.share_url IS NOT NULL
        OR EXISTS(SELECT 1 FROM session child WHERE child.parent_id=s.id)
        OR EXISTS(SELECT 1 FROM session_share WHERE session_id=s.id)
        OR EXISTS(SELECT 1 FROM session_input WHERE session_id=s.id AND promoted_seq IS NULL) AS busy
    FROM session s WHERE s.parent_id IS NULL`
    : `
    SELECT s.id, s.title, s.archived,
      max(coalesce(s.ended_at,0), coalesce((SELECT max(timestamp) FROM messages WHERE session_id=s.id),0))*1000 AS used,
      coalesce((SELECT sum(coalesce(octet_length(content),0)+coalesce(octet_length(tool_calls),0))
        FROM messages WHERE session_id=s.id),0) AS bytes,
      s.pinned OR s.handoff_state IS NOT NULL
        OR EXISTS(SELECT 1 FROM sessions child WHERE child.parent_session_id=s.id)
        OR EXISTS(SELECT 1 FROM compression_locks WHERE session_id=s.id)
        OR EXISTS(SELECT 1 FROM async_delegations WHERE parent_session_id=s.id OR origin_session_id=s.id OR origin_ui_session_id=s.id) AS busy
    FROM sessions s WHERE s.parent_session_id IS NULL AND s.source='acp'`;
  const stmt = db.prepare(sql + (id ? ' AND s.id=?' : cli === 'opencode' ? ' AND time_archived IS NULL' : ' AND archived=0'));
  return (id ? stmt.all(id) : stmt.all()) as unknown as Array<{id: string; title: string; used: number; bytes: number; busy: number; archived: number | null}>;
}

export async function scanDatabase(file: string, cli: DbCli): Promise<DbRecord[]> {
  const db = await openDb(file, true);
  try {
    return rows(db, cli).map(row => ({
      cli, id: row.id, title: row.title || row.id, used: row.used, bytes: row.bytes,
      blocked: row.busy || !row.used ? 'work' : undefined,
    }));
  } finally { db.close(); }
}

// A manifest is the only authority to unarchive or purge. Recheck timestamp,
// archive marker and dependencies under the same write lock as the mutation.
export async function changeDatabase(file: string, record: DbRecord, marker: number, action: 'trash' | 'restore' | 'purge') {
  const db = await openDb(file, false);
  const { cli, id } = record;
  const opencode = cli === 'opencode';
  const table = opencode ? 'session' : 'sessions';
  const column = opencode ? 'time_archived' : 'archived';
  const archived = opencode ? marker : 1;
  const visible = opencode ? null : 0;
  try {
    db.exec('BEGIN IMMEDIATE');
    const row = rows(db, cli, id)[0];
    // A retry after a crash may find the DB step already committed.
    if (action === 'purge' && !row) return;
    if (action === 'restore' && row && row.archived === visible) return;
    if (!row || (action !== 'restore' && (row.busy || row.used !== record.used || row.bytes !== record.bytes))
      || row.archived !== (action === 'trash' ? visible : archived)) throw new Error('Session changed');
    if (action === 'purge') {
      // Reject new cascading relationships instead of silently deleting unknown data.
      const children = opencode
        ? ['message', 'part', 'session_context_epoch', 'session_input', 'session_message', 'todo', 'session_share']
        : ['messages', 'session_model_usage'];
      const refs = db.prepare(`SELECT m.name AS child, f."table" AS parent, f."from" AS col
        FROM sqlite_master m, pragma_foreign_key_list(m.name) f WHERE m.type='table'`).all();
      for (const ref of refs) {
        if (ref.parent !== table && !children.includes(String(ref.parent))) continue;
        if (ref.child === table && ref.col === 'parent_session_id') continue;
        if (!children.includes(String(ref.child)) || (ref.col !== 'session_id' && !(ref.child === 'part' && ref.col === 'message_id'))) {
          throw new Error('Unsupported CLI references');
        }
      }
      if (opencode) {
        if (!refs.some(r => r.child === 'message' && r.parent === 'session')
          || !refs.some(r => r.child === 'part' && r.parent === 'message')) throw new Error('Unsupported CLI schema');
        if (db.prepare('SELECT 1 FROM part p JOIN message m ON m.id=p.message_id WHERE m.session_id=? AND p.session_id<>? LIMIT 1').get(id, id)) {
          throw new Error('Shared message');
        }
        // event and event_sequence are native, per-session event streams.
        for (const t of ['event', 'event_sequence']) {
          if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t)) {
            db.prepare(`DELETE FROM ${t} WHERE aggregate_id=?`).run(id);
          }
        }
      } else db.prepare('DELETE FROM messages WHERE session_id=?').run(id);
      db.prepare(`DELETE FROM ${table} WHERE id=?`).run(id);
    } else {
      db.prepare(`UPDATE ${table} SET ${column}=? WHERE id=?`).run(action === 'trash' ? archived : visible, id);
    }
    db.exec('COMMIT');
  } finally { db.close(); } // SQLite rolls an unfinished transaction back on close.
}
