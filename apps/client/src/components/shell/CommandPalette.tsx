import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { t as translate } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import { useAuth } from '../../contexts/AuthContext';
import { useWorkspace } from '../../modes/WorkspaceContext';
import { navItemVisible } from '../../modes/registry';
import { visibleSettingsGroups } from '../../modes/settingsMap';
import { useDialogFocus } from '../useDialogFocus';

/**
 * Common command / search (Ctrl+K or ⌘K). It jumps to screens the user may
 * open — workspaces, their menus, common screens and settings — or hands the
 * text to the Assistant. It does not search records: there is no cross-
 * workspace index, so nothing outside a screen's own permission check shows.
 */

interface Command {
  key: string;
  group: string;
  label: string;
  hint?: string;
  path: string;
  /** Handed over in navigation state, never in the URL (it may be private text). */
  draft?: string;
}

export function useCommands(): Command[] {
  const { available } = useWorkspace();
  const { hasPermission } = useAuth();
  return useMemo(() => {
    const list: Command[] = [];
    for (const w of available) {
      list.push({ key: `ws-${w.id}`, group: translate('Workspaces'), label: w.title(), hint: w.description(), path: w.home });
      for (const item of w.nav) {
        if (item.path === w.home || !navItemVisible(item, hasPermission)) continue;
        list.push({ key: `nav-${w.id}-${item.key}`, group: w.title(), label: item.label(), path: item.path });
      }
      if (w.id === 'dev' && hasPermission('agent_sessions.use')) {
        list.push({ key: 'nav-dev-sessions', group: w.title(), label: translate('Sessions'), path: '/sessions' });
      }
    }
    list.push({ key: 'chat', group: translate('Common'), label: translate('Chat'), path: '/chat' });
    list.push({ key: 'memo', group: translate('Common'), label: translate('Memo'), path: '/memo' });
    list.push({ key: 'memo-new', group: translate('Common'), label: translate('New memo'), path: '/memo/new' });
    if (hasPermission('voice.use') || hasPermission('voice.call')) list.push({ key: 'voice', group: translate('Common'), label: translate('Voice assistant'), path: '/voice' });
    list.push({ key: 'library', group: translate('Common'), label: translate('Docs & library'), path: '/library' });
    list.push({ key: 'resources', group: translate('Common'), label: translate('Resources'), path: '/resources' });
    list.push({ key: 'settings', group: translate('Settings'), label: translate('Settings'), path: '/settings' });
    for (const g of visibleSettingsGroups(hasPermission)) {
      for (const item of g.items) list.push({ key: `settings-${item.key}`, group: g.title(), label: item.title(), path: item.path });
    }
    return list;
  }, [available, hasPermission]);
}

export default function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  useLocale();
  const navigate = useNavigate();
  const commands = useCommands();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  useDialogFocus({ active: open, trap: true, containerRef, initialFocusRef: inputRef });

  useEffect(() => {
    if (open) { setQuery(''); setSelected(0); }
  }, [open]);

  const results = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matched = q
      ? commands.filter((c) => `${c.label} ${c.group} ${c.path}`.toLowerCase().includes(q))
      : commands;
    const list = matched.slice(0, 40);
    if (q) list.push({ key: 'ask', group: translate('Assistant'), label: translate('Ask the assistant: “{0}”', { 0: query.trim() }), path: '/assistant', draft: query.trim() });
    return list;
  }, [commands, query]);

  if (!open) return null;

  const run = (command: Command | undefined) => {
    if (!command) return;
    onClose();
    navigate(command.path, command.draft ? { state: { assistantDraft: command.draft } } : undefined);
  };

  let lastGroup = '';
  return (
    <div className="awb-cmd-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div ref={containerRef} className="awb-cmd" role="dialog" aria-modal="true" aria-label={translate('Go to or ask')}>
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls="awb-cmd-list"
          aria-activedescendant={results[selected] ? `awb-cmd-${results[selected].key}` : undefined}
          aria-label={translate('Search screens or type a request')}
          placeholder={translate('Search screens or type a request…')}
          value={query}
          onChange={(event) => { setQuery(event.target.value); setSelected(0); }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') { event.preventDefault(); onClose(); }
            else if (event.key === 'ArrowDown') { event.preventDefault(); setSelected((i) => Math.min(results.length - 1, i + 1)); }
            else if (event.key === 'ArrowUp') { event.preventDefault(); setSelected((i) => Math.max(0, i - 1)); }
            else if (event.key === 'Enter') { event.preventDefault(); run(results[selected]); }
          }}
        />
        <ul id="awb-cmd-list" className="awb-cmd-list" role="listbox" aria-label={translate('Results')}>
          {results.length === 0 && <li className="awb-cmd-empty">{translate('No matching screen')}</li>}
          {results.map((command, index) => {
            const heading = command.group !== lastGroup ? command.group : null;
            lastGroup = command.group;
            return (
              <React.Fragment key={command.key}>
                {heading && <li className="awb-cmd-group" role="presentation">{heading}</li>}
                <li
                  id={`awb-cmd-${command.key}`}
                  role="option"
                  aria-selected={index === selected}
                  className="awb-cmd-item"
                  onMouseEnter={() => setSelected(index)}
                  onClick={() => run(command)}
                >
                  <span>{command.label}</span>
                  <small className="ui-mono">{command.path.split('?')[0]}</small>
                </li>
              </React.Fragment>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
