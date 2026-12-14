import { afterTouchEnds } from '../utils/afterTouchEnds';
import { t as translate } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React, { createContext, useContext, useState, useCallback, useRef, useEffect } from 'react';
import { tokens } from '../tokens';
import {
  getNotificationPrefs,
  setNotificationPref,
  subscribeNotificationPrefs,
} from './notificationPrefs';

interface Toast {
  id: number;
  durationMs: number;
  message: string;
  type: 'success' | 'error' | 'info';
  /** Optional click target — set for notification toasts so the toast is a
   *  navigable link to whatever it is announcing, not a dead banner. */
  onClick?: () => void;
}

export interface ToastOptions {
  /** Click handler; makes the toast interactive (pointer cursor + role=button). */
  onClick?: () => void;
  /** Auto-dismiss delay in ms. Default 4000. */
  durationMs?: number;
}

interface ToastContextType {
  showToast: (
    message: string,
    type?: 'success' | 'error' | 'info',
    options?: ToastOptions,
  ) => void;
  muted: boolean;
  toggleMute: () => void;
  playNotifySound: () => void;
}

const ToastContext = createContext<ToastContextType>({
  showToast: () => {},
  muted: false,
  toggleMute: () => {},
  playNotifySound: () => {},
});
export const useToast = () => { useLocale(); return (useContext(ToastContext)); };

export function ToastProvider({ children }: { children: React.ReactNode }) {
  useLocale();
  const [toasts, setToasts] = useState<Toast[]>([]);
  const nextIdRef = useRef(0);

  // Mute state is a projection of the shared notification prefs record — the
  // same value the "Audio cue" toggle in NotificationSettingsPanel writes.
  // Keeping a private copy of `chat_notify_muted` here is what let the two
  // controls drift apart (see notificationPrefs.ts header).
  const [muted, setMuted] = useState<boolean>(() => !getNotificationPrefs().audio);
  useEffect(() => subscribeNotificationPrefs((p) => setMuted(!p.audio)), []);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioUnlockedRef = useRef(false);

  // Initialize audio element once
  useEffect(() => {
    audioRef.current = new Audio('/sounds/notify.mp3');
    audioRef.current.volume = 0.6;
  }, []);

  // Autoplay unlock via first user gesture (required by iOS/Chrome autoplay policy)
  useEffect(() => {
    const unlock = () => {
      if (audioUnlockedRef.current) return;
      audioUnlockedRef.current = true;
      if (audioRef.current) {
        audioRef.current.play().then(() => audioRef.current?.pause()).catch(() => {});
        audioRef.current.currentTime = 0;
      }
    };
    document.addEventListener('click', unlock, { once: true });
    document.addEventListener('keydown', unlock, { once: true });
    return () => {
      document.removeEventListener('click', unlock);
      document.removeEventListener('keydown', unlock);
    };
  }, []);

  const toggleMute = useCallback(() => {
    // Write through the shared record so the settings panel's Audio toggle
    // reflects the change immediately (and vice versa).
    setNotificationPref('audio', !getNotificationPrefs().audio);
  }, []);

  const playNotifySound = useCallback(() => {
    if (!muted && audioRef.current) {
      audioRef.current.currentTime = 0;
      audioRef.current.play().catch(() => {});
    }
  }, [muted]);

  const showToast = useCallback((
    message: string,
    type: 'success' | 'error' | 'info' = 'info',
    options?: ToastOptions,
  ) => {
    const id = ++nextIdRef.current;
    setToasts(prev => [...prev, { id, message, type, onClick: options?.onClick, durationMs: options?.durationMs ?? 4000 }]);
  }, []);
  const dismiss = useCallback((id: number) => setToasts(prev => prev.filter(t => t.id !== id)), []);

  return (
    <ToastContext.Provider value={{ showToast, muted, toggleMute, playNotifySound }}>
      {children}
      <div className="awb-toasts" style={{
        position: 'fixed', bottom: 20, right: 20, zIndex: 9999,
        display: 'flex', flexDirection: 'column', gap: 8,
        pointerEvents: 'none',
      }}>
        {toasts.map(toast => <ToastItem key={toast.id} toast={toast} dismiss={dismiss} />)}
      </div>
    </ToastContext.Provider>
  );
}


function ToastItem({ toast, dismiss }: { toast: Toast; dismiss: (id: number) => void }) {
  const color = { success: tokens.colors.successLight, error: tokens.colors.danger, info: tokens.colors.info }[toast.type];
  const pointer = useRef<{ id: number; x: number; y: number } | null>(null);
  const dragged = useRef(false);
  const activated = useRef(false);
  const [offset, setOffset] = useState<number | null>(null);
  const held = offset !== null;

  useEffect(() => {
    if (held) return;
    const timer = setTimeout(() => dismiss(toast.id), toast.durationMs);
    return () => clearTimeout(timer);
  }, [dismiss, toast, held]);

  function activate() {
    // 터치 완료와 브라우저의 합성 click이 모두 와도 한 번만 이동한다.
    if (activated.current) return;
    activated.current = true;
    toast.onClick?.();
    dismiss(toast.id);
  }

  function track(event: React.PointerEvent<HTMLDivElement>, finish = false) {
    const start = pointer.current;
    if (!start || start.id !== event.pointerId) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    // Suppress the synthetic click even when a short drag springs back.
    if (Math.hypot(dx, dy) > 8) dragged.current = true;
    const horizontal = dragged.current && Math.abs(dx) > Math.abs(dy);
    if (!finish) {
      setOffset(horizontal ? dx : 0);
      return;
    }
    pointer.current = null;
    setOffset(null);
    const threshold = Math.min(64, Math.max(36, event.currentTarget.offsetWidth / 4));
    if (horizontal && Math.abs(dx) >= threshold) {
      // touchend 전에 대상을 지우면 Chromium이 다음 탭의 click을 누락할 수 있다.
      const remove = () => dismiss(toast.id);
      if (event.pointerType === 'touch') afterTouchEnds(remove);
      else remove();
    } else if (event.pointerType === 'touch' && !dragged.current && toast.onClick) {
      // Chromium은 스와이프 직후 첫 탭의 click을 생략하기도 한다.
      // 정상 탭은 포인터 이동·취소 여부로 판별하고 터치가 끝난 뒤 직접 연다.
      afterTouchEnds(activate);
    }
  }

  function cancel(event: React.PointerEvent<HTMLDivElement>) {
    if (pointer.current?.id !== event.pointerId) return;
    pointer.current = null;
    dragged.current = true;
    setOffset(null);
  }

  return (
    <div
      role={toast.onClick ? 'button' : undefined}
      tabIndex={toast.onClick ? 0 : undefined}
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0 || pointer.current) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        pointer.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
        dragged.current = false;
        setOffset(0);
      }}
      onPointerMove={event => track(event)}
      onPointerUp={event => track(event, true)}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
      onClick={toast.onClick ? event => {
        if (!dragged.current || event.detail === 0) activate();
      } : undefined}
      onKeyDown={toast.onClick ? event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          activate();
        }
      } : undefined}
      style={{
        padding: '10px 16px', borderRadius: tokens.radii.lg,
        background: tokens.colors.surfaceCard, border: '1px solid ' + color,
        color, fontSize: '13px', fontWeight: 500,
        boxShadow: tokens.shadows.dropdown,
        maxWidth: 360, pointerEvents: 'auto',
        cursor: toast.onClick ? 'pointer' : 'default', textAlign: 'left',
        touchAction: 'pan-y pinch-zoom', userSelect: 'none',
        transform: offset ? 'translateX(' + offset + 'px)' : undefined,
        opacity: Math.max(0.25, 1 - Math.abs(offset ?? 0) / 180),
        transition: held ? 'none' : 'transform 140ms ease-out, opacity 140ms ease-out',
      }}
    >
      {toast.type === 'error' && '\u26A0 '}
      {toast.type === 'success' && '\u2713 '}
      {toast.message}
    </div>
  );
}

/**
 * Lives in the application header so it never covers a composer action.
 * A speaker, not a bell: it is the one-tap form of the "Audio cue" toggle, and
 * the bell next to it opens the notification settings — two bells side by side
 * read as one control shown twice.
 */
export function NotificationMuteButton() {
  useLocale();
  const { muted, toggleMute } = useToast();
  return (
    <button
      type="button"
      className="awb-notification-mute"
      onClick={toggleMute}
      aria-label={muted ? translate('Unmute notification sound') : translate('Mute notification sound')}
      aria-pressed={muted}
      title={muted ? translate('Unmute notification sound') : translate('Mute notification sound')}
      style={{
        width: 32, height: 32, flexShrink: 0, borderRadius: tokens.radii.md,
        background: tokens.colors.surfaceCard, border: `1px solid ${tokens.colors.border}`,
        color: tokens.colors.textSecondary, cursor: 'pointer', fontSize: 14,
      }}
    >
      {muted ? '🔇' : '🔊'}
    </button>
  );
}
