import { compareCliVersionStrings, extractSemver } from '../utils/cliVersions';

// Which connected managers run an older build than the newest one — one answer for the dot beside
// Hosts in the menu and for the colours on the Hosts screen.

export interface ManagerVersionFields {
  plugin_version: string;
  latest_version?: string | null;
  installed_version?: string | null;
  restart_required?: boolean;
  /** 'latest', a dist-tag, an exact version, or 'off' when the operator pinned the build. */
  update_channel?: string | null;
}

const isNewer = (a: string, b: string) => (compareCliVersionStrings(a, b) ?? 0) > 0;
const followsLatest = (inst: ManagerVersionFields) => !inst.update_channel || inst.update_channel === 'latest';

/** The newest published version any connected host has read from npm. */
export function newestManagerVersion(rows: readonly ManagerVersionFields[]): string | null {
  let newest: string | null = null;
  for (const row of rows) {
    if (!followsLatest(row) || !extractSemver(row.latest_version)) continue;
    if (!newest || isNewer(row.latest_version!, newest)) newest = row.latest_version!;
  }
  return newest;
}

/**
 * The version this manager could be running instead, or null when it is current (or nobody knows).
 * `newest` covers a host whose own check failed or has not run since the release: another host has
 * already seen the new version. A pinned build ('off') is the operator's choice and is not behind.
 */
export function newerManagerVersion(inst: ManagerVersionFields, newest: string | null = null): string | null {
  let newer: string | null = null;
  for (const version of [
    inst.restart_required ? inst.installed_version : null,
    inst.update_channel === 'off' ? null : inst.latest_version,
    followsLatest(inst) ? newest : null,
  ]) {
    if (version && isNewer(version, inst.plugin_version) && (!newer || isNewer(version, newer))) newer = version;
  }
  return newer;
}
