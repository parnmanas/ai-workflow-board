import React, { useState } from 'react';
import { t } from '../i18n/core';
import { Button } from './common/Button';
import type { VaultEntry } from './personalVault.crypto';
import { TYPING_FIELDS, typingProblem, type TypingField, type TypingRequest } from './siteTyping';

const fieldName = (field: TypingField) =>
  field === 'username' ? t('Username only') : field === 'password' ? t('Password only') : t('Username, Tab, then password');
export const vaultEntryLabel = (entry: VaultEntry) =>
  (entry.kind === 'website' ? entry.origin : entry.name) + (entry.username ? ' · ' + entry.username : '');

interface Props {
  requests: readonly TypingRequest[];
  entries: readonly VaultEntry[];
  busy: boolean;
  onApprove: (row: TypingRequest, entry: VaultEntry, field: TypingField) => void;
  onReject: (row: TypingRequest) => void;
}

/** Hosts asking to type a saved login into the window that has focus on their screen. */
export default function SiteTypingRequests({ requests, entries, busy, onApprove, onReject }: Props) {
  // Choices are kept per request: the list is re-rendered as requests arrive and expire.
  const [choice, setChoice] = useState<Record<string, { entryId: string; field: TypingField }>>({});
  return (
    <section aria-labelledby="site-typing-heading">
      <h3 id="site-typing-heading">{t('Sign-in requests from your hosts')}</h3>
      <p>
        {t(
          'An agent on one of your hosts can ask you to type a saved login into the window that has focus there. Choose the login, check the host and window, and approve. The login is encrypted in this browser for that host and typed there. The agent does not receive it, but it controls the application the text is typed into.',
        )}
      </p>
      {requests.length === 0 && <p>{t('No sign-in request is waiting.')}</p>}
      {requests.map((row) => {
        const selected = choice[row.id] ?? { entryId: '', field: 'username_password' as TypingField };
        const entry = entries.find((e) => e.id === selected.entryId);
        const problem = entry ? typingProblem(entry, selected.field) : null;
        const update = (next: Partial<typeof selected>) => setChoice((all) => ({ ...all, [row.id]: { ...selected, ...next } }));
        return (
          <form
            key={row.id}
            method="dialog"
            autoComplete="off"
            className="personal-vault-form"
            aria-label={t('Sign-in request from {host}', { host: row.hostName })}
            onSubmit={(e) => {
              e.preventDefault();
              if (entry && !problem) onApprove(row, entry, selected.field);
            }}
          >
            <fieldset disabled={busy}>
              <dl className="personal-vault-facts">
                <dt>{t('Host')}</dt>
                <dd>{row.hostName || row.hostId}</dd>
                <dt>{t('Focused window')}</dt>
                <dd>{row.windowTitle || t('(untitled window)')}</dd>
                {row.note && (
                  <>
                    <dt>{t('Note from the agent')}</dt>
                    <dd>{row.note}</dd>
                  </>
                )}
                <dt>{t('Request expires')}</dt>
                <dd>{new Date(row.expiresAt).toLocaleTimeString()}</dd>
              </dl>
              <label>
                {t('Login to type')}
                <select value={selected.entryId} onChange={(e) => update({ entryId: e.target.value })} required>
                  <option value="">—</option>
                  {entries.map((e) => (
                    <option key={e.id} value={e.id}>
                      {vaultEntryLabel(e)}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {t('What to type')}
                <select value={selected.field} onChange={(e) => update({ field: e.target.value as TypingField })}>
                  {TYPING_FIELDS.map((field) => (
                    <option key={field} value={field}>
                      {fieldName(field)}
                    </option>
                  ))}
                </select>
              </label>
              {problem === 'username' && <p role="alert">{t('This login has no username. Choose Password only.')}</p>}
              {problem === 'unsupported' && (
                <p role="alert">{t('This login is too long or contains a line break and cannot be typed.')}</p>
              )}
              <div className="personal-vault-actions">
                <Button type="submit" disabled={!entry || !!problem}>
                  {t('Approve and type on this host')}
                </Button>
                <Button type="button" variant="secondary" onClick={() => onReject(row)}>
                  {t('Decline request')}
                </Button>
              </div>
            </fieldset>
          </form>
        );
      })}
    </section>
  );
}
