import { useLayoutEffect, useState, type RefObject } from 'react';

/** Width of an element in whole steps, so that a scroll bar does not draw everything again. */
export function useWidth(ref: RefObject<HTMLElement | null>, step = 1): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const box = ref.current;
    if (!box) return;
    const read = () => setWidth(Math.floor(box.clientWidth / step) * step);
    read();
    if (typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(read);
    watch.observe(box);
    return () => watch.disconnect();
  }, [ref, step]);
  return width;
}
