import React, { useCallback, useEffect, useState } from 'react';
import { t as translate, getLocaleTag } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import { api } from '../../api';
import { tokens } from '../../tokens';
import type { LiveVoiceCheck, LiveVoiceProvider, PhoneAgentVoices, VoiceConfigView } from '../../types';
import { phoneErrorMessage } from '../../voice/phoneError';
import { liveChoiceOptions, liveEnginesLabel, liveModelOptions, liveVoiceName, liveVoiceOptions } from '../../voice/liveModels';
import { Button, Card, Select } from '../common';
import VoicePicker from './VoicePicker';
import { engineLabel } from './VoiceEngineCards';
import { Pill, SectionHead, grid2, itemBox, itemFooter, sectionHint, sttLabel, useVoiceListing, type FieldRenderer } from './voiceSettingsUi';

/**
 * Admin → Voice 의 "실시간 대화" 와 "전화 발신" 카드(docs/voice-operator.md "실시간 대화" · "전화 목소리").
 * 모델마다 상자 하나 — 상태 · 목소리 · 연결 확인 · 키(접어 둠). 전화는 공급자마다 상자 하나 — 준비 상태 · 통화 목소리 ·
 * 연결 칸(접어 둠). 값은 페이지의 저장 막대로 함께 저장한다.
 */

interface CardProps {
  values: Record<string, string>;
  saved: Record<string, string>;
  set: (key: string, value: string) => void;
  field: FieldRenderer;
  status: VoiceConfigView | null;
  preferred: string[];
}

const modelLabel = (id: LiveVoiceProvider) => liveModelOptions.find((m) => m.value === id)?.label ?? id;
const time = (iso: string) => new Date(iso).toLocaleTimeString(getLocaleTag(), { hour: '2-digit', minute: '2-digit' });
const muted: React.CSSProperties = { fontSize: 12, color: tokens.colors.textMuted, lineHeight: 1.5 };
const warning: React.CSSProperties = { fontSize: 12, lineHeight: 1.5, color: tokens.colors.warningLight };

/** 연결 확인 결과 — 서버의 code 로 번역한다. 모르는 code 는 서버의 영어 문장을 그대로 보인다. */
function checkMessage(check: LiveVoiceCheck) {
  switch (check.code) {
    case 'connected': return translate('Connected — this key can use {model}.', { model: check.model });
    case 'no_key': return translate('No API key is saved for this model.');
    case 'unreachable': return translate('Could not reach the provider.');
    case 'key_rejected': return translate('The provider rejected the key (or the key lacks permission for live voice).');
    case 'model_unavailable': return translate('This key cannot use {model}.', { model: check.model });
    case 'rate_limited': return translate('The provider is rate limiting or the quota is used up.');
    case 'http_error': return translate('The provider answered HTTP {status}.', { status: check.status ?? '?' });
    default: return check.message;
  }
}

/** "연결 설정 ▾" — 키 같은 연결 칸을 접어 둔다. */
function ConnectionToggle({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  useLocale();
  return (
    <Button size="sm" variant="ghost" onClick={onToggle} aria-expanded={open}>
      {translate('Connection')} {open ? '▴' : '▾'}
    </Button>
  );
}

// ─── 실시간 대화 ─────────────────────────────────────────────────────────────

const LIVE_KEYS: Record<LiveVoiceProvider, { key: string; label: () => string; placeholder?: () => string } | null> = {
  openai: { key: 'voice.live.openai.api_key', label: () => translate('GPT-Live project API key'), placeholder: () => translate('Uses the saved official OpenAI key if blank') },
  gemini: { key: 'voice.live.gemini.api_key', label: () => translate('Gemini Developer API key') },
  // ElevenLabs 는 음성 출력의 키를 같이 쓴다.
  elevenlabs: null,
};

export function LiveSettingsCard({ values, saved, set, field, status, preferred, onOpenAssistant }: CardProps & { onOpenAssistant: () => void }) {
  useLocale();
  const choice = values['voice.live.provider'] || 'none';
  const defaultLabel = choice === 'engines' ? liveEnginesLabel() : liveChoiceOptions().find((o) => o.value === choice)?.label;
  return (
    <Card padding="20px">
      <SectionHead title={translate('Live conversation')}
        hint={translate('Talk with a voice model from the voice assistant. Voices apply to new conversations; people can still pick another voice for one conversation.')}>
        <Button size="sm" variant="secondary" onClick={onOpenAssistant}>{translate('Open voice assistant')}</Button>
      </SectionHead>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 14 }}>
        <div style={{ flex: '0 1 340px', minWidth: 0, width: '100%' }}>
          <Select aria-label={translate('Default live model')} label={translate('Default live model')} value={choice}
            options={[{ value: 'none', label: translate('Off') }, ...liveChoiceOptions()]} onChange={(e) => set('voice.live.provider', e.target.value)} />
        </div>
        <span style={{ ...muted, flex: '1 1 220px', paddingBottom: 8 }}>
          {choice === 'none'
            ? translate('Live conversations are off. Choose a default model to turn them on.')
            : translate('Conversations start with {model}. Any other ready model can still be picked in the voice assistant.', { model: defaultLabel ?? choice })}
        </span>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 300px), 1fr))', gap: 14, alignItems: 'start' }}>
        {liveModelOptions.map((m) => (
          <LiveModelBox key={m.value} id={m.value} values={values} saved={saved} set={set} field={field} status={status} preferred={preferred} isDefault={choice === m.value} />
        ))}
        <EnginesBox status={status} isDefault={choice === 'engines'} />
      </div>
    </Card>
  );
}

function LiveModelBox({ id, values, saved, set, field, status, preferred, isDefault }: CardProps & { id: LiveVoiceProvider; isDefault: boolean }) {
  useLocale();
  const live = status?.live;
  const keyInfo = LIVE_KEYS[id];
  const hasKey = !!live?.providers[id];
  const [connection, setConnection] = useState(false);
  const [check, setCheck] = useState<LiveVoiceCheck | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  // 연결 확인은 저장된 키로 한다 — 고치고 저장하지 않은 키는 확인할 수 없다.
  const keyDirty = id === 'elevenlabs'
    ? values['voice.elevenlabs.api_key'] !== saved['voice.elevenlabs.api_key']
    : !!keyInfo && values[keyInfo.key] !== saved[keyInfo.key];
  const elevenKey = !!saved['voice.elevenlabs.api_key'];
  const eleven = useVoiceListing(id === 'elevenlabs' && elevenKey ? 'elevenlabs' : undefined);
  const choices = live?.voices?.[id];

  const runCheck = async () => {
    setChecking(true);
    setCheckError(null);
    try {
      setCheck(await api.checkLiveVoice(id));
    } catch (err: any) {
      setCheckError(err?.message || translate('Could not check the connection'));
    } finally {
      setChecking(false);
    }
  };

  const voiceControl = () => {
    if (id === 'openai' && choices) {
      return <Select label={translate('GPT-Live voice')} aria-label={translate('GPT-Live voice')}
        value={values['voice.live.openai.voice'] || choices.selected}
        options={liveVoiceOptions(choices.options)} onChange={(e) => set('voice.live.openai.voice', e.target.value)} />;
    }
    if (id === 'gemini' && choices) {
      return <Select label={translate('Gemini Live voice')} aria-label={translate('Gemini Live voice')}
        value={values['voice.live.gemini.voice'] ?? choices.selected}
        options={liveVoiceOptions(['', ...choices.options])} onChange={(e) => set('voice.live.gemini.voice', e.target.value)} />;
    }
    if (id === 'elevenlabs') {
      if (!elevenKey) return <div style={muted}>{translate('Connect ElevenLabs in Speech output to choose a voice.')}</div>;
      if (eleven.error) return field('voice.live.elevenlabs.voice', translate('Eleven Realtime voice ID'), { placeholder: 'brian' });
      return <VoicePicker label={translate('Eleven Realtime voice')} voices={eleven.listing?.voices ?? []} preferred={preferred}
        value={values['voice.live.elevenlabs.voice'] === 'brian' ? '' : values['voice.live.elevenlabs.voice'] || ''}
        defaultOption={{ label: 'Brian' }} disabled={!eleven.listing} placeholder={translate('Loading voices…')}
        onChange={(voice) => set('voice.live.elevenlabs.voice', voice || 'brian')} />;
    }
    return null;
  };

  return (
    <div data-live-model={id} style={itemBox(isDefault)}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 14.5, fontWeight: 700, color: tokens.colors.textStrong, minWidth: 0, overflowWrap: 'anywhere' }}>{modelLabel(id)}</span>
        {isDefault && <Pill tone="success">{translate('Default')}</Pill>}
        {!hasKey && <Pill tone="warning">{translate('No key')}</Pill>}
      </div>
      {voiceControl()}
      <div style={itemFooter}>
        <span role="status" style={{ flex: '1 1 160px', minWidth: 0, overflowWrap: 'anywhere', color: check ? (check.ok ? tokens.colors.successLight : tokens.colors.warningLight) : undefined }}>
          {checking ? translate('Checking…')
            : checkError ? checkError
              : check ? `${check.ok ? '✓' : '⚠'} ${checkMessage(check)} · ${time(check.checked_at)}`
                : hasKey ? translate('Key saved — not checked yet') : translate('Add a key to use this model.')}
        </span>
        <span style={{ display: 'flex', gap: 4, marginLeft: 'auto' }}>
          <Button size="sm" variant="ghost" onClick={() => void runCheck()} disabled={!hasKey || checking || keyDirty}
            title={keyDirty ? translate('Save the new key first.') : undefined}>
            {translate('Check connection')}
          </Button>
          <ConnectionToggle open={connection} onToggle={() => setConnection((v) => !v)} />
        </span>
      </div>
      {connection && (keyInfo
        ? <div style={grid2}>{field(keyInfo.key, keyInfo.label(), { secret: true, placeholder: keyInfo.placeholder?.() })}</div>
        : <div style={muted}>{translate('ElevenLabs live conversations use the ElevenLabs key from Speech output.')}</div>)}
    </div>
  );
}

/** 엔진 설정으로 대화 — STT(음성 입력) → AWB operator → TTS(음성 출력). 브라우저 대화 전용. */
function EnginesBox({ status, isDefault }: { status: VoiceConfigView | null; isDefault: boolean }) {
  useLocale();
  const ready = !!status?.live?.engines?.ready;
  const stt = status?.stt;
  const tts = status?.tts;
  const line = (label: string, ok: boolean, text: string) => (
    <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', fontSize: 12.5 }}>
      <span aria-hidden style={{ width: 7, height: 7, borderRadius: '50%', flexShrink: 0, background: ok ? tokens.colors.success : tokens.colors.warning }} />
      <span style={{ color: tokens.colors.textSecondary, minWidth: 0, overflowWrap: 'anywhere' }}>
        <strong style={{ color: tokens.colors.textPrimary }}>{label}</strong> {text}
      </span>
    </div>
  );
  return (
    <div data-live-model="engines" style={itemBox(isDefault)}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 14.5, fontWeight: 700, color: tokens.colors.textStrong }}>{liveEnginesLabel()}</span>
        {isDefault && <Pill tone="success">{translate('Default')}</Pill>}
        <Pill tone={ready ? 'neutral' : 'warning'}>{ready ? translate('Ready') : translate('Not ready')}</Pill>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {line(translate('Speech input'), !!stt?.ready, stt?.ready ? sttLabel(stt.provider) : (stt?.provider && stt.provider !== 'none' ? stt.error || translate('not ready') : translate('off')))}
        {line(translate('AI'), true, translate('the AWB operator picked in the voice assistant'))}
        {line(translate('Speech output'), !!tts?.ready, tts?.ready
          ? `${engineLabel(tts.provider)}${tts.voice ? ` · ${tts.voice}` : ''}`
          : (tts?.provider && tts.provider !== 'none' ? tts.error || translate('not ready') : translate('off')))}
      </div>
      <div style={{ ...itemFooter, display: 'block', lineHeight: 1.5 }}>
        {translate('Browser conversations only — phone calls never use it. Each reply waits for the operator, so it is slower than a live model.')}
      </div>
    </div>
  );
}

// ─── 전화 발신 ───────────────────────────────────────────────────────────────

const KAT_VOICE_LABELS: Record<string, () => string> = {
  HIGH_FEMALE: () => translate('High female'),
  LOW_FEMALE: () => translate('Low female'),
  HIGH_MALE: () => translate('High male'),
  LOW_MALE: () => translate('Low male'),
};

/** 에이전트를 읽지 못한 사유 — 서버의 영어 문장 대신 HTTP 상태로 번역한다. */
function agentError(agent: { error?: string; error_status?: number } | null | undefined) {
  if (!agent?.error) return null;
  return agent.error_status
    ? translate('Could not read the agent (HTTP {status}).', { status: agent.error_status })
    : translate('Could not read the agent.');
}

/** 07012345678 → 070-1234-5678 */
const phoneNumberText = (number: string) => number.replace(/^(02|0\d\d)(\d{3,4})(\d{4})$/, '$1-$2-$3');

export function PhoneSettingsCard({ values, saved, set, field, status, preferred }: CardProps) {
  useLocale();
  const filled = (key: string) => !!(values[key] || '').trim();
  // 고르지 않았으면 서버와 같은 규칙(openAiPhoneRoute): SIP 회선을 넣어 두었으면 SIP, 아니면 KAT Cloud.
  const route = values['voice.phone.openai.route'] || (filled('voice.phone.openai.sip_url') ? 'sip' : 'kat');
  const katKeySaved = !!saved['voice.phone.kat.api_key'];
  const elevenReady = !!saved['voice.elevenlabs.api_key'] && !!saved['voice.live.elevenlabs.agent_id'];
  const katReady = katKeySaved && !!saved['voice.phone.kat.group_id'] && !!saved['voice.phone.kat.agent_id'];
  const [agents, setAgents] = useState<PhoneAgentVoices | null>(null);
  const [agentsError, setAgentsError] = useState<string | null>(null);
  const [agentsLoading, setAgentsLoading] = useState(false);
  const agentKey = [saved['voice.live.elevenlabs.agent_id'], saved['voice.phone.kat.group_id'], saved['voice.phone.kat.agent_id'],
    saved['voice.elevenlabs.api_key'], saved['voice.phone.kat.api_key']].join('\u0000');

  // 에이전트 목소리와 KAT 번호는 공급자에서 읽는다(무료 GET) — 연결 정보가 저장돼 있을 때만.
  const loadAgents = useCallback(async () => {
    setAgentsLoading(true);
    setAgentsError(null);
    try {
      setAgents(await api.phoneAgentVoices());
    } catch (err: any) {
      setAgentsError(err?.message || translate('Could not read the phone agents'));
    } finally {
      setAgentsLoading(false);
    }
  }, []);
  useEffect(() => {
    if (elevenReady || katKeySaved) void loadAgents();
    else setAgents(null);
  }, [agentKey, elevenReady, katKeySaved, loadAgents]);

  const liveVoices = status?.live?.voices?.openai;
  const liveVoice = values['voice.live.openai.voice'] || liveVoices?.selected || 'noeul';
  const openaiMissing = [
    !status?.live?.providers.openai && translate('GPT-Live key'),
    ...(route === 'kat' ? [
      !filled('voice.phone.kat.api_key') && translate('KAT Cloud API key'),
    ] : [
      !filled('voice.phone.openai.sip_url') && translate('SIP provider URL'),
      !filled('voice.phone.openai.sip_username') && translate('SIP username'),
      !filled('voice.phone.openai.sip_password') && translate('SIP password'),
      !filled('voice.phone.openai.caller_number') && translate('Registered caller number'),
    ]),
  ].filter(Boolean) as string[];
  const elevenMissing = [
    !filled('voice.elevenlabs.api_key') && translate('ElevenLabs API key'),
    !filled('voice.live.elevenlabs.agent_id') && translate('ElevenLabs Korean phone agent ID'),
    !filled('voice.phone.elevenlabs.phone_number_id') && translate('ElevenLabs phone number ID'),
  ].filter(Boolean) as string[];
  const katMissing = [
    !filled('voice.phone.kat.api_key') && translate('KAT Cloud API key'),
    !filled('voice.phone.kat.group_id') && translate('KAT group ID'),
    !filled('voice.phone.kat.agent_id') && translate('KAT outbound agent ID'),
    !filled('voice.phone.kat.channel_id') && translate('KAT caller channel ID'),
    !filled('voice.phone.kat.result_secret') && translate('KAT result tool secret'),
  ].filter(Boolean) as string[];

  const eleven = agents?.elevenlabs;
  const elevenVoice = values['voice.phone.elevenlabs.voice'] || '';
  const elevenListing = useVoiceListing(saved['voice.elevenlabs.api_key'] ? 'elevenlabs' : undefined);
  const kat = agents?.kat;
  const katNumbers = agents?.kat_numbers;
  const katNumber = values['voice.phone.kat.caller_number'] || '';
  const katNumberOptions = [
    { value: '', label: katNumbers?.main_number
      ? translate('Main number · {number}', { number: phoneNumberText(katNumbers.main_number) }) : translate('Main number of the project') },
    ...(katNumbers?.numbers ?? []).map((n) => ({ value: n.number, label: [phoneNumberText(n.number), n.name].filter(Boolean).join(' · ') })),
  ];
  // 저장한 번호가 목록에 없어도(목록을 읽지 못했거나 번호를 해지) 무엇이 저장돼 있는지는 보인다.
  if (katNumber && !katNumberOptions.some((o) => o.value === katNumber)) katNumberOptions.push({ value: katNumber, label: phoneNumberText(katNumber) });
  const agentState = agentsLoading ? translate('Reading the agent…') : agentsError;

  return (
    <Card padding="20px">
      <SectionHead title={translate('Phone calls')}
        hint={translate('People with phone permission place calls from the voice assistant. Each call is billed by the provider. Phone calls never use the engine settings.')} />
      <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 14 }}>
        <label style={{ fontSize: 13, display: 'flex', gap: 8, alignItems: 'center', paddingBottom: 8 }}>
          <input type="checkbox" checked={values['voice.phone.enabled'] === 'true'}
            onChange={(e) => set('voice.phone.enabled', String(e.target.checked))} /> {translate('Enable outbound phone calls')}
        </label>
        <div style={{ flex: '0 1 220px', minWidth: 0 }}>
          {field('voice.phone.monthly_call_limit', translate('Monthly calls per account'))}
        </div>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 300px), 1fr))', gap: 14, alignItems: 'start' }}>
        <PhoneProviderBox id="openai" title="OpenAI · GPT-Live" missing={openaiMissing}
          voice={<><Select label={translate('Phone voice')} aria-label={translate('OpenAI phone voice')}
            value={values['voice.phone.openai.voice'] || ''}
            options={[{ value: '', label: translate('Same as live conversation · {voice}', { voice: liveVoiceName(liveVoice) }) },
              ...liveVoiceOptions(liveVoices?.options ?? [])]}
            onChange={(e) => set('voice.phone.openai.voice', e.target.value)} />
            {route === 'kat' && katKeySaved && <Select label={translate('Caller number')} aria-label={translate('Caller number')}
              value={katNumber} options={katNumberOptions} disabled={!katNumbers}
              onChange={(e) => set('voice.phone.kat.caller_number', e.target.value)} />}
            {route === 'kat' && katNumbers?.error && <div role="status" style={warning}>{phoneErrorMessage(katNumbers.error)}</div>}
          </>}
          note={route === 'kat' ? translate('Calls go out from your KAT Cloud number.') : translate('Calls go out through your SIP trunk.')}>
          <div style={{ gridColumn: '1 / -1' }}>
            <Select label={translate('Phone line')} aria-label={translate('Phone line')} value={route}
              options={[{ value: 'kat', label: translate('KAT Cloud number (070)') }, { value: 'sip', label: translate('My SIP trunk') }]}
              onChange={(e) => set('voice.phone.openai.route', e.target.value)} />
          </div>
          {route === 'kat' ? <>
            {field('voice.phone.kat.api_key', translate('KAT Cloud API key'), { secret: true })}
            <p style={{ ...sectionHint, gridColumn: '1 / -1', margin: 0 }}>{translate('Sign up at katcloud.kr, create an API key and paste it here. Your number is found from the key.')}</p>
          </> : <>
            {field('voice.phone.openai.sip_url', translate('SIP provider URL'), { placeholder: 'sips:trunk.example.com' })}
            {field('voice.phone.openai.sip_username', translate('SIP username'))}
            {field('voice.phone.openai.sip_password', translate('SIP password'), { secret: true })}
            {field('voice.phone.openai.caller_number', translate('Registered caller number'), { placeholder: '+82…' })}
          </>}
        </PhoneProviderBox>

        <PhoneProviderBox id="elevenlabs" title="ElevenLabs · Eleven Realtime v1 Max" missing={elevenMissing}
          voice={<>
            {eleven && !eleven.error && (
              <div style={muted}>
                {translate('Agent voice')}: <strong style={{ color: tokens.colors.textPrimary }}>{eleven.voice_name || eleven.voice_id || translate('not set')}</strong>
                {eleven.voice_name && eleven.voice_id ? ` (${eleven.voice_id})` : ''}
              </div>
            )}
            {(agentState || eleven?.error) && <div style={muted}>{agentState || agentError(eleven)}</div>}
            {saved['voice.elevenlabs.api_key'] && !elevenListing.error
              ? <VoicePicker label={translate('Phone voice')} voices={elevenListing.listing?.voices ?? []} preferred={preferred}
                value={elevenVoice} disabled={!elevenListing.listing} placeholder={translate('Loading voices…')}
                defaultOption={{ label: translate('Agent voice'), detail: eleven?.voice_name || undefined }}
                onChange={(voice) => set('voice.phone.elevenlabs.voice', voice)} />
              : field('voice.phone.elevenlabs.voice', translate('ElevenLabs phone voice ID'), { placeholder: translate('Agent voice') })}
            {eleven && !eleven.error && !eleven.override_allowed && (
              <div role="status" style={elevenVoice ? warning : muted}>
                {elevenVoice
                  ? translate('This agent does not allow a per-call voice, so calls will be refused until you turn on the Voice ID override in the agent’s Security tab, or pick “Agent voice”.')
                  : translate('To choose a voice per call, turn on the Voice ID override in the agent’s Security tab. Otherwise change the agent voice in the ElevenLabs console.')}
              </div>
            )}
          </>}
          note={eleven?.override_allowed ? translate('Sent with every call as a voice override.') : undefined}>
          {field('voice.live.elevenlabs.agent_id', translate('ElevenLabs Korean phone agent ID'))}
          {field('voice.phone.elevenlabs.phone_number_id', translate('ElevenLabs phone number ID'))}
          <p style={{ ...sectionHint, gridColumn: '1 / -1', margin: 0 }}>{translate('Use the Korean Max phone agent with awb_objective and awb_conditions as dynamic variables. Collect awb_outcome, awb_summary and the boolean awb_counterparty_confirmed.')}</p>
        </PhoneProviderBox>

        <PhoneProviderBox id="kat" title="KAT Cloud · Gemini 3.8 Live" missing={katMissing}
          voice={<>
            <div style={muted}>
              {translate('Agent voice')}:{' '}
              <strong style={{ color: tokens.colors.textPrimary }}>
                {kat && !kat.error ? (kat.voice ? `${KAT_VOICE_LABELS[kat.voice]?.() ?? kat.voice} (${kat.voice})` : translate('Group voice')) : '—'}
              </strong>
            </div>
            {(agentState || kat?.error) && <div style={muted}>{agentState || agentError(kat)}</div>}
            <div style={muted}>{translate('KAT fixes the voice on the agent, not per call. Change it in the KAT Cloud console.')}</div>
          </>}>
          {field('voice.phone.kat.api_key', translate('KAT Cloud API key'), { secret: true })}
          {field('voice.phone.kat.group_id', translate('KAT group ID'))}
          {field('voice.phone.kat.agent_id', translate('KAT outbound agent ID'))}
          {field('voice.phone.kat.channel_id', translate('KAT caller channel ID'))}
          {field('voice.phone.kat.result_secret', translate('KAT result tool secret'), { secret: true })}
          <p style={{ ...sectionHint, gridColumn: '1 / -1', margin: 0 }}>{translate('Configure the KAT agent with Gemini 3.8 Live and the objective and conditions inputs. Point its result tool at /api/voice/phone/results/kat with the same bearer secret (at least 32 characters).')}</p>
          <p style={{ ...sectionHint, gridColumn: '1 / -1', margin: 0 }}>{translate('KAT result tool fields: outcome, summary, counterparty_confirmed (boolean).')}</p>
        </PhoneProviderBox>
      </div>
      {(elevenReady || katKeySaved) && (
        <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 8 }}>
          <Button size="sm" variant="ghost" onClick={() => void loadAgents()} disabled={agentsLoading}>↻ {translate('Read voices and numbers again')}</Button>
        </div>
      )}
    </Card>
  );
}

function PhoneProviderBox({ id, title, missing, voice, note, children }: {
  id: string; title: string; missing: string[]; voice: React.ReactNode; note?: string; children: React.ReactNode;
}) {
  useLocale();
  const [connection, setConnection] = useState(false);
  const ready = missing.length === 0;
  return (
    <div data-phone-provider={id} style={itemBox(false)}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 14.5, fontWeight: 700, color: tokens.colors.textStrong, minWidth: 0, overflowWrap: 'anywhere' }}>{title}</span>
        <Pill tone={ready ? 'success' : 'warning'}>{ready ? translate('Ready') : translate('Not connected')}</Pill>
      </div>
      {voice}
      <div style={itemFooter}>
        <span style={{ flex: '1 1 160px', minWidth: 0, overflowWrap: 'anywhere' }}>
          {ready ? note ?? '' : translate('Missing: {fields}', { fields: missing.join(', ') })}
        </span>
        <span style={{ marginLeft: 'auto' }}><ConnectionToggle open={connection} onToggle={() => setConnection((v) => !v)} /></span>
      </div>
      {connection && <div style={grid2}>{children}</div>}
    </div>
  );
}
