/**
 * 스와이프로 넘기기 · 닫기는 그 터치가 완전히 끝난 뒤에 한다. pointerup 안에서 바로 바꾸면
 * 손가락이 닿은 요소가 touchend 전에 DOM 에서 빠지고, Chromium(안드로이드 WebView 포함)은
 * 그 뒤 첫 탭의 click 을 만들지 않는다 — 넘기거나 닫은 다음 누른 버튼이 한 번 먹통이 된다.
 * touchend 는 pointerup 과 다른 태스크로 올 때가 있어 setTimeout(0) 으로는 모자라다(실측 2/8 유실).
 */
export function afterTouchEnds(fn: () => void) {
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    window.removeEventListener('touchend', onEnd, true);
    window.removeEventListener('touchcancel', onEnd, true);
    clearTimeout(fallback);
    setTimeout(fn, 0);
  };
  const onEnd = (e: TouchEvent) => {
    if (e.touches.length === 0) finish();
  };
  window.addEventListener('touchend', onEnd, true);
  window.addEventListener('touchcancel', onEnd, true);
  // touchend 가 이미 지나갔거나 오지 않는 환경에서 영원히 기다리지 않게.
  const fallback = setTimeout(finish, 300);
}
