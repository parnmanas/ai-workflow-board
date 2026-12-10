/**
 * 목록을 불러오다 실패해도 **빈 목록으로 기억하지 않는다**. 서버가 재시작하는 몇 초 동안 받은 실패를 "항목 없음"
 * 으로 저장하면, 서버가 돌아와도 다시 묻지 않으니 사이드바의 목록이 통째로 사라진 채 남는다(운영 보고 2026-12-11:
 * 배포 재시작 직후 OPERATORS 가 사라짐). 실패하면 마지막으로 받은 목록을 그대로 두고, 아래 간격으로 다시 묻는다.
 */

/** 실패 뒤 다시 묻는 간격. 다 쓰면 멈추고, 다음 계기(탭 복귀·스트림 재연결·변경 알림)에 다시 시작한다. */
export const LIST_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 30_000, 30_000];

/** attempt 번째(0부터) 재시도까지 기다릴 시간. 횟수를 다 쓰면 null. */
export function listRetryDelayMs(attempt: number): number | null {
  return attempt >= 0 && attempt < LIST_RETRY_DELAYS_MS.length ? LIST_RETRY_DELAYS_MS[attempt] : null;
}

/**
 * 다시 물어 볼 만한 실패인가. 연결 실패·5xx·408·429 는 서버가 돌아오면 풀린다. 그 밖의 4xx(권한 없음 등)는
 * 다시 물어도 같은 답이므로 재시도를 예약하지 않는다 — 다음 계기에 다시 묻는 건 그대로다.
 */
export function isRetryableListError(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status !== 'number') return true;
  return status >= 500 || status === 408 || status === 429;
}

export interface RetryTimers {
  set: (fn: () => void, ms: number) => unknown;
  clear: (handle: unknown) => void;
}

const browserTimers: RetryTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * 탭 하나가 같이 쓰는 목록. 처음 묻는 쪽만 요청하고 나머지는 그 응답을 같이 쓴다.
 * - 성공: 목록을 바꾸고 구독자에게 알린다.
 * - 실패: 목록은 그대로(처음이면 빈 채로) 두고, 다음 `load()` 가 다시 묻게 하며, 재시도를 예약한다.
 */
export class RetainedList<T> {
  private items: T[] = [];
  private fresh = false;
  private everLoaded = false;
  private inflight: Promise<T[]> | null = null;
  private seq = 0;
  private attempt = 0;
  private retryHandle: unknown = null;
  private startedAt = 0;
  private readonly listeners = new Set<(items: T[]) => void>();

  constructor(
    private readonly fetchList: () => Promise<T[]>,
    private readonly timers: RetryTimers = browserTimers,
    private readonly now: () => number = Date.now,
  ) {}

  /** 마지막으로 받은 목록. 받은 적이 없으면 빈 배열. */
  get current(): T[] { return this.items; }
  /** 한 번이라도 받았는가. */
  get loaded(): boolean { return this.everLoaded; }
  /** 마지막 요청이 성공했고 그 뒤 무효화되지 않았는가. */
  get isFresh(): boolean { return this.fresh; }
  /** 마지막 요청을 시작한 시각(ms). */
  get lastRequestAt(): number { return this.startedAt; }
  /** 재시도가 예약돼 있는가. */
  get retryPending(): boolean { return this.retryHandle !== null; }

  load(force = false): Promise<T[]> {
    if (!force && this.fresh) return Promise.resolve(this.items);
    if (!force && this.inflight) return this.inflight;
    return this.start();
  }

  /** 목록이 바뀌었다 — 다음 `load()` 가 다시 묻는다. 지금 받아 둔 목록은 그 응답이 올 때까지 그대로 보인다. */
  invalidate(): void {
    this.fresh = false;
    // 바뀌기 전에 시작한 요청은 옛 목록일 수 있다 — 그 응답은 버리고, 다음 load() 가 새로 묻는다.
    this.inflight = null;
    this.seq += 1;
    this.attempt = 0;
    this.cancelRetry();
  }

  subscribe(listener: (items: T[]) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** 시험용 — 모든 상태를 처음으로 돌린다. */
  reset(): void {
    this.cancelRetry();
    this.items = [];
    this.fresh = false;
    this.everLoaded = false;
    this.inflight = null;
    this.seq += 1;
    this.attempt = 0;
    this.startedAt = 0;
  }

  private start(): Promise<T[]> {
    this.cancelRetry();
    const seq = ++this.seq;
    this.startedAt = this.now();
    const request: Promise<T[]> = Promise.resolve()
      .then(() => this.fetchList())
      .then(
        (list) => {
          // 그 사이 더 새 요청이 시작됐으면 그 결과를 쓴다(늦게 온 옛 응답이 덮지 않게).
          if (seq !== this.seq) return this.inflight ?? this.items;
          this.items = Array.isArray(list) ? list : [];
          this.fresh = true;
          this.everLoaded = true;
          this.attempt = 0;
          for (const listener of [...this.listeners]) listener(this.items);
          return this.items;
        },
        (err: unknown) => {
          if (seq !== this.seq) return this.inflight ?? this.items;
          this.fresh = false;
          if (isRetryableListError(err)) this.scheduleRetry();
          return this.items;
        },
      )
      .finally(() => { if (this.inflight === request) this.inflight = null; });
    this.inflight = request;
    return request;
  }

  private scheduleRetry(): void {
    const delay = listRetryDelayMs(this.attempt);
    if (delay === null) return;
    this.attempt += 1;
    this.retryHandle = this.timers.set(() => {
      this.retryHandle = null;
      void this.start();
    }, delay);
  }

  private cancelRetry(): void {
    if (this.retryHandle === null) return;
    this.timers.clear(this.retryHandle);
    this.retryHandle = null;
  }
}
