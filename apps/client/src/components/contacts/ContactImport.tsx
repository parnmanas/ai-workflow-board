import React, { useEffect, useState } from 'react';
import { useToast } from '../../contexts/ToastContext';
import { t } from '../../i18n/core';
import { Button } from '../common/Button';
import { COLUMN_FIELDS, contactProblem, contactsApi, type ColumnField, type FileColumn, type FileSource, type ImportCounts, type ImportPreview, type PreviewPerson } from './contactsApi';
import { ContactSheet } from './contactParts';
import { columnFieldName, sourceName } from './contactText';

/** "24 new · 12 joined · 3 changed", without what did not happen. */
export function countsText({ added, joined, changed, same, trashed, removed, kept }: ImportCounts): string {
  return [
    added && t('{n} new', { n: added }), joined && t('{n} merged', { n: joined }), changed && t('{n} changed', { n: changed }), removed && t('{n} gone', { n: removed }), kept && t('{n} kept', { n: kept }),
    same && t('{n} already here', { n: same }), trashed && t('{n} in the trash', { n: trashed }),
  ].filter(Boolean).join(' · ') || t('Nobody new');
}

const outcomeName = (outcome: PreviewPerson['outcome']) => outcome === 'added' ? t('New') : outcome === 'joined' ? t('Merges') : outcome === 'changed' ? t('Changes') : t('In the trash');

/** What a file would bring, before it is taken in. Columns nobody knows can be named here. */
export function ContactImport({ file, source, onClose, onDone }: { file: File; source: FileSource; onClose: () => void; onDone: () => void }) {
  const { showToast } = useToast();
  const [columns, setColumns] = useState<ReadonlyMap<number, ColumnField>>(new Map());
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState<'' | 'read' | 'import'>('read');

  useEffect(() => {
    let old = false;
    setBusy('read');
    setProblem('');
    contactsApi.preview(file, source, new Map(columns)).then(answer => { if (!old) { setPreview(answer); setBusy(''); } }, error => { if (!old) { setProblem(contactProblem(error)); setBusy(''); } });
    return () => { old = true; };
  }, [file, source, columns]);

  async function take() {
    setBusy('import');
    setProblem('');
    try {
      const { counts } = await contactsApi.import(file, source, new Map(columns));
      showToast(t('Imported: {what}', { what: countsText(counts) }), 'success');
      onDone();
    } catch (error) { setProblem(contactProblem(error)); setBusy(''); }
  }

  const column = (item: FileColumn) => <label key={item.index} className="contact-column">
    <span><strong>{item.header || t('Column {n}', { n: item.index + 1 })}</strong><small>{item.sample || t('empty')}</small></span>
    <select value={columns.get(item.index) ?? item.field} onChange={event => setColumns(new Map(columns).set(item.index, event.target.value as ColumnField))}>{COLUMN_FIELDS.map(field => <option key={field} value={field}>{columnFieldName(field)}</option>)}</select>
  </label>;
  // A column stays where it is once it was named: under the hand that names the next one.
  const unknown = preview?.columns.filter(item => !item.known || columns.has(item.index)) ?? [], known = preview?.columns.filter(item => !unknown.includes(item)) ?? [];
  const news = preview ? preview.counts.added + preview.counts.joined + preview.counts.changed : 0;
  return <ContactSheet title={t('Import preview')} wide onClose={onClose}
    footer={<><Button variant="secondary" onClick={onClose}>{t('Cancel')}</Button><Button loading={busy === 'import'} disabled={!news || !!busy} onClick={() => void take()}>{news ? t('Import {n} people', { n: news }) : t('Import')}</Button></>}>
    {problem && <p className="contact-problem" role="alert">{problem}</p>}
    {!preview && !problem && <p className="contact-quiet" role="status">{t('Reading the file…')}</p>}
    {preview && <div aria-busy={busy === 'read'}>
      <p className="contact-lead" role="status"><strong>{countsText(preview.counts)}</strong></p>
      {!news && <p className="contact-callout">{t('Everybody in this file is here already.')}</p>}
      {preview.empty > 0 && <p className="contact-quiet">{t('Rows left out because they have no name or number: {n}', { n: preview.empty })}</p>}
      {unknown.length > 0 && <section className="contact-card contact-columns-card" aria-label={t('What are these columns?')}><div className="contact-card-top"><h3>{t('What are these columns?')}</h3></div>{unknown.map(column)}</section>}
      {known.length > 0 && <details className="contact-card contact-columns-card"><summary>{t('Recognized columns: {n}', { n: known.length })}</summary>{known.map(column)}</details>}
      {preview.people.length > 0 && <ul className="contact-card contact-preview" aria-label={t('People in this file')}>{preview.people.map((person, at) => <li key={at}>
        <span className="contact-outcome" data-outcome={person.outcome}>{outcomeName(person.outcome)}</span>
        <span className="contact-who"><strong>{person.name || person.company || person.phone || person.email}</strong><span>{[person.name && person.company, person.phone, person.email].filter(Boolean).join(' · ')}</span>
          {person.with && <span>{t('with {name} ({sources})', { name: [person.with.name, person.with.company].filter(Boolean).join(', '), sources: person.with.sources.map(sourceName).join(', ') })}</span>}</span>
      </li>)}</ul>}
      {preview.people.length < news && <p className="contact-quiet">{t('The first {n} are shown.', { n: preview.people.length })}</p>}
    </div>}
  </ContactSheet>;
}
