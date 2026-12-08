import { useSyncExternalStore } from 'react';

/**
 * The tab title base ("<workspace> · AWB"). NotificationContext prefixes the
 * unread counter; WorkspaceProvider sets the workspace part.
 */
export const APP_TITLE = 'AWB';
let base = APP_TITLE;
const listeners = new Set<() => void>();

export function setBaseTitle(workspaceTitle: string | null): void {
  const next = workspaceTitle ? `${workspaceTitle} · ${APP_TITLE}` : APP_TITLE;
  if (next === base) return;
  base = next;
  for (const listener of listeners) listener();
}

export function getBaseTitle(): string {
  return base;
}

export function useBaseTitle(): string {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getBaseTitle,
    () => APP_TITLE,
  );
}
