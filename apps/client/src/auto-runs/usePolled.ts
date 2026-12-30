import { useCallback, useEffect, useRef, useState } from 'react';

/** 가만히 있을 때와 무엇인가 바뀌는 중일 때 다시 읽는 간격(ms). */
const IDLE_MS = 30_000;
const BUSY_MS = 4_000;

/**
 * 화면을 보는 동안 되풀이해 읽는다 — 자동 실행의 상태는 사람이 아무것도 누르지 않아도 바뀐다. 다른 창을 보는 동안은 쉬고, 돌아오면
 * 바로 읽는다. 읽던 답이 늦게 와서 그 사이 저장한 것을 되돌리지 않도록, `put` 이나 새 `reload` 뒤에 온 옛 답은 버린다.
 */
export function usePolled<T>(load: () => Promise<T>, busy: (value: T) => boolean) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const turn = useRef(0);
  /** 지금 읽고 있는 차례. 0 = 읽고 있지 않다. */
  const reading = useRef(0);
  const readAt = useRef(0);

  const reload = useCallback(async () => {
    const mine = ++turn.current;
    reading.current = mine;
    let settle = () => undefined as void;
    try {
      const next = await load();
      settle = () => { setData(next); setError(null); };
    } catch (err) {
      settle = () => setError(err);
    }
    if (reading.current === mine) { reading.current = 0; readAt.current = Date.now(); }
    if (turn.current === mine) settle();
  }, [load]);
  const put = useCallback((next: T) => { turn.current += 1; setData(next); setError(null); }, []);

  useEffect(() => {
    setData(null);
    void reload();
    return () => { turn.current += 1; };
  }, [reload]);

  const interval = data && busy(data) ? BUSY_MS : IDLE_MS;
  useEffect(() => {
    const poll = () => {
      if (document.visibilityState === 'visible' && !reading.current && Date.now() - readAt.current >= interval) void reload();
    };
    const timer = setInterval(poll, 1_000);
    document.addEventListener('visibilitychange', poll);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', poll); };
  }, [interval, reload]);

  return { data, error, reload, put };
}
