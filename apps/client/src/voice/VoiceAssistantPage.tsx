import React, { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { Select } from '../components/common';
import { useAuth } from '../contexts/AuthContext';
import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import { tokens } from '../tokens';
import type { VoiceConfigView, VoicePhoneOptions } from '../types';
import { useVoiceOperators } from './operator';
import LiveVoicePanel, { type PhoneDraft } from './LiveVoicePanel';
import VoicePhonePanel from './VoicePhonePanel';
import { phoneErrorMessage } from './phoneError';

function AccountVoice({ accountId, operatorId }: { accountId: string; operatorId: string }) {
  const { hasPermission } = useAuth();
  const canTalk = hasPermission('voice.use');
  const canCall = hasPermission('voice.call');
  const operators = useVoiceOperators(canTalk && hasPermission('agent_sessions.use')).filter(op => op.account_id === accountId);
  const [config, setConfig] = useState<VoiceConfigView | null>(null);
  const [phone, setPhone] = useState<VoicePhoneOptions | null>(null);
  const [talkError, setTalkError] = useState('');
  const [phoneError, setPhoneError] = useState('');
  const [draft, setDraft] = useState<PhoneDraft>({ destination: '', objective: '', conditions: '' });
  useEffect(() => {
    let alive = true;
    if (canTalk) void api.getVoiceConfig().then(value => { if (alive) setConfig(value); })
      .catch(err => { if (alive) setTalkError(err.message); });
    if (canCall) void api.voicePhoneOptions(accountId).then(value => { if (alive) setPhone(value); })
      .catch(err => { if (alive) setPhoneError(phoneErrorMessage(err)); });
    return () => { alive = false; };
  }, [accountId, canTalk, canCall]);
  return <>
    {talkError && <div role="alert">{talkError}</div>}
    {phoneError && <div role="alert">{phoneError}</div>}
    {canTalk && (config?.live ? <LiveVoicePanel live={config.live} operators={operators} initialOperator={operatorId}
      preparePhone={canCall && phone?.enabled ? setDraft : undefined} />
      : !talkError && <p>{config ? t('Live conversations are off in Voice settings.') : t('Loading…')}</p>)}
    {canCall && (phone ? <VoicePhonePanel accountId={accountId} options={phone} defaultProvider={config?.live?.provider === 'engines' ? 'none' : config?.live?.provider}
      draft={draft} setDraft={setDraft} /> : !phoneError && <p>{t('Loading…')}</p>)}
  </>;
}

export default function VoiceAssistantPage() {
  useLocale();
  const { availableAccounts, currentAccountId, hasPermission, user } = useAuth();
  const [params, setParams] = useSearchParams();
  const selected = params.get('account');
  const accountId = availableAccounts.find(a => a.id === selected)?.id || currentAccountId;
  const allowed = hasPermission('voice.use') || hasPermission('voice.call');
  return <main style={{ padding: 'clamp(12px,3vw,28px)', width: '100%', boxSizing: 'border-box', maxWidth: 980, margin: '0 auto', overflowY: 'auto' }}>
    <div style={{ display: 'grid', gap: 16 }}>
      <header style={{ display: 'flex', gap: 12, alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
        <h1 style={{ margin: 0, fontSize: 24, color: tokens.colors.textStrong }}>{t('Voice assistant')}</h1>
        {user?.role === 'admin' && <Link to="/admin/voice">{t('Voice settings')}</Link>}
      </header>
      {allowed && availableAccounts.length > 1 && <Select label={t('Account')} aria-label={t('Account')} value={accountId || ''}
        options={availableAccounts.map(a => ({ value: a.id, label: a.name }))} onChange={e => setParams({ account: e.target.value })} />}
      {allowed && accountId ? <AccountVoice key={accountId} accountId={accountId} operatorId={params.get('operator') || ''} />
        : <p>{t('Voice access is unavailable for this account.')}</p>}
    </div>
  </main>;
}
