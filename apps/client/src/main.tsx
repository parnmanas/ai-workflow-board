import React from 'react';
import './components/business/business.css';
import './inventory/inventory.css';
import './wellness/wellness.css';
import './play/play.css';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './App';
import './components/sessions/SessionCleanup.css';
import './responsive.css';
import './components/admin/inspection.css';
import './components/sessions/sessionWorkspaceFiles.css';
import 'katex/dist/katex.min.css';
import './components/common/markdown.css';
import './components/common/tags.css';
import './components/model3d/model3d.css';
import './design/ui.css';
import './auto-runs/autoRuns.css';
import { tokens, alpha } from './tokens';
import { initializeTheme } from './design/theme';
import { shouldReloadForChunkError } from './utils/chunkReload';
import { initializeLocale } from './i18n/core';
import { LocaleProvider } from './i18n/react';

// 배포 후 stale 탭에서 라우트 청크(해시가 바뀌어 사라진 파일)를 lazy-import 하면
// Vite 런타임이 `vite:preloadError` 를 던진다(ticket 2cae7314). 이번 세션에서
// 아직 시도하지 않았다면 1회 자동 새로고침으로 조용히 복구하고, 새로고침 후에도
// 또 실패하면(무한 루프 방지 가드) 그대로 두어 ChunkLoadErrorBoundary 가 안내
// 배너를 띄우게 한다.
window.addEventListener('vite:preloadError', () => {
  if (shouldReloadForChunkError(window.sessionStorage)) {
    window.location.reload();
  }
});

// Light/dark theme and the --awb-* colour variables (design/palette.ts) before the first paint.
initializeTheme();

// Inject global keyframes + AppLayout responsive sidebar CSS
const style = document.createElement('style');
style.textContent = `
  /* 문서 배경/기본 텍스트의 권위 원천은 토큰이다(F2-2). 값은 design/palette.ts 가 만든
     --awb-* 변수이고 index.html 의 인라인 body 규칙은 번들 로드 전 flash 방지용 fallback 이다. */
  body { background: ${tokens.colors.surface}; color: ${tokens.colors.textStrong}; }

  /* 키보드 포커스 가시성 통일(F2-5). 인라인 스타일 위주라 전역 :focus-visible 규칙으로
     모든 인터랙티브 요소에 일관된 링을 준다. 마우스 클릭(:focus but not -visible)에는
     링을 띄우지 않아 시각 노이즈를 막고, 키보드 탐색 시에만 노출된다. */
  :focus-visible {
    outline: 2px solid ${tokens.colors.focusRing};
    outline-offset: 2px;
  }
  /* :focus-visible 를 지원하는 환경에선 레거시 :focus 아웃라인을 끈다(이중 링 방지). */
  :focus:not(:focus-visible) { outline: none; }

  @keyframes dotPulse { 0%,100%{opacity:1} 50%{opacity:0.3} }

  /* Ticket pending-user-action badge pulse (ticket a57517be).
     Subtle background flash so the badge catches the eye without becoming
     distracting on a board with multiple parked tickets. */
  @keyframes awb-pending-pulse {
    0%, 100% { box-shadow: 0 0 0 0 ${alpha(tokens.colors.warning, 0x80)}; transform: scale(1); }
    50%      { box-shadow: 0 0 0 4px ${alpha(tokens.colors.warning, 0x00)}; transform: scale(1.04); }
  }
  .awb-pending-pulse { animation: awb-pending-pulse 1.8s ease-in-out infinite; }

  /* 진행 표시의 두 애니메이션 — 뜻이 다르므로 섞어 쓰지 말 것 (src/activity.ts).
       숨쉬기(breathing)  = "스스로 돌고 있다"     → ActivityView.live
       링(ring, 위 pulse) = "사람이 답해야 진행된다" → tone 'attention'
     숨쉬기를 attention 에 주면 "곧 알아서 될 것"으로 읽혀 정확히 반대 뜻이 된다.
     이 두 클래스가 session/chat/board/mission 네 표면의 유일한 진행 애니메이션이다. */
  @keyframes awb-activity-breathe { 0%, 100% { opacity: 1 } 50% { opacity: 0.25 } }
  .awb-activity-live { animation: awb-activity-breathe 1.4s ease-in-out infinite; }
  .awb-activity-attention { animation: awb-pending-pulse 1.8s ease-in-out infinite; }

  /* AppLayout responsive sidebar (D-12 / UI-SPEC) */
  .awb-shell {
    display: flex;
    flex-direction: column;
    height: 100vh;
    height: min(100dvh, var(--awb-viewport-height, 100dvh));
    overflow: hidden;
    background: ${tokens.colors.surface};
  }
  .awb-main {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .awb-content {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    min-width: 0;
  }
  /* Off-canvas(드로어) 사이드바 — 모바일 전용.
     AppLayout 이 drawerMode 일 때 .awb-sidebar--overlay 를 부여하므로 미디어쿼리에
     의존하지 않고 데스크톱에서도 동일한 햄버거 드로어를 재사용한다. */
  .awb-sidebar--overlay {
    position: fixed;
    top: 0;
    left: 0;
    bottom: 0;
    width: 260px;
    z-index: 1100;
    transform: translateX(-100%);
    transition: transform 200ms ease-out;
    box-shadow: none;
  }
  .awb-sidebar--overlay.awb-sidebar--open {
    transform: translateX(0);
    box-shadow: var(--awb-shadow-dropdown);
  }
  /* backdrop / topbar 는 drawerMode 에서만 JSX 로 렌더되므로 기본 display 를 노출로 둔다. */
  .awb-sidebar-backdrop {
    position: fixed;
    inset: 0;
    background: ${tokens.overlays.backdropSoft};
    z-index: 1099;
  }
  .awb-topbar {
    display: flex;
    align-items: center;
    padding: 0 16px;
    height: 48px;
    background: ${tokens.colors.surfaceCard};
    border-bottom: 1px solid ${tokens.colors.border};
    gap: 12px;
    flex-shrink: 0;
  }
`;
document.head.appendChild(style);

// PWA 서비스워커 — 운영 빌드에서만 등록한다. dev(Vite)에서는 등록하지 않는다:
// HMR 자산을 SW가 캐시하면 개발 중 stale 화면만 양산한다. HTTPS 또는
// localhost에서만 동작하고(마이크·알림과 같은 secure-context 조건),
// 실패는 조용히 무시한다(오프라인 셸은 점진적 향상이지 필수 경로가 아니다).
// tsconfig에 vite/client 타입이 없어 최소 선언만 둔다(tsconfig 무수정).
declare global {
  interface ImportMeta {
    readonly env: { readonly PROD: boolean };
  }
}
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => undefined);
  });
}

void initializeLocale().then(() => ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <LocaleProvider>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </LocaleProvider>
  </React.StrictMode>
));
