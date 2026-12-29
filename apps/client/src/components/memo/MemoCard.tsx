import React from 'react';
import { Link } from 'react-router-dom';
import { t } from '../../i18n/core';
import { ComposerAddMenu, type ComposerMenuItem } from '../common/ComposerAddMenu';
import type { MemoCard as Card, MemoState } from './memoApi';
import { fileKind } from './memoFiles';
import { hasPicture, MemoFileChip, MemoThumb } from './MemoFiles';
import { cardRows } from './memoText';
import { MemoText } from './MemoWords';

const PICTURES = 4;
const CHIPS = 3;
/** Tells the page that closing the memo goes back to the board. */
export const FROM_BOARD = { memoBoard: true };

export interface CardActions {
  onCheck: (card: Card, line: number, text: string, done: boolean) => void;
  onPin: (card: Card) => void;
  onMove: (card: Card, state: MemoState) => void;
  onDelete: (card: Card) => void;
}

/** What stands for a memo without a title: its first words, or its first file. */
export function memoName({ title, locked, excerpt, files }: Card): string {
  return title || (locked ? t('Locked memo') : cardRows(excerpt)[0]?.text.split('\n')[0].slice(0, 80) || files[0]?.name || t('Empty memo'));
}

/** A memo on the board. The whole card opens it; check rows can be ticked right here. */
export const MemoCard = React.memo(function MemoCard({ card, onCheck, onPin, onMove, onDelete }: { card: Card } & CardActions) {
  const { id, title, color, labels, pinned, locked, state, more, checks, files } = card;
  const pictures = files.filter(hasPicture), others = files.filter(file => !hasPicture(file));
  const rows = locked ? [] : cardRows(card.excerpt), last = rows[rows.length - 1];
  const name = memoName(card), trashed = state === 'trash';
  const menu: ComposerMenuItem[] = trashed ? [
    { id: 'restore', icon: '↩', label: t('Restore'), onSelect: () => onMove(card, 'active') },
    { id: 'delete', icon: '🗑', label: t('Delete for good'), danger: true, onSelect: () => onDelete(card) },
  ] : [
    state === 'archived' ? { id: 'back', icon: '📝', label: t('Take out of the archive'), onSelect: () => onMove(card, 'active') }
      : { id: 'archive', icon: '📥', label: t('Archive'), onSelect: () => onMove(card, 'archived') },
    { id: 'trash', icon: '🗑', label: t('Move to trash'), danger: true, onSelect: () => onMove(card, 'trash') },
  ];
  return <article className="memo-paper memo-card" data-color={color} data-memo={id} aria-label={name}>
    <Link className="memo-card-open" to={`/memo/${id}`} state={FROM_BOARD} aria-label={t('Open {name}', { name })} draggable={false}
      // The address is there before the memo is. A second click in between would open it twice, to be closed twice.
      onClick={event => { if (window.location.pathname === `/memo/${id}`) event.preventDefault(); }} />
    {pictures.length > 0 && <div className="memo-card-pictures" data-count={Math.min(pictures.length, PICTURES)}>{pictures.slice(0, PICTURES).map((file, at) =>
      <MemoThumb key={file.id} file={file} alone={pictures.length === 1} more={at === PICTURES - 1 ? pictures.length - PICTURES : 0} />)}</div>}
    {(title || locked) && <h3 className="memo-card-title">{locked && <span aria-label={t('Locked')} title={t('Locked')}>🔒</span>} {title || (locked && t('Locked memo'))}</h3>}
    {rows.length > 0 && <div className="memo-card-words">{rows.map((row, at) => row.kind === 'text' ? <div key={`t${at}`} className="memo-card-text"><MemoText text={more && row === last ? `${row.text} …` : row.text} /></div>
      : <div key={`c${row.line}`} className="memo-card-check" data-done={row.done || undefined}>
        <label className="memo-tick"><input type="checkbox" checked={row.done} disabled={trashed} aria-label={row.text || t('List item')} onChange={() => onCheck(card, row.line, row.text, !row.done)} /></label>
        <div><MemoText text={row.text} /></div>
      </div>)}{more && last.kind === 'check' && <span className="memo-hint">…</span>}</div>}
    {!title && !locked && !rows.length && !files.length && <p className="memo-hint">{t('Empty memo')}</p>}
    {others.length > 0 && <div className="memo-card-files">{others.slice(0, CHIPS).map(file => <MemoFileChip key={file.id} file={file} />)}{others.length > CHIPS && <span className="memo-chip">+{others.length - CHIPS}</span>}</div>}
    {(checks.total > 0 || labels.length > 0) && <div className="memo-tags">
      {checks.total > 0 && <span className="memo-card-count" aria-label={t('{done} of {total} done', checks)}>☑ {checks.done}/{checks.total}</span>}
      {labels.map(label => <span key={label} className="memo-tag">#{label}</span>)}
    </div>}
    {pinned && !trashed && <span className="memo-card-pin" aria-label={t('Pinned')}>📌</span>}
    <div className="memo-card-tools">
      {!trashed && <button type="button" className="memo-tool" aria-pressed={pinned} aria-label={t('Pin to the top')} title={t('Pin to the top')} onClick={() => onPin(card)}>📌</button>}
      <ComposerAddMenu glyph="⋯" label={t('More actions for {name}', { name })} items={menu} />
    </div>
  </article>;
});

/** Letters of Chinese, Japanese and Korean take about twice the room. */
const room = (text: string) => [...text].reduce((sum, letter) => sum + (letter > '⺀' ? 2 : 1), 0);
const LETTER = 7.2, LINE = 20;

/** About how high a card gets, to spread cards over the columns evenly before any of them is drawn. */
export function cardHeight(card: Card, width: number): number {
  const inner = Math.max(60, width - 26);
  const lines = (text: string, space = inner) => text.split('\n').reduce((sum, line) => sum + Math.max(1, Math.ceil(room(line) * LETTER / space)), 0);
  const pictures = card.files.filter(hasPicture), others = card.files.length - pictures.length;
  const [first] = pictures;
  const picture = !first ? 0 : pictures.length > 1 ? (pictures.length > 2 ? width : width / 2) : Math.min(fileKind(first) === 'pdf' ? 220 : 340, first.width && first.height ? width * first.height / first.width : width * 0.6);
  const words = cardRows(card.excerpt).reduce((sum, row) => sum + (row.kind === 'text' ? Math.min(12, lines(row.text)) * LINE : lines(row.text, inner - 24) * LINE + 5), 0);
  return picture + (card.title ? lines(card.title) * 21 : 0) + words + Math.min(others, CHIPS + 1) * 30 + (card.labels.length || card.checks.total ? 28 : 0) + 34;
}

/** Newest first from left to right: each card goes to the column that is shortest so far. */
export function toColumns(cards: readonly Card[], count: number, width: number): Card[][] {
  const columns = Array.from({ length: count }, () => ({ cards: [] as Card[], height: 0 }));
  for (const card of cards) {
    const shortest = columns.reduce((a, b) => b.height < a.height ? b : a);
    shortest.cards.push(card);
    shortest.height += cardHeight(card, width) + 10;
  }
  return columns.map(column => column.cards);
}
