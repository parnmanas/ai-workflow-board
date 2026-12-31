import { t as translate } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import React, { useCallback, useEffect, useState } from 'react';
import { tokens } from '../../tokens';
import ZoomStage from './ZoomStage';
import ModelStage from '../model3d/ModelStage';
import { modelFormatOf } from '../model3d/modelFormat';
import { useCloseOnBack } from './useCloseOnBack';
import { canCopyImage, copyImage, mediaActionError } from './mediaActions';
import { isAndroidApp } from '../../native/androidBridge';

/**
 * 이미지/영상/3D 모델 공용 라이트박스.
 *
 * 클릭이 곧 다운로드였던 화면들(Chat·세션·티켓·증거)을 "팝업으로 보고 prev/next 로
 * 넘기는" UX 로 통일하기 위한 단일 구현이다. 각 화면은 갤러리 목록(items)과 현재
 * 위치(index)만 넘기면 된다 — 키보드(Esc/←→), 배경 클릭 닫기, 깨진 파일 표시,
 * 영상 인라인 재생, 다운로드(팝업 안의 부차 버튼)는 여기서 한 번만 다룬다.
 *
 * 확대 · 이동(핀치, 드래그, 더블탭, 휠)과 스와이프 넘기기/닫기는 `ZoomStage` 가, 뒤로 가기로
 * 닫기(안드로이드 앱의 뒤로 버튼)는 `useCloseOnBack` 이 맡는다. 3D 모델은 `ModelStage` 가 그린다 —
 * 끌면 돌아가므로 스와이프로 넘기기와 바탕 눌러 닫기가 없다.
 */

export interface MediaLightboxItem {
  src: string;
  /** 3D 모델의 형식은 `filename` 의 확장자로 안다. */
  kind: 'image' | 'video' | 'model';
  /** 파일명·캡션 — 하단 바에 보인다. */
  caption?: string;
  filename?: string;
}

interface MediaLightboxProps {
  items: MediaLightboxItem[];
  index: number;
  loadFailure?: { message: string; retry: () => void };
  onIndexChange: (next: number) => void;
  onClose: () => void;
}

export default function MediaLightbox({ items, index, loadFailure, onIndexChange, onClose }: MediaLightboxProps) {
  useLocale();
  /** 글이면 못 여는 까닭이다. */
  const [broken, setBroken] = useState<boolean | string>(false);
  const [copy, setCopy] = useState<{ state: 'idle' | 'copying' | 'copied' } | { state: 'failed'; message: string }>({ state: 'idle' });
  const total = items.length;
  const safeIndex = Math.min(Math.max(index, 0), Math.max(total - 1, 0));
  const current = items[safeIndex];

  useEffect(() => {
    setBroken(false);
    setCopy({ state: 'idle' });
  }, [safeIndex, current?.src]);

  // 양 끝에서 멈춘다 — 마지막 다음에 첫 장이 나오면 순서가 뒤섞인 것으로 보인다.
  const hasPrev = safeIndex > 0;
  const hasNext = safeIndex < total - 1;
  const goPrev = useCallback(() => { if (hasPrev) onIndexChange(safeIndex - 1); }, [hasPrev, safeIndex, onIndexChange]);
  const goNext = useCallback(() => { if (hasNext) onIndexChange(safeIndex + 1); }, [hasNext, safeIndex, onIndexChange]);

  useCloseOnBack(onClose);

  // Esc 는 라이트박스 몫이다 — capture 단계에서 받아 멈춘다. 티켓 패널처럼 document 에서 Esc 로
  // 닫히는 화면 위에 떠 있을 때, 사진만 닫으려던 Esc 가 그 화면까지 닫지 않게.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      } else if ((e.target as Element | null)?.closest?.('input')) return; // 3D 모델의 막대는 화살표로 움직인다.
      else if (e.key === 'ArrowLeft') goPrev();
      else if (e.key === 'ArrowRight') goNext();
    }
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [onClose, goPrev, goNext]);

  if (total === 0 || !current) return null;
  const isVideo = current.kind === 'video';
  const model = current.kind === 'model' ? modelFormatOf(current.filename ?? '') : null;
  const label = current.caption || current.filename || (isVideo ? translate('Video') : model ? translate('3D model') : translate('Image'));
  const loading = !current.src && !loadFailure;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={label}
      data-testid="media-lightbox"
      // 두 번 눌러 연 그림이 둘째 클릭에 도로 닫히지 않게.
      onClick={(e) => { if (e.detail < 2) onClose(); }}
      style={{
        position: 'fixed',
        inset: 0,
        // 3D 모델은 화면을 통째로 쓴다. 조작 단추 뒤로 글이 비치지 않게 막는다.
        background: model ? '#0b0d12' : tokens.overlays.scrimStrong,
        zIndex: 2000,
        display: 'flex',
        flexDirection: 'column',
        // 오버레이 위의 손가락이 뒤 화면을 스크롤하지 않게.
        touchAction: 'none',
        overscrollBehavior: 'contain',
      }}
    >
      <div style={{ position: 'relative', flex: 1, minHeight: 0 }}>
        {loading ? (
          <div style={centered}>
            <div style={{ color: '#bbb', fontSize: 13 }}>{translate('불러오는 중…')}</div>
          </div>
        ) : broken || loadFailure ? (
          <div style={centered}>
            <div
              data-testid="media-lightbox-broken"
              onClick={(e) => e.stopPropagation()}
              style={{
                maxWidth: 520,
                padding: 20,
                borderRadius: 8,
                background: tokens.colors.surfaceCard,
                color: tokens.colors.textSecondary,
                fontSize: 12.5,
                lineHeight: 1.7,
                textAlign: 'center',
              }}
            >
              <div style={{ color: tokens.colors.warningLight, fontWeight: 700, marginBottom: 6 }}>
                {translate('⚠ 이 파일은 열 수 없습니다')}</div>
              {loadFailure ? (
                <>
                  {loadFailure.message}
                  <div><button type="button" onClick={loadFailure.retry}>{translate('다시 시도')}</button></div>
                </>
              ) : typeof broken === 'string' ? broken : crossOrigin(current.src)
                // 원격 주소는 우리가 가진 바이트가 아니다 — 없어졌거나(404) 브라우저가 못 푸는 형식이다.
                ? (isVideo ? translate('브라우저가 이 영상을 재생하지 못했습니다') : translate('브라우저가 이 이미지를 그리지 못했습니다'))
                : translate('바이트는 저장돼 있지만 이미지/영상으로 해석되지 않습니다.')}</div>
          </div>
        ) : model ? (
          <ModelStage key={current.src} src={current.src} format={model} label={label} onError={setBroken} />
        ) : (
          <ZoomStage
            key={current.src}
            kind={isVideo ? 'video' : 'image'}
            src={current.src}
            alt={label}
            onError={() => setBroken(true)}
            onPrev={hasPrev ? goPrev : undefined}
            onNext={hasNext ? goNext : undefined}
            onDismiss={onClose}
          />
        )}
        {/* 끝에서도 버튼은 남는다 — 사라지면 이어 누른 손가락이 바탕에 닿아 뷰어가 닫힌다. */}
        {total > 1 && (
          <button
            type="button"
            aria-label={translate('Previous')}
            aria-disabled={!hasPrev}
            data-testid="media-lightbox-prev"
            onClick={(e) => {
              e.stopPropagation();
              goPrev();
            }}
            style={{ ...navButton, left: 8, ...(hasPrev ? null : navEnd) }}
          >
            ‹
          </button>
        )}
        {total > 1 && (
          <button
            type="button"
            aria-label={translate('Next')}
            aria-disabled={!hasNext}
            data-testid="media-lightbox-next"
            onClick={(e) => {
              e.stopPropagation();
              goNext();
            }}
            style={{ ...navButton, right: 8, ...(hasNext ? null : navEnd) }}
          >
            ›
          </button>
        )}
      </div>
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          display: 'flex',
          gap: 12,
          alignItems: 'center',
          color: '#ddd',
          fontSize: 12,
          flexWrap: 'wrap',
          justifyContent: 'center',
          maxWidth: '88vw',
          margin: '0 auto',
          padding: '6px 0 calc(10px + env(safe-area-inset-bottom, 0px))',
          lineHeight: 1.6,
          textAlign: 'center',
        }}
      >
        {total > 1 && (
          <span data-testid="media-lightbox-counter" style={{ color: '#aaa', fontVariantNumeric: 'tabular-nums' }}>
            {safeIndex + 1} / {total}
          </span>
        )}
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '50vw' }} title={label}>
          {label}
        </span>
        {current.src && current.kind === 'image' && !broken && canCopyImage(current.src) && (
          <button
            type="button"
            aria-label={translate('Copy image')}
            title={copy.state === 'failed' ? copy.message : translate('Copy image')}
            disabled={copy.state === 'copying'}
            onClick={() => {
              setCopy({ state: 'copying' });
              const src = current.src;
              copyImage(src).then(
                () => setCopy({ state: 'copied' }),
                (err) => setCopy({ state: 'failed', message: mediaActionError(err, 'copy') }),
              );
            }}
            style={{ border: '1px solid #666', background: 'transparent', color: copy.state === 'failed' ? tokens.colors.warningLight : '#bbb', borderRadius: 5, padding: '3px 10px', fontSize: 11, cursor: 'pointer', fontFamily: 'inherit' }}
          >
            {copy.state === 'copied' ? translate('Copied!')
              : copy.state === 'copying' ? translate('Copying…')
                : copy.state === 'failed' ? copy.message
                  : translate('Copy')}
          </button>
        )}
        {current.src && (crossOrigin(current.src) && !isAndroidApp() ? (
          // 다른 출처(세션 답의 원격 영상 링크)는 `download` 를 브라우저가 무시하고 이 탭을 그 주소로 넘겨 버린다.
          // 앱 안에서는 아래 내려받기 링크가 앱의 DownloadManager 로 간다(`interceptDownloadsInAndroidApp`).
          <a
            href={current.src}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            style={{ color: '#bbb', fontSize: 11, border: '1px solid #666', borderRadius: 5, padding: '3px 10px', textDecoration: 'none' }}
          >
            {translate('새 탭에서 열기')}</a>
        ) : (
          <a
            href={current.src}
            download={current.filename || current.kind}
            onClick={(e) => e.stopPropagation()}
            style={{ color: '#bbb', fontSize: 11, border: '1px solid #666', borderRadius: 5, padding: '3px 10px', textDecoration: 'none' }}
          >
            {translate('Download')}</a>
        ))}
        <button
          type="button"
          onClick={onClose}
          style={{
            border: '1px solid #666',
            background: 'transparent',
            color: '#eee',
            borderRadius: 5,
            padding: '3px 10px',
            fontSize: 11,
            cursor: 'pointer',
            fontFamily: 'inherit',
          }}
        >
          {translate('Close (Esc)')}</button>
      </div>
    </div>
  );
}

/** 이 화면과 다른 출처의 http(s) 주소인가 — blob:·data:·같은 출처 첨부는 아니다. */
function crossOrigin(src: string): boolean {
  if (!/^https?:\/\//i.test(src)) return false;
  try {
    return new URL(src).origin !== window.location.origin;
  } catch {
    return false;
  }
}

const centered: React.CSSProperties = {
  position: 'absolute',
  inset: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: 16,
};

const navButton: React.CSSProperties = {
  position: 'absolute',
  top: '50%',
  transform: 'translateY(-50%)',
  zIndex: 2,
  width: 40,
  height: 56,
  borderRadius: 8,
  border: '1px solid rgba(255,255,255,0.25)',
  background: 'rgba(0,0,0,0.55)',
  color: '#fff',
  fontSize: 22,
  cursor: 'pointer',
  lineHeight: 1,
};

const navEnd: React.CSSProperties = { opacity: 0.35, cursor: 'default' };
