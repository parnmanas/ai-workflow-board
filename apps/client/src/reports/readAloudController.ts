import type { ReadingVoice } from '../voice/speechPlayer';
import {
  batchUnits, INITIAL_READER, readerReducer, readingItems, type ReaderEvent, type ReaderState, type ReadingItem,
} from './readAloud.logic';

/**
 * Report read-aloud playback (docs/reports.md "읽어주기"). One per open report.
 *
 * The report's units go to the server once for their speech text (the shared `toSpeakable` rules); then each
 * unit is synthesized chunk by chunk through the AWB TTS (`/voice/speech` — whichever engine Admin → Voice
 * picked) and played on the tab's one speech player. The next chunk is fetched while one plays.
 *
 * States and their changes are `readerReducer`'s; this class does the waiting: the play loop, pause in place,
 * jumps, and giving the voice to the Reporter's answer and back.
 */

export interface ReadAloudDeps {
  speakable(units: string[], signal: AbortSignal): Promise<string[][]>;
  synthesize(text: string, signal: AbortSignal): Promise<Blob>;
  beginReading(key: string, onLost: () => void): ReadingVoice;
}

type Clip = { promise: Promise<Blob>; abort: AbortController };
type Listener = () => void;

export class ReadAloudController {
  #state: ReaderState = INITIAL_READER;
  #items: ReadingItem[] = [];
  #units: Array<{ index: number; markdown: string }> = [];
  #listeners = new Set<Listener>();
  #voice: ReadingVoice | null = null;
  /** Bumped whenever what should be playing changes — a loop from an older run stops at its next step. */
  #run = 0;
  #chunk = 0;
  #pending: Promise<'ended' | 'cut'> | null = null;
  #clips = new Map<string, Clip>();
  #loading: AbortController | null = null;
  #disposed = false;

  constructor(private readonly deps: ReadAloudDeps, private readonly key: string) {}

  get state(): ReaderState { return this.#state; }
  get items(): readonly ReadingItem[] { return this.#items; }

  /** The unit being read (or where the reading stopped), for the screen to mark. */
  get currentUnit(): number | null {
    const s = this.#state;
    if (s.status === 'idle' || s.status === 'loading') return null;
    return this.#items[s.position]?.unit ?? null;
  }

  get currentItem(): ReadingItem | null {
    return this.#items[this.#state.position] ?? null;
  }

  subscribe(listener: Listener): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  #apply(event: ReaderEvent): void {
    const next = readerReducer(this.#state, event);
    if (next === this.#state) return;
    this.#state = next;
    for (const l of this.#listeners) l();
  }

  /** A new document: everything about the previous one stops. */
  setUnits(units: Array<{ index: number; markdown: string }>): void {
    this.stop();
    this.#units = units;
    this.#items = [];
    this.#state = INITIAL_READER;
    for (const l of this.#listeners) l();
  }

  /** Play: start (preparing the text the first time), or go on from where it stopped. */
  async play(): Promise<void> {
    if (this.#disposed) return;
    const s = this.#state;
    if (s.status === 'playing' || s.status === 'loading' || s.status === 'conversation') return;
    if (!this.#items.length) { await this.#load(); return; }
    const resumeInPlace = s.status === 'paused' && !!this.#pending && !!this.#voice && !this.#voice.lost;
    this.#apply({ type: 'play' });
    if (this.#state.status !== 'playing') return;
    const run = ++this.#run;
    if (resumeInPlace && await this.#voice!.resume()) {
      if (run !== this.#run) return;
      void this.#loop(run, this.#chunk, this.#pending);
      return;
    }
    if (run !== this.#run) return;
    this.#pending = null;
    void this.#loop(run, s.status === 'paused' ? this.#chunk : 0, null);
  }

  pause(): void {
    if (this.#state.status !== 'playing') return;
    this.#run += 1; // the loop waits no more; Play starts a new one (and finishes the clip that was playing)
    this.#voice?.pause();
    this.#apply({ type: 'pause' });
  }

  stop(): void {
    this.#run += 1;
    this.#loading?.abort();
    this.#loading = null;
    this.#dropClips();
    this.#releaseVoice();
    this.#chunk = 0;
    if (this.#state.status !== 'idle' || this.#state.position !== 0) this.#apply({ type: 'stop' });
  }

  next(): void { this.#jump({ type: 'next' }); }
  prev(): void { this.#jump({ type: 'prev' }); }
  /** Read from this item (a click on a paragraph). */
  seek(position: number): void { this.#jump({ type: 'seek', position }); }

  #jump(event: ReaderEvent): void {
    const before = this.#state;
    this.#apply(event);
    if (this.#state === before) return;
    this.#run += 1;
    this.#chunk = 0;
    this.#cutClip();
    if (this.#state.status === 'playing') void this.#loop(this.#run, 0, null);
  }

  /** "리포터": the reading steps aside for the conversation and keeps its place. */
  suspendForConversation(): void {
    const s = this.#state.status;
    if (s !== 'playing' && s !== 'paused') return;
    this.#run += 1;
    this.#releaseVoice();
    this.#chunk = 0; // back from the conversation, the paragraph is read again from its start
    this.#apply({ type: 'call' });
  }

  /** "계속 읽어": back to the paragraph the conversation interrupted. */
  resumeFromConversation(): void {
    if (this.#state.status !== 'conversation') return;
    this.#apply({ type: 'resume' });
    void this.#loop(++this.#run, 0, null);
  }

  /** The conversation went quiet — keep the place, paused. */
  conversationIdle(): void {
    this.#apply({ type: 'conversation-idle' });
  }

  /** The page went to the background on a phone: the OS would stop it mid-word anyway. */
  interrupt(): void {
    if (this.#state.status === 'playing') this.pause();
  }

  dispose(): void {
    this.stop();
    this.#disposed = true;
    this.#listeners.clear();
  }

  // ─── internals ─────────────────────────────────────────────────────────────

  async #load(): Promise<void> {
    this.#apply({ type: 'load' });
    const abort = new AbortController();
    this.#loading = abort;
    try {
      const units = this.#units.filter((u) => u.markdown.trim());
      const chunks: string[][] = [];
      const order: Array<{ index: number }> = [];
      for (const batch of batchUnits(units)) {
        const answer = await this.deps.speakable(batch.map((u) => u.markdown), abort.signal);
        batch.forEach((u, i) => { order.push(u); chunks.push(answer[i] ?? []); });
      }
      if (abort.signal.aborted || this.#disposed) return;
      this.#items = readingItems(order, chunks);
      this.#apply({ type: 'loaded', total: this.#items.length });
      if (this.#state.status === 'playing') void this.#loop(++this.#run, 0, null);
    } catch (err: any) {
      if (abort.signal.aborted || this.#disposed) return;
      this.#apply({ type: 'failed', error: err?.message || 'failed' });
    } finally {
      if (this.#loading === abort) this.#loading = null;
    }
  }

  #voiceFor(): ReadingVoice {
    if (!this.#voice || this.#voice.lost) {
      this.#voice = this.deps.beginReading(this.key, () => this.#lost());
    }
    return this.#voice;
  }

  /** Another voice took the speaker (an operator's answer, a voice notice, the person starting to talk). */
  #lost(): void {
    this.#voice = null;
    this.#pending = null;
    if (this.#state.status === 'playing') {
      this.#run += 1;
      this.#apply({ type: 'interrupted' });
    }
  }

  #releaseVoice(): void {
    const voice = this.#voice;
    this.#voice = null;
    this.#pending = null;
    voice?.release();
  }

  /** Stop the clip being heard but keep the voice (a jump to another paragraph). */
  #cutClip(): void {
    this.#pending = null;
    this.#voice?.stopClip();
  }

  #clip(position: number, chunk: number): Promise<Blob> {
    const key = `${position}:${chunk}`;
    let clip = this.#clips.get(key);
    if (!clip) {
      const abort = new AbortController();
      const text = this.#items[position]?.chunks[chunk] ?? '';
      const promise = this.deps.synthesize(text, abort.signal);
      promise.catch(() => undefined); // a prefetched chunk's failure is handled when its turn comes
      clip = { promise, abort };
      this.#clips.set(key, clip);
    }
    return clip.promise;
  }

  /** Keep only the chunk being played and the next one; cancel the rest (a jump away). */
  #keepClips(position: number, chunk: number): void {
    const keep = new Set([`${position}:${chunk}`, this.#nextKey(position, chunk)]);
    for (const [key, clip] of this.#clips) {
      if (keep.has(key)) continue;
      clip.abort.abort();
      this.#clips.delete(key);
    }
  }

  #nextKey(position: number, chunk: number): string {
    const item = this.#items[position];
    if (item && chunk + 1 < item.chunks.length) return `${position}:${chunk + 1}`;
    return `${position + 1}:0`;
  }

  #dropClips(): void {
    for (const clip of this.#clips.values()) clip.abort.abort();
    this.#clips.clear();
  }

  async #loop(run: number, fromChunk: number, current: Promise<'ended' | 'cut'> | null): Promise<void> {
    const stale = () => run !== this.#run || this.#disposed;
    let chunk = fromChunk;
    try {
      if (current) {
        const heard = await current;
        if (stale()) return;
        if (heard === 'cut') return;
        chunk += 1;
      }
      for (;;) {
        const position = this.#state.position;
        const item = this.#items[position];
        if (!item) return;
        for (; chunk < item.chunks.length; chunk++) {
          this.#chunk = chunk;
          this.#keepClips(position, chunk);
          const blob = await this.#clip(position, chunk);
          if (stale()) return;
          const [nextPosition, nextChunk] = this.#nextKey(position, chunk).split(':').map(Number);
          if (this.#items[nextPosition]) void this.#clip(nextPosition, nextChunk);
          const playing = this.#voiceFor().play(blob);
          this.#pending = playing;
          const heard = await playing;
          if (stale()) return;
          this.#pending = null;
          if (heard === 'cut') return; // #lost already paused the reader
        }
        this.#apply({ type: 'item-ended' });
        chunk = 0;
        if (this.#state.status !== 'playing') {
          // The last paragraph is done: give the voice back (queued voice notices play now).
          this.#releaseVoice();
          this.#dropClips();
          return;
        }
      }
    } catch (err: any) {
      if (stale()) return;
      this.#run += 1;
      this.#releaseVoice();
      this.#dropClips(); // Play tries the failed chunk again
      this.#apply({ type: 'failed', error: err?.message || 'failed' });
    }
  }
}
