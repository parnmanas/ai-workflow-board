import React, { useEffect, useState } from 'react';

/**
 * 화면 가까이 오면 true — 썸네일은 보이는 것만 받는다(목록에 영상이 열세 편이어도 한꺼번에 받지 않게).
 * IntersectionObserver 가 없으면(테스트·옛 브라우저) 처음부터 true.
 */
export function useNearViewport(ref: React.RefObject<Element | null>): boolean {
  const [near, setNear] = useState(() => typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    const target = ref.current;
    if (near || !target) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setNear(true);
        observer.disconnect();
      }
    }, { rootMargin: '400px 0px' });
    observer.observe(target);
    return () => observer.disconnect();
  }, [near, ref]);
  return near;
}
