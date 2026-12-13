import { useCallback, useEffect, useRef, useState } from 'react';
import { useBoardStreamEvent } from '../contexts/BoardStreamContext';
import { isRetryableListError, listRetryDelayMs } from '../utils/retainedList';
import { reportsApi } from './api';
import { REPORT_TOPICS_CHANGED_EVENT } from './logic';
import type { ReportTopic } from './types';

/**
 * The signed-in user's report topics — their own and those shared with them — for the Assistant's
 * Reports menu (docs/reports.md). Re-read when a report screen changes a topic (window event) and when
 * the server says a topic this user can read changed (`report_update`, sent per reader). A failed read
 * keeps the last list and asks again shortly, like the Teams/Missions menu.
 */
export interface ReportTopicsState {
  topics: ReportTopic[];
  loading: boolean;
  /** A read has finished (successfully or not) since the hook was enabled. */
  loaded: boolean;
  /** Why the last read failed; cleared by the next successful read. */
  error: string | null;
  reload: () => void;
}

export function useReportTopics(accountId: string | null, enabled: boolean): ReportTopicsState {
  const [topics, setTopics] = useState<ReportTopic[]>([]);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const retry = useRef<{ timer: ReturnType<typeof setTimeout> | null; attempts: number }>({ timer: null, attempts: 0 });

  const load = useCallback(async () => {
    if (!enabled) return;
    const mine = ++generation.current;
    if (retry.current.timer) clearTimeout(retry.current.timer);
    retry.current.timer = null;
    setLoading(true);
    try {
      const list = await reportsApi.listTopics(accountId);
      if (generation.current !== mine) return;
      setTopics(Array.isArray(list) ? list : []);
      setError(null);
      retry.current.attempts = 0;
    } catch (err) {
      if (generation.current !== mine) return;
      setError((err as Error)?.message || 'error');
      const delay = isRetryableListError(err) ? listRetryDelayMs(retry.current.attempts) : null;
      if (delay !== null) {
        retry.current.attempts += 1;
        retry.current.timer = setTimeout(() => { retry.current.timer = null; void load(); }, delay);
      }
    } finally {
      if (generation.current === mine) { setLoading(false); setLoaded(true); }
    }
  }, [accountId, enabled]);

  useEffect(() => {
    void load();
    return () => {
      generation.current += 1;
      if (retry.current.timer) clearTimeout(retry.current.timer);
      retry.current.timer = null;
    };
  }, [load]);

  useEffect(() => {
    if (!enabled) return undefined;
    const onChanged = () => { void load(); };
    window.addEventListener(REPORT_TOPICS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(REPORT_TOPICS_CHANGED_EVENT, onChanged);
  }, [enabled, load]);

  // Several events can arrive together (a run starts for every reader at once): one re-read.
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  useBoardStreamEvent('report_update', () => {
    if (!enabled || pending.current) return;
    pending.current = setTimeout(() => { pending.current = null; void load(); }, 400);
  });
  useEffect(() => () => { if (pending.current) clearTimeout(pending.current); }, []);

  return { topics, loading, loaded, error, reload: load };
}
