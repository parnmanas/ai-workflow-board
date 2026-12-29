import { DragDropContext, Draggable, Droppable, type DropResult } from '@hello-pangea/dnd';
import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { t } from '../../i18n/core';
import MediaLightbox, { type MediaLightboxItem } from '../common/MediaLightbox';
import { memoApi, type MemoFile } from './memoApi';
import type { Block, EditingState, MemoEditing } from './memoEditing';
import { fileKind } from './memoFiles';
import { MemoFileView, MemoPicture, MemoUpload } from './MemoFiles';
import { isDone } from './memoText';
import { MemoWords } from './MemoWords';

/** What is moved as one: a block, or pictures next to each other. */
interface Item { key: string; blocks: Block[]; pictures: MemoFile[] }

function itemsOf(blocks: readonly Block[], files: Record<string, MemoFile>): Item[] {
  const items: Item[] = [];
  for (const block of blocks) {
    const file = block.kind === 'file' ? files[block.id] : undefined;
    const last = items[items.length - 1];
    if (!file || fileKind(file) !== 'image') items.push({ key: block.key, blocks: [block], pictures: [] });
    else if (last?.pictures.length) { last.blocks.push(block); last.pictures.push(file); } else items.push({ key: block.key, blocks: [block], pictures: [file] });
  }
  return items;
}

interface RowProps {
  item: Item;
  index: number;
  last: number;
  file?: MemoFile;
  /** Set while this row's words are a text field; a new object moves the caret. */
  caret: { at: number } | null | undefined;
  placeholder?: string;
  readOnly: boolean;
  editing: MemoEditing;
  onOpen: (key: string, at: number) => void;
  onLeave: (key: string) => void;
  onKey: (key: string, event: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  onShow: (file: string) => void;
  onMove: (index: number, by: number) => void;
  onRemove: (block: Block) => void;
}

const Row = React.memo(function Row({ item, index, last, file, caret, placeholder, readOnly, editing, onOpen, onLeave, onKey, onShow, onMove, onRemove }: RowProps) {
  const [block] = item.blocks;
  const type = useCallback((key: string, text: string, at: number) => editing.type(key, text, at), [editing]);
  const words = (block.kind === 'text' || block.kind === 'check') && <MemoWords id={block.key} text={block.text} active={caret !== undefined} caret={caret ?? null}
    label={block.kind === 'check' ? t('List item') : t('Text')} placeholder={placeholder} readOnly={readOnly} onOpen={onOpen} onType={type} onKey={onKey} onLeave={onLeave} />;
  const moves = readOnly ? {} : { onUp: index > 0 ? () => onMove(index, -1) : undefined, onDown: index < last ? () => onMove(index, 1) : undefined };
  const depth = block.kind === 'check' ? Math.min(3, Math.floor((/^\s*/.exec(block.before)?.[0].replace(/\t/g, '  ').length ?? 0) / 2)) : 0;
  return <Draggable draggableId={item.key} index={index} isDragDisabled={readOnly || block.kind === 'text'}>
    {(drag, { isDragging }) => <div ref={drag.innerRef} {...drag.draggableProps} className="memo-row" data-kind={item.pictures.length ? 'pictures' : block.kind} data-dragging={isDragging || undefined}
      data-done={(block.kind === 'check' && isDone(block)) || undefined} style={{ ...drag.draggableProps.style, ...(depth ? { paddingLeft: depth * 22 } : {}) }}>
      {!readOnly && block.kind !== 'text' && <span {...drag.dragHandleProps} className="memo-handle" aria-label={t('Drag to move')} title={t('Drag to move')}>⠿</span>}
      {block.kind === 'text' && words}
      {block.kind === 'check' && <>
        <input type="checkbox" checked={isDone(block)} disabled={readOnly} aria-label={block.text || t('List item')} onChange={() => editing.toggle(block.key)} />
        {words}
        {!readOnly && <button type="button" className="memo-tool memo-row-remove" tabIndex={-1} aria-label={t('Remove {name}', { name: block.text || t('List item') })} onMouseDown={event => event.preventDefault()} onClick={() => onRemove(block)}>×</button>}
      </>}
      {block.kind === 'upload' && <MemoUpload part={block} onRetry={() => void editing.upload(block.key)} onRemove={() => onRemove(block)} />}
      {item.pictures.length > 0 && <div className="memo-pictures" data-count={Math.min(item.pictures.length, 3)}>{item.pictures.map((picture, at) =>
        <MemoPicture key={item.blocks[at].key} file={picture} single={item.pictures.length === 1} onOpen={() => onShow(picture.id)} {...moves} onRemove={readOnly ? undefined : () => onRemove(item.blocks[at])} />)}</div>}
      {block.kind === 'file' && !item.pictures.length && (file
        ? <MemoFileView file={file} onUse={() => editing.touch()} {...moves} onRemove={readOnly ? undefined : () => onRemove(block)} />
        : <div className="memo-file"><span className="memo-file-icon" aria-hidden="true">📎</span><div className="memo-file-open"><strong>{block.name}</strong><small>{t('This file is not in this memo.')}</small></div>
          {!readOnly && <button type="button" className="memo-tool" aria-label={t('Remove')} onClick={() => onRemove(block)}>×</button>}</div>)}
    </div>}
  </Draggable>;
}, (a, b) => (Object.keys(b) as (keyof RowProps)[]).every(name => name === 'item'
  ? a.item.key === b.item.key && a.item.blocks.length === b.item.blocks.length && a.item.blocks.every((block, at) => block === b.item.blocks[at]) && a.item.pictures.every((file, at) => file === b.item.pictures[at])
  : a[name] === b[name]));

/** Text, check rows and files of an open memo. Where the words are tapped they turn into a text field. */
export function MemoBlocks({ editing, state, readOnly, onRemoved }: { editing: MemoEditing; state: EditingState; readOnly: boolean; onRemoved: (block: Block, undo: () => void) => void }) {
  const { blocks, files, focus } = state;
  const items = useMemo(() => itemsOf(blocks, files), [blocks, files]);
  const [active, setActive] = useState<{ key: string; caret: { at: number } } | null>(null);
  const [shown, setShown] = useState<string | null>(null);
  useLayoutEffect(() => { if (focus) setActive({ key: focus.key, caret: { at: focus.at } }); }, [focus?.seq]);

  const open = useCallback((key: string, at: number) => setActive({ key, caret: { at } }), []);
  const leave = useCallback((key: string) => {
    // A tap on something below must land before the text above it changes its height.
    setTimeout(() => {
      const field = document.activeElement;
      if (!(field instanceof HTMLElement) || field.dataset.block !== key) setActive(now => now?.key === key ? null : now);
    }, 200);
  }, []);
  const onKey = useCallback((key: string, event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const field = event.currentTarget, at = field.selectionStart;
    if (event.nativeEvent.isComposing || at !== field.selectionEnd || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'Backspace' && at === 0 && editing.state.blocks.some(block => block.key === key && block.kind === 'check')) {
      event.preventDefault();
      editing.backspace(key);
    }
    // The first and last line on the screen are known only to the browser: when the caret does not move there, it goes on.
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      const by = event.key === 'ArrowUp' ? -1 : 1;
      requestAnimationFrame(() => { if (document.activeElement === field && field.selectionStart === at) editing.step(key, by); });
    }
  }, [editing]);

  const latest = useRef({ items, onRemoved });
  latest.current = { items, onRemoved };
  const move = useCallback((from: number, to: number) => {
    const order = [...latest.current.items];
    order.splice(to, 0, ...order.splice(from, 1));
    editing.arrange(order.flatMap(item => item.blocks));
  }, [editing]);
  const nudge = useCallback((index: number, by: number) => move(index, index + by), [move]);
  const remove = useCallback((block: Block) => latest.current.onRemoved(block, editing.remove(row => row === block)), [editing]);
  const show = useCallback((file: string) => setShown(file), []);
  const onDragEnd = ({ source, destination }: DropResult) => { if (destination && destination.index !== source.index) move(source.index, destination.index); };

  const gallery = blocks.flatMap((block): MemoFile[] => { const file = block.kind === 'file' ? files[block.id] : undefined; return file && ['image', 'video'].includes(fileKind(file)) ? [file] : []; });
  const media = gallery.map((file): MediaLightboxItem => ({ src: memoApi.fileUrl(file.id), kind: fileKind(file) as 'image' | 'video', caption: file.name, filename: file.name }));
  const alone = blocks.length === 1;
  return <>
    <DragDropContext onDragEnd={onDragEnd}>
      <Droppable droppableId="memo">
        {drop => <div ref={drop.innerRef} {...drop.droppableProps} className="memo-blocks">
          {items.map((item, index) => {
            const [block] = item.blocks;
            return <Row key={item.key} item={item} index={index} last={items.length - 1} file={block.kind === 'file' ? files[block.id] : undefined}
              caret={active?.key === block.key ? active.caret : undefined} placeholder={block.kind === 'check' ? t('List item') : alone ? t('Write something…') : undefined}
              readOnly={readOnly} editing={editing} onOpen={open} onLeave={leave} onKey={onKey} onShow={show} onMove={nudge} onRemove={remove} />;
          })}
          {drop.placeholder}
        </div>}
      </Droppable>
    </DragDropContext>
    {!readOnly && <div className="memo-below" onClick={() => editing.writeAfter(null)} />}
    {shown && media.length > 0 && <MediaLightbox items={media} index={Math.max(0, gallery.findIndex(file => file.id === shown))} onIndexChange={index => setShown(gallery[index].id)} onClose={() => setShown(null)} />}
  </>;
}
