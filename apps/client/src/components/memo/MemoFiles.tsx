import React, { useEffect, useRef, useState } from 'react';
import { t } from '../../i18n/core';
import { formatBytes } from '../chat/utils/attachments';
import { ComposerAddMenu, type ComposerMenuItem } from '../common/ComposerAddMenu';
import { memoApi, type MemoFile } from './memoApi';
import type { UploadPart } from './memoEditing';
import { clock, download, fileKind, makeThumb, type FileKind } from './memoFiles';
import { MemoPdf } from './MemoPdf';

const ICONS: Record<FileKind, string> = { image: '🖼️', video: '🎬', audio: '🎵', pdf: '📄', other: '📎' };
const ratioOf = (file: MemoFile) => file.width && file.height ? file.width / file.height : undefined;

/** The small picture of a file on a card: whole when it is alone, else cut to a square. `more`: how many are not shown. */
export function MemoThumb({ file, alone, more = 0 }: { file: MemoFile; alone: boolean; more?: number }) {
  const kind = fileKind(file);
  const [ready, setReady] = useState(file.has_thumb);
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    setReady(file.has_thumb);
    if (file.has_thumb || !box.current || typeof IntersectionObserver === 'undefined') return;
    let ended = false;
    const watch = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      watch.disconnect();
      void makeThumb(file).then(made => { if (!ended && made) setReady(true); });
    });
    watch.observe(box.current);
    return () => { ended = true; watch.disconnect(); };
  }, [file.id, file.has_thumb]);
  return <span ref={box} className="memo-thumb" data-kind={kind} style={alone ? { aspectRatio: ratioOf(file) } : undefined}>
    {ready ? <img src={memoApi.thumbUrl(file.id)} alt={file.name} loading="lazy" draggable={false} /> : <span className="memo-thumb-icon" aria-label={file.name}>{ICONS[kind]}</span>}
    {kind === 'video' && <span className="memo-thumb-mark">▶{file.duration ? ` ${clock(file.duration)}` : ''}</span>}
    {kind === 'pdf' && <span className="memo-thumb-mark">PDF{file.pages ? ` · ${t('{0} pages', { 0: file.pages })}` : ''}</span>}
    {more > 0 && <span className="memo-thumb-more">+{more}</span>}
  </span>;
}

/** Cards draw what has a picture; the rest is named. */
export const hasPicture = (file: MemoFile) => ['image', 'video', 'pdf'].includes(fileKind(file));

export function MemoFileChip({ file }: { file: MemoFile }) {
  return <span className="memo-chip" title={file.name}><span aria-hidden="true">{ICONS[fileKind(file)]}</span><span className="memo-chip-name">{file.name}</span></span>;
}

export interface FileActions { onRemove?: () => void; onUp?: () => void; onDown?: () => void }

function FileMenu({ file, onRemove, onUp, onDown }: { file: MemoFile } & FileActions) {
  const items: ComposerMenuItem[] = [{ id: 'download', icon: '⇩', label: t('Download'), onSelect: () => download(file) }];
  if (onUp) items.push({ id: 'up', icon: '↑', label: t('Move up'), onSelect: onUp });
  if (onDown) items.push({ id: 'down', icon: '↓', label: t('Move down'), onSelect: onDown });
  if (onRemove) items.push({ id: 'remove', icon: '🗑', label: t('Remove from the memo'), danger: true, onSelect: onRemove });
  return <ComposerAddMenu glyph="⋯" returnFocus label={t('More actions for {name}', { name: file.name })} items={items} />;
}

/** A picture in the open memo. Several next to each other form a grid. */
export function MemoPicture({ file, single, onOpen, ...actions }: { file: MemoFile; single: boolean; onOpen: () => void } & FileActions) {
  const [broken, setBroken] = useState(false);
  if (broken) return <MemoOtherFile file={file} note={t('This browser cannot show this picture.')} {...actions} />;
  return <figure className="memo-picture">
    <button type="button" className="memo-picture-open" aria-label={t('Open {name}', { name: file.name })} onClick={onOpen}>
      <img src={memoApi.fileUrl(file.id)} alt={file.name} loading="lazy" draggable={false} width={file.width ?? undefined} height={file.height ?? undefined}
        style={{ ...(single ? { aspectRatio: ratioOf(file) } : {}), ...(file.has_thumb ? { backgroundImage: `url("${memoApi.thumbUrl(file.id)}")` } : {}) }} onError={() => setBroken(true)} />
    </button>
    <FileMenu file={file} {...actions} />
  </figure>;
}

function MemoOtherFile({ file, note, ...actions }: { file: MemoFile; note?: string } & FileActions) {
  return <div className="memo-file">
    <span className="memo-file-icon" aria-hidden="true">{ICONS[fileKind(file)]}</span>
    <button type="button" className="memo-file-open" onClick={() => download(file)} title={t('Download')}>
      <strong>{file.name}</strong>
      <small>{note ? `${note} · ` : ''}{formatBytes(file.size)}</small>
    </button>
    <FileMenu file={file} {...actions} />
  </div>;
}

function MemoPlayer({ file, kind, onUse, ...actions }: { file: MemoFile; kind: 'video' | 'audio'; onUse: () => void } & FileActions) {
  const [broken, setBroken] = useState(false);
  if (broken) return <MemoOtherFile file={file} note={t('This browser cannot play this file.')} {...actions} />;
  const media = { src: memoApi.fileUrl(file.id), controls: true, preload: 'metadata', onError: () => setBroken(true), onTimeUpdate: onUse } as const;
  return <div className="memo-player">
    {kind === 'video' ? <video {...media} playsInline poster={file.has_thumb ? memoApi.thumbUrl(file.id) : undefined} style={{ aspectRatio: ratioOf(file) }} /> : <audio {...media} />}
    <div className="memo-file-bar"><span className="memo-file-name" title={file.name}>{file.name}</span><FileMenu file={file} {...actions} /></div>
  </div>;
}

/** Any file but a picture, shown and played where it is. */
export function MemoFileView({ file, onUse, ...actions }: { file: MemoFile; onUse: () => void } & FileActions) {
  const kind = fileKind(file);
  if (kind === 'pdf') return <MemoPdf file={file} menu={<FileMenu file={file} {...actions} />} />;
  if (kind === 'video' || kind === 'audio') return <MemoPlayer file={file} kind={kind} onUse={onUse} {...actions} />;
  return <MemoOtherFile file={file} {...actions} />;
}

function uploadProblem(error: string): string {
  switch (error) {
    case 'memo_file_too_large': return t('A file may have at most 200 MB.');
    case 'memo_file_empty': return t('This file is empty.');
    case 'memo_too_many_files': return t('A memo holds up to 200 files.');
    default: return t('The file was not added. Check the connection and try again.');
  }
}

/** A file on its way, or one that did not arrive. */
export function MemoUpload({ part: { file, sent, error }, onRetry, onRemove }: { part: UploadPart; onRetry: () => void; onRemove: () => void }) {
  const kind = fileKind({ mime: file.type, name: file.name });
  const [picture, setPicture] = useState('');
  useEffect(() => {
    if (kind !== 'image') return;
    const url = URL.createObjectURL(file);
    setPicture(url);
    return () => URL.revokeObjectURL(url);
  }, [file, kind]);
  const final = error === 'memo_file_too_large' || error === 'memo_file_empty' || error === 'memo_too_many_files';
  return <div className="memo-file" data-upload={error ? 'failed' : 'running'}>
    {picture ? <img className="memo-file-icon" src={picture} alt="" /> : <span className="memo-file-icon" aria-hidden="true">{ICONS[kind]}</span>}
    <div className="memo-file-open">
      <strong>{file.name}</strong>
      {error ? <small role="alert">{uploadProblem(error)}</small> : <progress max={1} value={sent} aria-label={t('Adding {name}', { name: file.name })} />}
    </div>
    {error && !final && <button type="button" className="memo-text-button" onClick={onRetry}>{t('Try again')}</button>}
    <button type="button" className="memo-tool" aria-label={error ? t('Remove') : t('Cancel')} onClick={onRemove}>×</button>
  </div>;
}
