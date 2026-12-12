import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { tokens } from '../../tokens';

// One "+" next to a prompt instead of a row of attach / camera / files / command buttons.
// The menu is portalled and fixed-positioned: composers can scroll (overflow:auto in landscape)
// and would clip an absolutely positioned menu. It opens above the trigger when there is room,
// otherwise below, and is clamped inside the viewport at every width. With a "⋯" glyph it is
// also a list row's menu of less frequent actions (password manager logins).

export interface ComposerMenuItem {
  id: string;
  icon: React.ReactNode;
  label: string;
  /** Longer explanation, shown as the item's tooltip. */
  title?: string;
  disabled?: boolean;
  /** Destructive, e.g. removing the row: drawn in the danger colour. */
  danger?: boolean;
  onSelect: () => void;
}

const MARGIN = 8;
const GAP = 6;

export function ComposerAddMenu({ label, items, disabled, badge, glyph, returnFocus = false }: {
  label: string;
  items: ComposerMenuItem[];
  disabled?: boolean;
  /** A count shown on the trigger, e.g. attached images. */
  badge?: number;
  /** The trigger's symbol. Only the default "+" turns into "×" while open. */
  glyph?: string;
  /** Focus the trigger again after an item is chosen, so keyboard users continue from the row. */
  returnFocus?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const enabled = items.filter(item => !item.disabled);

  const close = useCallback((focusTrigger: boolean) => {
    setOpen(false);
    setPlace(null);
    if (focusTrigger) trigger.current?.focus();
  }, []);

  // Place after the menu has a size; re-place when the viewport changes (keyboard, rotation).
  const measure = useCallback(() => {
    const anchor = trigger.current?.getBoundingClientRect();
    const box = menu.current?.getBoundingClientRect();
    if (!anchor || !box) return;
    const vw = window.innerWidth, vh = window.innerHeight;
    const above = anchor.top - GAP - box.height;
    const top = above >= MARGIN || anchor.bottom + GAP + box.height > vh - MARGIN
      ? Math.max(MARGIN, above) : anchor.bottom + GAP;
    const left = Math.min(Math.max(MARGIN, anchor.left), Math.max(MARGIN, vw - MARGIN - box.width));
    setPlace({ left, top });
  }, []);
  useLayoutEffect(() => { if (open) measure(); }, [open, measure, items.length]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (menu.current?.contains(target) || trigger.current?.contains(target)) return;
      close(false);
    };
    const onViewport = () => measure();
    document.addEventListener('pointerdown', onPointer, true);
    window.addEventListener('resize', onViewport);
    window.visualViewport?.addEventListener('resize', onViewport);
    // A scrolling page or list moves the trigger; the fixed menu follows it.
    window.addEventListener('scroll', onViewport, true);
    return () => {
      document.removeEventListener('pointerdown', onPointer, true);
      window.removeEventListener('resize', onViewport);
      window.visualViewport?.removeEventListener('resize', onViewport);
      window.removeEventListener('scroll', onViewport, true);
    };
  }, [open, close, measure]);

  // Focus the first usable item once the menu is placed.
  useEffect(() => {
    if (open && place) menu.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not([disabled])')?.focus();
  }, [open, !!place]);

  function onMenuKey(event: React.KeyboardEvent) {
    const nodes = [...(menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])') ?? [])];
    const index = nodes.indexOf(document.activeElement as HTMLButtonElement);
    const go = (next: number) => { event.preventDefault(); nodes[(next + nodes.length) % nodes.length]?.focus(); };
    if (event.key === 'ArrowDown') go(index + 1);
    else if (event.key === 'ArrowUp') go(index - 1);
    else if (event.key === 'Home') go(0);
    else if (event.key === 'End') go(nodes.length - 1);
    else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); }
    else if (event.key === 'Tab') close(false);
  }

  function choose(item: ComposerMenuItem) {
    if (item.disabled) return;
    close(returnFocus);
    item.onSelect();
  }

  const triggerOff = disabled || !enabled.length;
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="awb-composer-add"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={triggerOff}
        onClick={() => (open ? close(false) : setOpen(true))}
        onKeyDown={event => { if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && !open) { event.preventDefault(); setOpen(true); } }}
        style={{
          position: 'relative', height: 40, minWidth: 40, padding: '0 10px', borderRadius: tokens.radii.lg,
          border: `1px solid ${open ? tokens.colors.accent : tokens.colors.border}`,
          background: open ? tokens.colors.surfaceHover : tokens.colors.surface,
          color: triggerOff ? tokens.colors.textMuted : tokens.colors.textSecondary,
          fontSize: 20, lineHeight: 1, cursor: triggerOff ? 'not-allowed' : 'pointer',
        }}
      >
        <span aria-hidden style={{ display: 'inline-block', transform: open && !glyph ? 'rotate(45deg)' : 'none', transition: 'transform 120ms' }}>{glyph ?? '+'}</span>
        {!!badge && <span aria-hidden style={{
          position: 'absolute', top: -5, right: -5, minWidth: 16, height: 16, padding: '0 4px', borderRadius: 8,
          background: tokens.colors.accent, color: '#fff', fontSize: 10.5, fontWeight: 700, lineHeight: '16px', textAlign: 'center',
        }}>{badge}</span>}
      </button>
      {open && createPortal(
        <div
          ref={menu}
          role="menu"
          aria-label={label}
          onKeyDown={onMenuKey}
          style={{
            position: 'fixed', left: place?.left ?? 0, top: place?.top ?? 0, visibility: place ? 'visible' : 'hidden',
            zIndex: 1500, minWidth: 200, maxWidth: `calc(100vw - ${MARGIN * 2}px)`, padding: 4,
            display: 'flex', flexDirection: 'column', gap: 2,
            background: tokens.colors.surfaceCard, border: `1px solid ${tokens.colors.border}`,
            borderRadius: tokens.radii.lg, boxShadow: tokens.shadows.dropdown,
          }}
        >
          {items.map(item => (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              disabled={item.disabled}
              title={item.title}
              onClick={() => choose(item)}
              className="awb-composer-add-item"
              style={{
                display: 'flex', alignItems: 'center', gap: 10, width: '100%', minHeight: 40, padding: '8px 12px',
                border: 'none', borderRadius: tokens.radii.md, background: 'transparent', textAlign: 'left',
                color: item.disabled ? tokens.colors.textMuted : item.danger ? tokens.colors.dangerLight : tokens.colors.textPrimary,
                fontSize: 13.5, fontFamily: 'inherit', cursor: item.disabled ? 'not-allowed' : 'pointer', opacity: item.disabled ? 0.6 : 1,
              }}
            >
              <span aria-hidden style={{ width: 20, textAlign: 'center', fontSize: 16, flexShrink: 0 }}>{item.icon}</span>
              <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{item.label}</span>
            </button>
          ))}
        </div>,
        document.body,
      )}
    </>
  );
}
