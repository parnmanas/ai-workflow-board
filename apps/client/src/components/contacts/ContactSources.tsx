import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../contexts/AuthContext';
import { useBoardStreamEvent } from '../../contexts/BoardStreamContext';
import { useToast } from '../../contexts/ToastContext';
import { getLocale, t } from '../../i18n/core';
import { localDay } from '../../inventory/logic';
import { connectNativeContacts, disconnectNativeContacts, nativeContactsStatus, syncNativeContacts, type NativeContactsStatus } from '../../native/androidBridge';
import { getApiBase } from '../../serverConfig';
import { triggerBlobDownload } from '../chat/utils/attachments';
import { Button } from '../common/Button';
import { connectionProblem, contactProblem, contactsApi, type AgentAccess, type ContactConnection, type ContactSources as Sources, type FileSource, type GoogleConnection } from './contactsApi';
import { WriteLog, WriteReview, WriteSwitch } from './ContactGoogleWrites';
import { ContactImport, countsText } from './ContactImport';
import { ContactSheet, useHelp } from './contactParts';
import { sourceName, timeAgo } from './contactText';

const FILES = '.vcf,.vcard,.csv,.tsv,.txt,.xlsx,text/vcard,text/x-vcard,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const people = (count: number) => t('{n} people', { n: count });
const when = (connection: ContactConnection) => connection.busy ? t('Importing now…') : connection.synced_at ? timeAgo(connection.synced_at) : t('Nothing came in yet');
const line = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' · ');

/** What a phone says when it could not send (androidBridge.ts). */
function phoneProblem(code: string): string {
  switch (code) {
    case 'permission_denied': return t('The app may not read the contacts of this phone. Allow it in the Android settings.');
    case 'revoked': return t('This phone is no longer connected. Connect it again.');
    case 'many_gone': return connectionProblem(code);
    default: return t('The phone could not send its contacts. Try again.');
  }
}

function Origin({ source, mark, title, badge, action, children }: { source: string; mark: string; title: string; badge?: React.ReactNode; action?: React.ReactNode; children: React.ReactNode }) {
  return <section className="contact-origin" aria-label={title}>
    <span className="contact-origin-mark" data-source={source} aria-hidden="true">{mark}</span>
    <div className="contact-origin-text"><h3>{title}{badge && <span className="ui-status" data-tone="done">{badge}</span>}</h3>{children}</div>
    {action && <div className="contact-origin-action">{action}</div>}
  </section>;
}

/** "Import and connect": where people come from, who may look at them, and the backup. */
export function ContactSources({ result, onClose, onChanged }: {
  /** How the way to Google ended, when the browser comes back from there. */
  result: string;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { hasPermission } = useAuth();
  const { showToast } = useToast();
  const [sources, setSources] = useState<Sources | null>(null);
  const [phone, setPhone] = useState<NativeContactsStatus | null>(null);
  const [problem, setProblem] = useState(result && result !== 'done' && result !== 'review' ? connectionProblem(result) : '');
  const [busy, setBusy] = useState('');
  const [leaving, setLeaving] = useState('');
  const [file, setFile] = useState<{ file: File; source: FileSource } | null>(null);
  /** What AWB would write at a Google account, or what it wrote there. Back from Google's yes, the first of it is shown at once. */
  const [writing, setWriting] = useState<{ what: 'review' | 'history'; id: string } | null>(null);
  const toReview = useRef(result === 'review');
  const [connected, setConnected] = useState(result === 'done');
  const input = useRef<HTMLInputElement>(null);
  const wanted = useRef<FileSource>('file');

  const read = useCallback(() => contactsApi.sources().then(setSources, error => setProblem(contactProblem(error))), []);
  const readPhone = useCallback(() => nativeContactsStatus().then(setPhone), []);
  useEffect(() => { void read(); void readPhone(); }, [read, readPhone]);
  useEffect(() => {
    if (!sources || !toReview.current) return;
    toReview.current = false;
    const item = sources.google.find(({ write }) => write.mode === 'review');
    // Where AWB wrote before, it just goes on.
    if (item) setWriting({ what: 'review', id: item.id }); else setConnected(true);
  }, [sources]);
  useBoardStreamEvent('contact_update', () => void read());

  /** One thing at a time; what the server answers is shown, and a failure is said where it happened. */
  const run = async (what: string, work: () => Promise<Sources | void>) => {
    setBusy(what);
    setProblem('');
    try { const now = await work(); if (now) setSources(now); } catch (error) { setProblem(contactProblem(error)); void read(); } finally { setBusy(''); }
  };
  /** With an account, whether AWB may write there. What may already is asked for again, or it would end. */
  const connectGoogle = (write?: GoogleConnection) => run('google', async () => { const { url } = await contactsApi.startGoogle(getLocale(), write?.id); window.location.assign(url); });
  const sync = (connection: ContactConnection, confirm = false) => run(connection.id, () => contactsApi.sync(connection.id, confirm));
  const disconnect = (connection: ContactConnection, purge: boolean) => run(connection.id, async () => {
    const now = await contactsApi.disconnect(connection.id, purge);
    setLeaving('');
    if (phone?.connected && phone.device_id === connection.device_id) { await disconnectNativeContacts().catch(() => undefined); await readPhone(); }
    if (purge) onChanged();
    return now;
  });
  const usePhone = (work: () => Promise<void>) => run('phone', async () => {
    try { await work(); } catch (error) { setProblem(phoneProblem((error as Error).message)); }
    await readPhone();
    return contactsApi.sources();
  });
  const connectPhone = () => usePhone(async () => {
    const { token } = await contactsApi.connectPhone(phone!.device_id, phone!.device_name);
    await connectNativeContacts(new URL(`${getApiBase()}/contacts/ingest`, window.location.origin).href, token);
  });
  const backup = (format: 'vcf' | 'xlsx') => run(format, async () => {
    triggerBlobDownload(await contactsApi.backup(format, getLocale()), `awb-contacts-${localDay()}.${format}`);
  });
  const undo = (id: string) => run(id, async () => {
    const { removed, kept } = await contactsApi.undoImport(id);
    showToast(line(t('The import is undone'), removed > 0 && t('{n} people removed', { n: removed }), kept > 0 && t('{n} stayed because you wrote something about them', { n: kept })), 'success');
    onChanged();
    return contactsApi.sources();
  });

  const upload = (source: FileSource) => <Button variant="secondary" onClick={() => { wanted.current = source; input.current?.click(); }}>{t('Upload a file')}</Button>;
  /** The newest file of this kind, and the way back from it. */
  const latest = (source: FileSource) => {
    const { latest } = sources!.files[source];
    return latest?.can_undo && latest.state !== 'undone' && <p className="contact-quiet">{t('File of {when}: {what}', { when: timeAgo(latest.created_at), what: countsText(latest.counts) })} <button type="button" className="contact-link" disabled={!!busy} onClick={() => void undo(latest.id)}>{t('Undo this import')}</button></p>;
  };
  const connection = (item: ContactConnection | GoogleConnection, other?: React.ReactNode) => <React.Fragment key={item.id}>
    {item.last_error && !item.busy && <p className="contact-problem" role="alert">{connectionProblem(item.last_error)}
      {item.last_error === 'many_gone' && <> <button type="button" className="contact-link" disabled={!!busy} onClick={() => void sync(item, true)}>{t('That is right, apply it')}</button></>}</p>}
    {leaving === item.id ? <div className="contact-callout"><p>{t('Disconnect {name}? What about its {n} people?', { name: item.label || item.provider, n: item.people })}</p>
      {'write' in item && item.write.undoable > 0 && <p>{t('What AWB saved to Google stays there. If you delete the people too, it can no longer be taken back.')}</p>}
      <div className="contact-buttons"><Button variant="secondary" onClick={() => setLeaving('')}>{t('Cancel')}</Button><Button variant="danger" disabled={!!busy} onClick={() => void disconnect(item, true)}>{t('Delete them too')}</Button><Button disabled={!!busy} onClick={() => void disconnect(item, false)}>{t('Keep them')}</Button></div></div>
      : item.status !== 'disconnected' && <div className="contact-links"><button type="button" className="contact-link contact-quiet" onClick={() => setLeaving(item.id)}>{t('Disconnect')}</button>{other}</div>}
  </React.Fragment>;

  const googleHelp = useHelp(t('About Google contacts'), t('New and changed people come in by themselves every half hour. AWB changes nothing at Google unless you turn that on.'));
  const phoneHelp = useHelp(t('How to get the file'), t('Open the contacts app of the phone, choose “Export” in its settings and save a VCF file. Then upload that file here. Uploading the same file again adds nobody twice.'));
  const rememberHelp = useHelp(t('About Remember'), t('Turn on “Save to Google contacts automatically” in the Remember app: new cards then come in through Google. For older cards, upload the file that Remember exports (Excel, CSV or VCF).'));
  const accessHelp = useHelp(t('What agents may do'), t('Sessions on your computers can find and read people for the work you give them. Only an operator adds or changes something, and only when you ask for it. Only you can merge, delete or connect.'));

  const google = sources?.google.filter(item => item.status !== 'disconnected' || item.people) ?? [];
  const live = google.filter(item => item.status !== 'disconnected');
  const writes = writing && sources?.google.find(item => item.id === writing.id);
  /** Not now: the switch is there for another day. */
  const leaveReview = () => { setWriting(null); if (writes?.write.mode === 'review') void run(writes.id, () => contactsApi.stopWrites(writes.id)); };
  const phones = sources?.phones.filter(item => item.status !== 'disconnected' || item.people) ?? [];
  const cards = sources?.remember_cards ?? 0;
  return <ContactSheet title={t('Import and connect')} wide onClose={onClose}>
    {problem && <p className="contact-problem" role="alert">{problem}</p>}
    {connected && !problem && <p className="contact-callout" role="status">{t('Google is connected. Your people are coming in now.')}</p>}
    {!sources ? !problem && <p className="contact-quiet" role="status">{t('Loading…')}</p> : <div className="contact-origins">
      <Origin source="google" mark="G" title={t('Google contacts')} badge={live.length > 0 && live.every(item => item.status === 'connected') && t('Connected')}
        action={!sources.google_ready ? hasPermission('admin.access') && <Link className="contact-button" to="/admin/settings">{t('Settings')}</Link>
          : live.length === 1 && live[0].last_error !== 'reconnect' && live[0].last_error !== 'scope' ? <Button variant="secondary" loading={busy === live[0].id || live[0].busy} onClick={() => void sync(live[0])}>{t('Import now')}</Button>
            : live.length < 2 && <Button variant={live.length ? 'secondary' : 'primary'} loading={busy === 'google'} onClick={() => void connectGoogle(live.find(item => item.write.mode))}>{live.length ? t('Connect again') : t('Connect')}</Button>}>
        {!sources.google_ready && <p>{hasPermission('admin.access') ? t('Enter the Google client in the settings first. That is needed once.') : t('An administrator has to set up Google first.')}</p>}
        {sources.google_ready && !google.length && <p>{t('Reads only, changes nothing at Google')} {googleHelp.button}</p>}
        {google.map(item => <div key={item.id} className="contact-origin-one"><p>{line(item.label, people(item.people), item.status === 'disconnected' ? t('Not connected') : when(item))} {item === google[0] && googleHelp.button}
          {live.length > 1 && item.status !== 'disconnected' && <button type="button" className="contact-link" disabled={!!busy || item.busy} onClick={() => void sync(item)}>{t('Import now')}</button>}</p>
          {item.status !== 'disconnected' && <WriteSwitch item={item} disabled={!!busy} onAllow={() => void connectGoogle(item)} onStop={() => void run(item.id, () => contactsApi.stopWrites(item.id))} onShow={what => setWriting({ what, id: item.id })} />}
          {connection(item, item === live[live.length - 1] && sources.google_ready && <button type="button" className="contact-link contact-quiet" disabled={!!busy} onClick={() => void connectGoogle()}>{t('Connect another Google account')}</button>)}</div>)}
        {googleHelp.text}
      </Origin>

      <Origin source="phone" mark={[...sourceName('phone')][0]} title={t('Phone contacts')} badge={phones.some(item => item.status === 'connected') && t('Connected')}
        action={!phone ? upload('phone') : <Button variant={phone.connected ? 'secondary' : 'primary'} loading={busy === 'phone' || phone.syncing} onClick={() => void (phone.connected ? usePhone(syncNativeContacts) : connectPhone())}>{phone.connected ? t('Import now') : t('Connect this phone')}</Button>}>
        {phones.map(item => <div key={item.id} className="contact-origin-one"><p>{line(item.label || t('Phone'), people(item.people), when(item))}</p>{connection(item)}</div>)}
        {!phone && <p>{line(sources.files.phone.people > 0 && people(sources.files.phone.people), t('Upload the file the phone exports'))} {phoneHelp.button}</p>}
        {phone?.last_error && <p className="contact-problem" role="alert">{phoneProblem(phone.last_error)}</p>}
        {phoneHelp.text}
        {latest('phone')}
      </Origin>

      <Origin source="remember" mark="R" title={t('Remember')} badge={sources.remember_by_google > 0 && t('Comes through Google')} action={upload('remember')}>
        <p>{line(cards > 0 && t('{n} cards', { n: cards }), cards ? t('For older cards, upload the file Remember exports') : t('Upload the file Remember exports'))} {rememberHelp.button}</p>
        {rememberHelp.text}
        {latest('remember')}
      </Origin>

      <Origin source="file" mark="⇧" title={t('Another contacts file')} action={upload('file')}>
        <p>{line(sources.files.file.people > 0 && people(sources.files.file.people), t('VCF · CSV · Excel'))}</p>
        {latest('file')}
      </Origin>

      <section className="contact-option" aria-label={t('What agents may see')}>
        <label htmlFor="contact-access">{t('What agents may see')}</label>{accessHelp.button}
        <select id="contact-access" value={sources.agent_access} disabled={busy === 'access'} onChange={event => { const access = event.target.value as AgentAccess; void run('access', () => contactsApi.setAgentAccess(access)); }}>
          <option value="all">{t('All sessions')}</option>
          <option value="operator">{t('Operators and the voice assistant')}</option>
          <option value="none">{t('Nobody')}</option>
        </select>
        {accessHelp.text}
      </section>
      <section className="contact-option" aria-label={t('Backup on my computer')}>
        <span>{t('Backup on my computer')}</span>
        <Button variant="secondary" size="sm" loading={busy === 'vcf'} onClick={() => void backup('vcf')}>VCF</Button>
        <Button variant="secondary" size="sm" loading={busy === 'xlsx'} onClick={() => void backup('xlsx')}>{t('Excel')}</Button>
      </section>
    </div>}
    <input ref={input} type="file" accept={FILES} hidden onChange={event => { const [chosen] = event.target.files ?? []; event.target.value = ''; if (chosen) setFile({ file: chosen, source: wanted.current }); }} />
    {writes && writing!.what === 'review' && <WriteReview item={writes} onClose={leaveReview} onSaved={now => { setSources(now); setWriting(null); }} />}
    {writes && writing!.what === 'history' && <WriteLog item={writes} onClose={() => setWriting(null)} onChanged={setSources} />}
    {file && <ContactImport {...file} onClose={() => setFile(null)} onDone={() => { setFile(null); onChanged(); void read(); }} />}
  </ContactSheet>;
}
