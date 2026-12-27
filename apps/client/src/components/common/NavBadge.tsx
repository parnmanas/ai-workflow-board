import { t as translate } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import React from 'react';
import { tokens } from '../../tokens';

/**
 * Small red count badge shown on sidebar nav items, tab buttons, etc.
 *
 * - count === 0 renders nothing (returns null so callers don't need a
 *   conditional wrapper).
 * - count > max renders `${max}+` so a 247-notif inbox doesn't blow out
 *   the nav line height.
 * - `dot` forces a simple dot indicator regardless of count — useful when
 *   the exact number doesn't matter (e.g. "there's something here"). With a
 *   `label` it is announced and explained in a tooltip.
 */
export interface NavBadgeProps {
  count?: number;
  max?: number;
  dot?: boolean;
  // Override variant when we want non-red (e.g. admin-warn style).
  variant?: 'danger' | 'warning' | 'info' | 'update';
  // Inline-adjust size for tiny spots (nav icon corner vs. a wider row).
  size?: 'sm' | 'md';
  // Accessible description of what the number counts. Defaults to "N unread",
  // which is wrong for the badges that count pending users or agent errors —
  // pass the real meaning so screen readers don't announce a lie.
  label?: string;
}

const variantStyles: Record<NonNullable<NavBadgeProps['variant']>, { bg: string; fg: string }> = {
  danger: { bg: tokens.colors.dangerMid, fg: '#fff' },
  warning: { bg: tokens.colors.warningLight, fg: '#000' },
  info: { bg: tokens.colors.accent, fg: '#fff' },
  update: { bg: tokens.colors.update, fg: tokens.colors.surface },
};

export function NavBadge({
  count = 0,
  max = 99,
  dot,
  variant = 'danger',
  size = 'md',
  label,
}: NavBadgeProps) {
  useLocale();
  if (!dot && count <= 0) return null;
  const colors = variantStyles[variant];
  if (dot) {
    return (
      <span
        {...(label ? { role: 'img', 'aria-label': label, title: label } : { 'aria-hidden': true })}
        style={{
          width: size === 'sm' ? 6 : 8,
          height: size === 'sm' ? 6 : 8,
          borderRadius: tokens.radii.full,
          background: colors.bg,
          display: 'inline-block',
          flexShrink: 0,
        }}
      />
    );
  }
  // Display text is capped; the aria-label always carries the exact number so
  // "99+" is never the only thing a screen-reader user gets.
  const text = count > max ? `${max}+` : String(count);
  return (
    <span
      aria-label={label ?? translate('{0} unread', { 0: count })}
      title={label}
      style={{
        minWidth: size === 'sm' ? 14 : 16,
        height: size === 'sm' ? 14 : 16,
        padding: '0 5px',
        borderRadius: tokens.radii.full,
        background: colors.bg,
        color: colors.fg,
        fontSize: size === 'sm' ? 9 : 10,
        fontWeight: 700,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        lineHeight: 1,
        flexShrink: 0,
      }}
    >
      {text}
    </span>
  );
}
