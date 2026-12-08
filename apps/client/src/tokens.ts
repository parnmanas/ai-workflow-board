import { PALETTES, cssVarName, type BaseColors } from './design/palette';

/**
 * Design tokens. Colour tokens are CSS variable references generated from
 * design/palette.ts, so every inline style follows the light/dark theme and
 * the workspace accent without per-screen code (docs/app-modes.md).
 *
 * Do not append hex alpha to a token (`${tokens.colors.accent}26`); use
 * `alpha(tokens.colors.accent, 0x26)`, which also works for CSS variables.
 */
const colorVars = Object.fromEntries(
  Object.keys(PALETTES.dark).map((key) => [key, `var(${cssVarName(key)})`]),
) as { readonly [K in keyof BaseColors]: string };

/** Translucent version of a colour: hex keeps its `#rrggbbaa` form, anything else uses color-mix. */
export function alpha(color: string, amount: number): string {
  const byte = Math.max(0, Math.min(255, Math.round(amount)));
  if (/^#[0-9a-fA-F]{6}$/.test(color)) return `${color}${byte.toString(16).padStart(2, '0')}`;
  const percent = Math.round((byte / 255) * 1000) / 10;
  return `color-mix(in srgb, ${color} ${percent}%, transparent)`;
}

const accentMix = (percent: number) => `color-mix(in srgb, var(--awb-accent) ${percent}%, transparent)`;

export const tokens = {
  colors: colorVars,
  // 반투명 오버레이/스크림/틴트 계층 — 여기저기 흩어져 있던 raw rgba() 를
  // 단일 원천으로 수렴한다(F2-2). accent 틴트는 현재 작업 공간 accent 변수의
  // 알파 변주다(color-mix).
  overlays: {
    backdrop: 'rgba(0,0,0,0.6)',        // 모달/피커 배경 딤
    backdropSoft: 'rgba(0,0,0,0.4)',    // 드로어 사이드바 배경 딤
    scrimStrong: 'rgba(0,0,0,0.85)',    // 전체화면 이미지 라이트박스
    imageBarSubtle: 'rgba(0,0,0,0.35)', // 이미지 위 액션/캡션 바(약)
    imageBar: 'rgba(0,0,0,0.45)',       // 이미지 위 액션/캡션 바
    imageBarStrong: 'rgba(0,0,0,0.7)',  // 이미지 위 액션/캡션 바(강)
    accentFaint: accentMix(8),   // 선택/호버 accent 틴트(약)
    accentSoft: accentMix(12),    // 티켓 카드 기본 배경
    accentTint: accentMix(15),    // agent 멘션 배경
    accentStrong: accentMix(20),  // 티켓 카드 호버 / 하이라이트 플래시
    accentStronger: accentMix(22),// 티켓 카드 이미지 배지
    rowHover: 'color-mix(in srgb, var(--awb-text-primary) 5%, transparent)',     // 리스트 행 호버
  },
  // No decorative gradients: the old gradient keys resolve to flat theme colours.
  gradients: {
    surfacePage: 'var(--awb-surface)',
    surfaceCard: 'var(--awb-surface-card)',
    accent: 'var(--awb-accent)',
    warning: 'var(--awb-warning-bg)',
    accentShimmer: 'linear-gradient(90deg, var(--awb-accent), var(--awb-accent-text), var(--awb-accent))',
  },
  spacing: {
    xs: 4,
    sm: 8,
    md: 16,
    lg: 24,
    xl: 32,
    '2xl': 48,
    '3xl': 64,
  },
  typography: {
    fontSizeXs: 11,
    fontSizeMd: 13,
    fontSizeLg: 14,
    fontSizeXl: 16,
    fontWeightNormal: 400,
    fontWeightSemibold: 600,
    lineHeightBody: 1.5,
    lineHeightHeading: 1.2,
    lineHeightCaption: 1.4,
  },
  radii: {
    xs: 2,
    sm: 4,
    md: 8,
    lg: 10,
    xl: 12,
    full: '50%',
  },
  shadows: {
    card: 'var(--awb-shadow-card)',
    dropdown: 'var(--awb-shadow-dropdown)',
    panel: 'var(--awb-shadow-panel)',
    modal: 'var(--awb-shadow-modal)',
    overlay: 'var(--awb-shadow-overlay)',
    overlayDark: 'var(--awb-shadow-overlay-dark)',
  },
} as const;
