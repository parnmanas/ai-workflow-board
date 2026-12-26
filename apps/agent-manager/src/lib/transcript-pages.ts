// CLI 기록 파일(jsonl) → 전사 페이지. **필요한 구간만** 읽는다(docs/agent-sessions.md "기록 읽기").
//
// 예전에는 요청마다 파일을 처음부터 끝까지 풀고 마지막 4,000건을 남겼다. 시간이 파일 크기에 비례해서 0.7GB 를 넘는
// 세션은 서버의 40초 안에 한 번도 답하지 못했다. 지금은 파일 끝(또는 커서)에서부터 구간을 넓혀 가며 거꾸로 읽고,
// 페이지가 차면 멈춘다.
//
// 어긋나지 않게 지키는 것:
//  - **이벤트 id 는 파일 안의 위치다**: `<세션>:b<줄의 바이트 위치>.<줄 안의 순서>`. 앞에서부터 센 번호가 아니므로 앞을 읽지
//    않고도 알 수 있고, 파일이 뒤로 자라도 그대로다. 그래서 어느 이벤트의 id 든 커서로 쓸 수 있다.
//  - **풀이 규칙은 하나다**: CLI 별 파서(`clis/<id>/transcript.ts`)는 줄을 차례로 받는 상태 기계이고, 전체를 읽든 구간을
//    읽든 같은 파서를 쓴다. 구간은 시작보다 조금 앞에서 읽기 시작하고(앞줄이 있어야 풀리는 항목), 뒷줄이 앞 이벤트를 고치는
//    항목이 남아 있으면 조금 더 읽는다. 그렇게 읽은 구간 밖의 이벤트는 버린다.
//  - **앞에서 시작한 턴**의 이름과 사용량은 파서가 모른다고 표시해 두고(`turn.id === null`, `open`) 고른 이벤트에 필요한
//    것만 나중에 채운다. 턴 하나가 1GB 인 세션이 있어서, 턴의 시작까지 늘 읽을 수는 없다.

import {
  boundHistoryPayload,
  fitHistoryBytes,
  type HistoryEvent,
} from './agent-session-history.js';
import { LOCAL_IMAGE_MAX_BYTES, PROMPT_IMAGES_TOTAL_BYTES } from './session-local-image.js';
import { addSessionUsage, usageEventPayload, type SessionUsage } from './session-usage.js';
import { ReadClock, TranscriptFile, type TranscriptLine } from './transcript-file.js';

const MIB = 1024 * 1024;

/** 거꾸로 넓혀 가는 구간의 상한 — `spanBytes` 에서 시작해 페이지가 차지 않으면 네 배씩 늘린다. */
const SPAN_MAX_BYTES = 32 * MIB;
/** 요청 하나가 쓰는 양과 시간. 넘으면 찾은 만큼 답하고 나머지는 다음 페이지가 잇는다. */
export interface TranscriptLimits {
  /** 처음 읽는 구간의 크기. */
  spanBytes: number;
  /**
   * 한 페이지를 채우려고 읽는 양. 화면에 안 나오는 큰 줄(codex 의 압축 기록은 한 줄이 61MB 다)만 이어지는 자리에서는 덜 찬
   * 페이지를 주고 이어 읽게 한다. 한 건도 못 찾았으면 더 읽는다.
   */
  pageBytes: number;
  pageMs: number;
  /** 한 건도 못 찾았어도 여기서 멈춘다. 서버는 40초를 기다리고 응답 전송에도 시간이 든다. */
  emptyPageMs: number;
  /** 페이지보다 앞에서 시작한 턴의 이름·사용량을 찾는 데 쓰는 시간(요청 시작부터). 넘으면 그 항목 없이 답한다. */
  turnMs: number;
  /** 앞에서부터 센 옛 번호(`<세션>:123`)의 위치를 찾는 시간 — 파일을 처음부터 읽어야 안다. */
  legacyMs: number;
}

const DEFAULT_LIMITS: TranscriptLimits = {
  spanBytes: MIB,
  pageBytes: 256 * MIB,
  pageMs: 2_500,
  emptyPageMs: 20_000,
  turnMs: 6_000,
  legacyMs: 28_000,
};

/** 구간보다 앞에서 읽기 시작하는 거리 — 줄 수로 세되 큰 줄이 이어지면 바이트로 멈춘다. */
const WARM_LINES = 64;
const WARM_MIN_LINES = 8;
const WARM_MAX_LINES = 512;
const WARM_MAX_BYTES = 8 * MIB;
/** 구간 뒤의 줄이 앞 이벤트를 고칠 수 있을 때 더 읽는 거리. */
const SETTLE_MAX_BYTES = 8 * MIB;

/** 페이지로 나누지 않는 요청(옛 서버)이 전체를 읽는 크기 — 생략한 건수를 정확히 적을 수 있다. */
const WHOLE_READ_MAX_BYTES = 32 * MIB;

const MEMO_MAX_FILES = 64;
const MEMO_MAX_TURNS = 512;

// ─── 파서가 쓰는 것 ─────────────────────────────────────────────────────────

/** 이벤트가 속한 턴. `id === null` 은 읽기 시작한 자리보다 앞에서 시작해 아직 이름을 모른다는 뜻이다. */
export interface TranscriptTurn {
  id: string | null;
  /** 턴을 연 줄의 위치. 읽기 시작한 자리보다 앞이면 없다. */
  start?: number;
}

/**
 * 이벤트의 자리. 같은 줄에서 나온 이벤트는 `k` 로 순서를 센다. 사용량 줄은 앞 턴을 닫으며 새 턴 앞에 끼는데, 있을 때도
 * 없을 때도 있어서 `k` 를 쓰지 않고 그 앞에 놓는다(`usage`) — 그래야 나머지 이벤트의 자리가 앞 내용에 따라 달라지지 않는다.
 * `tail` 은 파일 끝에서 닫은 것이다 — 뒤에 줄이 붙어도 그 줄의 이벤트와 id 가 겹치지 않고, 순서는 그 줄보다 앞이다.
 */
export interface TranscriptPlace {
  offset: number;
  tail: boolean;
  k: number;
}

interface PlacedEvent extends TranscriptPlace {
  usage: boolean;
  type: string;
  payload: Record<string, unknown>;
  created_at: string;
  turn: TranscriptTurn;
  /** 턴의 앞부분을 못 본 사용량 — 고른 뒤에 앞부분을 찾아 더한다. */
  open?: { usage: SessionUsage | null; at: string | undefined };
}

/** 파서가 만든 이벤트를 고칠 수 있는 손잡이(나중 줄이 앞 이벤트를 바꾸는 codex 알림). */
export type TranscriptEventRef = Pick<PlacedEvent, 'type' | 'payload'>;

export interface TranscriptOutput {
  push(place: TranscriptPlace, turn: TranscriptTurn, type: string, payload: Record<string, unknown>, at: string | undefined): TranscriptEventRef;
  /** 턴 하나의 사용량. `open` 이면 턴의 시작을 못 봤다 — 지금까지 센 것(없을 수도 있다)만 준다. */
  usage(place: TranscriptPlace, turn: TranscriptTurn, usage: SessionUsage | null, at: string | undefined, open: boolean): void;
  /** 이미지를 보관하고 참조 이벤트를 낸다. 받아들였으면 true. 구간 밖이면 보관하지 않고 받아들일지만 답한다. */
  image(place: TranscriptPlace, turn: TranscriptTurn, base64: string, from: 'user' | 'agent',
    payload: (stored: { ref: string; size: number }) => Record<string, unknown>, at: string | undefined): Promise<boolean>;
  /** 이미지 바이트까지 확인해야 하는가 — 구간 밖이면 종류·크기만 보고 넘어간다(수백 MB 를 정규식으로 훑지 않는다). */
  wantsImage(place: TranscriptPlace): boolean;
  /** 이 자리의 이벤트가 구간 안인가. */
  includes(place: TranscriptPlace): boolean;
}

/** 줄을 차례로 받아 이벤트를 내는 상태 기계. CLI 하나의 풀이 규칙이다. */
export interface TranscriptParser {
  record(rec: Record<string, any>, offset: number): Promise<void>;
  /** 파일 끝 — 열려 있던 것을 닫는다. */
  end(offset: number): Promise<void>;
  /** 구간 안의 이벤트가 더 바뀌지 않는가. false 면 엔진이 뒤를 조금 더 읽는다. */
  settled(): boolean;
  /** 지금 열려 있는 턴. */
  readonly turn: TranscriptTurn;
  readonly title: string;
  readonly cwd: string;
  readonly createdAt: string | null;
}

/** 어느 자리 **앞**의 턴 — 이름(모르면 null)과 그 자리까지 쌓인 사용량. */
export interface TurnBefore {
  id: string | null;
  /** 턴을 연 줄의 위치(알면). */
  start?: number;
  usage: SessionUsage | null;
  usageAt: string | undefined;
}

/** CLI 하나의 기록 형식. */
export interface TranscriptSource {
  createParser(out: TranscriptOutput, opts: { fromStart: boolean; createdAt: string | null }): TranscriptParser;
  /** 머리만 보고 전사에 아무 영향이 없다고 확신할 수 있는 줄. */
  irrelevant(head: string): boolean;
  /** 이 줄 뒤에서 읽기 시작하면 파서의 상태가 온전한가(머리만 본다). 모르면 false. */
  settles(head: string): boolean;
  /** `offset`(줄 시작) 앞의 턴. 시간 안에 못 찾으면 null. */
  turnBefore(file: TranscriptFile, offset: number, need: { usage: boolean }, memo: TranscriptMemo, giveUp: () => boolean): Promise<TurnBefore | null>;
  /** 머리에서 읽은 제목보다 나중에 붙은 제목(claude `custom-title`). 이 줄이 제목 줄이 아니면 undefined. */
  titleOf?(line: TranscriptLine): Promise<string | undefined>;
  /** 최신 페이지 끝에 붙는 행(codex 사용 한도). */
  trailing?(file: TranscriptFile, sessionId: string): Promise<HistoryEvent[]>;
}

/** 파일 하나에 대해 기억해 두는 것 — 위치·이름·수뿐이다(대화 내용은 담지 않는다). */
export interface TranscriptMemo {
  inode: string;
  size: number;
  /** 파일이 뒤로 자라기만 했는지 확인하는 표본(기억할 때의 끝 128바이트). */
  sample: Buffer;
  head: { title: string; cwd: string; createdAt: string | null } | null;
  /** 나중에 붙은 제목과, 어디까지 찾아봤는지. */
  title: { text: string; upTo: number };
  /**
   * 내보낸 턴의 이름과 자리 — 턴 중간에서 끊긴 다음 페이지가 같은 이름을 쓴다. 나중 것이 앞에 있고, 앞의 것이 이긴다.
   * `start` 는 턴을 연 줄이다(모르면 없다). 여는 줄에는 이벤트가 없을 수도 있어서 `from` 과 다르다.
   */
  turns: Array<{ from: string; to: string; id: string; start?: number }>;
  /** `turnBefore` 가 훑은 구간(claude). */
  scans: TurnScan[];
  legacy: Map<number, { place: string; turn: string }>;
}

/** [reached, from) 을 거꾸로 훑어 모은 사용량. `start` 가 있으면 턴의 시작까지 갔다. */
export interface TurnScan {
  from: number;
  reached: number;
  start: number | null;
  id: string | null;
  usage: SessionUsage | null;
  usageAt: string | undefined;
}

export interface TranscriptPage {
  events: HistoryEvent[];
  next_before: string | null;
  /** 페이지로 나누지 않은 응답에서 앞에 생략한 건수. 세지 못했으면 null, 생략이 없으면 0. */
  omitted: number | null;
  title: string;
  cwd: string;
  createdAt: string | null;
  updatedAt: string;
  sizeBytes: number;
}

export interface TranscriptPageRequest {
  /** 파일 경로. */
  path: string;
  source: TranscriptSource;
  /** 이벤트 id 앞에 붙는 세션 주소. */
  sessionId: string;
  before?: string;
  /** 페이지 크기. 없으면 창 하나(옛 서버) — `maxEvents`·`windowBytes` 까지 담는다. */
  pageBytes?: number;
  maxEvents: number;
  windowBytes: number;
  storeImage?: (base64: string, from: 'user' | 'agent') => Promise<{ ref: string; size: number } | null>;
}

// ─── 자리 ──────────────────────────────────────────────────────────────────

/** 자리를 순서대로 견줄 수 있는 문자열 — 메모에 넣고 비교한다. */
function placeKey(p: TranscriptPlace & { usage: boolean }): string {
  return `${String(p.offset).padStart(16, '0')}${p.tail ? 0 : 1}${String(p.k).padStart(8, '0')}${p.usage ? 0 : 1}`;
}

function eventId(sessionId: string, p: TranscriptPlace & { usage: boolean }): string {
  return `${sessionId}:${p.tail ? 'e' : 'b'}${p.offset}.${p.k}${p.usage ? 'u' : ''}`;
}

function cursorExpired(): Error {
  return Object.assign(new Error('This history page is no longer available. Reload the session to read the latest history.'), { code: 'history_cursor_expired' });
}

function parseCursor(sessionId: string, before: string): { place: TranscriptPlace & { usage: boolean } } | { legacy: number } {
  const rest = before.startsWith(`${sessionId}:`) ? before.slice(sessionId.length + 1) : '';
  const at = /^([be])(\d{1,15})\.(\d{1,8})(u?)$/.exec(rest);
  if (at) return { place: { offset: Number(at[2]), tail: at[1] === 'e', k: Number(at[3]), usage: at[4] === 'u' } };
  if (/^\d{1,12}$/.test(rest) && Number(rest) > 0) return { legacy: Number(rest) };
  throw cursorExpired();
}

/** 보관소가 받아 줄 이미지인가 — 러너의 `storeHistoryImage` 와 같은 상한이다. */
export function acceptsHistoryImage(base64: string, from: 'user' | 'agent'): boolean {
  const bytes = Buffer.byteLength(base64, 'base64');
  return bytes > 0 && bytes <= (from === 'user' ? PROMPT_IMAGES_TOTAL_BYTES : LOCAL_IMAGE_MAX_BYTES);
}

// ─── 구간 하나 읽기 ─────────────────────────────────────────────────────────

/** 구간 [from, to) 의 이벤트만 담는다. 바이트 상한을 넘으면 오래된 것부터 버린다(페이지는 끝에서부터 채운다). */
class RangeOutput implements TranscriptOutput {
  readonly events: PlacedEvent[] = [];
  /** 버린 것까지 포함한 구간 안의 이벤트 수. */
  total = 0;
  #bytes = 0;
  #sizes: number[] = [];

  constructor(
    private readonly from: string,
    private readonly to: string | null,
    private readonly keepBytes: number,
    private readonly keepEvents: number,
    private readonly fallbackAt: () => string | null,
    private readonly storeImage: TranscriptPageRequest['storeImage'],
    /** 이미지를 보관하지 않고 세기만 한다. */
    private readonly countOnly = false,
  ) {}

  #has(place: TranscriptPlace, usage: boolean): boolean {
    const key = placeKey({ ...place, usage });
    return key >= this.from && (this.to === null || key < this.to);
  }

  includes(place: TranscriptPlace): boolean {
    return this.#has(place, false);
  }

  wantsImage(place: TranscriptPlace): boolean {
    return !this.countOnly && this.#has(place, false);
  }

  #add(event: PlacedEvent): void {
    this.total += 1;
    if (this.countOnly) return;
    // 직렬화한 크기의 어림(글자 수) — 상한의 두 배까지 모았다가 접으므로 정확할 필요는 없다.
    const size = JSON.stringify(event.payload).length + 200;
    this.events.push(event);
    this.#sizes.push(size);
    this.#bytes += size;
    if (this.#bytes > this.keepBytes * 2 || this.events.length > this.keepEvents * 2) {
      let drop = 0;
      while (drop < this.events.length - 1
        && (this.#bytes > this.keepBytes || this.events.length - drop > this.keepEvents)) {
        this.#bytes -= this.#sizes[drop];
        drop += 1;
      }
      this.events.splice(0, drop);
      this.#sizes.splice(0, drop);
    }
  }

  push(place: TranscriptPlace, turn: TranscriptTurn, type: string, payload: Record<string, unknown>, at: string | undefined): TranscriptEventRef {
    const inside = this.#has(place, false);
    const event: PlacedEvent = {
      offset: place.offset, tail: place.tail, k: place.k, usage: false, turn, type,
      // payload 크기는 **담는 시점에** 정리한다 — 창 안에 원본 blob 이 남으면 파일이 클수록 메모리를 먹는다. 갈래마다
      // 자르지 않고 이 한 줄에서만 자른다(codex 배열형 tool 출력을 빠뜨렸던 전례가 있다).
      payload: inside && !this.countOnly ? boundHistoryPayload(payload) : payload,
      created_at: at || this.fallbackAt() || new Date().toISOString(),
    };
    place.k += 1;
    if (inside) this.#add(event);
    return event;
  }

  usage(place: TranscriptPlace, turn: TranscriptTurn, usage: SessionUsage | null, at: string | undefined, open: boolean): void {
    if (!this.#has(place, true) || (!usage && !open)) return;
    this.#add({
      offset: place.offset, tail: place.tail, k: place.k, usage: true, turn, type: 'usage',
      payload: usage ? usageEventPayload(usage) : {},
      created_at: at || this.fallbackAt() || new Date().toISOString(),
      ...(open ? { open: { usage, at } } : {}),
    });
  }

  async image(place: TranscriptPlace, turn: TranscriptTurn, base64: string, from: 'user' | 'agent',
    payload: (stored: { ref: string; size: number }) => Record<string, unknown>, at: string | undefined): Promise<boolean> {
    if (!this.storeImage) return false;
    if (!this.wantsImage(place)) {
      const accepted = acceptsHistoryImage(base64, from);
      if (accepted) this.push(place, turn, 'image', {}, at);
      else place.k += 1;
      return accepted;
    }
    const stored = await this.storeImage(base64, from).catch(() => null);
    if (stored) this.push(place, turn, 'image', payload(stored), at);
    else place.k += 1; // 보관에 실패해도 뒤 이벤트의 자리는 그대로다
    return !!stored;
  }

  /** 풀 수 없을 만큼 긴 줄 — 조용히 빠뜨리지 않는다. */
  tooLong(line: TranscriptLine, turn: TranscriptTurn): void {
    this.push({ offset: line.offset, tail: false, k: 0 }, turn, 'system', {
      text: `A record of ${Math.round(line.length / MIB)} MB in this session's history is too large to show.`,
    }, undefined);
  }
}

interface RangeRead {
  events: PlacedEvent[];
  total: number;
  parser: TranscriptParser;
  /** 파서가 실제로 읽기 시작한 줄 — 여기 앞의 일은 모른다. */
  readFrom: number;
}

// ─── 엔진 ──────────────────────────────────────────────────────────────────

export class TranscriptPages {
  readonly #memos = new Map<string, TranscriptMemo>();
  readonly #queues = new Map<string, Promise<unknown>>();
  readonly #inFlight = new Map<string, Promise<TranscriptPage>>();
  readonly #limits: TranscriptLimits;
  /** 지금까지 실제로 읽은 횟수와, 마지막 요청이 읽은 바이트 — 시험이 "겹쳐 읽지 않는다 · 전체를 읽지 않는다" 를 확인한다. */
  reads = 0;
  lastBytesRead = 0;

  constructor(limits: Partial<TranscriptLimits> = {}) {
    this.#limits = { ...DEFAULT_LIMITS, ...limits };
  }

  /**
   * 페이지 하나. 같은 파일의 요청은 차례로 읽는다 — 화면을 여러 번 여는 동안 같은 파일을 겹쳐 읽으면 서로를 느리게 할
   * 뿐이고, 앞 요청이 기억해 둔 것(턴의 이름·사용량)을 뒤 요청이 바로 쓴다. 똑같은 요청은 한 번만 읽고 답을 나눈다 —
   * 단 파일이 그 사이 자랐으면 나누지 않는다(그 사이의 대화가 빠진다).
   */
  async page(request: TranscriptPageRequest): Promise<TranscriptPage> {
    const clock = new ReadClock();
    const probe = await TranscriptFile.open(request.path);
    const { size } = probe;
    await probe.close();
    const key = JSON.stringify([request.path, size, request.sessionId, request.before ?? '', request.pageBytes ?? 0]);
    const shared = this.#inFlight.get(key);
    if (shared) return shared;
    const previous = this.#queues.get(request.path) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(() => this.#page(request, clock));
    this.#inFlight.set(key, run);
    this.#queues.set(request.path, run);
    try {
      return await run;
    } finally {
      this.#inFlight.delete(key);
      if (this.#queues.get(request.path) === run) this.#queues.delete(request.path);
    }
  }

  async #page(request: TranscriptPageRequest, clock: ReadClock): Promise<TranscriptPage> {
    const file = await TranscriptFile.open(request.path);
    this.reads += 1;
    try {
      const memo = await this.#memo(request.path, file);
      const head = await this.#head(file, request, memo);
      const page = request.pageBytes === undefined && !request.before && file.size <= WHOLE_READ_MAX_BYTES
        ? await this.#whole(file, request, memo, head.createdAt)
        : await this.#backwards(file, request, memo, head.createdAt, clock);
      await this.#remember(memo, file);
      return {
        ...page,
        title: memo.title.text || head.title,
        cwd: head.cwd,
        createdAt: head.createdAt,
        updatedAt: new Date(file.mtimeMs).toISOString(),
        sizeBytes: file.size,
      };
    } finally {
      this.lastBytesRead = file.bytesRead;
      await file.close().catch(() => undefined);
    }
  }

  /** 끝(또는 커서)에서부터 구간을 넓혀 가며 페이지를 채운다. */
  async #backwards(file: TranscriptFile, request: TranscriptPageRequest, memo: TranscriptMemo, createdAt: string | null, clock: ReadClock):
  Promise<Pick<TranscriptPage, 'events' | 'next_before' | 'omitted'>> {
    const { source, sessionId } = request;
    const paged = request.pageBytes !== undefined || !!request.before;
    const maxBytes = request.pageBytes ?? (paged ? 128 * 1024 : request.windowBytes);
    const maxEvents = paged ? Number.MAX_SAFE_INTEGER : request.maxEvents;

    let to: string | null = null;
    let turnAtCursor: string | undefined;
    let edge = file.size;
    if (request.before) {
      const cursor = await this.#locate(file, request, memo, createdAt, clock);
      if ('notice' in cursor) return cursor.notice;
      to = placeKey(cursor.place);
      edge = cursor.place.offset;
      turnAtCursor = cursor.turn;
    }

    // 최신 구간부터 — `ranges[0]` 이 가장 새 것이다.
    const ranges: RangeRead[] = [];
    let events: PlacedEvent[] = [];
    let bytes = 0;
    let more = false;
    let span = this.#limits.spanBytes;
    let read = 0;
    let upper = to;
    while (edge > 0 || upper !== null) {
      const from = await file.lineStart(Math.max(0, edge - span));
      const range = await this.#range(file, request, from, upper, edge, maxBytes, maxEvents, createdAt);
      ranges.push(range);
      events = [...range.events, ...events];
      bytes += range.events.reduce((sum, e) => sum + JSON.stringify(e.payload).length + 200, 0);
      read += edge - from;
      edge = from;
      upper = placeKey({ offset: from, tail: false, k: 0, usage: true });
      if (from === 0) { more = range.total > range.events.length; break; }
      // 다 찼는지는 아래 `fitHistoryBytes` 가 판정한다. 넘친 것이 있어야 "이전 페이지가 있다" 고 확실히 말할 수 있으므로
      // 상한을 분명히 넘길 때까지 읽는다.
      if (range.total > range.events.length || bytes > maxBytes * 1.25 + 4096 || events.length > maxEvents) { more = true; break; }
      if (events.length && (read >= this.#limits.pageBytes || clock.passed(this.#limits.pageMs))) { more = true; break; }
      if (clock.passed(this.#limits.emptyPageMs)) { more = true; break; }
      span = Math.min(span * 4, SPAN_MAX_BYTES);
    }

    this.#linkTurns(ranges);
    const cut = events.at(-1);
    if (cut && to !== null) {
      // 커서에서 끊긴 턴은 뒷 페이지가 이미 이름을 붙여 화면에 있다 — 같은 이름을 쓴다. 커서가 턴의 첫 이벤트면 그 앞의
      // 이벤트는 턴이 그보다 앞에서 시작했을 때만 같은 턴이다.
      const name = turnAtCursor ?? memo.turns.find((t) => t.from <= to! && to! <= t.to && (t.from < to!
        || t.start === undefined || cut.offset > t.start || (cut.offset === t.start && !cut.usage)))?.id;
      if (name !== undefined) cut.turn.id = name;
    }

    // 고르고 → 고른 것에 필요한 앞 내용을 찾고 → 번호를 붙인다. 상한은 id 까지 넣은 모양으로 잰다.
    const shape = (e: PlacedEvent, i: number): HistoryEvent => ({
      id: eventId(sessionId, e), seq: i + 1, turn_id: e.turn.id ?? '', type: e.type, payload: e.payload, created_at: e.created_at,
    });
    const candidates = events.slice(-Math.min(events.length, maxEvents));
    const fitted = fitHistoryBytes(candidates.map(shape), maxBytes).length;
    if (fitted < events.length) more = true;
    const kept = events.slice(events.length - fitted);
    const chosen = await this.#complete(file, source, memo, ranges, kept, to, clock);
    this.#rememberTurns(memo, kept, to, file.size);

    const out = chosen.map(shape);
    const trailing = !request.before && source.trailing ? await source.trailing(file, sessionId) : [];
    out.push(...trailing.map((e, i) => ({ ...e, seq: chosen.length + i + 1 })));
    // 커서는 남긴 첫 이벤트다. 사용량 줄을 못 채워 뺀 경우에도 다음 페이지가 그 자리부터 이어지게 고르기 전의 첫 것을 쓴다.
    const cursor = more
      ? kept.length ? eventId(sessionId, kept[0]) : eventId(sessionId, { offset: edge, tail: false, k: 0, usage: true })
      : null;
    return paged
      ? { events: out, next_before: cursor, omitted: 0 }
      : { events: out, next_before: null, omitted: more ? null : 0 };
  }

  /** 작은 파일을 페이지로 나누지 않고 통째로 — 생략한 건수를 정확히 안다. */
  async #whole(file: TranscriptFile, request: TranscriptPageRequest, memo: TranscriptMemo, createdAt: string | null):
  Promise<Pick<TranscriptPage, 'events' | 'next_before' | 'omitted'>> {
    const range = await this.#range(file, request, 0, null, file.size, request.windowBytes, request.maxEvents, createdAt);
    const kept = range.events.slice(-request.maxEvents);
    const skipped = range.total - kept.length;
    this.#rememberTurns(memo, kept, null, file.size);
    const events = kept.map((e, i): HistoryEvent => ({
      id: eventId(request.sessionId, e), seq: skipped + i + 1, turn_id: e.turn.id ?? '', type: e.type, payload: e.payload, created_at: e.created_at,
    }));
    const trailing = request.source.trailing ? await request.source.trailing(file, request.sessionId) : [];
    events.push(...trailing.map((e, i) => ({ ...e, seq: range.total + i + 1 })));
    return { events, next_before: null, omitted: skipped };
  }

  /** [from, to) 의 이벤트. `to === null` 이면 파일 끝까지, 아니면 `edge` 줄까지 읽고 필요하면 조금 더 읽는다. */
  async #range(file: TranscriptFile, request: TranscriptPageRequest, from: number, to: string | null, edge: number,
    keepBytes: number, keepEvents: number, createdAt: string | null): Promise<RangeRead> {
    const readFrom = await this.#warmStart(file, request.source, from);
    let parser: TranscriptParser;
    const out = new RangeOutput(
      placeKey({ offset: from, tail: false, k: 0, usage: true }), to, keepBytes, keepEvents,
      () => parser.createdAt, request.storeImage,
    );
    parser = request.source.createParser(out, { fromStart: readFrom === 0, createdAt });
    let done = false;
    for await (const lines of file.forward(readFrom)) {
      for (const line of lines) {
        if (to !== null && line.offset > edge) {
          if (parser.settled() || line.offset > edge + SETTLE_MAX_BYTES) { done = true; break; }
        }
        if (request.source.irrelevant(line.head())) continue;
        if (line.tooLong) { out.tooLong(line, parser.turn); continue; }
        const rec = await line.parse();
        if (rec) await parser.record(rec, line.offset);
      }
      if (done) break;
    }
    if (to === null) await parser.end(file.size);
    return { events: out.events, total: out.total, parser, readFrom };
  }

  /** 구간보다 앞의 줄 — 앞줄이 있어야 풀리는 항목(짝지은 레코드, 바로 앞 대화의 역할, 압축 경계)이 온전해지는 자리. */
  async #warmStart(file: TranscriptFile, source: TranscriptSource, from: number): Promise<number> {
    if (from === 0) return 0;
    let count = 0;
    let at = from;
    for await (const lines of file.backward(from)) {
      for (const line of lines) {
        const enough = (count >= WARM_LINES && source.settles(line.head()))
          || (count >= WARM_MIN_LINES && from - at >= WARM_MAX_BYTES)
          || count >= WARM_MAX_LINES;
        if (enough) return at;
        at = line.offset;
        count += 1;
      }
    }
    return 0;
  }

  // ─── 턴의 이름과 사용량 ───────────────────────────────────────────────────

  /**
   * 이웃한 구간은 같은 턴의 앞뒤다 — 앞 구간의 끝에서 열려 있던 턴이 뒷 구간이 이름을 모르는 턴이다. 뒷 구간이 조금 앞에서
   * 읽기 시작하며 그 턴의 시작을 직접 봤으면 이름은 같아도 다른 객체라, 하나로 합쳐야 이름을 바꿀 때 함께 바뀐다.
   */
  #linkTurns(ranges: RangeRead[]): void {
    for (let i = ranges.length - 2; i >= 0; i -= 1) {
      // 앞 구간에 이벤트가 하나도 없으면 더 앞 구간의 끝을 본다.
      let known: TranscriptTurn | undefined;
      for (let j = i + 1; j < ranges.length && !known; j += 1) known = ranges[j].events.at(-1)?.turn;
      if (!known) continue;
      for (const event of ranges[i].events) {
        if (event.turn.id === null || (event.turn.id === known.id && event.turn.start === known.start)) event.turn = known;
      }
    }
  }

  /** 고른 이벤트에 남은 빈칸을 채운다: 앞에서 시작한 턴의 이름과, 앞부분을 못 본 사용량. */
  async #complete(file: TranscriptFile, source: TranscriptSource, memo: TranscriptMemo, ranges: RangeRead[], kept: PlacedEvent[],
    to: string | null, clock: ReadClock): Promise<PlacedEvent[]> {
    const giveUp = () => clock.passed(this.#limits.turnMs);
    const startOf = (event: PlacedEvent) => ranges.find((r) => r.events.includes(event))?.readFrom ?? 0;
    const drop = new Set<PlacedEvent>();
    for (const event of kept) {
      if (!event.open) continue;
      const before = await source.turnBefore(file, startOf(event), { usage: true }, memo, giveUp);
      // 앞부분을 못 찾았으면 뺀다 — 일부만 더한 수는 틀린 사용량이다.
      const usage = before ? addSessionUsage(before.usage, event.open.usage) : null;
      if (!usage) { drop.add(event); continue; }
      event.payload = usageEventPayload(usage);
      event.created_at = event.open.at || before?.usageAt || event.created_at;
      if (event.turn.id === null && before && before.id !== null) Object.assign(event.turn, { id: before.id, start: before.start });
    }
    // 이름을 모르는 턴은 페이지에 많아야 하나다(맨 앞에서 끊긴 턴 — 이웃 구간의 것은 `#linkTurns` 가 이었다).
    for (const event of kept) {
      if (event.turn.id !== null) continue;
      const before = await source.turnBefore(file, startOf(event), { usage: false }, memo, giveUp);
      // 끝내 모르면 읽은 자리로 이름을 짓는다. 앞 페이지는 `memo.turns` 로 이 이름을 이어받는다.
      event.turn.start = before?.start;
      event.turn.id = before?.id
        ?? `turn-open-${to ? `${Number(to.slice(0, 16))}.${Number(to.slice(17, 25))}` : file.size}`;
    }
    return drop.size ? kept.filter((e) => !drop.has(e)) : kept;
  }

  #rememberTurns(memo: TranscriptMemo, events: PlacedEvent[], to: string | null, size: number): void {
    if (!events.length) return;
    const end = to ?? placeKey({ offset: size, tail: true, k: 0, usage: false });
    const found: TranscriptMemo['turns'] = [];
    for (const event of events) {
      const id = event.turn.id ?? '';
      const last = found.at(-1);
      const at = placeKey(event);
      if (last?.id === id) continue;
      if (last) last.to = at;
      found.push({ from: at, to: end, id, start: event.turn.start });
    }
    memo.turns = [...found.reverse(), ...memo.turns].slice(0, MEMO_MAX_TURNS);
  }

  // ─── 커서 ──────────────────────────────────────────────────────────────

  async #locate(file: TranscriptFile, request: TranscriptPageRequest, memo: TranscriptMemo, createdAt: string | null, clock: ReadClock):
  Promise<{ place: TranscriptPlace & { usage: boolean }; turn?: string } | { notice: Pick<TranscriptPage, 'events' | 'next_before' | 'omitted'> }> {
    const cursor = parseCursor(request.sessionId, request.before!);
    if ('place' in cursor) {
      const { offset } = cursor.place;
      if (cursor.place.tail ? offset > file.size : !(await file.isLineStart(offset))) throw cursorExpired();
      return cursor;
    }
    const known = memo.legacy.get(cursor.legacy);
    const located = known ?? await this.#countTo(file, request, cursor.legacy, createdAt, () => clock.passed(this.#limits.legacyMs));
    if (located === null) {
      // 화면이 업데이트 전에 받아 둔 번호인데 시간 안에 못 찾았다. 오류 대신 할 일을 알려 준다.
      return { notice: { next_before: null, omitted: 0, events: [{
        id: `${request.sessionId}:reload`, seq: 1, turn_id: '', type: 'system',
        payload: { text: 'Reload this session to read earlier history.' }, created_at: new Date().toISOString(),
      }] } };
    }
    memo.legacy.set(cursor.legacy, located);
    if (memo.legacy.size > 32) memo.legacy.delete(memo.legacy.keys().next().value!);
    const at = located.place;
    return {
      place: { offset: Number(at.slice(0, 16)), tail: at[16] === '0', k: Number(at.slice(17, 25)), usage: at[25] === '0' },
      turn: located.turn,
    };
  }

  /**
   * 앞에서부터 센 옛 번호(1부터)의 자리. 매니저를 업데이트하기 전에 연 화면이 이런 커서를 들고 있다. 옛 매니저가 쓰던
   * 순서로 처음부터 세므로 파일을 그 자리까지 읽는다 — 옛 매니저가 40초 안에 답했던 파일이면 이것도 그 안에 끝난다.
   */
  async #countTo(file: TranscriptFile, request: TranscriptPageRequest, wanted: number, createdAt: string | null, giveUp: () => boolean):
  Promise<{ place: string; turn: string } | null> {
    let found: { place: string; turn: string } | null = null;
    // 옛 이름: codex 는 `turn-<번호>`, claude 는 프롬프트 uuid(지금도 같다). 앞 이벤트의 턴이 커서에서 끊긴 턴이다.
    const turns: TranscriptTurn[] = [];
    let count = 0;
    let previous = '';
    const nameOf = (turn: TranscriptTurn) => {
      if (turn !== turns.at(-1) && turn.id) turns.push(turn);
      return turn.id?.startsWith('turn-') ? `turn-${turns.length}` : turn.id ?? '';
    };
    const seen = (place: TranscriptPlace, turn: TranscriptTurn, usage: boolean) => {
      if (found) return;
      count += 1;
      if (count === wanted) found = { place: placeKey({ ...place, usage }), turn: previous };
      previous = nameOf(turn);
    };
    const counting = new RangeOutput('', null, 0, 0, () => createdAt, request.storeImage, true);
    const out: TranscriptOutput = {
      push: (place, turn, type, payload, at) => { seen(place, turn, false); return counting.push(place, turn, type, payload, at); },
      usage: (place, turn, usage) => { if (usage) seen(place, turn, true); },
      image: async (place, turn, base64, from) => {
        const accepted = !!request.storeImage && acceptsHistoryImage(base64, from);
        if (accepted) seen(place, turn, false);
        place.k += 1;
        return accepted;
      },
      wantsImage: () => false,
      includes: () => true,
    };
    const parser = request.source.createParser(out, { fromStart: true, createdAt });
    for await (const lines of file.forward(0)) {
      for (const line of lines) {
        if (request.source.irrelevant(line.head())) continue;
        const rec = await line.parse();
        if (rec) await parser.record(rec, line.offset);
        if (found) return found;
      }
      if (giveUp()) return null;
    }
    await parser.end(file.size);
    if (found) return found;
    throw cursorExpired();
  }

  // ─── 제목과 기억 ──────────────────────────────────────────────────────────

  /** 제목(첫 프롬프트)·작업 폴더·시작 시각은 파일 머리에 있고 바뀌지 않는다 — 한 번만 읽는다. */
  async #head(file: TranscriptFile, request: TranscriptPageRequest, memo: TranscriptMemo): Promise<NonNullable<TranscriptMemo['head']>> {
    let head = memo.head;
    if (!head) {
      const out = new RangeOutput('~', null, 0, 0, () => null, undefined, true);
      const parser = request.source.createParser(out, { fromStart: true, createdAt: null });
      const complete = () => !!parser.title && !!parser.cwd && !!parser.createdAt;
      for await (const lines of file.forward(0, Math.min(file.size, 16 * MIB))) {
        for (const line of lines) {
          if (request.source.irrelevant(line.head())) continue;
          const rec = await line.parse();
          if (rec) await parser.record(rec, line.offset);
          if (complete()) break;
        }
        if (complete()) break;
      }
      if (!complete()) await parser.end(file.size);
      head = { title: parser.title, cwd: parser.cwd, createdAt: parser.createdAt };
      if (complete() || file.size > 16 * MIB) memo.head = head;
    }
    const { titleOf } = request.source;
    if (titleOf && memo.title.upTo < file.size) {
      // 나중에 붙은 제목은 마지막 것이 이긴다. 지난번에 본 자리까지만 거꾸로 찾는다.
      const stop = Math.max(memo.title.upTo, file.size - WHOLE_READ_MAX_BYTES);
      let title: string | undefined;
      for await (const lines of file.backward(file.size)) {
        for (const line of lines) {
          if (line.offset < stop) break;
          title = await titleOf(line);
          if (title !== undefined) break;
        }
        if (title !== undefined || lines.at(-1)!.offset <= stop) break;
      }
      memo.title = { text: title ?? memo.title.text, upTo: await file.lineStart(file.size) };
    }
    return head;
  }

  async #memo(path: string, file: TranscriptFile): Promise<TranscriptMemo> {
    const known = this.#memos.get(path);
    if (known) {
      this.#memos.delete(path);
      const sampleAt = known.size - known.sample.length;
      const same = known.inode === file.inode && file.size >= known.size
        && (await file.read(sampleAt, known.sample.length)).equals(known.sample);
      if (same) {
        this.#memos.set(path, known);
        return known;
      }
    }
    const memo: TranscriptMemo = {
      inode: file.inode, size: 0, sample: Buffer.alloc(0), head: null, title: { text: '', upTo: 0 }, turns: [], scans: [], legacy: new Map(),
    };
    this.#memos.set(path, memo);
    if (this.#memos.size > MEMO_MAX_FILES) this.#memos.delete(this.#memos.keys().next().value!);
    return memo;
  }

  async #remember(memo: TranscriptMemo, file: TranscriptFile): Promise<void> {
    memo.size = file.size;
    memo.sample = Buffer.from(await file.read(Math.max(0, file.size - 128), 128));
  }
}
