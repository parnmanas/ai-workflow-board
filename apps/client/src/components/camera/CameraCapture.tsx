import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { t } from '../../i18n/core';
import { tokens } from '../../tokens';
import { Button } from '../common/Button';
import { Modal } from '../common/Modal';
import { createQrDecoder, decodeQrImage, loadImage } from './qrDecode';
import { photoFileName, toJpeg } from './jpeg';

// One camera dialog for both uses:
//   - scan: keeps reading QR codes from the preview until `onScan` accepts one
//   - photo: shutter → review (retake / use) → a JPEG that fits `maxBytes`
// Frames, photos and QR text stay in this browser; the caller decides what to send.
// Every path that ends (close, unmount, switch camera, a late permission answer) stops the tracks.

export type CameraProblem = 'insecure' | 'unsupported' | 'denied' | 'missing' | 'busy' | 'failed';

export function cameraProblem(error: unknown): CameraProblem {
  const name = (error as { name?: string } | null)?.name ?? '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') return 'denied';
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') return 'missing';
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') return 'busy';
  return 'failed';
}

export function cameraProblemText(problem: CameraProblem): string {
  switch (problem) {
    case 'insecure': return t('The browser allows the camera only on HTTPS pages or localhost, and this page was opened at {origin}. Open AWB over HTTPS, or choose an image instead.', { origin: typeof window === 'undefined' ? '' : window.location.origin });
    case 'unsupported': return t('This browser cannot open a camera. Choose an image instead.');
    case 'denied': return t('Camera access was blocked. Allow the camera for this site in the browser’s site settings and try again, or choose an image instead.');
    case 'missing': return t('No camera was found on this device. Choose an image instead.');
    case 'busy': return t('The camera could not start. Another app may be using it. Close that app and try again, or choose an image instead.');
    default: return t('The camera could not start. Try again, or choose an image instead.');
  }
}

function stopStream(stream: MediaStream | null) {
  stream?.getTracks().forEach(track => track.stop());
}

const isTouch = () => typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches;

export interface CameraCaptureProps {
  mode: 'scan' | 'photo';
  title: string;
  /** Shown above the preview. */
  hint?: string;
  onClose: () => void;
  /** scan: the decoded text. Return a message to keep scanning, or null once accepted (then close). */
  onScan?: (text: string) => string | null;
  /** photo: the JPEG the person chose to use. */
  onPhoto?: (file: File) => void;
  /** photo: the attachment limit the JPEG must fit. */
  maxBytes?: number;
}

type Stage = { kind: 'starting' } | { kind: 'live' } | { kind: 'failed'; problem: CameraProblem }
  | { kind: 'review'; blob: Blob; url: string } | { kind: 'done' };

export function CameraCapture({ mode, title, hint, onClose, onScan, onPhoto, maxBytes = 8 * 1024 * 1024 }: CameraCaptureProps) {
  const video = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const [stage, setStage] = useState<Stage>({ kind: 'starting' });
  const [cameras, setCameras] = useState<string[]>([]);
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [mirrored, setMirrored] = useState(false);
  const [message, setMessage] = useState('');
  const [working, setWorking] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const captureInput = useRef<HTMLInputElement>(null);
  const onScanRef = useRef(onScan);
  onScanRef.current = onScan;

  // Open (or reopen on switch / retry) the camera.
  useEffect(() => {
    let cancelled = false;
    if (typeof window !== 'undefined' && window.isSecureContext === false) { setStage({ kind: 'failed', problem: 'insecure' }); return; }
    if (!navigator.mediaDevices?.getUserMedia) { setStage({ kind: 'failed', problem: 'unsupported' }); return; }
    setStage(current => current.kind === 'review' ? current : { kind: 'starting' });
    const constraints: MediaStreamConstraints = {
      audio: false,
      video: deviceId
        ? { deviceId: { exact: deviceId }, width: { ideal: 1920 }, height: { ideal: 1080 } }
        : { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
    };
    void navigator.mediaDevices.getUserMedia(constraints).then(async next => {
      // The dialog closed or the camera changed while the browser was asking for permission.
      if (cancelled) { stopStream(next); return; }
      stream.current = next;
      const track = next.getVideoTracks()[0];
      const settings = track?.getSettings?.() ?? {};
      setMirrored(settings.facingMode === 'user');
      const element = video.current;
      if (element) {
        element.muted = true;
        element.srcObject = next;
        try { await element.play(); } catch { /* autoplay with a muted stream is allowed; a rejected play() still shows frames once it starts */ }
      }
      if (cancelled) return;
      setStage(current => current.kind === 'review' ? current : { kind: 'live' });
      try {
        // Device ids and labels are only listed after permission is granted.
        const devices = (await navigator.mediaDevices.enumerateDevices()).filter(device => device.kind === 'videoinput' && device.deviceId);
        if (!cancelled) setCameras(devices.map(device => device.deviceId));
      } catch { /* switching stays unavailable */ }
    }, error => {
      if (!cancelled) setStage({ kind: 'failed', problem: cameraProblem(error) });
    });
    return () => {
      cancelled = true;
      stopStream(stream.current);
      stream.current = null;
      if (video.current) video.current.srcObject = null;
    };
  }, [deviceId, attempt]);

  // The review preview URL is released when it is replaced or the dialog closes.
  const reviewUrl = stage.kind === 'review' ? stage.url : null;
  useEffect(() => () => { if (reviewUrl) URL.revokeObjectURL(reviewUrl); }, [reviewUrl]);

  const accept = useCallback((text: string): boolean => {
    const answer = onScanRef.current?.(text) ?? null;
    if (answer === null) { setStage({ kind: 'done' }); stopStream(stream.current); return true; }
    setMessage(answer);
    return false;
  }, []);

  // Scan loop: a few frames a second until a code is accepted.
  const live = stage.kind === 'live';
  useEffect(() => {
    if (mode !== 'scan' || !live) return;
    const decoder = createQrDecoder();
    let stopped = false;
    let timer = 0;
    let last = '';
    const tick = async () => {
      const element = video.current;
      if (stopped) return;
      if (element && element.readyState >= 2 && element.videoWidth) {
        try {
          const text = await decoder.decode(element, element.videoWidth, element.videoHeight);
          if (stopped) return;
          // The same unusable code stays in view: keep its message without asking again.
          if (text && text !== last) { last = text; if (accept(text)) return; }
        } catch { /* the next frame may decode */ }
      }
      if (!stopped) timer = window.setTimeout(() => { void tick(); }, 200);
    };
    timer = window.setTimeout(() => { void tick(); }, 300);
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [mode, live, accept]);

  async function shutter() {
    const element = video.current;
    if (!element || !element.videoWidth) return;
    setWorking(true);
    try {
      const blob = await toJpeg(element, element.videoWidth, element.videoHeight, maxBytes);
      setStage({ kind: 'review', blob, url: URL.createObjectURL(blob) });
      setMessage('');
    } catch { setMessage(t('The photo could not be made smaller than the attachment limit.')); }
    finally { setWorking(false); }
  }

  // An image chosen instead of the live camera: decode it, or prepare it as the photo.
  async function readImage(file: File | undefined) {
    if (!file) return;
    // Some Android pickers leave the type empty; decoding decides then.
    if (file.type && !/^image\//i.test(file.type)) { setMessage(t('Choose an image file.')); return; }
    setWorking(true);
    setMessage('');
    try {
      if (mode === 'scan') {
        const text = await decodeQrImage(file);
        if (!text) setMessage(t('No QR code was found in that image. Crop closer to the code and try again.'));
        else accept(text);
      } else {
        const { image, width, height, release } = await loadImage(file);
        try {
          const blob = await toJpeg(image, width, height, maxBytes);
          setStage({ kind: 'review', blob, url: URL.createObjectURL(blob) });
        } finally { release(); }
      }
    } catch { setMessage(t('That image could not be read. Try a PNG or JPEG.')); }
    finally { setWorking(false); }
  }

  // Pasting a screenshot reads it like a chosen image.
  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      const file = [...(event.clipboardData?.items ?? [])].find(item => item.kind === 'file' && item.type.startsWith('image/'))?.getAsFile();
      if (!file) return;
      event.preventDefault();
      void readImage(file);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  });

  function acceptPhoto() {
    if (stage.kind !== 'review') return;
    stopStream(stream.current);
    onPhoto?.(new File([stage.blob], photoFileName(), { type: 'image/jpeg' }));
    setStage({ kind: 'done' });
  }

  function switchCamera() {
    if (cameras.length < 2) return;
    const current = stream.current?.getVideoTracks()[0]?.getSettings?.().deviceId ?? deviceId;
    const index = cameras.indexOf(current ?? '');
    setDeviceId(cameras[(index + 1) % cameras.length]);
  }

  const failed = stage.kind === 'failed' ? stage.problem : null;
  const reviewing = stage.kind === 'review' ? stage : null;
  const showVideo = !failed && !reviewing;
  const pickers = (
    <>
      <input ref={fileInput} type="file" accept="image/*" hidden aria-label={t('Choose image')}
        onChange={event => { void readImage(event.target.files?.[0]); event.target.value = ''; }} />
      <input ref={captureInput} type="file" accept="image/*" capture="environment" hidden aria-label={t('Take a photo with the camera app')}
        onChange={event => { void readImage(event.target.files?.[0]); event.target.value = ''; }} />
    </>
  );
  const footer = reviewing ? (
    <>
      <Button type="button" variant="secondary" onClick={() => {
        setMessage('');
        // iOS can pause a hidden preview; resume it with the frames.
        if (stream.current) { setStage({ kind: 'live' }); void video.current?.play().catch(() => {}); }
        else { setStage({ kind: 'starting' }); setAttempt(n => n + 1); }
      }}>{t('Retake')}</Button>
      <Button type="button" onClick={acceptPhoto}>{t('Use photo')}</Button>
    </>
  ) : (
    <>
      {cameras.length > 1 && !failed && <Button type="button" variant="secondary" onClick={switchCamera}>{t('Switch camera')}</Button>}
      {failed && failed !== 'insecure' && failed !== 'unsupported' && <Button type="button" variant="secondary" onClick={() => { setMessage(''); setStage({ kind: 'starting' }); setAttempt(n => n + 1); }}>{t('Try again')}</Button>}
      {(failed || mode === 'scan') && isTouch() && <Button type="button" variant="secondary" disabled={working} onClick={() => captureInput.current?.click()}>{t('Use camera app')}</Button>}
      <Button type="button" variant="secondary" disabled={working} onClick={() => fileInput.current?.click()}>{mode === 'scan' ? t('Choose QR image') : t('Choose image')}</Button>
      {mode === 'photo' && !failed && <Button type="button" disabled={!live || working} loading={working} onClick={() => void shutter()}>{t('Take photo')}</Button>}
      <Button type="button" variant="ghost" onClick={onClose}>{t('Cancel')}</Button>
    </>
  );
  const frame: React.CSSProperties = {
    width: '100%', aspectRatio: '4 / 3', maxHeight: '60dvh', background: '#000', borderRadius: tokens.radii.lg,
    overflow: 'hidden', position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center',
  };
  return createPortal(
    <Modal isOpen onClose={onClose} title={title} maxWidth={640} footer={footer} className="awb-camera-capture">
      {pickers}
      {hint && <p style={{ margin: '0 0 8px', color: tokens.colors.textSecondary, fontSize: 13 }}>{hint}</p>}
      {failed ? (
        <p role="alert" style={{ margin: 0, color: tokens.colors.textPrimary }}>{cameraProblemText(failed)}</p>
      ) : (
        <div style={frame}>
          <video ref={video} autoPlay playsInline muted aria-label={t('Camera preview')}
            style={{ width: '100%', height: '100%', objectFit: 'contain', display: showVideo ? 'block' : 'none', transform: mirrored ? 'scaleX(-1)' : undefined }} />
          {reviewing && <img src={reviewing.url} alt={t('Photo to attach')} style={{ width: '100%', height: '100%', objectFit: 'contain' }} />}
          {mode === 'scan' && showVideo && <div aria-hidden style={{ position: 'absolute', width: '60%', aspectRatio: '1', border: '2px solid rgba(255,255,255,0.85)', borderRadius: 12, boxShadow: '0 0 0 9999px rgba(0,0,0,0.25)' }} />}
          {stage.kind === 'starting' && <span style={{ position: 'absolute', color: '#fff', fontSize: 13 }}>{t('Opening the camera…')}</span>}
        </div>
      )}
      <p role="status" aria-live="polite" style={{ margin: message ? '8px 0 0' : 0, color: tokens.colors.warning, fontSize: 13 }}>{message}</p>
    </Modal>,
    document.body,
  );
}
