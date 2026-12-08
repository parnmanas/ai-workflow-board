import React, { useEffect, useRef, useState } from 'react';
import { t as translate } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import { useWorkspace } from '../../modes/WorkspaceContext';
import type { WorkspaceId } from '../../modes/registry';

/**
 * Header workspace switcher. The current workspace name is always shown; the
 * menu lists only the workspaces this user may open. Switching is navigation
 * only — the account and permissions stay the same.
 *
 * Keyboard: Enter/Space/ArrowDown opens, arrows move, Escape closes and
 * returns focus. Alt+1…5 switches directly from anywhere.
 */
export default function WorkspaceSwitcher() {
  useLocale();
  const { workspace, available, switchTo } = useWorkspace();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      // Option+digit types characters on macOS: never take it from a text field.
      const target = event.target as HTMLElement | null;
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
      // event.code keeps the digit when Option changes event.key (macOS).
      const digit = /^Digit(\d)$/.exec(event.code)?.[1] ?? event.key;
      const index = Number(digit) - 1;
      if (!Number.isInteger(index) || index < 0 || index >= available.length) return;
      event.preventDefault();
      switchTo(available[index].id);
      setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [available, switchTo]);

  useEffect(() => {
    if (!open) return;
    const items = () => Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []);
    const current = items().find((el) => el.getAttribute('aria-checked') === 'true') ?? items()[0];
    current?.focus();
    const onDown = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('touchstart', onDown);
    };
  }, [open]);

  const close = (focusTrigger = true) => {
    setOpen(false);
    if (focusTrigger) triggerRef.current?.focus();
  };

  const onMenuKey = (event: React.KeyboardEvent) => {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []);
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'Escape') { event.preventDefault(); close(); }
    else if (event.key === 'ArrowDown') { event.preventDefault(); items[(index + 1) % items.length]?.focus(); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); items[(index - 1 + items.length) % items.length]?.focus(); }
    else if (event.key === 'Home') { event.preventDefault(); items[0]?.focus(); }
    else if (event.key === 'End') { event.preventDefault(); items[items.length - 1]?.focus(); }
    else if (event.key === 'Tab') setOpen(false);
  };

  const pick = (id: WorkspaceId) => {
    setOpen(false);
    switchTo(id);
  };

  return (
    <div className="awb-ws-switcher">
      <button
        ref={triggerRef}
        type="button"
        className="awb-ws-trigger"
        data-testid="workspace-switcher"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={translate('Workspace: {0}. Change workspace', { 0: workspace.title() })}
        title={translate('Change workspace (Alt+1…{0})', { 0: available.length })}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') { event.preventDefault(); setOpen(true); }
        }}
      >
        <span className="awb-ws-glyph" aria-hidden="true">{workspace.icon}</span>
        <span className="awb-ws-label" data-testid="workspace-label">
          <span className="awb-desktop-only">{workspace.title()}</span>
          <span className="awb-mobile-only">{workspace.shortTitle()}</span>
        </span>
        <span className="awb-ws-caret" aria-hidden="true">▾</span>
      </button>
      {open && (
        <div ref={menuRef} className="awb-ws-menu" role="menu" aria-label={translate('Workspaces')} onKeyDown={onMenuKey}>
          <div className="awb-ws-menu-title" aria-hidden="true">{translate('Workspaces')}</div>
          {available.map((w, index) => {
            const current = w.id === workspace.id;
            return (
              <button
                key={w.id}
                type="button"
                role="menuitemradio"
                aria-checked={current}
                aria-current={current ? 'true' : undefined}
                className="awb-ws-option"
                data-workspace-option={w.id}
                onClick={() => pick(w.id)}
              >
                <span className="awb-ws-glyph" data-ws={w.id} aria-hidden="true">{w.icon}</span>
                <span style={{ minWidth: 0 }}>
                  <span className="awb-ws-option-name">{w.title()}</span>
                  <span className="awb-ws-option-desc">{w.description()}</span>
                </span>
                {current
                  ? <span className="awb-ws-option-check">{translate('Current')}</span>
                  : <span className="awb-ws-option-key awb-desktop-only" aria-hidden="true">Alt+{index + 1}</span>}
              </button>
            );
          })}
          <div className="awb-menu-sep" aria-hidden="true" />
          <div className="awb-ws-menu-title" style={{ textTransform: 'none', fontWeight: 500, lineHeight: 1.45 }}>
            {translate('Same account and permissions in every workspace. Settings and Security are common.')}
          </div>
        </div>
      )}
    </div>
  );
}
