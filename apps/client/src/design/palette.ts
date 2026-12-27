/**
 * Design palettes — the one source of colour values (docs/app-modes.md "디자인 시스템").
 *
 * Screens never read these hex values directly: `tokens.colors.*` resolves to
 * the CSS variables generated here, so one stylesheet switches light/dark and
 * the workspace accent. Only canvas/WebGL code that cannot read CSS variables
 * uses `resolvedColor()`. test/contrast.test.mjs checks every pairing for WCAG AA.
 */

export type ThemeName = 'light' | 'dark';
export type AccentWorkspace = 'assistant' | 'dev' | 'business' | 'inventory' | 'wellness' | 'automation';

/**
 * Semantic colour roles. Keys match `tokens.colors` and become `--awb-<kebab>`.
 * `*Bg` and `badge*Bg` are tinted chip/banner backgrounds: the text on them is the
 * matching status colour (`successLight` on `successBg`, `accentSubtle` on
 * `badgeAgentBg`, …) or body text, never `textInverse`. Dark themes use deep tints,
 * light themes pale ones.
 */
export interface BaseColors {
  surface: string;
  surfaceCard: string;
  surfaceHover: string;
  surfaceSubtle: string;
  border: string;
  borderStrong: string;
  textPrimary: string;
  textStrong: string;
  textSecondary: string;
  textMuted: string;
  textDisabled: string;
  textInverse: string;
  focusRing: string;
  accent: string;
  accentViolet: string;
  accentLight: string;
  accentSubtle: string;
  accentMid: string;
  accentPale: string;
  success: string;
  successLight: string;
  successPale: string;
  successBg: string;
  successDark: string;
  danger: string;
  dangerMid: string;
  dangerLight: string;
  dangerBg: string;
  warning: string;
  warningLight: string;
  warningBg: string;
  info: string;
  infoLight: string;
  /** A newer version is waiting. Apart from `warning` (trouble) and `success` (fine), also as a small dot. */
  update: string;
  badgeSystemBg: string;
  badgeSystemBorder: string;
  badgeSystemSurface: string;
  badgeSystemText: string;
  badgeAgentBg: string;
  badgeUserBg: string;
}

export const PALETTES: Record<ThemeName, BaseColors> = {
  dark: {
    surface: '#0a0a0a',
    surfaceCard: '#1a1a1a',
    surfaceHover: '#262626',
    surfaceSubtle: '#141414',
    border: '#2e2e2e',
    borderStrong: '#4a4a4a',
    textPrimary: '#f1f5f9',
    textStrong: '#e2e8f0',
    textSecondary: '#a3b1c4',
    textMuted: '#94a3b8',
    textDisabled: '#cbd5e1',
    textInverse: '#ffffff',
    focusRing: '#93b4ff',
    accent: '#2457d6',
    accentViolet: '#2457d6',
    accentLight: '#9dbbff',
    accentSubtle: '#a9c3ff',
    accentMid: '#86a9ff',
    accentPale: '#c9d8ff',
    success: '#34d399',
    successLight: '#4ade80',
    successPale: '#86efac',
    successBg: '#14532d',
    successDark: '#22c55e',
    danger: '#fb8585',
    dangerMid: '#fb8585',
    dangerLight: '#fca5a5',
    dangerBg: '#7f1d1d',
    warning: '#facc15',
    warningLight: '#fde047',
    warningBg: '#5c4d00',
    info: '#60a5fa',
    infoLight: '#7dd3fc',
    update: '#fb923c',
    badgeSystemBg: '#1c1917',
    badgeSystemBorder: '#292524',
    badgeSystemSurface: '#0c0a09',
    badgeSystemText: '#a8a29e',
    badgeAgentBg: '#1e1b4b',
    badgeUserBg: '#0c4a6e',
  },
  light: {
    surface: '#f5f7fa',
    surfaceCard: '#ffffff',
    surfaceHover: '#edf1f6',
    surfaceSubtle: '#f0f3f7',
    border: '#d5dce5',
    borderStrong: '#a9b4c2',
    textPrimary: '#0f1723',
    textStrong: '#1f2a37',
    textSecondary: '#475467',
    textMuted: '#556070',
    textDisabled: '#3d4756',
    textInverse: '#ffffff',
    focusRing: '#2457d6',
    accent: '#2457d6',
    accentViolet: '#2457d6',
    accentLight: '#1f4bb8',
    accentSubtle: '#1f4bb8',
    accentMid: '#2457d6',
    accentPale: '#1a3f9c',
    success: '#11713a',
    successLight: '#11713a',
    successPale: '#116a33',
    successBg: '#dcfce7',
    successDark: '#116a33',
    danger: '#b42318',
    dangerMid: '#b42318',
    dangerLight: '#a11d14',
    dangerBg: '#fee2e2',
    warning: '#7a5d00',
    warningLight: '#6e5400',
    warningBg: '#fef3c7',
    info: '#1d5fa8',
    infoLight: '#1d5fa8',
    update: '#b83d0a',
    badgeSystemBg: '#e7e5e4',
    badgeSystemBorder: '#d6d3d1',
    badgeSystemSurface: '#f5f5f4',
    badgeSystemText: '#44403c',
    badgeAgentBg: '#e0e7ff',
    badgeUserBg: '#e0f2fe',
  },
};

/** Workspace accent: selection, primary action and links. Never a status colour. */
export interface AccentColors {
  /** Filled controls and selection bars; white text on it meets AA. */
  accent: string;
  /** Accent-coloured text and links on the workspace surfaces. */
  accentText: string;
  focusRing: string;
}

export const WORKSPACE_ACCENTS: Record<AccentWorkspace, Record<ThemeName, AccentColors>> = {
  assistant: {
    light: { accent: '#1f2a37', accentText: '#1f2a37', focusRing: '#1f2a37' },
    dark: { accent: '#475569', accentText: '#d5dde8', focusRing: '#cbd5e1' },
  },
  dev: {
    light: { accent: '#2457d6', accentText: '#1f4bb8', focusRing: '#2457d6' },
    dark: { accent: '#2457d6', accentText: '#9dbbff', focusRing: '#93b4ff' },
  },
  business: {
    light: { accent: '#08796b', accentText: '#066a5d', focusRing: '#08796b' },
    dark: { accent: '#08796b', accentText: '#5fd4c1', focusRing: '#5fd4c1' },
  },
  inventory: {
    light: { accent: '#9a5400', accentText: '#8a4b00', focusRing: '#9a5400' },
    dark: { accent: '#9a5400', accentText: '#f2b86a', focusRing: '#f2b86a' },
  },
  // Health: raspberry. Far from the danger red in hue; never a status colour.
  wellness: {
    light: { accent: '#a3287c', accentText: '#92246f', focusRing: '#a3287c' },
    dark: { accent: '#a3287c', accentText: '#f29ad0', focusRing: '#f29ad0' },
  },
  automation: {
    light: { accent: '#5a46be', accentText: '#5341b0', focusRing: '#5a46be' },
    dark: { accent: '#5a46be', accentText: '#b8acff', focusRing: '#b8acff' },
  },
};

/** Light-theme surfaces a workspace template replaces (Business: ivory + ink). */
export const WORKSPACE_SURFACES: Partial<Record<AccentWorkspace, Partial<Record<ThemeName, Partial<BaseColors>>>>> = {
  business: {
    light: {
      surface: '#f8f5ee',
      surfaceCard: '#fffdf8',
      surfaceHover: '#f0ebe0',
      surfaceSubtle: '#f3efe6',
      border: '#ddd5c4',
      borderStrong: '#b3a891',
      textPrimary: '#16202b',
      textStrong: '#1d2833',
      textSecondary: '#454f5b',
      textMuted: '#555d67',
    },
  },
};

/**
 * Categorical colours for labelled categories (business stages, chart series).
 * Always shown with their text label; each meets AA as text on the card surface.
 */
export const CATEGORICAL: Record<ThemeName, string[]> = {
  dark: ['#c4b5fd', '#f9a8d4', '#7dd3fc', '#a5b4fc', '#6ee7b7', '#fda4af', '#fcd34d'],
  light: ['#6d28d9', '#a3195b', '#075985', '#4338ca', '#047857', '#b4232c', '#8a5a00'],
};

/** Shadow strengths per theme (thin borders do most of the separation). */
export const SHADOWS: Record<ThemeName, Record<'card' | 'dropdown' | 'panel' | 'modal' | 'overlay' | 'overlayDark', string>> = {
  dark: {
    card: '0 4px 16px rgba(0,0,0,0.35)',
    dropdown: '0 4px 20px rgba(0,0,0,0.4)',
    panel: '-8px 0 30px rgba(0,0,0,0.4)',
    modal: '0 16px 48px rgba(0,0,0,0.5)',
    overlay: '0 20px 60px rgba(0,0,0,0.5)',
    overlayDark: '0 20px 60px rgba(0,0,0,0.6)',
  },
  light: {
    card: '0 1px 3px rgba(15,23,35,0.08)',
    dropdown: '0 6px 24px rgba(15,23,35,0.14)',
    panel: '-6px 0 24px rgba(15,23,35,0.10)',
    modal: '0 16px 48px rgba(15,23,35,0.20)',
    overlay: '0 20px 60px rgba(15,23,35,0.20)',
    overlayDark: '0 20px 60px rgba(15,23,35,0.28)',
  },
};

export function cssVarName(key: string): string {
  return `--awb-${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
}

function declarations(values: Record<string, string>): string {
  return Object.entries(values).map(([key, value]) => `${cssVarName(key)}:${value};`).join('');
}

function accentDeclarations(a: AccentColors): string {
  return declarations({
    accent: a.accent,
    accentViolet: a.accent,
    accentLight: a.accentText,
    accentSubtle: a.accentText,
    accentMid: a.accentText,
    accentPale: a.accentText,
    accentText: a.accentText,
    focusRing: a.focusRing,
  });
}

/** The stylesheet that defines every `--awb-*` variable for both themes and all workspaces. */
export function themeCss(): string {
  const rules: string[] = [];
  for (const theme of ['dark', 'light'] as ThemeName[]) {
    const selector = theme === 'dark' ? ':root, :root[data-theme="dark"]' : ':root[data-theme="light"]';
    rules.push(`${selector}{color-scheme:${theme};${declarations(PALETTES[theme] as unknown as Record<string, string>)}`
      + `${declarations(Object.fromEntries(Object.entries(SHADOWS[theme]).map(([k, v]) => [`shadow-${k}`, v])))}`
      + `${CATEGORICAL[theme].map((c, i) => `--awb-cat-${i + 1}:${c};`).join('')}`
      + `${accentDeclarations(WORKSPACE_ACCENTS.dev[theme])}}`);
    for (const [id, accents] of Object.entries(WORKSPACE_ACCENTS) as Array<[AccentWorkspace, Record<ThemeName, AccentColors>]>) {
      const surfaces = WORKSPACE_SURFACES[id]?.[theme];
      const themed = theme === 'dark' ? `:root:not([data-theme="light"])[data-workspace="${id}"]` : `:root[data-theme="light"][data-workspace="${id}"]`;
      rules.push(`${themed}{${accentDeclarations(accents[theme])}${surfaces ? declarations(surfaces as Record<string, string>) : ''}}`);
    }
  }
  return rules.join('\n');
}

/** Concrete colour for canvas/WebGL consumers that cannot read CSS variables. */
export function resolvedColor(key: keyof BaseColors, theme: ThemeName = currentTheme()): string {
  return PALETTES[theme][key];
}

export function currentTheme(): ThemeName {
  if (typeof document === 'undefined') return 'dark';
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}
