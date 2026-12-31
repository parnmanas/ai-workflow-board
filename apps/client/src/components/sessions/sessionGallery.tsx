import React, { useCallback, useEffect, useRef, useState } from 'react';
import { t as translate } from '../../i18n/core';
import MediaLightbox, { type MediaLightboxItem } from '../common/MediaLightbox';
import { dropModel } from '../model3d/modelStore';
import { queueSessionMedia } from './sessionMediaQueue';

export type ReadMedia = (signal: AbortSignal) => Promise<Blob>;

/**
 * A picture, video or 3D model of the transcript, as the viewer shows it. Without `src` the viewer reads the file itself: the original
 * behind a preview, or a picture nobody has scrolled to yet.
 */
export interface SessionMedia extends MediaLightboxItem {
  /** Which file it is, to find it again in a transcript that has been built anew. */
  file: string;
  read?: ReadMedia;
}

export type RegisterMedia = (key: string, item: SessionMedia) => void;

/** What somebody leafs through, and where they are. `old`: this list is of a transcript that is not there any more. */
interface View { keys: string[]; index: number; old?: boolean }

interface ReadFile { stop: AbortController; url?: string; error?: string }

/** Files this near to the shown one are kept, so that going back and forth does not read them again. */
const KEEP = 3;

function release(files: Map<string, ReadFile>, key: string) {
  const file = files.get(key);
  file?.stop.abort();
  if (file?.url) { dropModel(file.url); URL.revokeObjectURL(file.url); }
  files.delete(key);
}

/**
 * All pictures, videos and 3D models of a transcript in one viewer, in the order they stand there. They load in any order (those on the
 * screen first), so their places decide, not their arrival: each puts `data-session-media={key}` on its element and registers
 * under that key. The key belongs to the place, not to the file: a picture shown twice has two neighbourhoods.
 */
export function useSessionGallery(transcript: React.RefObject<HTMLElement | null>) {
  const media = useRef(new Map<string, SessionMedia>()).current;
  const files = useRef(new Map<string, ReadFile>()).current;
  const [view, setView] = useState<View | null>(null);
  /** Something has changed: draw the viewer again, if it is open. */
  const refresh = useCallback(() => setView((now) => now && { ...now }), []);

  const registerMedia = useCallback<RegisterMedia>((key, item) => {
    media.set(key, item);
    refresh();
  }, [media, refresh]);
  const places = useCallback(() => [...(transcript.current?.querySelectorAll<HTMLElement>('[data-session-media]') ?? [])]
    .map((node) => node.dataset.sessionMedia!).filter((key) => media.has(key)), [transcript, media]);

  const show = useCallback((key: string, list: string[]) => {
    if (files.get(key)?.error) release(files, key); // Coming to a picture tries it again.
    const keys = places();
    let index = keys.indexOf(key);
    if (index < 0) {
      // A reconnect reads the history again and builds its messages anew: go on at the same file, counted from the end, as the
      // end is what is read again. What is not there any more is still in the list that was open.
      const same = (all: string[]) => all.filter((other) => media.get(other)!.file === media.get(key)!.file);
      index = keys.indexOf(same(keys).at(same(list).indexOf(key) - same(list).length) ?? '');
    }
    setView(index < 0 ? { keys: list, index: list.indexOf(key), old: true } : { keys, index });
  }, [files, media, places]);
  const openMedia = useCallback((key: string) => { if (media.has(key)) show(key, [key]); }, [media, show]);

  /** The picture as its message has loaded it, unless that message (and with it the picture's address) is gone. */
  const loaded = (key: string) => (view?.old && media.get(key)!.read ? '' : media.get(key)!.src);
  const read = (key: string | undefined, first: boolean) => {
    const item = key === undefined ? undefined : media.get(key);
    if (!item?.read || loaded(key!) || files.has(key!)) return;
    const file: ReadFile = { stop: new AbortController() };
    const { signal } = file.stop;
    files.set(key!, file);
    queueSessionMedia(() => item.read!(signal), signal, first).then((blob) => {
      if (!signal.aborted) file.url = URL.createObjectURL(blob);
    }, (error) => {
      file.error = error?.message || translate('이미지를 가져오지 못했습니다');
    }).then(() => { if (!signal.aborted) refresh(); });
  };

  useEffect(() => {
    const near = view ? view.keys.slice(Math.max(0, view.index - KEEP), view.index + KEEP + 1) : [];
    // Too far away, or its message has loaded it in the meantime.
    for (const [key, file] of [...files]) if (!near.includes(key) || (!file.url && loaded(key))) release(files, key);
    if (!view) return;
    const keys = places();
    const index = keys.indexOf(view.keys[view.index]);
    if (index >= 0 && keys.join() !== view.keys.join()) { // More pictures have come, before or after this one.
      setView({ keys, index });
      return;
    }
    // The one on the screen first, then the ones a single press away.
    for (const at of [view.index, view.index + 1, view.index - 1]) {
      // A 3D model can be a hundred megabytes: read when somebody comes to it.
      if (at === view.index || media.get(view.keys[at])?.kind !== 'model') read(view.keys[at], at === view.index);
    }
  }, [view]);
  useEffect(() => () => { for (const key of [...files.keys()]) release(files, key); }, [files]);

  let viewer: React.ReactNode = null;
  if (view) {
    const items = view.keys.map((key) => ({ ...media.get(key)!, src: files.get(key)?.url || loaded(key) }));
    const shown = view.keys[view.index];
    const failure = items[view.index].src ? undefined : files.get(shown)?.error;
    viewer = (
      <MediaLightbox
        items={items}
        index={view.index}
        loadFailure={failure ? { message: failure, retry: () => { release(files, shown); refresh(); } } : undefined}
        onIndexChange={(next) => show(view.keys[next], view.keys)}
        onClose={() => setView(null)}
      />
    );
  }
  return { registerMedia, openMedia, viewer };
}
