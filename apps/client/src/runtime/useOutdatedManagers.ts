import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { api } from '../api';
import { useBoardStream, useBoardStreamEvent } from '../contexts/BoardStreamContext';
import { newerManagerVersion, newestManagerVersion, type ManagerVersionFields } from './managerVersions';

// The versions of the connected managers, for the dot beside Hosts in the menu. Read once, then kept
// up to date by the heartbeats every host already sends (`agent_instance_update`).

export interface ManagerVersionRow extends ManagerVersionFields {
  instance_id: string;
  agent_id: string;
  hostname: string;
  agent_name?: string | null;
}

let rows: readonly ManagerVersionRow[] = [];
/** Display names by host, kept while a manager restarts: heartbeats do not carry them. */
const names = new Map<string, string>();
const listeners = new Set<() => void>();
const FIELDS = ['instance_id', 'agent_id', 'hostname', 'agent_name', 'plugin_version', 'latest_version', 'installed_version', 'restart_required', 'update_channel'] as const;

/** Heartbeats arrive every few seconds; only a real change re-renders the menu. */
function publish(next: readonly ManagerVersionRow[]): void {
  if (next.length === rows.length && next.every((row, i) => FIELDS.every((field) => row[field] === rows[i][field]))) return;
  rows = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The Hosts screen hands over each list it loads, so the menu never disagrees with it. */
export function setManagerVersions(list: readonly ManagerVersionRow[]): void {
  for (const row of list) if (row.agent_name) names.set(row.agent_id, row.agent_name);
  publish(list.map((row) => Object.fromEntries(FIELDS.map((field) => [field, row[field]])) as unknown as ManagerVersionRow));
}

function noteInstanceEvent(action: string, instance: ManagerVersionRow): void {
  // A restarted manager comes back with a new instance_id on the same host.
  const same = (row: ManagerVersionRow) => row.instance_id === instance.instance_id
    || (action !== 'removed' && row.agent_id === instance.agent_id && row.hostname === instance.hostname);
  if (action === 'removed') { publish(rows.filter((row) => !same(row))); return; }
  const previous = rows.find((row) => row.instance_id === instance.instance_id);
  const next: ManagerVersionRow = {
    instance_id: instance.instance_id,
    agent_id: instance.agent_id,
    hostname: instance.hostname,
    agent_name: names.get(instance.agent_id),
    plugin_version: instance.plugin_version,
    latest_version: instance.latest_version,
    // Not in the event either.
    installed_version: previous?.installed_version,
    restart_required: previous?.restart_required,
    update_channel: instance.update_channel,
  };
  const at = rows.findIndex(same);
  publish(at < 0 ? [...rows, next] : rows.flatMap((row, i) => (i === at ? [next] : same(row) ? [] : [row])));
}

/** Names of the connected hosts whose manager is not the newest version. Empty without `admin.access`. */
export function useOutdatedManagers(enabled: boolean, accountId: string | null): string[] {
  const current = useSyncExternalStore(subscribe, () => rows, () => rows);
  const { isConnected } = useBoardStream();
  const scope = enabled ? accountId ?? '' : null;
  const scopeRef = useRef<string | null>(null);

  // Loads once, and again when the event stream comes back: events were missed while it was down.
  useEffect(() => {
    if (scopeRef.current !== scope) {
      scopeRef.current = scope;
      publish([]);
    }
    if (scope === null) return;
    let cancelled = false;
    api.listAgentManagerInstances()
      .then((list) => { if (!cancelled && Array.isArray(list)) setManagerVersions(list); })
      .catch(() => { /* the next heartbeats fill the list in */ });
    return () => { cancelled = true; };
  }, [scope, isConnected]);

  useBoardStreamEvent('agent_instance_update', (data: any) => {
    const instance = data?.instance;
    if (scope === null || !instance?.instance_id) return;
    if (accountId && instance.account_id && instance.account_id !== accountId) return;
    noteInstanceEvent(data.action, instance);
  });

  return useMemo(() => {
    if (!enabled) return [];
    const newest = newestManagerVersion(current);
    return current.filter((row) => newerManagerVersion(row, newest)).map((row) => row.agent_name || row.hostname);
  }, [enabled, current]);
}
