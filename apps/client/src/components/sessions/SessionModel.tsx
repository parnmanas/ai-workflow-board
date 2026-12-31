import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ApiError } from '../../api';
import { t as translate, getLocaleTag } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import { tokens } from '../../tokens';
import { Button } from '../common';
import { modelFormatOf, sizeLabel } from '../model3d/modelFormat';
import { dropModel } from '../model3d/modelStore';
import ModelView from '../model3d/ModelView';
import type { Model } from '../model3d/readModel';
import type { ReadMedia, RegisterMedia } from './sessionGallery';
import { queueSessionMedia } from './sessionMediaQueue';
import { useNearViewport } from './useNearViewport';

/** `file` is null when it is larger than `upTo`: then only its size has been asked for. */
export type LocalModelLoader = (
  path: string,
  options?: { onProgress?: (loaded: number, total: number) => void; signal?: AbortSignal; upTo?: number },
) => Promise<{ file: Blob | null; size: number }>;

/** Up to here a model loads by itself; the Runtime Host sends that much at once. A larger one waits for a press. */
const BY_ITSELF = 8 * 1024 * 1024;

/** The server and the Runtime Host answer in English: what a reader can meet and act on is said in the language of the page. */
function whyNot(reason: unknown): string {
  switch ((reason as ApiError | null)?.code) {
    case 'manager_outdated': return translate('Update the Agent Manager on this host first.');
    case 'host_offline': return translate('This Runtime Host is not connected right now.');
    case 'not_found': return translate('There is no such file on this host.');
    case 'not_model': return translate('This file could not be read as a 3D model.');
    case 'too_large': return translate('The file is larger than {0} MB.', { 0: 100 });
    default: return (reason as Error | null)?.message || translate('The file could not be read.');
  }
}

/**
 * A 3D model that an answer names by its path (`![Pen tray](.awb/3d/pen-tray.step)`): it can be turned right there, and opens
 * large in the gallery with the pictures around it. docs/agent-sessions.md "답에 적은 3D 모델".
 */
export default function SessionModel({ name, path, load, registerMedia, openMedia }: {
  name: string;
  path: string;
  load?: LocalModelLoader;
  registerMedia?: RegisterMedia;
  openMedia?: (key: string) => void;
}) {
  useLocale();
  const frame = useRef<HTMLDivElement | null>(null);
  const near = useNearViewport(frame);
  const [wanted, setWanted] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{ path: string; url: string; size: number } | null>(null);
  const [progress, setProgress] = useState<{ loaded: number; total: number } | null>(null);
  const [error, setError] = useState('');
  const [model, setModel] = useState<Model | null>(null);
  const mediaKey = useId();
  const caption = name && name !== path ? `${name} — ${path}` : path;
  const filename = path.split(/[?#]/, 1)[0].split(/[\\/]/).pop()!;
  const file = loaded?.path === path ? loaded : null; // Not that of the answer that stood here before.
  const url = file?.url ?? '';

  useEffect(() => {
    if (!near || !load) return;
    const stop = new AbortController();
    const { signal } = stop;
    let made = '';
    setLoaded(null);
    setModel(null);
    setProgress(null);
    setError('');
    queueSessionMedia(() => load(path, {
      signal,
      upTo: wanted ? undefined : BY_ITSELF,
      onProgress: (loaded, total) => { if (!signal.aborted) setProgress({ loaded, total }); },
    }), signal, wanted).then((read) => {
      if (signal.aborted) return;
      if (read.file) made = URL.createObjectURL(read.file);
      setLoaded({ path, url: made, size: read.size });
    }).catch((reason) => { if (!signal.aborted) setError(whyNot(reason)); });
    return () => {
      stop.abort();
      if (made) { dropModel(made); URL.revokeObjectURL(made); }
    };
  }, [near, load, path, wanted, attempt]);

  const read = useMemo<ReadMedia | undefined>(() => load && ((signal) => load(path, { signal }).then((whole) => whole.file!)), [load, path]);
  useEffect(() => {
    if (read) registerMedia?.(mediaKey, { file: path, src: url, read, kind: 'model', caption, filename });
  }, [read, registerMedia, mediaKey, path, url, caption, filename]);

  const megabytes = (bytes: number) => (bytes / (1024 * 1024)).toLocaleString(getLocaleTag(), { maximumFractionDigits: 1 });
  const captionText = (
    <span style={{ flex: '1 1 auto', minWidth: 0, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', color: tokens.colors.textMuted, wordBreak: 'break-all' }} title={path}>{caption}</span>
  );
  const download = url && <a href={url} download={filename} style={{ color: tokens.colors.accent }}>{translate('다운로드')}</a>;
  const line: React.CSSProperties = { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '0 10px', marginTop: 2, fontSize: 11 };

  if (!load) return <div data-block="markdown-model" style={{ whiteSpace: 'normal', ...line }}>🧊 {captionText}</div>;
  if (error) {
    return (
      <div data-block="markdown-model" style={{ margin: '6px 0', width: 'min(640px, 100%)', whiteSpace: 'normal', fontSize: 11.5, color: tokens.colors.warning }}>
        {translate('Could not show the 3D model —')} {error}
        <Button variant="secondary" size="sm" type="button" onClick={() => setAttempt((value) => value + 1)} style={{ marginLeft: 8 }}>{translate('다시 시도')}</Button>
        <div style={line}>{captionText}{download}</div>
      </div>
    );
  }
  return (
    <figure data-block="markdown-model" data-session-media={mediaKey} style={{ margin: '6px 0', width: 'min(640px, 100%)', whiteSpace: 'normal' }}>
      <div
        ref={frame}
        style={{ position: 'relative', aspectRatio: '4 / 3', maxHeight: '70dvh', width: '100%', overflow: 'hidden', borderRadius: tokens.radii.md, border: `1px solid ${tokens.colors.border}`, boxSizing: 'border-box' }}
      >
        {url ? (
          <ModelView key={url} src={url} format={modelFormatOf(path)!} label={name || filename} onModel={setModel} onError={setError} onExpand={openMedia && (() => openMedia(mediaKey))} />
        ) : (
          <div className="awb-model">
            {file ? (
              <button type="button" className="awb-model-load" onClick={() => setWanted(true)}>{translate('Load the 3D model ({0} MB)', { 0: megabytes(file.size) })}</button>
            ) : (
              <span className="awb-model-note" role="status">
                {translate('Loading the 3D model…')}{progress && progress.total > BY_ITSELF && ` ${megabytes(progress.loaded)} / ${megabytes(progress.total)} MB`}
              </span>
            )}
          </div>
        )}
      </div>
      <figcaption style={line}>
        {captionText}
        <span style={{ display: 'flex', flexWrap: 'wrap', gap: '0 10px', color: tokens.colors.textSecondary }}>
          {model && (
            <span>
              <span title={translate('Width × depth × height')}>{sizeLabel(model.size, model.unit, getLocaleTag())}</span>
              {model.parts.length > 1 && ` · ${translate('{0} parts', { 0: model.parts.length })}`}
            </span>
          )}
          {download}
        </span>
      </figcaption>
    </figure>
  );
}
