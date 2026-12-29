import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams, type NavigateFunction, type NavigateOptions, type To } from 'react-router-dom';
import type { ApiError } from '../../api';
import { useBoardStreamEvent } from '../../contexts/BoardStreamContext';
import { useConfirm } from '../../contexts/ConfirmContext';
import { useToast } from '../../contexts/ToastContext';
import { t } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import { Button } from '../common/Button';
import { ErrorState } from '../common/ErrorState';
import PageHeader from '../PageHeader';
import { memoApi, memoCard, memoProblem, type Memo, type MemoCard as Card, type MemoFields, type MemoLock, type MemoState, type MemoTag } from './memoApi';
import { FROM_BOARD, MemoCard, toColumns } from './MemoCard';
import { lastColor } from './memoColors';
import { closeEditing, openEditing, type MemoEditing } from './memoEditing';
import { MemoEditor, UNDO_MS } from './MemoEditor';
import { MemoPasswordDialog, type PasswordTask } from './MemoPassword';
import { checkName, setCheckLine } from './memoText';
import { useWidth } from './useWidth';
import './memo.css';

/** Cards on the board at first, and with each "Show more". */
const CARDS = 60;
/** The server gives this many at a time. */
const READ_MAX = 200;
const SEARCH_AFTER_MS = 250;
const READ_AGAIN_MS = 400;
/** After a change of our own the board is already right; it is read again for the tags. */
const READ_AFTER_OWN_MS = 1500;
const COLUMN = 240;
const GAP = 10;

interface Query { state: MemoState; q: string; label: string }
interface Board { memos: Card[]; more: boolean; tags: MemoTag[]; lock: MemoLock | null; ready: boolean; error: string }

const inOrder = (state: MemoState) => (a: Card, b: Card) => (state === 'trash' ? later(a.trashed_at ?? '', b.trashed_at ?? '')
  : Number(b.pinned) - Number(a.pinned) || later(a.edited_at, b.edited_at)) || (a.id < b.id ? -1 : 1);
const later = (a: string, b: string) => a === b ? 0 : a > b ? -1 : 1;

/** The cards the board shows. Changes made here show at once; the server's answer follows. */
function useMemoBoard(query: Query) {
  const [board, setBoard] = useState<Board>({ memos: [], more: false, tags: [], lock: null, ready: false, error: '' });
  const count = useRef(CARDS), turn = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const asked = useRef(query);
  asked.current = query;

  const load = useCallback(async () => {
    clearTimeout(timer.current);
    const mine = ++turn.current;
    try {
      const memos: Card[] = [];
      let next: number | null = 0, page;
      do {
        page = await memoApi.list({ ...asked.current, limit: Math.min(count.current - memos.length, READ_MAX), offset: next });
        memos.push(...page.memos);
        next = page.next_offset;
      } while (next !== null && memos.length < count.current);
      if (mine === turn.current) setBoard({ memos, more: next !== null, tags: page.labels, lock: page.lock, ready: true, error: '' });
    } catch (error) {
      if (mine === turn.current) setBoard(board => ({ ...board, ready: true, error: memoProblem(error) }));
    }
  }, []);
  const readAgain = useCallback((after = READ_AGAIN_MS) => { clearTimeout(timer.current); timer.current = setTimeout(() => void load(), after); }, [load]);
  const change = useCallback((edit: (memos: Card[]) => Card[]) => {
    turn.current++; // An answer that is on its way does not know this change.
    setBoard(board => ({ ...board, memos: edit(board.memos) }));
    readAgain(READ_AFTER_OWN_MS);
  }, [readAgain]);
  const put = useCallback((card: Card) => change(memos => {
    const { state, q, label } = asked.current;
    const others = memos.filter(memo => memo.id !== card.id);
    const fits = card.state === state && (!label || card.labels.includes(label)) && (!q || others.length < memos.length);
    return fits ? [...others, card].sort(inOrder(state)) : others;
  }), [change]);
  const drop = useCallback((id: string) => change(memos => memos.filter(memo => memo.id !== id)), [change]);
  const setLock = useCallback((lock: MemoLock) => setBoard(board => ({ ...board, lock })), []);
  const showMore = useCallback(() => { count.current += CARDS; void load(); }, [load]);

  // Another list begins empty; while searching, the old cards stay until the new ones are here.
  useEffect(() => { setBoard(board => ({ ...board, memos: [], more: false, ready: false })); }, [query.state]);
  useEffect(() => { count.current = CARDS; void load(); }, [query.state, query.q, query.label, load]);
  useEffect(() => {
    // A phone that slept has missed what changed meanwhile.
    const onBack = () => { if (document.visibilityState === 'visible') readAgain(); };
    document.addEventListener('visibilitychange', onBack);
    return () => { document.removeEventListener('visibilitychange', onBack); clearTimeout(timer.current); turn.current++; };
  }, [readAgain]);
  return { ...board, load, readAgain, put, drop, setLock, showMore };
}

/** The router's own function is a new one with every address, which would end an effect that must go on, e.g. the open memo. */
function useSteadyNavigate(): NavigateFunction {
  const latest = useRef<(to: To, options?: NavigateOptions) => void>();
  latest.current = useNavigate();
  return useCallback((to: To | number, options?: NavigateOptions) => latest.current!(to as To, options), []);
}

/** Memos (docs/memos.md): a board of cards, and the open memo over it. */
export default function MemoPage() {
  useLocale();
  const { memoId } = useParams();
  const navigate = useSteadyNavigate();
  const location = useLocation();
  const { showToast } = useToast();
  const confirm = useConfirm();
  const [state, setState] = useState<MemoState>('active');
  const [typed, setTyped] = useState('');
  const [q, setQ] = useState('');
  const [label, setLabel] = useState('');
  const [password, setPassword] = useState<{ task: PasswordTask; then?: () => void } | null>(null);
  const [dropping, setDropping] = useState(false);
  const board = useMemoBoard({ state, q, label });
  const { memos, tags, lock, put, drop, readAgain } = board;

  useEffect(() => { const timer = setTimeout(() => setQ(typed.trim()), typed ? SEARCH_AFTER_MS : 0); return () => clearTimeout(timer); }, [typed]);
  // The last memo with this tag lost it, or went to the trash.
  useEffect(() => { if (label && board.ready && !memos.length && !tags.some(tag => tag.name === label)) setLabel(''); }, [label, board.ready, memos.length, tags]);

  // ─── The open memo ─────────────────────────────────────────────────────────

  const [editing, setEditing] = useState<MemoEditing | null>(null);
  const open = useRef<MemoEditing | null>(null);
  const start = useRef<{ fields: MemoFields; files: File[] } | null>(null);
  const cameFrom = useRef(location.state);
  cameFrom.current = location.state;

  const onSaved = useCallback((id: string, memo: Memo | null) => {
    if (memo) put(memoCard(memo)); else drop(id);
    // A new memo has its own address from now on, so that a reload shows it again. One that is being closed may still be on the
    // screen when its address is gone.
    if (memo && open.current?.state.id === id && window.location.pathname === '/memo/new') navigate(`/memo/${id}`, { replace: true, state: cameFrom.current });
  }, [put, drop, navigate]);

  const leave = useCallback(() => {
    const left = open.current;
    open.current = null;
    if (!left) return;
    if (left.missing.length) showToast(t('Files are still being added. Keep AWB open until they are in.'), 'info');
    void closeEditing(left).then(() => {
      const [name] = left.missing;
      if (name && open.current !== left) showToast(t('{name} was not added. Tap here to try again.', { name }), 'error', { durationMs: 15_000, onClick: () => navigate(`/memo/${left.state.id}`, { state: FROM_BOARD }) });
      readAgain();
    });
  }, [navigate, readAgain, showToast]);

  useEffect(() => {
    const id = memoId === 'new' ? '' : memoId;
    if (open.current && open.current.state.id === id) return;
    leave();
    if (id !== undefined) {
      const { fields = { color: lastColor() }, files = [] } = start.current ?? {};
      open.current = openEditing(id, id ? {} : fields, onSaved);
      open.current.addFiles(files);
    }
    start.current = null;
    setEditing(open.current);
  }, [memoId, onSaved, leave]);
  useEffect(() => leave, [leave]);

  const write = useCallback((fields: MemoFields = {}, files: File[] = []) => {
    if (start.current) return; // The second click of a double click.
    start.current = { fields: { color: lastColor(), labels: label ? [label] : [], ...fields }, files };
    navigate('/memo/new', { state: FROM_BOARD });
  }, [label, navigate]);
  const close = () => { if ((location.state as typeof FROM_BOARD | null)?.memoBoard) navigate(-1); else navigate('/memo', { replace: true }); };

  useBoardStreamEvent('memo_update', ({ memo_id: id, revision }: { memo_id: string; revision: number }) => {
    if (open.current?.state.id === id) void open.current.refresh(revision);
    else readAgain();
  });

  // Pasting or dropping something on the board starts a memo with it.
  useEffect(() => {
    if (memoId) return;
    const onPaste = (event: ClipboardEvent) => {
      const at = event.target as Element | null, data = event.clipboardData;
      if (!data || event.defaultPrevented || at?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]')) return;
      const text = data.getData('text/plain'), files = [...data.files];
      if (!text.trim() && !files.length) return;
      event.preventDefault();
      write(files.length ? {} : { body: text.replace(/\r\n?/g, '\n') }, files);
    };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  }, [memoId, write]);
  const takesFiles = (event: React.DragEvent) => !memoId && event.dataTransfer.types.includes('Files');

  // ─── Cards ─────────────────────────────────────────────────────────────────

  const failed = useCallback((card: Card, error: unknown) => {
    // A locked memo asks for its password where it is opened.
    if ((error as ApiError).status === 423) return navigate(`/memo/${card.id}`, { state: FROM_BOARD });
    showToast(memoProblem(error), 'error');
    readAgain(0);
  }, [navigate, readAgain, showToast]);
  const save = useCallback((card: Card, fields: MemoFields) => memoApi.update(card.id, fields).then(memo => put(memoCard(memo))), [put]);

  const onMoved = useCallback((id: string, to: MemoState, before: MemoState) => {
    const undo = { durationMs: UNDO_MS, onClick: () => void memoApi.update(id, { state: before }).then(memo => put(memoCard(memo)), error => showToast(memoProblem(error), 'error')) };
    if (to === 'trash') showToast(t('Moved to the trash. Tap here to undo.'), 'info', undo);
    else if (to === 'archived') showToast(t('Archived. Tap here to undo.'), 'info', undo);
    else showToast(t('It is back among your memos.'), 'success');
  }, [put, showToast]);

  const ticking = useRef(new Map<string, number>());
  const onCheck = useCallback((card: Card, line: number, text: string, done: boolean) => {
    const { current: open } = ticking;
    open.set(card.id, (open.get(card.id) ?? 0) + 1);
    put({ ...card, excerpt: setCheckLine(card.excerpt, line, done), checks: { ...card.checks, done: card.checks.done + (done ? 1 : -1) } });
    memoApi.check(card.id, line, checkName(text), done).then(memo => {
      open.set(card.id, open.get(card.id)! - 1);
      // While more ticks are on their way, this answer is already old.
      if (!open.get(card.id)) put(memoCard(memo));
    }, error => { open.set(card.id, open.get(card.id)! - 1); failed(card, error); });
  }, [put, failed]);
  const onPin = useCallback((card: Card) => { put({ ...card, pinned: !card.pinned }); save(card, { pinned: !card.pinned }).catch(error => failed(card, error)); }, [put, save, failed]);
  const onMove = useCallback((card: Card, to: MemoState) => { save(card, { state: to }).then(() => onMoved(card.id, to, card.state), error => failed(card, error)); }, [save, onMoved, failed]);
  const onDelete = useCallback(async (card: Card) => {
    if (!(await confirm({ title: t('Delete this memo for good?'), message: t('Its text and files cannot be brought back.'), confirmLabel: t('Delete') }))) return;
    memoApi.remove(card.id).then(() => drop(card.id), error => failed(card, error));
  }, [confirm, drop, failed]);

  async function emptyTrash() {
    if (!(await confirm({ title: t('Empty the trash?'), message: t('The memos in it and their files cannot be brought back.'), confirmLabel: t('Delete') }))) return;
    try { await memoApi.emptyTrash(); void board.load(); } catch (error) {
      if ((error as ApiError).status === 423) setPassword({ task: 'open', then: () => void memoApi.emptyTrash().then(board.load, error => showToast(memoProblem(error), 'error')) });
      else showToast(memoProblem(error), 'error');
    }
  }

  const box = useRef<HTMLDivElement>(null);
  const width = useWidth(box, 4);
  const count = Math.max(width < 300 ? 1 : 2, Math.floor((width + GAP) / (COLUMN + GAP)));
  const groups = useMemo(() => {
    const pinned = state === 'trash' ? [] : memos.filter(memo => memo.pinned), rest = memos.filter(memo => !pinned.includes(memo));
    const both = pinned.length > 0 && rest.length > 0;
    return [{ name: both ? t('Pinned') : '', cards: pinned }, { name: both ? t('Others') : '', cards: rest }].filter(group => group.cards.length)
      .map(group => ({ ...group, columns: toColumns(group.cards, count, (width - GAP * (count - 1)) / count) }));
  }, [memos, state, count, width]);

  const empty = q || label ? t('No memo matches.') : state === 'archived' ? t('There are no archived memos.') : state === 'trash' ? t('The trash is empty.')
    : t('Write a memo, or drop a picture, PDF or video here.');
  const waits = lock?.open_until ? Date.parse(lock.open_until) > Date.now() : false;
  return <div className="memo-page" onDragOver={event => { if (takesFiles(event)) { event.preventDefault(); setDropping(true); } }}
    onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false); }}
    onDrop={event => { setDropping(false); if (!takesFiles(event)) return; event.preventDefault(); write({}, [...event.dataTransfer.files]); }}>
    <PageHeader title={t('Memo')} description={t('Notes, checklists and files that are yours alone')}
      actions={<Button onClick={() => write()}>+ {t('New memo')}</Button>}
      moreActions={done => <>
        <Button variant="secondary" onClick={() => { done(); setPassword({ task: lock?.set ? 'change' : 'create' }); }}>{lock?.set ? t('Change the memo password') : t('Set a memo password')}</Button>
        {waits && <Button variant="secondary" onClick={() => { done(); void memoApi.closeLock().then(now => { board.setLock(now); showToast(t('Locked memos are closed.'), 'success'); }, error => showToast(memoProblem(error), 'error')); }}>{t('Close locked memos now')}</Button>}
        {state === 'trash' && memos.length > 0 && <Button variant="danger" onClick={() => { done(); void emptyTrash(); }}>{t('Empty the trash')}</Button>}
      </>} />
    <div className="memo-scroll">
    <div className="memo-find">
      <input type="search" value={typed} onChange={event => setTyped(event.target.value)} placeholder={t('Search memos')} aria-label={t('Search memos')} enterKeyHint="search" />
      <select value={state} onChange={event => { setState(event.target.value as MemoState); setLabel(''); }} aria-label={t('Shown memos')}>
        <option value="active">{t('Memos')}</option>
        <option value="archived">{t('Archived')}</option>
        <option value="trash">{t('Trash')}</option>
      </select>
    </div>
    {tags.length > 0 && state !== 'trash' && <div className="memo-find-tags" role="group" aria-label={t('Tags')}>
      {['', ...tags.map(tag => tag.name)].map(name => <button key={name || ' '} type="button" className="memo-tag" aria-pressed={label === name} onClick={() => setLabel(name)}>{name ? `#${name}` : t('All')}</button>)}
    </div>}
    <div ref={box} className="memo-board" aria-busy={!board.ready}>
      {board.error && (memos.length ? <p className="memo-note" role="alert">{board.error} <Button variant="secondary" onClick={() => void board.load()}>{t('Try again')}</Button></p>
        : <ErrorState message={board.error} onRetry={() => void board.load()} />)}
      {!board.ready && <p className="memo-hint" role="status">{t('Loading…')}</p>}
      {board.ready && !board.error && !memos.length && <div className="memo-empty"><span aria-hidden="true">📝</span><p>{empty}</p></div>}
      {state === 'trash' && memos.length > 0 && <p className="memo-hint">{t('Memos are deleted for good after 30 days in the trash.')}</p>}
      {groups.map((group, at) => <section key={at} aria-label={group.name || t('Memos')}>
        {group.name && <h2 className="memo-group">{group.name}</h2>}
        <div className="memo-columns">{group.columns.map((cards, column) => <div key={column} className="memo-column">{cards.map(card =>
          <MemoCard key={card.id} card={card} onCheck={onCheck} onPin={onPin} onMove={onMove} onDelete={onDelete} />)}</div>)}</div>
      </section>)}
      {board.more && <div className="memo-more"><Button variant="secondary" onClick={board.showMore}>{t('Show more')}</Button></div>}
    </div>
    </div>
    {dropping && <div className="memo-drop">{t('Drop files here')}</div>}
    {editing && <MemoEditor editing={editing} card={memos.find(({ id }) => id === editing.state.id)} lock={lock} onLock={board.setLock} tags={tags} onMoved={onMoved} onDeleted={drop} onClose={close} />}
    {password && <MemoPasswordDialog task={password.task} lock={lock} onLock={board.setLock} onClose={() => setPassword(null)}
      onDone={() => { setPassword(null); if (password.then) password.then(); else showToast(t('The memo password is saved.'), 'success'); }} />}
  </div>;
}
