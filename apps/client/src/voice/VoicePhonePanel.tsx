import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { Button, Card, Input, Select, Textarea } from '../components/common';
import { t, getLocaleTag } from '../i18n/core';
import { useLocale } from '../i18n/react';
import { tokens } from '../tokens';
import type { LiveVoiceProvider, VoicePhoneCall, VoicePhoneOptions } from '../types';
import { liveModelOptions } from './liveModels';
import { phoneErrorMessage } from './phoneError';
import { awaitsResult, callOutcomeText, callStatusText, isCalling } from './phoneText';
import type { PhoneDraft } from './LiveVoicePanel';

export default function VoicePhonePanel({ accountId, options, defaultProvider, draft, setDraft, numbers }: {
  accountId: string;
  options: VoicePhoneOptions;
  defaultProvider?: LiveVoiceProvider | 'none';
  draft: PhoneDraft;
  setDraft: (draft: PhoneDraft) => void;
  /** Calls one person only (docs/contacts.md): these numbers can be chosen, and only their calls are listed. The window around it has the frame and the title. */
  numbers?: { value: string; label: string }[];
}) {
  useLocale();
  const [selectedProvider, setProvider] = useState<LiveVoiceProvider | ''>('');
  const preferred = options.default_provider ?? defaultProvider;
  const provider = selectedProvider && options.providers[selectedProvider] ? selectedProvider :
    preferred && preferred !== 'none' && options.providers[preferred] ? preferred :
      liveModelOptions.find(m => options.providers[m.value])?.value ?? '';
  const [calls, setCalls] = useState<VoicePhoneCall[]>([]);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [listError, setListError] = useState('');
  const [canceling, setCanceling] = useState('');
  const lastRequest = useRef<{ id: string; fingerprint: string } | null>(null);
  const saving = useRef(false);
  const generation = useRef(0);
  const mounted = useRef(true);
  const form = useRef<HTMLFormElement>(null);
  const refresh = useCallback(async () => {
    const seq = ++generation.current;
    try {
      const { calls: rows } = await api.voicePhoneCalls(accountId);
      const next = await Promise.all(rows.map(row => awaitsResult(row.status) || row.status === 'unknown'
        ? api.voicePhoneCall(accountId, row.id).catch(() => row) : row));
      if (mounted.current && seq === generation.current) { setCalls(next); setListError(''); }
    } catch (err) {
      if (mounted.current && seq === generation.current) setListError(phoneErrorMessage(err, 'Could not load calls.'));
    } finally { if (mounted.current && seq === generation.current) setLoading(false); }
  }, [accountId]);
  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => { mounted.current = false; generation.current++; };
  }, [refresh]);
  const hasActiveCall = calls.some(call => awaitsResult(call.status));
  useEffect(() => {
    if (!hasActiveCall) return;
    let active = true;
    let timer: number;
    async function poll() {
      await refresh();
      if (active) timer = window.setTimeout(poll, 5000);
    }
    timer = window.setTimeout(poll, 5000);
    return () => { active = false; window.clearTimeout(timer); };
  }, [hasActiveCall, refresh]);

  function accept(call: VoicePhoneCall) {
    generation.current++;
    setLoading(false);
    setCalls(rows => [call, ...rows.filter(row => row.id !== call.id)]);
  }
  async function place(event: React.FormEvent) {
    event.preventDefault();
    if (saving.current || !provider || !draft.destination.trim() || !draft.objective.trim()) return;
    saving.current = true;
    setSending(true);
    setError('');
    const input = { provider, destination: draft.destination.trim(), objective: draft.objective.trim(), conditions: draft.conditions.trim() };
    try {
      const fingerprint = JSON.stringify(input);
      if (lastRequest.current?.fingerprint !== fingerprint) lastRequest.current = { id: crypto.randomUUID(), fingerprint };
      const call = await api.startVoicePhoneCall(accountId, { ...input, request_id: lastRequest.current.id });
      if (!mounted.current) return;
      accept(call);
      lastRequest.current = null;
      setDraft({ destination: numbers ? input.destination : '', objective: '', conditions: '' });
    } catch (err) { if (mounted.current) setError(phoneErrorMessage(err, 'Could not place call.')); }
    finally { saving.current = false; if (mounted.current) setSending(false); }
  }
  async function cancel(id: string) {
    setCanceling(id);
    setError('');
    try { const call = await api.cancelVoicePhoneCall(accountId, id); if (mounted.current) accept(call); }
    catch (err) { if (mounted.current) setError(phoneErrorMessage(err, 'Could not end call.')); }
    finally { if (mounted.current) setCanceling(''); }
  }
  function followUp(call: VoicePhoneCall) {
    setDraft({ destination: call.destination, objective: call.objective, conditions: call.conditions || '' });
    if (options.providers[call.provider]) setProvider(call.provider);
    // A deliberate follow-up is a distinct call, even when its inputs match a lost response.
    lastRequest.current = null;
    setError('');
    form.current?.querySelector<HTMLElement>('input, textarea')?.focus();
  }
  const listed = numbers ? calls.filter(call => numbers.some(number => number.value === call.destination)) : calls;
  const panel = <>
    {options.enabled ? <form ref={form} onSubmit={place} style={{ display: 'grid', gap: 10 }}>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(min(220px,100%),1fr))', gap: 10 }}>
        {numbers && <Select label={t('Destination number')} aria-label={t('Destination number')} value={draft.destination} disabled={sending} options={numbers}
          onChange={e => setDraft({ ...draft, destination: e.target.value })} />}
        <Select label={t('Call model')} aria-label={t('Call model')} value={provider} placeholder={t('Choose a configured model')} disabled={sending}
          options={liveModelOptions.map(m => ({ ...m, disabled: !options.providers[m.value] }))}
          onChange={e => setProvider(e.target.value as LiveVoiceProvider)} />
        {!numbers && <Input label={t('Destination number')} aria-label={t('Destination number')} type="tel" maxLength={40} required value={draft.destination} placeholder="+82…" disabled={sending}
          onChange={e => setDraft({ ...draft, destination: e.target.value })} />}
      </div>
      <Textarea label={t('Call objective')} aria-label={t('Call objective')} rows={2} maxLength={4000} required value={draft.objective} disabled={sending}
        onChange={e => setDraft({ ...draft, objective: e.target.value })} />
      <Textarea label={t('Allowed alternatives and limits')} aria-label={t('Allowed alternatives and limits')} rows={2} maxLength={4000} value={draft.conditions} disabled={sending}
        onChange={e => setDraft({ ...draft, conditions: e.target.value })} />
      <div><Button type="submit" disabled={sending || !provider || !options.providers[provider] || !draft.objective.trim() || !draft.destination.trim()}>
        {sending ? t('Submitting') : t('Place call')}
      </Button></div>
    </form> : <p>{t('Outbound phone calls are off in Voice settings.')}</p>}
    {(!numbers || listed.length > 0) && <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 16 }}>
      <h3 style={{ fontSize: 14 }}>{t('Recent calls')}</h3>
      <Button size="sm" variant="ghost" onClick={() => void refresh()}>{t('Refresh')}</Button>
    </div>}
    {error && <div role="alert" style={{ color: tokens.colors.dangerLight }}>{error}</div>}
    {listError && <div role="alert" style={{ color: tokens.colors.dangerLight }}>{listError}</div>}
    {!numbers && (loading ? <p>{t('Loading…')}</p> : calls.length === 0 && <p>{t('No phone calls yet.')}</p>)}
    <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
      {listed.map(call => <li key={call.id} style={{ borderTop: '1px solid ' + tokens.colors.border, padding: '10px 0', overflowWrap: 'anywhere' }}>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <strong>{call.destination}</strong><span>{callStatusText(call.status)}</span>
          <small>{new Date(call.created_at).toLocaleString(getLocaleTag())}</small>
          {(isCalling(call.status) || call.status === 'unknown') && call.status !== 'canceling' &&
            <Button size="sm" variant="ghost" onClick={() => void cancel(call.id)} disabled={!!canceling}>{t('End call')}</Button>}
          {options.enabled && !awaitsResult(call.status) && call.status !== 'unknown' &&
            <Button size="sm" variant="ghost" onClick={() => followUp(call)} disabled={sending}>{t('Prepare follow-up call')}</Button>}
        </div>
        <div>{call.objective}</div>
        <div>{callOutcomeText(call.outcome)}{call.summary && ' · ' + call.summary}</div>
        {call.error && <small>{phoneErrorMessage(call.error)}</small>}
      </li>)}
    </ul>
  </>;
  return numbers ? panel : <Card padding="18px"><h2 style={{ margin: '0 0 12px', fontSize: 17 }}>{t('Outbound phone calls')}</h2>{panel}</Card>;
}
