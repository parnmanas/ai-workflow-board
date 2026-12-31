import React, { useCallback, useEffect, useRef, useState } from 'react';
import { t as translate } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import { isChunkLoadError } from '../../utils/chunkReload';
import { TAP_SLOP_PX, wheelZoomFactor, ZOOM_STEP } from '../common/zoomPan.logic';
import { PLAIN_LOOK, type Look } from './look';
import type { ModelFormat } from './modelFormat';
import { drawIfReady, getModel, nearerAt } from './modelStore';
import { focus, nearness, pan, sameView, START, turn, zoomAt, type Orbit } from './orbit.logic';
import type { Model } from './readModel';

interface ModelViewProps {
  /** Address of the file in this page (a blob URL). */
  src: string;
  format: ModelFormat;
  label: string;
  look?: Look;
  /** The model has the screen to itself: the wheel and one finger in any direction are for it, not for the page behind. */
  full?: boolean;
  onModel?: (model: Model) => void;
  onError: (message: string) => void;
  /** Shows it large. */
  onExpand?: () => void;
}

interface Spot { x: number; y: number }
const between = (a: Spot, b: Spot) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, far: Math.hypot(a.x - b.x, a.y - b.y) || 1 });
const KEY_TURN = 24;
/** From here on somebody looks at a detail: the model turns around that, not around its middle. */
const DETAIL = 1.4;

function reasonOf(error: unknown): string {
  if (isChunkLoadError(error)) return translate('페이지의 새 버전이 배포되어 일부 파일을 불러오지 못했습니다. 새로고침하면 최신 버전을 불러옵니다.');
  const detail = error instanceof Error ? error.message : String(error ?? '');
  return translate('This file could not be read as a 3D model.') + (detail ? ` (${detail})` : '');
}

/**
 * A 3D model that can be turned. In a text it leaves the page alone: a finger that goes up or down and the wheel scroll as ever,
 * sideways it turns the model, two fingers (or Ctrl and the wheel) go nearer. It fills the box around it.
 */
export default function ModelView({ src, format, label, look = PLAIN_LOOK, full = false, onModel, onError, onExpand }: ModelViewProps) {
  useLocale();
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const orbit = useRef<Orbit>(START);
  /** How far in front of the model's middle the camera stands. */
  const distance = useRef(1);
  const pending = useRef(0);
  /** Far from the screen a model keeps its picture: to draw it anew, its file may have to be read again. */
  const place = useRef({ near: true, stale: false });
  /** Where the wheel has taken hold of the model. */
  const held = useRef<Spot | null>(null);
  const pointers = useRef(new Map<number, Spot>());
  const press = useRef({ x: 0, y: 0, moved: false });
  const [drawn, setDrawn] = useState(false);
  const [turned, setTurned] = useState(false);
  const [touched, setTouched] = useState(false);
  const latest = useRef({ look, onModel, onError });
  latest.current = { look, onModel, onError };

  const draw = useCallback(() => {
    place.current.stale = !place.current.near;
    if (place.current.stale) return;
    pending.current ||= requestAnimationFrame(() => {
      pending.current = 0;
      const { clientWidth: width = 0, clientHeight: height = 0 } = canvas.current ?? {};
      if (!canvas.current || !width || !height) return;
      let from: number | null;
      try {
        from = drawIfReady(src, orbit.current, latest.current.look, canvas.current, width, height, Math.min(window.devicePixelRatio || 1, 2));
      } catch (error) {
        console.error('3D view:', error);
        latest.current.onError(translate('This browser cannot draw 3D (WebGL is off).'));
        return;
      }
      if (from === null) { void getModel(src, format).then(draw, () => undefined); return; }
      distance.current = from;
      setDrawn(true);
    });
  }, [src, format]);

  useEffect(() => {
    let gone = false;
    getModel(src, format).then((model) => {
      if (gone) return;
      latest.current.onModel?.(model);
      draw();
    }, (error) => { if (!gone) latest.current.onError(reasonOf(error)); });
    return () => { gone = true; };
  }, [src, format, draw]);
  useEffect(draw, [draw, look]);
  useEffect(() => () => { cancelAnimationFrame(pending.current); pending.current = 0; }, []);

  const view = () => ({ height: canvas.current?.clientHeight || 1, distance: distance.current });
  /** What is there grows, moves and turns from now on. */
  const grab = useCallback(({ x, y }: Spot) => {
    const { clientWidth: width = 0, clientHeight: height = 0 } = canvas.current ?? {};
    const nearer = width && height ? nearerAt(src, orbit.current, latest.current.look, x, y, width, height) : null;
    if (nearer !== null) orbit.current = focus(orbit.current, nearer);
  }, [src]);
  const change = useCallback((next: Orbit) => {
    orbit.current = next;
    held.current = null;
    setTurned(!sameView(next, START));
    setTouched(true);
    draw();
  }, [draw]);
  const zoomBy = useCallback((factor: number, spot: Spot = { x: 0, y: 0 }) => {
    if (!held.current || Math.hypot(spot.x - held.current.x, spot.y - held.current.y) > 2) grab(spot);
    change(zoomAt(orbit.current, factor, spot.x, spot.y, view()));
    held.current = spot;
  }, [change, grab]);

  useEffect(() => {
    const node = canvas.current;
    if (!node) return;
    // React listens passively, and then the page would scroll or grow as well.
    const onWheel = (event: WheelEvent) => {
      if (!full && !event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      zoomBy(wheelZoomFactor(event.deltaY, event.deltaMode), at(node, event));
    };
    const stop = (event: Event) => event.preventDefault();
    node.addEventListener('wheel', onWheel, { passive: false });
    node.addEventListener('gesturestart', stop);
    const resized = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(draw);
    resized?.observe(node);
    const passing = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver((entries) => {
      place.current.near = entries[entries.length - 1].isIntersecting;
      if (place.current.near && place.current.stale) draw();
    }, { rootMargin: '400px 0px' });
    passing?.observe(node);
    return () => {
      node.removeEventListener('wheel', onWheel);
      node.removeEventListener('gesturestart', stop);
      resized?.disconnect();
      passing?.disconnect();
    };
  }, [draw, full, zoomBy]);

  const onKey = useCallback((event: Pick<KeyboardEvent, 'key' | 'preventDefault'>): void => {
    if (full && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) return; // To the previous and the next one.
    const step = { ArrowLeft: [-KEY_TURN, 0], ArrowRight: [KEY_TURN, 0], ArrowUp: [0, -KEY_TURN], ArrowDown: [0, KEY_TURN] }[event.key];
    if (step) change(turn(orbit.current, step[0], step[1], view()));
    else if (event.key === '+' || event.key === '=') zoomBy(ZOOM_STEP);
    else if (event.key === '-' || event.key === '_') zoomBy(1 / ZOOM_STEP);
    else if (event.key === '0') change(START);
    else if (event.key === 'Enter' && onExpand) onExpand();
    else return;
    event.preventDefault();
  }, [change, zoomBy, onExpand, full]);
  useEffect(() => {
    if (!full) return;
    const listen = (event: KeyboardEvent) => {
      if (event.target === canvas.current || (event.target as Element | null)?.closest?.('input, textarea, select, button')) return;
      onKey(event);
    };
    document.addEventListener('keydown', listen);
    return () => document.removeEventListener('keydown', listen);
  }, [full, onKey]);

  const onPointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0 && !(full && event.button === 2)) return;
    const spot = at(event.currentTarget, event);
    const [other] = pointers.current.values();
    pointers.current.set(event.pointerId, spot);
    press.current = { ...spot, moved: Boolean(other) };
    if (other) grab(between(spot, other));
    try { event.currentTarget.setPointerCapture?.(event.pointerId); } catch { /* It has been lifted already. */ }
  };
  const onPointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const before = pointers.current.get(event.pointerId);
    if (!before) return;
    const now = at(event.currentTarget, event);
    const aside = event.shiftKey || (event.buttons & 2) !== 0;
    if (!press.current.moved) {
      if (Math.hypot(now.x - press.current.x, now.y - press.current.y) < (event.pointerType === 'mouse' ? 3 : TAP_SLOP_PX)) return;
      press.current.moved = true;
      if (aside || orbit.current.zoom > DETAIL) grab(press.current);
      else orbit.current = focus(orbit.current, -nearness(orbit.current));
    } else if (pointers.current.size === 1) {
      const [dx, dy] = [now.x - before.x, now.y - before.y];
      change(aside ? pan(orbit.current, dx, dy, view()) : turn(orbit.current, dx, dy, view()));
    } else {
      const other = [...pointers.current].find(([id]) => id !== event.pointerId)![1];
      const [from, to] = [between(before, other), between(now, other)];
      change(zoomAt(pan(orbit.current, to.x - from.x, to.y - from.y, view()), to.far / from.far, to.x, to.y, view()));
    }
    pointers.current.set(event.pointerId, now);
  };
  const onPointerEnd = (event: React.PointerEvent<HTMLCanvasElement>) => { pointers.current.delete(event.pointerId); };

  const tool = (name: string, sign: string, action: () => void) => (
    <button type="button" aria-label={name} title={name} onClick={action}>{sign}</button>
  );
  return (
    <div className="awb-model" data-model-drawn={drawn}>
      <canvas
        ref={canvas}
        role="img"
        aria-label={translate('{0}, 3D model', { 0: label })}
        tabIndex={0}
        style={{ touchAction: full ? 'none' : 'pan-y' }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
        onClick={() => { if (!press.current.moved) onExpand?.(); }}
        onContextMenu={(event) => { if (full) event.preventDefault(); }}
        onKeyDown={onKey}
      />
      {!drawn && <span className="awb-model-note">{translate('Reading the 3D model…')}</span>}
      {drawn && !touched && <span className="awb-model-hint" aria-hidden="true">{translate('Drag to turn')}</span>}
      <div className="awb-model-tools">
        {full && tool(translate('Zoom out'), '−', () => zoomBy(1 / ZOOM_STEP))}
        {(full || turned) && tool(translate('Reset the view'), '⟲', () => change(START))}
        {full && tool(translate('Zoom in'), '+', () => zoomBy(ZOOM_STEP))}
        {onExpand && tool(translate('Show the 3D model large'), '⤢', onExpand)}
      </div>
    </div>
  );
}

/** Pixels from the middle of the view. */
function at(node: Element, event: { clientX: number; clientY: number }): Spot {
  const box = node.getBoundingClientRect();
  return { x: event.clientX - box.left - box.width / 2, y: event.clientY - box.top - box.height / 2 };
}
