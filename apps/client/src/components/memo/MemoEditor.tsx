import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { t } from '../../i18n/core';
import { useConfirm } from '../../contexts/ConfirmContext';
import { useToast } from '../../contexts/ToastContext';
import { copyPlainText } from '../../utils/clipboard';
import { relativeTime } from '../../utils/time';
import { CameraCapture } from '../camera/CameraCapture';
import { Button } from '../common/Button';
import { ComposerAddMenu, type ComposerMenuItem } from '../common/ComposerAddMenu';
import { TagInput } from '../common/TagInput';
import { useDialogFocus } from '../useDialogFocus';
import { MEMO_COLORS, memoApi, memoProblem, type MemoCard, type MemoLock, type MemoState, type MemoTag } from './memoApi';
import { MemoBlocks } from './MemoBlocks';
import { colorName, keepColor } from './memoColors';
import type { EditingState, MemoEditing, MemoProps } from './memoEditing';
import { MemoPasswordDialog, MemoPasswordForm } from './MemoPassword';
import { isDone } from './memoText';
import { fit } from './MemoWords';

const IDLE_CHECK_MS = 15_000;
const DOUBLE_CLICK_MS = 500;
/** A toast that takes something back stays long enough to be read and reached. */
export const UNDO_MS = 8000;

function saveText({ save, edited, id }: EditingState): string {
  if (save === 'failed') return t('Not saved');
  if (save !== 'idle') return t('Saving…');
  if (!id || !edited.at) return '';
  return edited.by ? t('{name} edited this {when}', { name: edited.by, when: relativeTime(edited.at) }) : t('Edited {when}', { when: relativeTime(edited.at) });
}

/** One memo: a sheet of paper over the board, the whole screen on a phone. */
export function MemoEditor({ editing, card, lock, onLock, tags, onMoved, onDeleted, onClose }: {
  editing: MemoEditing;
  card?: MemoCard;
  lock: MemoLock | null;
  onLock: (lock: MemoLock) => void;
  tags: MemoTag[];
  /** The memo went to the archive or the trash, or came back. */
  onMoved: (id: string, state: MemoState, before: MemoState) => void;
  onDeleted: (id: string) => void;
  onClose: () => void;
}) {
  const state = useSyncExternalStore(editing.subscribe, editing.getState, editing.getState);
  const { phase, id, labels, pinned, locked, save, conflict } = state;
  // Until the memo is read, its card on the board knows what it looks like.
  const { title, color } = card && (phase === 'loading' || phase === 'locked') ? card : state;
  const { showToast } = useToast();
  const confirm = useConfirm();
  const dialog = useRef<HTMLDivElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [panel, setPanel] = useState<'color' | 'tags' | null>(null);
  const [asking, setAsking] = useState(false);
  const [camera, setCamera] = useState(false);
  const [dropping, setDropping] = useState(false);
  const trashed = state.state === 'trash';
  const ready = phase === 'open';
  const checks = state.blocks.filter(block => block.kind === 'check');

  useDialogFocus({ active: true, trap: true, containerRef: dialog, initialFocusRef: dialog });
  // A new memo is ready to be written; an old one is there to be read, without a keyboard over it.
  useEffect(() => { if (!id && !editing.state.id) editing.writeAfter(null); }, [editing]);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    // A button that took itself away leaves the focus nowhere. The keys still belong to the memo.
    const onKey = (event: KeyboardEvent) => {
      if (event.target !== document.body || document.querySelector('.awb-modal-backdrop, .memo-reader')) return;
      if (event.key === 'Escape') close.current();
      if (event.key === 'Tab') dialog.current?.focus();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => {
    if (!locked) return;
    const timer = setInterval(() => editing.closeIfIdle(), IDLE_CHECK_MS);
    const onBack = () => { if (document.visibilityState === 'visible') editing.closeIfIdle(); };
    document.addEventListener('visibilitychange', onBack);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', onBack); };
  }, [editing, locked]);

  const failed = (error: unknown) => showToast(memoProblem(error), 'error');
  const change = (fields: Partial<MemoProps>) => editing.setProp(fields).catch(failed);
  const addFiles = (files: Iterable<File>) => editing.addFiles([...files], fieldKey());

  function moveTo(next: MemoState) {
    const before = state.state;
    // Nothing that was typed a moment ago may be lost with the move.
    void editing.flush().then(() => editing.setProp({ state: next })).then(() => { onMoved(id, next, before); onClose(); }, failed);
  }

  /** Locking needs the password first, so nobody locks a memo behind one they do not remember. */
  async function toggleLock() {
    if (locked) return change({ locked: false });
    try {
      const now = await memoApi.lock();
      onLock(now);
      if (now.set && now.open_until) await change({ locked: true });
      else setAsking(true);
    } catch (error) { failed(error); }
  }

  /** The text field in use, for buttons that work on its selection. */
  const field = () => { const at = document.activeElement; return at instanceof HTMLTextAreaElement && at.dataset.block && dialog.current?.contains(at) ? at : null; };
  const fieldKey = () => field()?.dataset.block ?? null;
  const keepFocus = { onMouseDown: (event: React.MouseEvent) => event.preventDefault() };

  function onRemoved(block: { kind: string }, undo: () => void) {
    if (block.kind === 'file') showToast(t('Removed from the memo. Tap here to put it back.'), 'info', { durationMs: UNDO_MS, onClick: undo });
  }

  const menu: ComposerMenuItem[] = [
    { id: 'copy', icon: '⧉', label: t('Copy the text'), onSelect: () => void copyPlainText([title, editing.words.body].filter(Boolean).join('\n\n')).then(done => showToast(done ? t('Copied') : t('Copy failed'), done ? 'success' : 'error')) },
    ...(checks.some(isDone) ? [
      { id: 'clear', icon: '✓', label: t('Remove checked items'), onSelect: () => { const undo = editing.remove(block => block.kind === 'check' && isDone(block)); showToast(t('Removed the checked items. Tap here to put them back.'), 'info', { durationMs: UNDO_MS, onClick: undo }); } },
      { id: 'uncheck', icon: '☐', label: t('Uncheck all'), onSelect: () => editing.uncheckAll() },
    ] : []),
    ...(id ? [
      state.state === 'archived' ? { id: 'back', icon: '📝', label: t('Take out of the archive'), onSelect: () => moveTo('active') } : { id: 'archive', icon: '📥', label: t('Archive'), onSelect: () => moveTo('archived') },
      { id: 'trash', icon: '🗑', label: t('Move to trash'), danger: true, onSelect: () => moveTo('trash') },
    ] : []),
  ];

  async function deleteForGood() {
    if (!(await confirm({ title: t('Delete this memo for good?'), message: t('Its text and files cannot be brought back.'), confirmLabel: t('Delete') }))) return;
    try { await memoApi.remove(id); onDeleted(id); onClose(); } catch (error) { failed(error); }
  }

  // The second half of a double click that opened the memo lands on it, or beside it. It presses nothing and leaves the caret alone.
  const opened = useRef(Date.now());
  const skipSecond = (event: React.MouseEvent) => {
    if (event.detail < 2 || Date.now() - opened.current > DOUBLE_CLICK_MS) return;
    event.preventDefault();
    event.stopPropagation();
  };
  const note = (text: string, actions?: React.ReactNode) => <div className="memo-note" role="status"><p>{text}</p>{actions}</div>;
  return createPortal(<div className="memo-layer" onMouseDownCapture={skipSecond} onClickCapture={skipSecond} onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div ref={dialog} className="memo-paper memo-editor" data-color={color} role="dialog" aria-modal="true" aria-label={title || t('Memo')} tabIndex={-1}
      onPointerDownCapture={() => editing.touch()} onWheelCapture={() => editing.touch()} onKeyDownCapture={() => editing.touch()}
      onKeyDown={event => { if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.stopPropagation(); onClose(); } }}
      onPaste={event => {
        const files = [...event.clipboardData.files], text = event.clipboardData.getData('text/plain');
        // Office programs send a picture of the copied text along with it; a copied file brings its own name.
        if (!ready || trashed || !files.length || (text && !files.some(file => text.includes(file.name)))) return;
        event.preventDefault();
        addFiles(files);
      }}
      onDragOver={event => { if (!ready || trashed || !event.dataTransfer.types.includes('Files')) return; event.preventDefault(); setDropping(true); }}
      onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false); }}
      onDrop={event => { setDropping(false); if (!ready || trashed || !event.dataTransfer.files.length) return; event.preventDefault(); addFiles(event.dataTransfer.files); }}>
      <header className="memo-editor-top">
        <button type="button" className="memo-tool" aria-label={t('Close')} title={t('Close')} onClick={onClose}>✕</button>
        <span className="memo-saved" role="status" data-failed={save === 'failed' || undefined}>{ready ? saveText(state) : ''}</span>
        {ready && !trashed && <>
          <button type="button" className="memo-tool" aria-pressed={pinned} aria-label={t('Pin to the top')} title={t('Pin to the top')} onClick={() => void change({ pinned: !pinned })}>📌</button>
          <button type="button" className="memo-tool" aria-pressed={locked} aria-label={t('Lock with the memo password')} title={t('Lock with the memo password')} onClick={() => void toggleLock()}>{locked ? '🔒' : '🔓'}</button>
          <ComposerAddMenu glyph="⋯" returnFocus label={t('More actions')} items={menu} />
        </>}
      </header>
      <div className="memo-editor-body">
        {phase === 'loading' && note(t('Loading…'))}
        {phase === 'failed' && note(state.error, <Button variant="secondary" onClick={() => void editing.load()}>{t('Try again')}</Button>)}
        {phase === 'gone' && note(t('This memo was deleted.'), editing.words.body || title ? <Button variant="secondary" onClick={() => editing.saveAsNew()}>{t('Keep the text as a new memo')}</Button> : undefined)}
        {phase === 'locked' && <div className="memo-closed"><h2>🔒 {title || t('Locked memo')}</h2><MemoPasswordForm task="open" lock={lock} onLock={onLock} onDone={() => void editing.load()} /></div>}
        {ready && <>
          {conflict && note(t('Somebody changed the same lines meanwhile.'), <span className="memo-note-actions">
            <Button onClick={() => editing.resolve(true)}>{t('Keep my text')}</Button>
            <Button variant="secondary" onClick={() => editing.resolve(false)}>{t('Take the other text')}</Button>
          </span>)}
          {save === 'failed' && !conflict && note(state.error, <Button variant="secondary" onClick={() => void editing.flush()}>{t('Try again')}</Button>)}
          <TitleField title={title} readOnly={trashed} onTitle={text => editing.setTitle(text)} onEnter={() => editing.step(null, 1) || editing.writeAfter(null)} />
          <MemoBlocks editing={editing} state={state} readOnly={trashed} onRemoved={onRemoved} />
        </>}
      </div>
      {ready && labels.length > 0 && panel !== 'tags' && <div className="memo-tags memo-editor-tags">{labels.map(label => trashed ? <span key={label} className="memo-tag">#{label}</span>
        : <button key={label} type="button" className="memo-tag" onClick={() => setPanel('tags')}>#{label}</button>)}</div>}
      {ready && !trashed && <footer className="memo-editor-bottom">
        {panel === 'color' && <div className="memo-panel memo-swatches" role="group" aria-label={t('Color')}>{MEMO_COLORS.map(name =>
          <button key={name} type="button" className="memo-paper memo-swatch" data-color={name} aria-pressed={name === color} aria-label={colorName(name)} title={colorName(name)} {...keepFocus} onClick={() => { keepColor(name); void change({ color: name }); }}>{name === color ? '✓' : ''}</button>)}</div>}
        {panel === 'tags' && <div className="memo-panel"><TagInput value={labels} onChange={next => void change({ labels: next })} suggestions={tags.map(tag => ({ tag: tag.name, count: tag.count }))} /></div>}
        <div className="memo-tools" role="toolbar" aria-label={t('Memo tools')}>
          <button type="button" className="memo-tool" aria-label={t('Checklist')} title={t('Checklist')} {...keepFocus} onClick={() => { const at = field(); editing.makeChecks(at?.dataset.block ?? null, at?.selectionStart, at?.selectionEnd); }}>☑</button>
          <button type="button" className="memo-tool" aria-label={t('Add files')} title={t('Add files')} {...keepFocus} onClick={() => picker.current?.click()}>📎</button>
          <button type="button" className="memo-tool" aria-label={t('Take a photo')} title={t('Take a photo')} {...keepFocus} onClick={() => setCamera(true)}>📷</button>
          <button type="button" className="memo-tool" aria-label={t('Color')} title={t('Color')} aria-expanded={panel === 'color'} {...keepFocus} onClick={() => setPanel(panel === 'color' ? null : 'color')}>🎨</button>
          <button type="button" className="memo-tool" aria-label={t('Tags')} title={t('Tags')} aria-expanded={panel === 'tags'} onClick={() => setPanel(panel === 'tags' ? null : 'tags')}>🏷️</button>
          <input ref={picker} type="file" multiple hidden onChange={event => { addFiles(event.target.files ?? []); event.target.value = ''; }} />
        </div>
      </footer>}
      {ready && trashed && <footer className="memo-editor-bottom memo-trash-tools">
        <Button onClick={() => moveTo('active')}>{t('Restore')}</Button>
        <Button variant="danger" onClick={() => void deleteForGood()}>{t('Delete for good')}</Button>
      </footer>}
      {dropping && <div className="memo-drop">{t('Drop files here')}</div>}
    </div>
    {asking && <MemoPasswordDialog task={lock?.set ? 'open' : 'create'} lock={lock} onLock={onLock} onClose={() => setAsking(false)} onDone={() => { setAsking(false); void change({ locked: true }); }} />}
    {camera && <CameraCapture mode="photo" title={t('Take a photo')} onClose={() => setCamera(false)} onPhoto={file => { setCamera(false); editing.addFiles([file]); }} />}
  </div>, document.body);
}

function TitleField({ title, readOnly, onTitle, onEnter }: { title: string; readOnly: boolean; onTitle: (title: string) => void; onEnter: () => void }) {
  const field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => fit(field.current), [title]);
  return <textarea ref={field} className="memo-field memo-title-field" rows={1} value={title} maxLength={200} readOnly={readOnly} placeholder={t('Title')} aria-label={t('Title')}
    onChange={event => onTitle(event.target.value)}
    onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); onEnter(); } }} />;
}
