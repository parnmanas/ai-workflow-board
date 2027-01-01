import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api';
import { useAuth } from '../../contexts/AuthContext';
import { t } from '../../i18n/core';
import type { VoicePhoneOptions } from '../../types';
import VoicePhonePanel from '../../voice/VoicePhonePanel';
import { ContactSheet } from './contactParts';
import type { Contact } from './contactsApi';
import { callNumber, phoneTypeName, spokenPhones } from './contactText';

/** AWB's own way to phone somebody (docs/voice-operator.md). Without a connected line it can only say what is missing. */
export interface PhoneLine { accountId: string; options: VoicePhoneOptions; connected: boolean }

/** Null while that is not known, and for somebody who may not have calls made. */
export function usePhoneLine(): PhoneLine | null {
  const { currentAccountId: accountId, hasPermission } = useAuth();
  const may = hasPermission('voice.call');
  const [line, setLine] = useState<PhoneLine | null>(null);
  useEffect(() => {
    if (!may || !accountId) return;
    let here = true;
    api.voicePhoneOptions(accountId).then(options => { if (here) setLine({ accountId, options, connected: options.enabled && Object.values(options.providers).some(Boolean) }); }, () => { /* Then there is no such button. */ });
    return () => { here = false; };
  }, [accountId, may]);
  return line;
}

/** Has AI phone a person: the number, what it is about, and the same last button as on the voice page. */
export function CallSheet({ person, line, onClose }: { person: Contact; line: PhoneLine; onClose: () => void }) {
  const { hasPermission } = useAuth();
  const numbers = spokenPhones(person).map(({ value, type, label }) => ({ value: callNumber(value), label: `${label || phoneTypeName(type)} · ${value}` }));
  const [draft, setDraft] = useState({ destination: numbers[0]?.value ?? '', objective: '', conditions: '' });
  if (line.connected) return <ContactSheet title={t('AI calls {name}', { name: person.name })} onClose={onClose}>
    <div className="contact-phoning"><VoicePhonePanel accountId={line.accountId} options={line.options} draft={draft} setDraft={setDraft} numbers={numbers} /></div>
  </ContactSheet>;
  const admin = hasPermission('admin.access');
  return <ContactSheet title={t('AI calls for you')} onClose={onClose}>
    <p className="contact-lead">{t('Write what it is about, and AI calls {name} in your place. The result is kept under past contact.', { name: person.name })}</p>
    <div className="contact-callout" role="note">
      <p>{t('This needs a phone line first: a KAT Cloud number or a SIP line.')}{!admin && ` ${t('Ask an administrator to connect it.')}`}</p>
      {admin && <div className="contact-buttons"><Link className="contact-button" to="/admin/voice">{t('Voice settings')}</Link></div>}
    </div>
  </ContactSheet>;
}
