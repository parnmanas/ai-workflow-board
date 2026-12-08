import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { inventoryApi } from './api';
import type { GoogleExportResult } from './types';
import { Field, FormError, LoadError, PageHeader, StateView, useInventory, useLoad } from './ui';
import { formatQuantity } from './logic';

const SHEETS = ['Items', 'Stock by location', 'Locations', 'Equipment', 'Reservations', 'History'];

export default function ExportPage() {
  useLocale();
  const { accountId, canWrite } = useInventory();
  const options = useLoad(() => inventoryApi.exportOptions(accountId), [accountId]);
  const [credential, setCredential] = useState('');
  const [google, setGoogle] = useState<{ busy: boolean; error: string; result: GoogleExportResult | null }>({ busy: false, error: '', result: null });
  const [xlsx, setXlsx] = useState({ busy: false, error: '' });

  const download = async () => {
    setXlsx({ busy: true, error: '' });
    try {
      const file = await inventoryApi.exportXlsx(accountId);
      const url = URL.createObjectURL(file.blob);
      const link = document.createElement('a');
      link.href = url; link.download = file.filename; document.body.appendChild(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setXlsx({ busy: false, error: '' });
    } catch (e) { setXlsx({ busy: false, error: (e as Error).message }); }
  };
  const createSheet = async () => {
    setGoogle({ busy: true, error: '', result: null });
    try { setGoogle({ busy: false, error: '', result: await inventoryApi.exportGoogle(accountId, credential || undefined) }); }
    catch (e) { setGoogle({ busy: false, error: (e as Error).message, result: null }); }
  };
  const credentials = options.data?.google.credentials ?? [];

  return <div className="inv-page">
    <PageHeader title={t('Export')} description={t('Copy inventory to a spreadsheet. AWB stays the record; an export is a snapshot of this moment.')} />
    <p className="inv-muted">{t('Each export has six sheets: {sheets}. It never includes passwords, keys or credential values.', { sheets: SHEETS.join(', ') })}</p>
    {options.error && !options.data ? <LoadError error={options.error} onRetry={options.reload} />
      : !options.data ? <StateView kind="loading" title={t('Checking export options…')} />
        : <div className="inv-export">
          <section className="inv-section inv-export-option" aria-labelledby="inv-export-google">
            <h2 id="inv-export-google"><span aria-hidden="true">▤ </span>{t('New Google Sheet')}</h2>
            {options.data.google.connected ? <>
              <p>{t('Creates a new spreadsheet in the Google account connected to this AWB account.')}</p>
              {credentials.length > 1 && <Field label={t('Google connection')}>{p =>
                <select {...p} className="inv-input" value={credential} onChange={e => setCredential(e.target.value)}>
                  <option value="">{t('Choose a connection')}</option>
                  {credentials.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>}</Field>}
              {credentials.length === 1 && <p className="inv-muted">{t('Using {name}.', { name: credentials[0].name })}</p>}
              {canWrite
                ? <button type="button" className="inv-btn is-primary" onClick={createSheet} disabled={google.busy || (credentials.length > 1 && !credential)} aria-busy={google.busy || undefined}>
                  {google.busy ? t('Creating sheet…') : t('Create Google Sheet')}</button>
                : <p className="inv-readonly" role="note"><span aria-hidden="true">⊘</span> {t('Creating a Google Sheet needs the Manage Inventory permission. You can still download XLSX.')}</p>}
              <FormError message={google.error} />
              {google.result && <div className="inv-export-result" role="status">
                <strong><span aria-hidden="true">✓ </span>{t('Spreadsheet created.')}</strong>
                <a href={google.result.url} target="_blank" rel="noopener noreferrer">{t('Open in Google Sheets')}</a>
                <small>{google.result.sheets.map(s => t('{sheet}: {rows} rows', { sheet: s.name, rows: formatQuantity(s.rows) })).join(' · ')}</small>
              </div>}
            </> : <>
              <p>{t('No Google connection for this account yet.')}</p>
              <p className="inv-muted">{t('Save a Google OAuth credential (client ID, client secret and a refresh token with Sheets or Drive file access, agent access off) in Settings → Credentials, then come back. Until then, download XLSX.')}</p>
              <Link className="inv-btn" to="/settings/credentials">{t('Open Credentials')}</Link>
            </>}
          </section>
          <section className="inv-section inv-export-option" aria-labelledby="inv-export-xlsx">
            <h2 id="inv-export-xlsx"><span aria-hidden="true">⇩ </span>{t('Excel file (XLSX)')}</h2>
            <p>{t('Downloads the same sheets as a file. Works without any connection.')}</p>
            <button type="button" className={`inv-btn${options.data.google.connected ? '' : ' is-primary'}`} onClick={download} disabled={xlsx.busy} aria-busy={xlsx.busy || undefined}>
              {xlsx.busy ? t('Preparing…') : t('Download XLSX')}</button>
            <FormError message={xlsx.error} />
          </section>
        </div>}
  </div>;
}
