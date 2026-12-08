import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import type { Project } from '../types';
import { inventoryApi } from './api';
import { duplicateSerials, formatQuantity, isOverdue, kindLabel, locationSummary, parseCount, parsePositiveInt, parseSerials, unitStatus } from './logic';
import type { InventoryItem, InventoryListItem, InventoryLocation, InventoryReservation, ItemDetail } from './types';
import { Field, FormError, Segmented, Sheet, Tag, Thumb, useInventory, useLoad, useSubmission } from './ui';

type Done = () => void;

function SubmitBar({ busy, label, onCancel, disabled }: { busy: boolean; label: string; onCancel(): void; disabled?: boolean }) {
  useLocale();
  return <>
    <button type="button" className="inv-btn is-quiet" onClick={onCancel}>{t('Cancel')}</button>
    <button type="submit" form="inv-sheet-form" className="inv-btn is-primary" disabled={busy || disabled} aria-busy={busy || undefined}>{busy ? t('Saving…') : label}</button>
  </>;
}

function useLocations(accountId: string) {
  return useLoad(() => inventoryApi.locations(accountId).then(r => r.locations), [accountId]);
}

function LocationSelect({ locations, value, onChange, label, include, exclude, hint, error }: {
  locations: Array<Pick<InventoryLocation, 'id' | 'code' | 'name'> & { qty?: number }>; value: string; onChange(id: string): void; label: string;
  include?: (id: string) => boolean; exclude?: string; hint?: string; error?: string;
}) {
  useLocale();
  const options = locations.filter(l => l.id !== exclude && (!include || include(l.id)));
  return <Field label={label} hint={hint} error={error}>{props =>
    <select {...props} className="inv-input" value={value} onChange={e => onChange(e.target.value)} required>
      <option value="">{t('Choose a location')}</option>
      {options.map(l => <option key={l.id} value={l.id}>{l.code} · {l.name}{l.qty !== undefined ? ` — ${t('{count} here', { count: formatQuantity(l.qty) })}` : ''}</option>)}
    </select>}
  </Field>;
}

// ─── Item picker (quick actions from the list) ───────────────────────────

export function ItemPicker({ onPick, kind }: { onPick(item: InventoryListItem): void; kind?: 'quantity' | 'unit' }) {
  useLocale();
  const { accountId } = useInventory();
  const [q, setQ] = useState('');
  const [debounced, setDebounced] = useState('');
  useEffect(() => { const timer = setTimeout(() => setDebounced(q), 200); return () => clearTimeout(timer); }, [q]);
  const found = useLoad(() => inventoryApi.list(accountId, { q: debounced || undefined, kind, limit: 20 }), [accountId, debounced, kind]);
  return <div className="inv-picker">
    <Field label={t('Item')}>{props =>
      <input {...props} className="inv-input" type="search" value={q} onChange={e => setQ(e.target.value)} placeholder={t('Name, model, SKU, serial or location')} autoComplete="off" />}
    </Field>
    <ul className="inv-picker-list" aria-label={t('Matching items')}>
      {found.data?.items.map(item => {
        const where = locationSummary(item);
        return <li key={item.id}>
          <button type="button" className="inv-picker-row" onClick={() => onPick(item)}>
            <Thumb photoId={item.photo_resource_id} name={item.name} size="sm" />
            <span className="inv-picker-text">
              <strong>{item.name}</strong>
              <small>{[item.model, item.sku].filter(Boolean).join(' · ')}</small>
              <small>{where.primary ? <>⌂ {where.primary}{where.more ? ` +${where.more}` : ''}</> : t('Not in stock')}</small>
            </span>
            <span className="inv-picker-qty"><strong>{formatQuantity(item.available)}</strong><small>{t('Available')}</small></span>
          </button>
        </li>;
      })}
      {found.data && !found.data.items.length && <li className="inv-picker-empty">{t('No items match.')}</li>}
      {found.loading && !found.data && <li className="inv-picker-empty">{t('Searching…')}</li>}
      {found.error && <li className="inv-picker-empty" role="alert">{found.error.message}</li>}
    </ul>
  </div>;
}

function ChosenItem({ item, onChange }: { item: Pick<InventoryItem, 'id' | 'name' | 'model' | 'sku' | 'unit' | 'available' | 'qty_on_hand' | 'qty_reserved' | 'photo_resource_id' | 'kind'>; onChange?: () => void }) {
  useLocale();
  return <div className="inv-chosen">
    <Thumb photoId={item.photo_resource_id} name={item.name} size="sm" />
    <div className="inv-chosen-text">
      <strong>{item.name}</strong>
      <small>{[item.model, item.sku, kindLabel(item.kind)].filter(Boolean).join(' · ')}</small>
      <small>{t('{available} available · {reserved} reserved · {onHand} on hand', { available: formatQuantity(item.available), reserved: formatQuantity(item.qty_reserved), onHand: formatQuantity(item.qty_on_hand) })}</small>
    </div>
    {onChange && <button type="button" className="inv-btn is-quiet is-small" onClick={onChange}>{t('Change')}</button>}
  </div>;
}

// ─── Item ────────────────────────────────────────────────────────────────

export function ItemFormSheet({ item, onClose, onSaved }: { item?: InventoryItem; onClose(): void; onSaved(item: InventoryItem): void }) {
  useLocale();
  const { accountId } = useInventory();
  const submission = useSubmission();
  const [kind, setKind] = useState<'quantity' | 'unit'>(item?.kind ?? 'quantity');
  const [form, setForm] = useState({
    name: item?.name ?? '', sku: item?.sku ?? '', model: item?.model ?? '', unit: item?.unit ?? 'pcs', category: item?.category ?? '',
    reorder: item ? String(item.reorder_point) : '0', description: item?.description ?? '',
  });
  const [photo, setPhoto] = useState<string | null>(item?.photo_resource_id ?? null);
  const [uploading, setUploading] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const set = (key: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setForm(f => ({ ...f, [key]: e.target.value }));

  const upload = async (file: File | undefined) => {
    if (!file) return;
    if (!/^image\/(png|jpe?g|webp|gif|avif)$/i.test(file.type)) { submission.setError(t('Choose a PNG, JPEG, WebP, GIF or AVIF photo.')); return; }
    setUploading(true);
    try { setPhoto((await api.uploadResourceFile(file, { account_id: accountId, type: 'inventory_photo' })).id); submission.setError(''); }
    catch (e) { submission.setError((e as Error).message); }
    finally { setUploading(false); }
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const next: Record<string, string> = {};
    if (!form.name.trim()) next.name = t('Enter a name.');
    if (!form.sku.trim()) next.sku = t('Enter a SKU or asset code.');
    const reorder = parseCount(form.reorder || '0');
    if (reorder === null) next.reorder = t('Enter a whole number, 0 or more.');
    setErrors(next);
    if (Object.keys(next).length) return;
    const input = {
      name: form.name.trim(), sku: form.sku.trim(), model: form.model.trim(), category: form.category.trim(), description: form.description.trim(),
      photo_resource_id: photo, reorder_point: kind === 'quantity' ? reorder! : 0, ...(kind === 'quantity' ? { unit: form.unit.trim() || 'pcs' } : {}),
    };
    const result = await submission.run(key => item
      ? inventoryApi.updateItem(accountId, item.id, key, { ...input, revision: item.revision })
      : inventoryApi.createItem(accountId, key, { ...input, kind }));
    if (result) onSaved(result.item);
  };

  return <Sheet title={item ? t('Edit item') : t('New item')} description={item ? undefined : t('Parts are counted by quantity. Equipment is tracked one serial at a time.')} onClose={onClose}
    footer={<SubmitBar busy={submission.busy || uploading} label={item ? t('Save') : t('Add item')} onCancel={onClose} />}>
    <form id="inv-sheet-form" onSubmit={submit} noValidate>
      {!item && <Segmented<'quantity' | 'unit'> label={t('Item type')} value={kind} onChange={setKind} options={[{ value: 'quantity', label: t('Parts (by quantity)') }, { value: 'unit', label: t('Equipment (per serial)') }]} />}
      {item && <p className="inv-muted">{kindLabel(item.kind)}</p>}
      <div className="inv-photo-field">
        <Thumb photoId={photo} name={form.name || '?'} size="lg" />
        <div>
          <label className="inv-btn is-small">
            <input type="file" accept="image/png,image/jpeg,image/webp,image/gif,image/avif" capture="environment" className="inv-visually-hidden" onChange={e => upload(e.target.files?.[0])} />
            {uploading ? t('Uploading…') : photo ? t('Replace photo') : t('Add photo')}
          </label>
          {photo && <button type="button" className="inv-btn is-quiet is-small" onClick={() => setPhoto(null)}>{t('Remove photo')}</button>}
          <p className="inv-field-hint">{t('A photo helps tell similar items apart.')}</p>
        </div>
      </div>
      <Field label={t('Name')} error={errors.name}>{p => <input {...p} className="inv-input" value={form.name} onChange={set('name')} maxLength={200} required />}</Field>
      <div className="inv-grid-2">
        <Field label={t('SKU / asset code')} error={errors.sku}>{p => <input {...p} className="inv-input" value={form.sku} onChange={set('sku')} maxLength={64} required />}</Field>
        <Field label={t('Model number')}>{p => <input {...p} className="inv-input" value={form.model} onChange={set('model')} maxLength={120} />}</Field>
      </div>
      <div className="inv-grid-2">
        {kind === 'quantity' && <Field label={t('Counting unit')} hint={t('For example pcs, m, box')}>{p => <input {...p} className="inv-input" value={form.unit} onChange={set('unit')} maxLength={20} />}</Field>}
        <Field label={t('Category')}>{p => <input {...p} className="inv-input" value={form.category} onChange={set('category')} maxLength={80} />}</Field>
        {kind === 'quantity' && <Field label={t('Low-stock level')} hint={t('Shown as low stock when available falls to this number. 0 turns it off.')} error={errors.reorder}>{p =>
          <input {...p} className="inv-input" inputMode="numeric" value={form.reorder} onChange={set('reorder')} />}</Field>}
      </div>
      <Field label={t('Description')} hint={t('Do not store passwords or keys here — use Settings → Password manager.')}>{p =>
        <textarea {...p} className="inv-input" rows={3} value={form.description} onChange={set('description')} maxLength={2000} />}</Field>
      <FormError message={submission.error} />
    </form>
  </Sheet>;
}

// ─── Location ────────────────────────────────────────────────────────────

export function LocationFormSheet({ location, onClose, onSaved }: { location?: InventoryLocation; onClose(): void; onSaved(): void }) {
  useLocale();
  const { accountId } = useInventory();
  const submission = useSubmission();
  const [code, setCode] = useState(location?.code ?? '');
  const [name, setName] = useState(location?.name ?? '');
  const [description, setDescription] = useState(location?.description ?? '');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const next: Record<string, string> = {};
    if (!code.trim()) next.code = t('Enter a short code, for example SH-1.');
    if (!name.trim()) next.name = t('Enter a name.');
    setErrors(next);
    if (Object.keys(next).length) return;
    const input = { code: code.trim(), name: name.trim(), description: description.trim() };
    const result = await submission.run(key => location
      ? inventoryApi.updateLocation(accountId, location.id, key, { ...input, revision: location.revision })
      : inventoryApi.createLocation(accountId, key, input));
    if (result) onSaved();
  };
  return <Sheet title={location ? t('Edit location') : t('New location')} onClose={onClose} footer={<SubmitBar busy={submission.busy} label={location ? t('Save') : t('Add location')} onCancel={onClose} />}>
    <form id="inv-sheet-form" onSubmit={submit} noValidate>
      <div className="inv-grid-2">
        <Field label={t('Code')} hint={t('Printed on the shelf label')} error={errors.code}>{p => <input {...p} className="inv-input" value={code} onChange={e => setCode(e.target.value)} maxLength={40} />}</Field>
        <Field label={t('Name')} error={errors.name}>{p => <input {...p} className="inv-input" value={name} onChange={e => setName(e.target.value)} maxLength={120} />}</Field>
      </div>
      <Field label={t('Description')}>{p => <textarea {...p} className="inv-input" rows={2} value={description} onChange={e => setDescription(e.target.value)} maxLength={1000} />}</Field>
      <FormError message={submission.error} />
    </form>
  </Sheet>;
}

// ─── Receive ─────────────────────────────────────────────────────────────

export function ReceiveSheet({ item: initial, onClose, onDone }: { item?: InventoryItem | InventoryListItem; onClose(): void; onDone: Done }) {
  useLocale();
  const { accountId } = useInventory();
  const [item, setItem] = useState<InventoryItem | InventoryListItem | undefined>(initial);
  const locations = useLocations(accountId);
  const submission = useSubmission();
  const [locationId, setLocationId] = useState('');
  const [quantity, setQuantity] = useState('');
  const [serials, setSerials] = useState('');
  const [note, setNote] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const active = (locations.data ?? []).filter(l => !l.archived);
  useEffect(() => { if (!locationId && active.length === 1) setLocationId(active[0].id); }, [active.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!item) return;
    const next: Record<string, string> = {};
    if (!locationId) next.location = t('Choose where it goes.');
    let body: { quantity?: number; serials?: string[] } = {};
    if (item.kind === 'quantity') {
      const q = parsePositiveInt(quantity);
      if (q === null) next.quantity = t('Enter a whole number greater than 0.');
      else body = { quantity: q };
    } else {
      const list = parseSerials(serials);
      const dup = duplicateSerials(list);
      if (!list.length) next.serials = t('Enter at least one serial number.');
      else if (dup.length) next.serials = t('Entered twice: {serials}', { serials: dup.join(', ') });
      else body = { serials: list };
    }
    setErrors(next);
    if (Object.keys(next).length) return;
    const result = await submission.run(key => inventoryApi.move(accountId, key, { kind: 'receive', item_id: item.id, location_id: locationId, note: note.trim(), ...body }));
    if (result) onDone();
  };

  return <Sheet title={t('Receive stock')} description={t('Add stock that arrived to a storage location.')} onClose={onClose}
    footer={item ? <SubmitBar busy={submission.busy} label={t('Receive')} onCancel={onClose} /> : undefined}>
    {!item ? <ItemPicker onPick={setItem} /> : <form id="inv-sheet-form" onSubmit={submit} noValidate>
      <ChosenItem item={item} onChange={initial ? undefined : () => setItem(undefined)} />
      {locations.data && !active.length
        ? <p className="inv-form-error" role="alert">{t('Add a storage location first (Storage locations → New location).')}</p>
        : <LocationSelect label={t('Into location')} locations={active} value={locationId} onChange={setLocationId} error={errors.location} />}
      {item.kind === 'quantity'
        ? <Field label={t('Quantity ({unit})', { unit: item.unit })} error={errors.quantity}>{p => <input {...p} className="inv-input inv-input-number" inputMode="numeric" value={quantity} onChange={e => setQuantity(e.target.value)} autoFocus />}</Field>
        : <Field label={t('Serial numbers')} hint={t('One per line. Each becomes one tracked unit.')} error={errors.serials}>{p => <textarea {...p} className="inv-input" rows={4} value={serials} onChange={e => setSerials(e.target.value)} />}</Field>}
      <Field label={t('Note')} hint={t('Supplier, order number or other context')}>{p => <input {...p} className="inv-input" value={note} onChange={e => setNote(e.target.value)} maxLength={1000} />}</Field>
      <FormError message={submission.error} />
    </form>}
  </Sheet>;
}

// ─── Move / use ──────────────────────────────────────────────────────────

type QuantityAction = 'issue' | 'move' | 'stocktake';
type UnitAction = 'move' | 'lend' | 'return' | 'retire';

export function MoveUseSheet({ item: initial, initialAction, initialUnitId, onClose, onDone }: {
  item?: InventoryItem | InventoryListItem; initialAction?: QuantityAction | UnitAction; initialUnitId?: string; onClose(): void; onDone: Done;
}) {
  useLocale();
  const { accountId } = useInventory();
  const [picked, setPicked] = useState<InventoryItem | InventoryListItem | undefined>(initial);
  const detail = useLoad<ItemDetail | null>(() => picked ? inventoryApi.item(accountId, picked.id) : Promise.resolve(null), [accountId, picked?.id]);
  const locations = useLocations(accountId);
  const title = t('Move or use');
  if (!picked) return <Sheet title={title} description={t('Choose the item first.')} onClose={onClose}><ItemPicker onPick={setPicked} /></Sheet>;
  if (!detail.data) {
    return <Sheet title={title} onClose={onClose}>
      {detail.error ? <FormError message={detail.error.message} /> : <p className="inv-muted" role="status">{t('Loading…')}</p>}
    </Sheet>;
  }
  const active = (locations.data ?? []).filter(l => !l.archived);
  return detail.data.item.kind === 'quantity'
    ? <QuantityMoveForm detail={detail.data} locations={active} initialAction={(initialAction as QuantityAction) || 'issue'} onChangeItem={initial ? undefined : () => setPicked(undefined)} onClose={onClose} onDone={onDone} />
    : <UnitMoveForm detail={detail.data} locations={active} initialAction={(initialAction as UnitAction) || 'move'} initialUnitId={initialUnitId} onChangeItem={initial ? undefined : () => setPicked(undefined)} onClose={onClose} onDone={onDone} />;
}

function QuantityMoveForm({ detail, locations, initialAction, onChangeItem, onClose, onDone }: {
  detail: ItemDetail; locations: InventoryLocation[]; initialAction: QuantityAction; onChangeItem?: () => void; onClose(): void; onDone: Done;
}) {
  useLocale();
  const { accountId } = useInventory();
  const { item, balances } = detail;
  const submission = useSubmission();
  const [action, setAction] = useState<QuantityAction>(initialAction);
  const [from, setFrom] = useState(balances.length === 1 ? balances[0].location_id : '');
  const [to, setTo] = useState('');
  const [quantity, setQuantity] = useState('');
  const [counted, setCounted] = useState('');
  const [note, setNote] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const stocked = balances.map(b => ({ id: b.location_id, code: b.code, name: b.name, qty: b.qty_on_hand }));
  const atFrom = balances.find(b => b.location_id === from)?.qty_on_hand ?? 0;
  const limit = action === 'issue' ? Math.min(item.available, atFrom) : atFrom;
  const currentCount = balances.find(b => b.location_id === from)?.qty_on_hand ?? 0;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const next: Record<string, string> = {};
    if (!from) next.from = t('Choose a location.');
    if (action === 'stocktake') {
      const c = parseCount(counted);
      if (c === null) next.counted = t('Enter the number you counted (0 or more).');
      setErrors(next);
      if (Object.keys(next).length) return;
      const result = await submission.run(key => inventoryApi.move(accountId, key, { kind: 'stocktake', item_id: item.id, location_id: from, counted_quantity: c!, note: note.trim() }));
      if (result) onDone();
      return;
    }
    const q = parsePositiveInt(quantity);
    if (q === null) next.quantity = t('Enter a whole number greater than 0.');
    else if (from && q > limit) next.quantity = action === 'issue'
      ? t('Only {count} can be used here — reserved stock is kept for its project.', { count: formatQuantity(limit) })
      : t('Only {count} are at this location.', { count: formatQuantity(limit) });
    if (action === 'move' && !to) next.to = t('Choose where it goes.');
    setErrors(next);
    if (Object.keys(next).length) return;
    const result = await submission.run(key => inventoryApi.move(accountId, key, action === 'move'
      ? { kind: 'move', item_id: item.id, location_id: from, to_location_id: to, quantity: q!, note: note.trim() }
      : { kind: 'issue', item_id: item.id, location_id: from, quantity: q!, note: note.trim() }));
    if (result) onDone();
  };

  const label = action === 'issue' ? t('Use') : action === 'move' ? t('Move') : t('Save count');
  return <Sheet title={t('Move or use')} onClose={onClose} footer={<SubmitBar busy={submission.busy} label={label} onCancel={onClose} />}>
    <form id="inv-sheet-form" onSubmit={submit} noValidate>
      <ChosenItem item={item} onChange={onChangeItem} />
      <Segmented label={t('What happened')} value={action} onChange={value => { setAction(value); setErrors({}); }} options={[
        { value: 'issue', label: t('Use') }, { value: 'move', label: t('Move') }, { value: 'stocktake', label: t('Count') },
      ]} />
      {action === 'stocktake'
        ? <LocationSelect label={t('Location counted')} locations={locations.map(l => ({ ...l, qty: balances.find(b => b.location_id === l.id)?.qty_on_hand ?? 0 }))} value={from} onChange={setFrom} error={errors.from} />
        : stocked.length
          ? <LocationSelect label={action === 'move' ? t('From location') : t('Take from')} locations={stocked} value={from} onChange={setFrom} error={errors.from} />
          : <p className="inv-form-error" role="alert">{t('Nothing of this item is in stock.')}</p>}
      {action === 'move' && <LocationSelect label={t('To location')} locations={locations} value={to} onChange={setTo} exclude={from} error={errors.to} />}
      {action === 'stocktake'
        ? <Field label={t('Counted quantity ({unit})', { unit: item.unit })} hint={from ? t('Recorded now: {count}. The difference is written to the history.', { count: formatQuantity(currentCount) }) : undefined} error={errors.counted}>{p =>
          <input {...p} className="inv-input inv-input-number" inputMode="numeric" value={counted} onChange={e => setCounted(e.target.value)} />}</Field>
        : <Field label={t('Quantity ({unit})', { unit: item.unit })} hint={from ? (action === 'issue' ? t('Up to {count} can be used from here.', { count: formatQuantity(limit) }) : t('{count} here.', { count: formatQuantity(limit) })) : undefined} error={errors.quantity}>{p =>
          <input {...p} className="inv-input inv-input-number" inputMode="numeric" value={quantity} onChange={e => setQuantity(e.target.value)} />}</Field>}
      <Field label={t('Note')} hint={action === 'issue' ? t('What it was used for') : undefined}>{p => <input {...p} className="inv-input" value={note} onChange={e => setNote(e.target.value)} maxLength={1000} />}</Field>
      <FormError message={submission.error} />
    </form>
  </Sheet>;
}

function UnitMoveForm({ detail, locations, initialAction, initialUnitId, onChangeItem, onClose, onDone }: {
  detail: ItemDetail; locations: InventoryLocation[]; initialAction: UnitAction; initialUnitId?: string; onChangeItem?: () => void; onClose(): void; onDone: Done;
}) {
  useLocale();
  const { accountId } = useInventory();
  const { item, units, reservations } = detail;
  const submission = useSubmission();
  const [action, setAction] = useState<UnitAction>(initialAction);
  const [selected, setSelected] = useState<string[]>(initialUnitId ? [initialUnitId] : []);
  const [to, setTo] = useState('');
  const [borrower, setBorrower] = useState('');
  const [due, setDue] = useState('');
  const [note, setNote] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const projectOf = (reservationId: string | null) => reservations.find(r => r.id === reservationId)?.project_name ?? null;
  const candidates = units.filter(u => action === 'return' ? u.status === 'lent' : u.status === 'in_stock' && (action !== 'retire' || !u.reservation_id));
  const single = action === 'lend' || action === 'return';
  const toggle = (id: string) => setSelected(current => single ? [id] : current.includes(id) ? current.filter(x => x !== id) : [...current, id]);
  const chosen = units.filter(u => selected.includes(u.id) && candidates.includes(u));

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const next: Record<string, string> = {};
    if (!chosen.length) next.units = single ? t('Choose a unit.') : t('Choose at least one unit.');
    if ((action === 'move' || action === 'return') && !to) next.to = t('Choose a location.');
    if (action === 'lend' && !borrower.trim()) next.borrower = t('Enter who has it.');
    setErrors(next);
    if (Object.keys(next).length) return;
    const ids = chosen.map(u => u.id);
    const result = await submission.run(key => {
      if (action === 'lend') return inventoryApi.lend(accountId, ids[0], key, { borrower: borrower.trim(), due_at: due || undefined, reservation_id: chosen[0].reservation_id || undefined, note: note.trim() });
      if (action === 'return') return inventoryApi.giveBack(accountId, ids[0], key, { location_id: to, note: note.trim() });
      if (action === 'move') return inventoryApi.move(accountId, key, { kind: 'move', item_id: item.id, unit_ids: ids, to_location_id: to, note: note.trim() });
      return inventoryApi.move(accountId, key, { kind: 'retire', item_id: item.id, unit_ids: ids, note: note.trim() });
    });
    if (result) onDone();
  };

  const label = { move: t('Move'), lend: t('Lend'), return: t('Return'), retire: t('Retire') }[action];
  return <Sheet title={t('Move or use')} onClose={onClose} footer={<SubmitBar busy={submission.busy} label={label} onCancel={onClose} />}>
    <form id="inv-sheet-form" onSubmit={submit} noValidate>
      <ChosenItem item={item} onChange={onChangeItem} />
      <Segmented label={t('What happened')} value={action} onChange={value => { setAction(value); setSelected([]); setErrors({}); }} options={[
        { value: 'lend', label: t('Lend') }, { value: 'return', label: t('Return') }, { value: 'move', label: t('Move') }, { value: 'retire', label: t('Retire') },
      ]} />
      <fieldset className="inv-unit-choice" aria-describedby={errors.units ? 'inv-units-error' : undefined}>
        <legend>{single ? t('Unit') : t('Units')}</legend>
        {!candidates.length && <p className="inv-muted">{action === 'return' ? t('No unit is lent out.') : t('No unit is in stock.')}</p>}
        {candidates.map(unit => {
          const status = unitStatus(unit.status, isOverdue(unit.due_at));
          const project = projectOf(unit.reservation_id);
          return <label key={unit.id} className={`inv-unit-option${selected.includes(unit.id) ? ' is-selected' : ''}`}>
            <input type={single ? 'radio' : 'checkbox'} name="inv-unit" checked={selected.includes(unit.id)} onChange={() => toggle(unit.id)} />
            <span className="inv-unit-serial">{unit.serial}</span>
            <span className="inv-unit-meta">
              <Tag glyph={status.glyph} tone={status.tone}>{status.label}</Tag>
              {unit.status === 'lent' ? <span>{unit.borrower}{unit.due_at ? ` · ${t('due {date}', { date: unit.due_at })}` : ''}</span> : <span>⌂ {unit.location_code} · {unit.location_name}</span>}
              {project && <Tag glyph="◆" tone="accent">{t('Reserved for {project}', { project })}</Tag>}
            </span>
          </label>;
        })}
        {errors.units && <p className="inv-field-error" id="inv-units-error"><span aria-hidden="true">! </span>{errors.units}</p>}
      </fieldset>
      {action === 'lend' && chosen[0]?.reservation_id && <p className="inv-note" role="note">{t('This unit is reserved for {project}. Lending it uses that reservation.', { project: projectOf(chosen[0].reservation_id) ?? t('a project') })}</p>}
      {action === 'lend' && <div className="inv-grid-2">
        <Field label={t('Borrower')} error={errors.borrower}>{p => <input {...p} className="inv-input" value={borrower} onChange={e => setBorrower(e.target.value)} maxLength={120} />}</Field>
        <Field label={t('Due back')}>{p => <input {...p} className="inv-input" type="date" value={due} onChange={e => setDue(e.target.value)} />}</Field>
      </div>}
      {(action === 'move' || action === 'return') && <LocationSelect label={action === 'return' ? t('Returned to') : t('To location')} locations={locations} value={to} onChange={setTo} error={errors.to} />}
      <Field label={t('Note')} hint={action === 'retire' ? t('Why it leaves stock, for example broken or lost') : undefined}>{p => <input {...p} className="inv-input" value={note} onChange={e => setNote(e.target.value)} maxLength={1000} />}</Field>
      <FormError message={submission.error} />
    </form>
  </Sheet>;
}

// ─── Reserve for a project ───────────────────────────────────────────────

export function ReserveSheet({ item: initial, projectId, onClose, onDone }: { item?: InventoryItem | InventoryListItem; projectId?: string; onClose(): void; onDone(reservation: InventoryReservation): void }) {
  useLocale();
  const { accountId } = useInventory();
  const [item, setItem] = useState<InventoryItem | InventoryListItem | undefined>(initial);
  const projects = useLoad<Project[]>(() => api.listProjects(accountId), [accountId]);
  const own = useMemo(() => (projects.data ?? []).filter(p => p.account_id === accountId).sort((a, b) => a.name.localeCompare(b.name)), [projects.data, accountId]);
  const submission = useSubmission();
  const [project, setProject] = useState(projectId ?? '');
  const [quantity, setQuantity] = useState('1');
  const [neededBy, setNeededBy] = useState('');
  const [requester, setRequester] = useState('');
  const [note, setNote] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const fixedProject = projectId ? own.find(p => p.id === projectId) : undefined;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!item) return;
    const next: Record<string, string> = {};
    if (!project) next.project = t('Choose a project.');
    const q = parsePositiveInt(quantity);
    if (q === null) next.quantity = t('Enter a whole number greater than 0.');
    else if (q > item.available) next.quantity = t('Only {count} available.', { count: formatQuantity(item.available) });
    setErrors(next);
    if (Object.keys(next).length) return;
    const result = await submission.run(key => inventoryApi.reserve(accountId, key, {
      project_id: project, item_id: item.id, quantity: q!, needed_by: neededBy || undefined, requester: requester.trim(), note: note.trim(),
    }));
    if (result) onDone(result.reservation);
  };

  return <Sheet title={t('Reserve for a project')} description={t('Reserved stock stays on the shelf but cannot be used by anyone else.')} onClose={onClose}
    footer={item ? <SubmitBar busy={submission.busy} label={t('Reserve')} onCancel={onClose} /> : undefined}>
    {!item ? <ItemPicker onPick={setItem} /> : <form id="inv-sheet-form" onSubmit={submit} noValidate>
      <ChosenItem item={item} onChange={initial ? undefined : () => setItem(undefined)} />
      {fixedProject
        ? <p className="inv-muted">{t('Project')}: <strong>{fixedProject.name}</strong></p>
        : <Field label={t('Project')} error={errors.project} hint={projects.data && !own.length ? t('This account has no projects yet.') : undefined}>{p =>
          <select {...p} className="inv-input" value={project} onChange={e => setProject(e.target.value)}>
            <option value="">{projects.loading ? t('Loading…') : t('Choose a project')}</option>
            {own.map(pr => <option key={pr.id} value={pr.id}>{pr.name}</option>)}
          </select>}</Field>}
      <div className="inv-grid-2">
        <Field label={item.kind === 'unit' ? t('Units') : t('Quantity ({unit})', { unit: item.unit })} hint={item.kind === 'unit' ? t('Free units are picked in serial order.') : undefined} error={errors.quantity}>{p =>
          <input {...p} className="inv-input inv-input-number" inputMode="numeric" value={quantity} onChange={e => setQuantity(e.target.value)} />}</Field>
        <Field label={t('Needed by')}>{p => <input {...p} className="inv-input" type="date" value={neededBy} onChange={e => setNeededBy(e.target.value)} />}</Field>
      </div>
      <Field label={t('Requested by')}>{p => <input {...p} className="inv-input" value={requester} onChange={e => setRequester(e.target.value)} maxLength={120} />}</Field>
      <Field label={t('Note')}>{p => <input {...p} className="inv-input" value={note} onChange={e => setNote(e.target.value)} maxLength={1000} />}</Field>
      <FormError message={submission.error} />
    </form>}
  </Sheet>;
}

// ─── Reservation: use or release ─────────────────────────────────────────

export function ReservationActionSheet({ reservation, mode, onClose, onDone }: { reservation: InventoryReservation; mode: 'use' | 'release'; onClose(): void; onDone: Done }) {
  useLocale();
  const { accountId } = useInventory();
  const detail = useLoad(() => inventoryApi.item(accountId, reservation.item_id), [accountId, reservation.item_id]);
  const submission = useSubmission();
  const [quantity, setQuantity] = useState(String(reservation.remaining));
  const [from, setFrom] = useState('');
  const [note, setNote] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const balances = detail.data?.balances ?? [];
  useEffect(() => { if (!from && balances.length === 1) setFrom(balances[0].location_id); }, [balances.length]); // eslint-disable-line react-hooks/exhaustive-deps
  const itemName = reservation.item?.name ?? detail.data?.item.name ?? '';

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const next: Record<string, string> = {};
    const q = parsePositiveInt(quantity);
    if (q === null) next.quantity = t('Enter a whole number greater than 0.');
    else if (q > reservation.remaining) next.quantity = t('Only {count} left on this reservation.', { count: formatQuantity(reservation.remaining) });
    if (mode === 'use' && !from) next.from = t('Choose a location.');
    setErrors(next);
    if (Object.keys(next).length) return;
    const result = await submission.run(key => mode === 'use'
      ? inventoryApi.consume(accountId, reservation.id, key, { quantity: q!, location_id: from, note: note.trim() })
      : inventoryApi.release(accountId, reservation.id, key, { quantity: q!, note: note.trim() }));
    if (result) onDone();
  };

  const title = mode === 'use' ? t('Use reserved stock') : t('Release reservation');
  const description = mode === 'use'
    ? t('Takes {item} out of stock for {project}.', { item: itemName, project: reservation.project_name ?? t('the project') })
    : t('Returns reserved {item} to available stock.', { item: itemName });
  return <Sheet title={title} description={description} onClose={onClose} footer={<SubmitBar busy={submission.busy} label={mode === 'use' ? t('Use') : t('Release')} onCancel={onClose} />}>
    <form id="inv-sheet-form" onSubmit={submit} noValidate>
      {mode === 'use' && (balances.length
        ? <LocationSelect label={t('Take from')} locations={balances.map(b => ({ id: b.location_id, code: b.code, name: b.name, qty: b.qty_on_hand }))} value={from} onChange={setFrom} error={errors.from} />
        : <p className="inv-muted" role="status">{detail.loading ? t('Loading…') : t('Nothing of this item is in stock.')}</p>)}
      <Field label={t('Quantity')} hint={t('{count} left on this reservation.', { count: formatQuantity(reservation.remaining) })} error={errors.quantity}>{p =>
        <input {...p} className="inv-input inv-input-number" inputMode="numeric" value={quantity} onChange={e => setQuantity(e.target.value)} />}</Field>
      <Field label={t('Note')}>{p => <input {...p} className="inv-input" value={note} onChange={e => setNote(e.target.value)} maxLength={1000} />}</Field>
      <FormError message={submission.error} />
    </form>
  </Sheet>;
}
