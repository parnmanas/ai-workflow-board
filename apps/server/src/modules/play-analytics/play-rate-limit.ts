/**
 * Fixed one-minute windows kept in memory only (docs/play-analytics.md "수집 경로"). The ingest route is public,
 * so every counter here is keyed by something the caller cannot make unbounded cheaply: a salted hash of the
 * client address, an ingest key id, or an install id that already passed the key check.
 *
 * One limiter serves one kind of key. A flood of distinct addresses can then only push out other addresses'
 * windows — never the per-key or per-install ones, which live in limiters of their own.
 */
export class PlayRateLimiter {
  /** Insertion order is window-start order: a window that restarts is re-inserted at the end. */
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(private readonly windowMs = 60_000, private readonly maxEntries = 50_000) {}

  /** Counts one request. Returns 0 when allowed, otherwise the seconds until the window reopens. */
  hit(bucket: string, limit: number, now: number): number {
    const current = this.windows.get(bucket);
    if (!current || now - current.start >= this.windowMs) {
      if (current) this.windows.delete(bucket);
      else if (this.windows.size >= this.maxEntries) this.evict(now);
      this.windows.set(bucket, { start: now, count: 1 });
      return 0;
    }
    current.count += 1;
    if (current.count <= limit) return 0;
    return Math.max(1, Math.ceil((current.start + this.windowMs - now) / 1000));
  }

  /**
   * Makes room, oldest window first: every closed window goes, and if the map is still full, the oldest open
   * ones go too (a hundredth of the map at a time). Only those callers get a fresh window; nobody else's
   * count is touched.
   */
  private evict(now: number): void {
    const target = Math.floor(this.maxEntries * 0.99);
    for (const [bucket, window] of this.windows) {
      if (now - window.start < this.windowMs && this.windows.size <= target) break;
      this.windows.delete(bucket);
    }
  }

  get size(): number { return this.windows.size; }
}
