import { useSyncExternalStore } from 'react';
import { themeCss, type AccentWorkspace, type ThemeName } from './palette';

/**
 * Theme preference (this browser only): system, light or dark. The resolved
 * theme and the current workspace live on <html data-theme data-workspace>,
 * which is all the generated stylesheet needs.
 */
export type ThemePreference = 'system' | 'light' | 'dark';

export const THEME_STORAGE_KEY = 'awb.theme';
const listeners = new Set<() => void>();
let preference: ThemePreference = 'system';
let media: MediaQueryList | null = null;

function readPreference(): ThemePreference {
  try {
    const value = localStorage.getItem(THEME_STORAGE_KEY);
    return value === 'light' || value === 'dark' || value === 'system' ? value : 'system';
  } catch {
    return 'system';
  }
}

export function resolveTheme(pref: ThemePreference, prefersDark: boolean): ThemeName {
  if (pref === 'system') return prefersDark ? 'dark' : 'light';
  return pref;
}

function apply(): void {
  if (typeof document === 'undefined') return;
  const prefersDark = media ? media.matches : true;
  const theme = resolveTheme(preference, prefersDark);
  document.documentElement.dataset.theme = theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#0a0a0a' : '#f5f7fa');
  for (const listener of listeners) listener();
}

/** Inject the variable stylesheet once and apply the saved preference. Call before the first render. */
export function initializeTheme(): void {
  if (typeof document === 'undefined') return;
  if (!document.getElementById('awb-theme-vars')) {
    const style = document.createElement('style');
    style.id = 'awb-theme-vars';
    style.textContent = themeCss();
    document.head.prepend(style);
  }
  preference = readPreference();
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function' && !media) {
    media = window.matchMedia('(prefers-color-scheme: dark)');
    media.addEventListener?.('change', apply);
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', (event) => {
      if (event.key !== THEME_STORAGE_KEY) return;
      preference = readPreference();
      apply();
    });
  }
  apply();
}

export function getThemePreference(): ThemePreference {
  return preference;
}

export function setThemePreference(next: ThemePreference): void {
  preference = next;
  try { localStorage.setItem(THEME_STORAGE_KEY, next); } catch { /* still applies for this page */ }
  apply();
}

/** Marks the frame's workspace so its accent and template surfaces apply. */
export function applyWorkspaceAttribute(id: AccentWorkspace | null): void {
  if (typeof document === 'undefined') return;
  if (id) document.documentElement.dataset.workspace = id;
  else delete document.documentElement.dataset.workspace;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useThemePreference(): ThemePreference {
  return useSyncExternalStore(subscribe, getThemePreference, () => 'system');
}

export function useResolvedTheme(): ThemeName {
  return useSyncExternalStore(subscribe, () => (typeof document !== 'undefined' && document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'), () => 'dark');
}
